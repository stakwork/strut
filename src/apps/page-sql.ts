/**
 * THE SQL A PAGE HOLDS (docs/apps.md "The app's own SQLite"). A page's call
 * of `sqlite/*` runs only a statement written in the app's published code, so
 * what the app's own SQL checks (`owner = :actor`) holds for whoever calls:
 * nobody sends another statement in its place.
 *
 * Read off the document's script as the build made it, so it is what the page
 * can send: constants of every module in one place, an imported app's
 * components included, and nothing the bundle dropped. A statement counts
 * when its text is known from the code alone: a string, or strings joined
 * from constants (`SELECT ${COLUMNS} FROM posts`). One joined from anything
 * else is MADE while the page runs, and the build warns of it.
 *
 * Only a text the code uses WHOLE counts: of `NOTES + " WHERE owner =
 * :actor"`, the two joined, and never `NOTES`, which reads everyone's.
 */
import type { Node } from "acorn";
import { stripSql } from "./data.js";

/** `dist/build.json`'s `sql`. */
export interface PageSql {
  /** Every statement the code holds, trimmed. */
  statements: string[];
  /** Statements made while the page runs, `…` where a value goes in. */
  made?: string[];
}

/** A joined text with more possible values than this, or longer, is not
 *  followed: a build stays quick whatever the code says. */
const MAX_VALUES = 64;
const MAX_CHARS = 50_000;

type AnyNode = Node & Record<string, any>;

/** A variable: everything it is set to, or `open` when something else sets it
 *  too (a parameter, a loop). `grown`: added to where it stands (`+=`), so
 *  what it was set to is a part. */
interface Binding {
  values: Array<[AnyNode, Scope]>;
  open?: true;
  grown?: true;
}
class Scope {
  readonly names = new Map<string, Binding>();
  constructor(readonly parent?: Scope) {}
  find(name: string): Binding | undefined {
    return this.names.get(name) ?? this.parent?.find(name);
  }
}

/** What may be a statement: kept when in doubt, since a sentence kept beside them runs nothing. */
const VERB = /^((SELECT|WITH|VALUES|INSERT|REPLACE|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA|EXPLAIN)[\s(*]|(ANALYZE|REINDEX|VACUUM)\b)/i;
/** What reads as SQL and not as English that starts with the same word ("Update your name"). */
const SQL = /^(SELECT\b[^]*\bFROM\b|WITH\s+(RECURSIVE\s+)?\w+\s*(\([^)]*\)\s*)?AS\b|INSERT\s+(OR\s+\w+\s+)?INTO\b|REPLACE\s+INTO\b|UPDATE\s+(OR\s+\w+\s+)?\S+\s+SET\b|DELETE\s+FROM\b|(CREATE|DROP|ALTER)\s+(\w+\s+)*?(TABLE|INDEX|VIEW|TRIGGER)\b)/i;
const bare = (sql: string): string => stripSql(sql).trim();
/** SQL so far: a text whose end is not known (`SELECT ` alone, in capitals, is). */
const startsSql = (text: string): boolean => SQL.test(bare(text)) || /^(SELECT|UPDATE|INSERT|DELETE|WITH)\s/.test(bare(text));

/** `a + b`, `${a}…`: a text joined from parts. */
const isJoined = (n: AnyNode): boolean => n.type === "TemplateLiteral" || (n.type === "BinaryExpression" && n["operator"] === "+");
/** The method a call names, `list.join(…)`: "join". */
const methodOf = (n: AnyNode): string | undefined => (n.type === "CallExpression" && n["callee"].type === "MemberExpression" && !n["callee"].computed ? n["callee"].property.name : undefined);
/** Does a joined text start from this variable, as `sql = sql + " WHERE …"` does? */
const grows = (n: AnyNode, name: string): boolean =>
  n.type === "Identifier" ? n["name"] === name : n.type === "TemplateLiteral" ? n["expressions"].some((e: AnyNode) => grows(e, name)) : isJoined(n) && (grows(n["left"], name) || grows(n["right"], name));

const isNode = (v: unknown): v is AnyNode => typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
function* childrenOf(node: AnyNode): Generator<AnyNode> {
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) {
      for (const x of v) if (isNode(x)) yield x;
    } else if (isNode(v)) yield v;
  }
}

/** The names a pattern declares (`a`, `{ a, b: [c] }`, `a = 1`, `...rest`). */
function* namesIn(p: AnyNode | null): Generator<string> {
  if (!p) return;
  if (p.type === "Identifier") yield p["name"];
  else if (p.type === "AssignmentPattern") yield* namesIn(p["left"]);
  else if (p.type === "RestElement") yield* namesIn(p["argument"]);
  else if (p.type === "ArrayPattern") for (const e of p["elements"]) yield* namesIn(e);
  else if (p.type === "ObjectPattern") for (const q of p["properties"]) yield* namesIn(q.type === "RestElement" ? q : q["value"]);
}

