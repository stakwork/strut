/**
 * RAW WRITES NAME THEIR TYPES. Code strut does not ship — a package's step,
 * a step a member or the builder wrote — may run its own Cypher through
 * `ctx.services.graph` (`query`, and `run` inside `tx`). A read runs as it
 * is. A write runs only when every node it deletes, sets, removes, makes or
 * links comes from a pattern that names its type, and no type it names is in
 * another package's private domain (src/graph/scope.ts `PrivateDomains`):
 *
 *   MATCH (n:Initiative {status: 'old'}) DETACH DELETE n      runs
 *   MATCH (n) WHERE n.updated_at < $t DETACH DELETE n          refused
 *
 * A node's type is a label on Neo4j, `(n:Initiative)` (`Node`, `Data_Bank`
 * and `Domain_*` are on every node and name none), and on a LadybugDB file,
 * where every node is in one `Node` table, its `node_type` in the pattern:
 * `(n:Node {node_type: 'Initiative'})`, as `dialect.node` writes it. A
 * variable bound by a typed pattern earlier in the same part of the query is
 * typed when it is named again; a relationship is written when one of its
 * ends is typed. A node known only by its ref_id is changed through the
 * typed writers (`graph.nodes`), which check its type themselves.
 *
 * Refused in a write besides: label expressions (`:A|B`, `:!A`, `:%`), a
 * procedure call (`CALL apoc.…`), and schema and admin statements — but a
 * Neo4j index or constraint (`CREATE INDEX …`, `DROP CONSTRAINT …`), which
 * a package may manage.
 *
 * This reads the text, so it stops a write that forgot its types, not code
 * set on getting around it: what it cannot follow (a path's nodes, a
 * renamed variable, a type in a parameter) it refuses. The typed writers on
 * the same graph refuse another package's private nodes (`writersGuarded`).
 * Strut's own steps run their Cypher unchecked (`graphFor` takes the graph
 * this was made from, `UNCHECKED`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { GraphBackend } from "./backend.js";
import type { GraphKind, GraphTx, Params, Row } from "./engine.js";
import { CutRawQueryRefused, cutOf, keeperOf, ScopeRefused, UNCHECKED, unwritableFor, writersGuarded, type ReaderCtx } from "./scope.js";

export class RawWriteRefused extends ScopeRefused {
  constructor(why: string) {
    super(`raw graph write refused: ${why}`);
  }
}

// ── Tokens ──────────────────────────────────────────────────────────────────

interface Tok {
  k: "id" | "str" | "num" | "param" | "p";
  v: string;
  /** A backtick-quoted identifier: never a keyword. */
  q?: true;
}

const ID = /[\p{L}_][\p{L}\p{N}_]*/uy;
const NUM = /\d[\w.]*/y;
const PARAM = /\$(?:[\p{L}_][\p{L}\p{N}_]*|\d+|`[^`]*`)/uy;
const PAIRS = new Set(["->", "<-", "..", "+=", "<>", "<=", ">=", "=~", "::"]);

function tokens(src: string): Tok[] {
  const out: Tok[] = [];
  const at = (re: RegExp, i: number) => ((re.lastIndex = i), re.exec(src)?.[0]);
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && src[i + 1] === "/") {
      const e = src.indexOf("\n", i);
      i = e < 0 ? src.length : e;
    } else if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      i = e < 0 ? src.length : e + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      let v = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) {
          v += src[j + 1];
          j += 2;
        } else v += src[j++];
      }
      out.push({ k: "str", v });
      i = j + 1;
    } else if (c === "`") {
      let j = i + 1;
      let v = "";
      while (j < src.length && !(src[j] === "`" && src[j + 1] !== "`")) {
        if (src[j] === "`") j++;
        v += src[j++];
      }
      out.push({ k: "id", v, q: true });
      i = j + 1;
    } else {
      const m = (c === "$" && at(PARAM, i)) || at(ID, i) || at(NUM, i);
      if (m) {
        out.push({ k: c === "$" ? "param" : /\d/.test(c) ? "num" : "id", v: m });
        i += m.length;
      } else if (PAIRS.has(src.slice(i, i + 2))) {
        out.push({ k: "p", v: src.slice(i, i + 2) });
        i += 2;
      } else {
        out.push({ k: "p", v: c });
        i++;
      }
    }
  }
  return out;
}