/** Every SQL statement in a module's text. Throws when it does not parse. */
export async function pageSql(js: string): Promise<PageSql> {
  const { parse } = await import("acorn");
  const root = parse(js, { ecmaVersion: "latest", sourceType: "module" }) as AnyNode;

  // Each variable in the scope that declares it, then everything that sets it.
  const scopes = new Map<AnyNode, Scope>();
  const writes: Array<[AnyNode, Scope]> = [];
  const declare = (scope: Scope, name: string, open?: true): Binding => {
    let b = scope.names.get(name);
    if (!b) scope.names.set(name, (b = { values: [] }));
    if (open) b.open = true;
    return b;
  };
  const scan = (node: AnyNode, scope: Scope, fn: Scope): void => {
    let s = scope;
    let f = fn;
    if (/Function/.test(node.type)) {
      if (node.type === "FunctionDeclaration" && node["id"]) declare(scope, node["id"].name, true);
      s = f = new Scope(scope);
      for (const p of node["params"]) for (const n of namesIn(p)) declare(s, n, true);
    } else if (/^(BlockStatement|For\w*Statement|SwitchStatement|CatchClause|StaticBlock)$/.test(node.type)) {
      s = new Scope(scope);
      if (node.type === "CatchClause") for (const n of namesIn(node["param"])) declare(s, n, true);
    } else if (node.type === "ClassDeclaration" && node["id"]) declare(scope, node["id"].name, true);
    if (node.type === "VariableDeclaration") {
      for (const d of node["declarations"]) {
        const at = node["kind"] === "var" ? f : s;
        if (d.id.type !== "Identifier") for (const n of namesIn(d.id)) declare(at, n, true);
        else {
          const b = declare(at, d.id.name);
          if (d.init) b.values.push([d.init, s]);
        }
      }
    }
    if (/^(AssignmentExpression|UpdateExpression|ForOfStatement|ForInStatement)$/.test(node.type)) writes.push([node, s]);
    scopes.set(node, s);
    for (const c of childrenOf(node)) scan(c, s, f);
  };
  const top = new Scope();
  scan(root, top, top);
  for (const [node, scope] of writes) {
    const target: AnyNode = node["left"] ?? node["argument"];
    if (target.type === "VariableDeclaration") {
      for (const n of namesIn(target["declarations"][0].id)) scopes.get(target)!.find(n)!.open = true;
      continue;
    }
    for (const name of namesIn(target)) {
      const b = scope.find(name);
      if (!b) continue;
      const plain = node["operator"] === "=" && target.type === "Identifier";
      if (node["operator"] === "+=" || (plain && isJoined(node["right"]) && grows(node["right"], name))) b.open = b.grown = true;
      else if (plain) b.values.push([node["right"], scope]);
      else b.open = true;
    }
  }

  /** Where a variable set once points; anything else, as it is. */
  const settled = (node: AnyNode, scope: Scope): [AnyNode, Scope] => {
    for (let i = 0; i < 20 && node.type === "Identifier"; i++) {
      const b = scope.find(node["name"]);
      if (!b || b.open || b.values.length !== 1) break;
      [node, scope] = b.values[0]!;
    }
    return [node, scope];
  };
  /** What `ORDERS[sort]` or `ORDERS.newest` can be of a table written out (an
   *  object, a list); undefined when it is none of its entries. */
  const entriesOf = (member: AnyNode, at: Scope): Array<[AnyNode | null, Scope]> | undefined => {
    const [table, scope] = settled(member["object"], at);
    const key = member["property"];
    const one = !member["computed"] ? (key.name as string) : key.type === "Literal" ? String(key.value) : undefined;
    const entries: Array<[string | undefined, AnyNode | null]> =
      table.type === "ObjectExpression"
        ? table["properties"].map((p: AnyNode) => (p.type === "Property" && !p["computed"] ? [String(p["key"].name ?? p["key"].value), p["value"]] : [undefined, null]))
        : table.type === "ArrayExpression"
          ? table["elements"].map((e: AnyNode | null, i: number) => [String(i), e])
          : [];
    const found = entries.filter(([k]) => one === undefined || k === undefined || k === one);
    return found.length ? found.map(([, v]) => [v, scope]) : undefined;
  };
  /** The texts an expression can be, or null when the code alone does not
   *  say: each worked out once, and one that comes back to itself is null. */
  const known = new Map<AnyNode, string[] | null>();
  const valuesOf = (from: AnyNode, at: Scope): string[] | null => {
    const [node, scope] = settled(from, at);
    if (!known.has(node)) {
      known.set(node, null);
      known.set(node, workOut(node, scope));
    }
    return known.get(node)!;
  };
  const workOut = (node: AnyNode, scope: Scope): string[] | null => {
    const join = (parts: Array<string[] | null>): string[] | null => {
      let out = [""];
      for (const p of parts) {
        if (!p || out.length * p.length > MAX_VALUES) return null;
        out = out.flatMap((a) => p.map((b) => a + b));
        if (out.some((t) => t.length > MAX_CHARS)) return null;
      }
      return out;
    };
    const of = (n: AnyNode, s = scope) => valuesOf(n, s);
    /** Any one of these. */
    const either = (parts: Array<string[] | null>): string[] | null => {
      if (!parts.length || parts.some((p) => !p)) return null;
      const all = [...new Set(parts.flat() as string[])];
      return all.length > MAX_VALUES ? null : all;
    };
    if (node.type === "Literal") return typeof node["value"] === "string" || typeof node["value"] === "number" ? [String(node["value"])] : null;
    if (node.type === "TemplateLiteral") return join(node["quasis"].flatMap((q: AnyNode, i: number) => [[q["value"].cooked ?? ""], ...(node["expressions"][i] ? [of(node["expressions"][i])] : [])]));
    if (node.type === "BinaryExpression" && node["operator"] === "+") return join([of(node["left"]), of(node["right"])]);
    if (node.type === "ConditionalExpression") return either([of(node["consequent"]), of(node["alternate"])]);
    if (node.type === "LogicalExpression" && node["operator"] !== "&&") return either([of(node["left"]), of(node["right"])]);
    // `let where = ""; if (mine) where = " WHERE owner = :actor"`
    if (node.type === "Identifier") {
      const b = scope.find(node["name"]);
      return !b || b.open ? null : either(b.values.map(([v, s]) => of(v, s)));
    }
    if (node.type === "MemberExpression") return either((entriesOf(node, scope) ?? []).map(([v, s]) => v && of(v, s)));
    if (methodOf(node) === "trim") return of(node["callee"].object)?.map((t) => t.trim()) ?? null;
    // [ "SELECT …", "FROM …" ].join(" ")
    if (methodOf(node) === "join") {
      const [list] = settled(node["callee"].object, scope);
      const by = node["arguments"][0] ? of(node["arguments"][0]) : [","];
      if (list.type !== "ArrayExpression" || by?.length !== 1) return null;
      return join(list["elements"].flatMap((e: AnyNode | null, i: number) => [...(i ? [by] : []), e && e.type !== "SpreadElement" ? of(e) : null]));
    }
    return null;
  };
  /** A made text as the warning shows it. */
  const outline = (from: AnyNode, at: Scope, depth = 0): string => {
    const [node, scope] = settled(from, at);
    const values = valuesOf(node, scope);
    if (values?.length === 1) return values[0]!.slice(0, 1000);
    const of = (n: AnyNode) => (depth < 8 ? outline(n, scope, depth + 1) : "…");
    if (node.type === "TemplateLiteral") return node["quasis"].map((q: AnyNode, i: number) => (q["value"].cooked ?? "") + (node["expressions"][i] ? of(node["expressions"][i]) : "")).join("").slice(0, 1000);
    if (isJoined(node)) return (of(node["left"]) + of(node["right"])).slice(0, 1000);
    if (methodOf(node) === "join") {
      const [list, s] = settled(node["callee"].object, scope);
      if (list.type === "ArrayExpression") return list["elements"].map((e: AnyNode | null) => (e && depth < 8 ? outline(e, s, depth + 1) : "…")).join(" ").slice(0, 1000);
    }
    return "…";
  };

  const statements = new Set<string>();
  const made = new Set<string>();
  const madeOf = (text: string) => {
    if (startsSql(text)) made.add(text.trim().replace(/\s+/g, " "));
  };
  /** An expression the code uses whole: the texts it can be are statements. */
  const used = new Set<AnyNode>();
  const use = (node: AnyNode | null, scope: Scope): void => {
    if (!node || used.has(node)) return;
    used.add(node);
    const values = valuesOf(node, scope);
    for (const v of values ?? []) if (VERB.test(bare(v))) statements.add(v.trim());
    if (values) return;
    if (node.type === "Identifier") {
      const b = scope.find(node["name"]);
      if (!b?.grown) for (const [v, s] of b?.values ?? []) use(v, s);
    } else if (node.type === "ConditionalExpression") {
      use(node["consequent"], scope);
      use(node["alternate"], scope);
    } else if (node.type === "LogicalExpression") {
      use(node["left"], scope);
      use(node["right"], scope);
    } else if (node.type === "ObjectExpression") for (const p of node["properties"]) use(p["value"] ?? p["argument"], scope);
    else if (node.type === "ArrayExpression") for (const e of node["elements"]) use(e?.type === "SpreadElement" ? e["argument"] : e, scope);
    else if (node.type === "MemberExpression") {
      const entries = entriesOf(node, scope);
      const [table, s] = settled(node["object"], scope);
      if (entries) for (const [v, at] of entries) use(v, at);
      // `STATEMENTS.map(run)`: the whole list.
      else if (/^(Object|Array)Expression$/.test(table.type)) use(table, s);
    }
  };

  /** Where an expression stands: used whole; what a variable or a table is
   *  set to, which counts where that is used; or a part of a joined text. */
  type At = "whole" | "set" | "part";
  const visit = (node: AnyNode | null, at: At): void => {
    if (!node) return;
    const scope = scopes.get(node)!;
    const all = (nodes: Array<AnyNode | null>, a: At) => nodes.forEach((n) => visit(n, a));
    if (at === "whole") use(node, scope);
    const method = methodOf(node);
    if (isJoined(node) || method === "join") {
      if (valuesOf(node, scope)) return;
      if (at !== "part") madeOf(outline(node, scope));
      if (node.type === "TemplateLiteral") return all(node["expressions"], "part");
      if (method !== "join") return all([node["left"], node["right"]], "part");
      const list = node["callee"].object as AnyNode;
      return list.type === "ArrayExpression" ? all(list["elements"], "part") : visit(list, "part");
    }
    // `SQL.replace("$order", order)`, `SCHEMA.split(";")`: made from one that is known.
    if (method && method !== "trim") {
      const start = outline(node["callee"].object, scope);
      if (start !== "…" && SQL.test(bare(start))) madeOf(`${start}…`);
    }
    switch (node.type) {
      case "Identifier":
      case "Literal":
        return;
      case "ConditionalExpression":
        visit(node["test"], "whole");
        return all([node["consequent"], node["alternate"]], at);
      case "LogicalExpression":
        return all([node["left"], node["right"]], at);
      case "ObjectExpression":
        return all(node["properties"], at);
      case "ArrayExpression":
        return all(node["elements"], at);
      case "Property":
      case "PropertyDefinition":
      case "MethodDefinition":
        if (node["computed"]) visit(node["key"], "whole");
        return visit(node["value"], node.type === "Property" ? at : "whole");
      case "MemberExpression":
        if (node["computed"]) visit(node["property"], "whole");
        // What is read off a text is not the text; a table written in place is used here.
        return visit(node["object"], /^(Object|Array)Expression$/.test(node["object"].type) ? "whole" : "part");
      case "VariableDeclarator":
        visit(node["id"], "part");
        return visit(node["init"], node["id"].type === "Identifier" ? "set" : "whole");
      case "AssignmentPattern":
        visit(node["left"], "part");
        return visit(node["right"], "whole");
      case "AssignmentExpression": {
        const b = node["left"].type === "Identifier" ? scope.find(node["left"].name) : undefined;
        visit(node["left"], "part");
        if (!b) return visit(node["right"], "whole");
        if (node["operator"] === "+=" || (isJoined(node["right"]) && grows(node["right"], node["left"].name))) {
          for (const [v, s] of b.values) madeOf(`${outline(v, s)}…`);
          return visit(node["right"], "part");
        }
        return visit(node["right"], "set");
      }
    }
    if (/Function/.test(node.type)) {
      all(node["params"], "part");
      return visit(node["body"], "whole");
    }
    for (const c of childrenOf(node)) visit(c, "whole");
  };
  visit(root, "whole");
  return { statements: [...statements].sort(), ...(made.size ? { made: [...made].sort() } : {}) };
}