// ── Reading a statement ─────────────────────────────────────────────────────

/** The words that start a clause: what ends a list of SET items, a WITH's projection, a pattern. */
const CLAUSES = new Set([
  "MATCH", "OPTIONAL", "MERGE", "CREATE", "INSERT", "WITH", "UNWIND", "WHERE", "RETURN", "DELETE", "DETACH", "NODETACH",
  "SET", "REMOVE", "FOREACH", "CALL", "ON", "ORDER", "SKIP", "LIMIT", "OFFSET", "UNION", "LOAD", "USE", "YIELD", "FINISH",
  "FILTER", "LET",
]);
/** The words that make a statement a write. */
const WRITES = new Set(["CREATE", "INSERT", "MERGE", "DELETE", "DETACH", "NODETACH", "SET", "REMOVE", "FOREACH", "DROP", "ALTER", "LOAD", "COPY", "INSTALL", "ATTACH", "IMPORT", "EXPORT", "GRANT", "DENY", "REVOKE"]);
/** What a Neo4j `CREATE`/`DROP` may name to be an index or a constraint. */
const INDEX_WORDS = new Set(["INDEX", "CONSTRAINT", "RANGE", "TEXT", "POINT", "LOOKUP", "FULLTEXT", "VECTOR", "OR"]);
/** Procedures that write, which make a statement a write (as src/graph/query.ts `findWriteKeyword` reads them). */
const WRITE_PROCEDURE = /^(apoc\.|db\.create|db\.drop|db\.index\.(fulltext|vector)\.(create|drop)|(create|drop)_\w*index)/i;
/** Labels on every Neo4j node, which name no type. */
const notAType = (label: string) => /^(node|data_bank|domain_.*)$/i.test(label);

export interface RawWriteVerdict {
  /** Why the statement may not run; absent when it may. */
  refused?: string;
  /** Every node type it names: what the private domains are checked against. */
  types: string[];
}

interface End {
  v?: string;
  typed: boolean;
}

interface Scope {
  /** A node variable → whether a pattern that names its type bound it. */
  nodes: Map<string, boolean>;
  /** A relationship variable → its two ends. */
  rels: Map<string, [End, End]>;
  /** A list of typed nodes only (`collect(n) AS ns`): what an UNWIND or a FOREACH over it binds is typed. */
  lists: Set<string>;
}

const fresh = (): Scope => ({ nodes: new Map(), rels: new Map(), lists: new Set() });

/** Read one raw statement as the check does (`checkedGraph`): a read is never refused. */
export function readRawWrite(cypher: string, kind: GraphKind): RawWriteVerdict {
  const t = tokens(cypher);
  // Each bracket's partner, and each token's depth.
  const partner = new Map<number, number>();
  const depth: number[] = [];
  const open: number[] = [];
  for (let i = 0; i < t.length; i++) {
    const v = t[i]!.k === "p" ? t[i]!.v : "";
    if (v === ")" || v === "]" || v === "}") {
      const o = open.pop();
      if (o !== undefined) {
        partner.set(o, i);
        partner.set(i, o);
      }
    }
    depth[i] = open.length;
    if (v === "(" || v === "[" || v === "{") open.push(i);
  }
  const p = (i: number, v: string) => t[i]?.k === "p" && t[i]!.v === v;
  const word = (i: number): string | undefined => {
    const x = t[i];
    if (!x || x.k !== "id" || x.q) return undefined;
    // A property (`n.set`), a label (`:Set`), a parameter or a map key (`{set: 1}`) is no keyword.
    if (p(i - 1, ".") || p(i - 1, ":") || p(i + 1, ":")) return undefined;
    // `STARTS WITH` and `ENDS WITH` compare strings: no WITH clause.
    if (/^with$/i.test(x.v) && t[i - 1]?.k === "id" && /^(starts|ends)$/i.test(t[i - 1]!.v)) return undefined;
    return x.v.toUpperCase();
  };
  /** The dotted name a `CALL` at `i` calls, if it calls a procedure. */
  const procAt = (i: number): string | undefined => {
    if (word(i) !== "CALL" || t[i + 1]?.k !== "id") return undefined;
    let name = t[i + 1]!.v;
    for (let j = i + 2; p(j, ".") && t[j + 1]?.k === "id"; j += 2) name += `.${t[j + 1]!.v}`;
    return name;
  };
  const isWrite = t.some(
    (x, i) =>
      (WRITES.has(word(i) ?? "") && !(word(i) === "CREATE" && word(i - 1) === "ON")) ||
      (x.k === "id" && /^apoc$/i.test(x.v) && p(i + 1, ".")) ||
      WRITE_PROCEDURE.test(procAt(i) ?? ""),
  );
  if (!isWrite) return { types: [] };

  const types = new Set<string>();
  const refuse = (why: string): RawWriteVerdict => ({ refused: why, types: [...types] });
  const nameOf = kind === "ladybug" ? "(n:Node {node_type: 'Type'})" : "(n:Type)";
  const untyped = (what: string) =>
    `${what} is not matched by a pattern that names its node type — write ${nameOf}; a node known only by its ref_id is changed through ctx.services.graph.nodes`;

  /** A node pattern at `(`: its variable and the types it names, or undefined when the parentheses are something else. */
  const nodeAt = (i: number): { end: number; v?: string; named: string[]; expr?: true } | undefined => {
    const end = partner.get(i);
    if (end === undefined) return undefined;
    let j = i + 1;
    let v: string | undefined;
    if (t[j]?.k === "id" && (p(j + 1, ":") || p(j + 1, "{") || p(j + 1, ")") || t[j + 1]?.k === "param" || word(j + 1) === "WHERE" || word(j + 1) === "IS")) v = t[j++]!.v;
    const labels: string[] = [];
    let expr: true | undefined;
    if (p(j, ":") || word(j) === "IS") {
      j++;
      while (j < end) {
        if (t[j]!.k === "id" && word(j) !== "WHERE") {
          labels.push(t[j++]!.v);
          if (p(j, ":")) {
            j++;
            continue;
          }
          if (p(j, "|") || p(j, "&")) expr = true;
        } else if (!p(j, "{")) expr = true;
        break;
      }
    }
    const named: string[] = kind === "neo4j" ? labels.filter((l) => !notAType(l)) : [];
    if (expr) return { end, ...(v ? { v } : {}), named, expr };
    if (p(j, "{")) {
      const close = partner.get(j) ?? end;
      // A LadybugDB node's type: `node_type: '<Type>'` in its map.
      for (let k = j + 1; k < close; k++) if (kind === "ladybug" && t[k]!.k === "id" && t[k]!.v === "node_type" && p(k + 1, ":") && t[k + 2]?.k === "str" && depth[k] === depth[j]! + 1) named.push(t[k + 2]!.v);
      j = close + 1;
    } else if (t[j]?.k === "param") j++;
    if (word(j) === "WHERE") j = end;
    return j === end ? { end, ...(v ? { v } : {}), named } : undefined;
  };

  /** The index after a clause's items: the next clause at its depth, or the
   *  bracket that closes around it (a closer sits at its opener's depth). */
  const itemsEnd = (from: number, d: number, stop: number): number => {
    let j = from;
    while (j < stop && depth[j]! >= d && !(depth[j] === d && (CLAUSES.has(word(j) ?? "") || p(j, ";")))) j++;
    return j;
  };
  /** A clause's items, split at its depth's commas. */
  const items = (from: number, end: number, d: number): number[][] => {
    const out: number[][] = [[]];
    for (let j = from; j < end; j++) {
      if (depth[j] === d && p(j, ",")) out.push([]);
      else out[out.length - 1]!.push(j);
    }
    return out.filter((x) => x.length);
  };

  const typedEnd = (s: Scope, e: End) => e.typed || (!!e.v && s.nodes.get(e.v) === true);
  /** Why writing variable `v` is refused, or undefined. */
  const target = (s: Scope, v: string, clause: string): string | undefined => {
    const rel = s.rels.get(v);
    if (rel) return typedEnd(s, rel[0]) || typedEnd(s, rel[1]) ? undefined : `${clause} ${v} — neither end of the relationship ${v} names its node type (write ${nameOf} at one end)`;
    return s.nodes.get(v) === true ? undefined : `${clause} ${v} — ${untyped(v)}`;
  };

  /** One part of a query (a UNION's side, a subquery's body), with its own variables. */
  const part = (from: number, to: number): string | undefined => {
    const s = fresh();
    /** What the patterns at hand bind: a MATCH's (read), or a CREATE's or MERGE's (each node typed). */
    let mode: "none" | "match" | "make" = "none";
    let last: { end: number; end2: End } | undefined;
    const untype = (v: string) => {
      s.nodes.set(v, false);
      s.rels.delete(v);
      s.lists.delete(v);
    };
    /** Bind `v` from the list `range` names: typed when it is one of typed nodes. */
    const bindFrom = (v: string, range: number[]) => {
      const typed = range.length === 1 && t[range[0]!]!.k === "id" && s.lists.has(t[range[0]!]!.v);
      untype(v);
      if (typed) s.nodes.set(v, true);
    };
    for (let i = from; i < to; i++) {
      const x = t[i]!;
      const w = word(i);
      // A subquery: CALL { … }, CALL (a, b) { … }, EXISTS { … }, COUNT { … }, COLLECT { … }.
      if (p(i, "{")) {
        const before = p(i - 1, ")") ? partner.get(i - 1)! - 1 : i - 1;
        if (["CALL", "EXISTS", "COUNT", "COLLECT"].includes(word(before) ?? "")) {
          const close = partner.get(i) ?? to;
          const why = part(i + 1, close);
          if (why) return why;
          i = close;
          continue;
        }
      }
      if (w && CLAUSES.has(w)) {
        const d = depth[i]!;
        mode = "none";
        if (w === "MATCH") mode = "match";
        else if (w === "MERGE" || w === "INSERT") mode = "make";
        else if (w === "CREATE") {
          if (word(i - 1) === "ON") continue; // ON CREATE SET
          if (p(i + 1, "(") || (t[i + 1]?.k === "id" && p(i + 2, "="))) mode = "make";
          else if (kind === "neo4j" && INDEX_WORDS.has(word(i + 1) ?? "")) {
            // An index or constraint: the types it names are checked, nothing else.
            for (let k = i; k < to; k++) if (p(k, "(")) nodeAt(k)?.named.forEach((n) => types.add(n));
            return undefined;
          } else return `a schema or admin statement (CREATE ${t[i + 1]?.v ?? ""}) is strut's own`;
        } else if (w === "WITH") {
          const end = itemsEnd(i + 1, d, to);
          const keep = fresh();
          for (const item of items(word(i + 1) === "DISTINCT" ? i + 2 : i + 1, end, d)) {
            const words = item.map((k) => t[k]!);
            if (words.length === 1 && p(item[0]!, "*")) {
              s.nodes.forEach((typed, v) => keep.nodes.has(v) || keep.nodes.set(v, typed));
              s.rels.forEach((ends, v) => keep.rels.has(v) || keep.rels.set(v, ends));
              s.lists.forEach((v) => keep.lists.add(v));
              continue;
            }
            const as = item.findIndex((k) => word(k) === "AS");
            // `collect(n) AS ns`, `collect(DISTINCT n) AS ns` of a typed n: a list of typed nodes.
            const inner = words.slice(2, as - 1).filter((x, k) => !(k === 0 && x.k === "id" && /^distinct$/i.test(x.v)));
            if (as > 0 && /^collect$/i.test(words[0]!.v) && words[1]?.v === "(" && words[as - 1]?.v === ")" && inner.length === 1 && s.nodes.get(inner[0]!.v) === true && words[as + 1]) {
              keep.lists.add(words[as + 1]!.v);
              continue;
            }
            const from_ = as === 1 || (as < 0 && words.length === 1) ? words[0]!.v : undefined;
            const name = as >= 0 ? words[as + 1]?.v : words.length === 1 ? words[0]!.v : undefined;
            if (!name) continue;
            const node = from_ !== undefined ? s.nodes.get(from_) : undefined;
            const rel = from_ !== undefined ? s.rels.get(from_) : undefined;
            if (rel) keep.rels.set(name, rel);
            else if (from_ !== undefined && s.lists.has(from_)) keep.lists.add(name);
            else keep.nodes.set(name, node === true);
          }
          s.nodes = keep.nodes;
          s.rels = keep.rels;
          s.lists = keep.lists;
          i = end - 1;
        } else if (w === "UNWIND" || w === "YIELD" || w === "LOAD") {
          if (w === "LOAD") return "LOAD is strut's own";
          const end = itemsEnd(i + 1, d, to);
          if (w === "UNWIND") {
            const as = [...Array(end - i - 1).keys()].map((k) => k + i + 1).find((k) => word(k) === "AS" && depth[k] === d);
            if (as !== undefined && t[as + 1]?.k === "id") bindFrom(t[as + 1]!.v, [...Array(as - i - 1).keys()].map((k) => k + i + 1));
          } else for (let k = i + 1; k < end; k++) if (word(k) === "AS" && t[k + 1]?.k === "id") untype(t[k + 1]!.v);
          if (w === "YIELD") for (const item of items(i + 1, end, d)) if (item.length === 1 && t[item[0]!]!.k === "id") untype(t[item[0]!]!.v);
        } else if (w === "FOREACH") {
          if (p(i + 1, "(") && t[i + 2]?.k === "id" && word(i + 3) === "IN") {
            const bar = [...Array((partner.get(i + 1) ?? to) - i - 4).keys()].map((k) => k + i + 4).find((k) => p(k, "|") && depth[k] === d + 1);
            bindFrom(t[i + 2]!.v, bar === undefined ? [] : [...Array(bar - i - 4).keys()].map((k) => k + i + 4));
          }
        } else if (w === "SET" || w === "REMOVE") {
          const end = itemsEnd(i + 1, d, to);
          for (const item of items(i + 1, end, d)) {
            const head = t[item[0]!]!;
            if (head.k !== "id") return `${w} on something that is not a variable bound by a typed pattern`;
            // A label set or removed is a type it names: `SET n:Initiative`; one in a parameter names none.
            for (let k = 1; k + 1 < item.length; k++) {
              if (!p(item[k]!, ":") || depth[item[k]!] !== d) continue;
              if (t[item[k + 1]!]!.k !== "id") return `${w} ${head.v}: a label that is not written out — name it`;
              types.add(t[item[k + 1]!]!.v);
            }
            const why = target(s, head.v, w);
            if (why) return why;
          }
        } else if (w === "DELETE") {
          const end = itemsEnd(i + 1, d, to);
          for (const item of items(i + 1, end, d)) {
            if (item.length !== 1 || t[item[0]!]!.k !== "id") return `DELETE ${item.map((k) => t[k]!.v).join("")} — delete variables bound by a typed pattern`;
            const why = target(s, t[item[0]!]!.v, word(i - 1) === "DETACH" ? "DETACH DELETE" : "DELETE");
            if (why) return why;
          }
        } else if (w === "CALL") {
          const proc = procAt(i);
          if (proc) return `a procedure call (CALL ${proc}) in a write`;
        }
        continue;
      }
      if (w === "DROP") {
        if (kind === "neo4j" && (word(i + 1) === "INDEX" || word(i + 1) === "CONSTRAINT")) return undefined;
        return `a schema or admin statement (DROP ${t[i + 1]?.v ?? ""}) is strut's own`;
      }
      if (w && ["ALTER", "COPY", "INSTALL", "ATTACH", "IMPORT", "EXPORT", "GRANT", "DENY", "REVOKE"].includes(w)) return `a schema or admin statement (${w}) is strut's own`;
      if (x.k === "id" && /^apoc$/i.test(x.v) && p(i + 1, ".")) return "apoc in a write";
      if (mode === "none") continue;
      if (p(i, "(")) {
        const np = nodeAt(i);
        if (!np) continue;
        if (np.expr) return `the label expression in a pattern — name one type per node, ${nameOf}`;
        np.named.forEach((n) => types.add(n));
        const typed = np.named.length > 0;
        if (np.v) {
          if (typed) s.nodes.set(np.v, true);
          else if (!s.nodes.has(np.v)) s.nodes.set(np.v, false);
        }
        if (mode === "make" && !typed && !(np.v && s.nodes.get(np.v) === true)) {
          return `${np.v ? `the node ${np.v}` : "a node"} a CREATE or MERGE makes or links names no type — write ${nameOf}`;
        }
        last = { end: np.end, end2: { ...(np.v ? { v: np.v } : {}), typed } };
        i = np.end;
        continue;
      }
      if (p(i, "[") && (p(i - 1, "-") || p(i - 1, "<-"))) {
        const close = partner.get(i) ?? to;
        const v = t[i + 1]?.k === "id" && !p(i + 2, "(") ? t[i + 1]!.v : undefined;
        const left: End = last && last.end === i - 2 ? last.end2 : { typed: false };
        const after = p(close + 1, "-") || p(close + 1, "->") ? close + 2 : -1;
        const right = after > 0 && p(after, "(") ? nodeAt(after) : undefined;
        const rightEnd: End = right ? { ...(right.v ? { v: right.v } : {}), typed: right.named.length > 0 } : { typed: false };
        if (v && !s.rels.has(v)) s.rels.set(v, [left, rightEnd]);
        i = close;
      }
    }
    return undefined;
  };

  // A query's parts: each side of a UNION, each of several statements, reads its own variables.
  let start = 0;
  for (let i = 0; i <= t.length; i++) {
    if (i === t.length || (depth[i] === 0 && (word(i) === "UNION" || p(i, ";")))) {
      const why = part(start, i);
      if (why) return refuse(why);
      start = word(i + 1) === "ALL" ? i + 2 : i + 1;
    }
  }
  return { types: [...types] };
}