// ── Whose row is it ──────────────────────────────────────────────────────

const CALLER = /[:@$](actor|admin)\b/;

/** `sql` with what stands inside parentheses blanked, everything else in its place. */
function outside(sql: string): string {
  let depth = 0;
  return [...Array(sql.length).keys()]
    .map((i) => {
      if (sql[i] === ")") depth = Math.max(0, depth - 1);
      const c = depth ? " " : sql[i]!;
      if (sql[i] === "(") depth++;
      return c;
    })
    .join("");
}

/**
 * Does a change look at WHO is asking? An UPDATE or a DELETE names `:actor`
 * or `:admin` in its WHERE; an INSERT writes one of them in the row, and one
 * that may land on a row already there (`ON CONFLICT … DO UPDATE`) checks it
 * too, in its WHERE or by the owner being part of the key. A read passes.
 */
export function checksCaller(sql: string): boolean {
  const text = bare(sql);
  const flat = outside(text);
  if (/^(CREATE|DROP|ALTER|REINDEX|VACUUM)\b/i.test(flat)) return false;
  const verb = /\b(INSERT|REPLACE|UPDATE|DELETE)\b/i.exec(/^(WITH|INSERT|REPLACE|UPDATE|DELETE)\b/i.test(flat) ? flat : "");
  if (!verb) return true;
  const inWhere = (from: number): boolean => {
    const at = flat.slice(from).search(/\bWHERE\b/i);
    return at >= 0 && CALLER.test(text.slice(from + at));
  };
  if (/^(UPDATE|DELETE)$/i.test(verb[0])) return inWhere(verb.index);
  if (!CALLER.test(text.slice(verb.index))) return false;
  // Lands on whichever row has the key, whoever owns it.
  if (/^(REPLACE|INSERT\s+OR\s+REPLACE)\b/i.test(flat.slice(verb.index))) return false;
  const upsert = /\bON\s+CONFLICT\b.*?\bDO\s+UPDATE\b/is.exec(flat);
  if (!upsert) return true;
  const end = upsert.index + upsert[0].length;
  if (inWhere(end)) return true;
  const [, columns, values] = /\(([^()]*)\)\s*VALUES\s*\((.*)/is.exec(text.slice(verb.index, upsert.index)) ?? [];
  const owner = columns?.split(",")[(values ?? "").split(",").findIndex((v) => /^\s*[:@$]actor[\s)]*$/.test(v))]?.trim().toLowerCase();
  const key = /\(([^()]*)\)/.exec(text.slice(upsert.index, end))?.[1]?.split(",").map((k) => k.trim().toLowerCase());
  return !!owner && owner !== "_" && !!key?.includes(owner);
}