// ── The graph a step that is not strut's own gets ───────────────────────────

/** Inside one of the typed writers: its own statements are strut's. */
const inWriter = new AsyncLocalStorage<true>();

/** The typed writers, each call marked as strut's own (`inWriter`). */
function marked<W extends object>(w: W): W {
  return new Proxy(w, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => inWriter.run(true, () => (v as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
}

/**
 * `g` as a step strut does not ship gets it (src/packages/fence.ts: a
 * package's step, a member's): its raw writes checked (`readRawWrite`), and
 * its typed writers refusing another package's private nodes. Reads, and
 * everything else on the graph, as they are — but in a run that replays a
 * past job (`withCut`), where no statement of its own runs, in a transaction
 * either, and the database handles are not there: each would read past the cut.
 */
export function checkedGraph<B extends GraphBackend>(g: B, ctx: ReaderCtx | undefined): B {
  if (!g || typeof g !== "object" || typeof g.query !== "function" || (g as unknown as Record<symbol, unknown>)[UNCHECKED]) return g;
  const hidden = unwritableFor(g, ctx);
  const cut = cutOf(g) !== undefined;
  const check = async (cypher: string): Promise<void> => {
    if (inWriter.getStore()) return;
    if (cut) throw new CutRawQueryRefused();
    const v = readRawWrite(cypher, g.kind);
    if (v.refused) throw new RawWriteRefused(v.refused);
    if (!hidden.length) return;
    for (const type of v.types) {
      // A private domain's own label, set on a node: `SET n:Domain_<d>`.
      const own = /^domain_/i.test(type) ? type.toLowerCase().replace(/^domain_/, "") : undefined;
      if (own && hidden.includes(own)) throw new RawWriteRefused(`it names ${type}, ${keeperOf(g, own) ?? "a package"}'s own private domain`);
      const label = (await g.schemas.schema(type))?.domainLabels.find((l) => hidden.includes(l.toLowerCase().replace(/^domain_/, "")));
      if (!label) continue;
      const domain = label.toLowerCase().replace(/^domain_/, "");
      throw new RawWriteRefused(`it names ${type}, ${keeperOf(g, domain) ?? "a package"}'s own (its private domain "${domain}")`);
    }
  };
  const base = {
    ...g,
    ...(cut ? { bolt: undefined, lbug: undefined } : {}),
    ...(g.nodes && typeof g.nodes === "object" ? { nodes: marked(g.nodes) } : {}),
    ...(g.edges && typeof g.edges === "object" ? { edges: marked(g.edges) } : {}),
  } as B;
  const writers = hidden.length ? writersGuarded(base, hidden) : {};
  return {
    ...base,
    ...writers,
    async query(cypher: string, params?: Params): Promise<Row[]> {
      await check(cypher);
      return g.query(cypher, params);
    },
    ...(typeof g.tx === "function"
      ? {
          tx<T>(fn: (tx: GraphTx) => Promise<T>): Promise<T> {
            return g.tx((inner) =>
              fn({
                ...inner,
                async run(cypher: string, params?: Params): Promise<Row[]> {
                  await check(cypher);
                  return inner.run(cypher, params);
                },
              }),
            );
          },
        }
      : {}),
    [UNCHECKED]: g,
  } as B;
}