/** The changes among `statements` that look at nobody (`checksCaller`). */
export const unowned = (statements: readonly string[]): string[] => statements.filter((s) => SQL.test(bare(s)) && !checksCaller(s));

/** What a build says of the page's SQL. */
export function pageSqlWarnings(sql: PageSql, visitors: boolean): string[] {
  return [
    ...(sql.made ?? []).map(
      (s) =>
        `SQL made while the page runs: "${oneLine(s)}" — no visitor can run it, and while the app holds one any member can send it any SQL. ` +
        "Write each statement whole in the code and send what changes as params (a list: id IN (SELECT value FROM json_each(:ids)))",
    ),
    ...(visitors
      ? unowned(sql.statements).map(
          (s) => `any signed-in visitor can run "${oneLine(s)}", which does not check who is asking — name :actor or :admin in it (the App Concept, "Whose data is it?"), unless anyone may make this change`,
        )
      : []),
  ];
}

/** One statement on one line, as a warning or a card shows it. */
export const oneLine = (sql: string): string => {
  const line = sql.replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
};

// ── The page's call ──────────────────────────────────────────────────────

/**
 * Why a page's `sqlite/*` call is refused, or null: every statement it sends
 * is one its version's code holds.
 *
 * A VISITOR is always held to that. A MEMBER is too, except where it would
 * stop an app that works: a version whose SQL was not read at its build, one
 * that makes SQL while it runs (its build warned), and one whose data is
 * shared (`data.shared`), which the runs and agents on other computers send
 * their own SQL to.
 */
export function pageSqlRefusal(type: string, config: Record<string, unknown>, sql: PageSql | undefined, o: { visitor: boolean; shared: boolean; templates: boolean }): string | null {
  if (!o.visitor && (!sql || sql.made?.length || o.shared)) return null;
  const statements = type === "sqlite/batch" ? (Array.isArray(config["statements"]) ? config["statements"] : [undefined]) : [config["sql"]];
  for (const s of statements as unknown[]) {
    const text = typeof s === "object" && s !== null ? (s as { sql?: unknown }).sql : s;
    // With `input` a config's templates are filled in after this check.
    if (typeof text === "string" && sql?.statements.includes(text.trim()) && !(o.templates && text.includes("{{"))) continue;
    return (
      `a page runs only the SQL written in its published code, and this is not in it${typeof text === "string" ? `: "${oneLine(text)}"` : ""} — ` +
      "write the whole statement in the code and send what changes as params (a list: id IN (SELECT value FROM json_each(:ids)))"
    );
  }
  return null;
}
