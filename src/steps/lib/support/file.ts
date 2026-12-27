import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { FILE_PIECE_BYTES, supportDb } from "./_shared.js";

/** Short-lived cache for files fetched on demand from the Sphinx daemon
 *  (e.g. attachments over the 25 MiB inline-push cap, up to Peel's 100 MB
 *  limit), so reading sequential 3 MB pieces downloads the file once. */
interface CachedFile {
  bytes: Buffer;
  mediaType: string;
  name?: string;
  at: number;
}
const ON_DEMAND_CACHE_MAX = 4;
const ON_DEMAND_CACHE_TTL_MS = 5 * 60_000;
const onDemandCache = new Map<string, CachedFile>();
const onDemandInFlight = new Map<string, Promise<CachedFile>>();

async function fetchOnDemand(
  cacheKey: string,
  loader: () => Promise<{ bytes: Buffer; mediaType: string; name?: string }>,
): Promise<CachedFile> {
  const now = Date.now();
  const hit = onDemandCache.get(cacheKey);
  if (hit && now - hit.at < ON_DEMAND_CACHE_TTL_MS) {
    // Refresh LRU order.
    onDemandCache.delete(cacheKey);
    onDemandCache.set(cacheKey, hit);
    return hit;
  }
  if (hit) onDemandCache.delete(cacheKey);

  const existing = onDemandInFlight.get(cacheKey);
  if (existing) return existing;

  const p = loader()
    .then((f) => {
      const entry: CachedFile = { ...f, at: Date.now() };
      onDemandCache.set(cacheKey, entry);
      while (onDemandCache.size > ON_DEMAND_CACHE_MAX) {
        const oldest = onDemandCache.keys().next().value;
        if (oldest !== undefined) onDemandCache.delete(oldest);
      }
      return entry;
    })
    .finally(() => {
      onDemandInFlight.delete(cacheKey);
    });
  onDemandInFlight.set(cacheKey, p);
  return p;
}

/**
 * `support/file` (plans/people-and-hosts.md §5): a file of the thread — a
 * worker's, or one Support sent — in 3 MB pieces, since a step's result is
 * capped at 5 MB. `next` is where the next piece starts; the pieces' base64
 * joins as one. A deleted message's file is not handed out (ruling 12).
 * When a worker's file is not kept in SQLite (e.g. over 25 MiB), falls back
 * to fetching it on demand from the Sphinx daemon (`GET /dm/:id/file`).
 */
export default defineStep({
  type: "support/file",
  effect: "read",
  description: "A file of a Support thread by its message's key, 3 MB of it from `offset`: { key, name?, mediaType, bytes, offset, base64, next? }. Ask again from `next` until it is absent.",
  input: z.object({
    key: z.number().int().describe("The message's key."),
    offset: z.number().int().min(0).optional().describe("Where the piece starts: 0, or a `next`."),
  }),
  output: z.object({ key: z.number(), name: z.string().optional(), mediaType: z.string(), bytes: z.number(), offset: z.number(), base64: z.string(), next: z.number().optional() }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    const db = await supportDb(ctx, "support/file");
    const offset = cfg.offset ?? 0;
    if (offset % FILE_PIECE_BYTES !== 0) throw new Error(`bad_request: offset is a multiple of ${FILE_PIECE_BYTES}: where a piece starts`);
    const r = db
      .prepare("SELECT m.id, m.kind, m.from_me, m.media_type, m.file_name, m.deleted, length(f.bytes) AS size, substr(f.bytes, ?, ?) AS piece FROM messages m LEFT JOIN files f ON f.key = m.key WHERE m.key = ?")
      .get(offset + 1, FILE_PIECE_BYTES, cfg.key) as {
        id: string | null;
        kind: string;
        from_me: number;
        media_type: string | null;
        file_name: string | null;
        deleted: number;
        size: number | null;
        piece: Uint8Array | null;
      } | undefined;
    if (!r) throw new Error(`no_file: message ${cfg.key} has no file kept here`);
    if (r.deleted) throw new Error("no_file: its sender deleted it");

    if (r.size !== null) {
      const piece = r.piece ? Buffer.from(r.piece) : Buffer.alloc(0);
      const next = offset + piece.byteLength;
      return {
        key: cfg.key,
        ...(r.file_name ? { name: r.file_name } : {}),
        mediaType: r.media_type ?? "application/octet-stream",
        bytes: Number(r.size),
        offset,
        base64: piece.toString("base64"),
        ...(next < Number(r.size) ? { next } : {}),
      };
    }

    const sphinx = (ctx?.services as Partial<StrutCapabilities> | undefined)?.sphinx;
    if (r.kind !== "file" || r.from_me || !r.id || !sphinx?.file) {
      throw new Error(`no_file: message ${cfg.key} has no file kept here`);
    }
    const fetched = await fetchOnDemand(`${ctx?.app?.name ?? ""}:${r.id}`, () => sphinx.file!(r.id!));
    const total = fetched.bytes.byteLength;
    const piece = fetched.bytes.subarray(offset, offset + FILE_PIECE_BYTES);
    const next = offset + piece.byteLength;
    const name = fetched.name ?? r.file_name;
    return {
      key: cfg.key,
      ...(name ? { name } : {}),
      mediaType: r.media_type ?? fetched.mediaType ?? "application/octet-stream",
      bytes: total,
      offset,
      base64: piece.toString("base64"),
      ...(next < total ? { next } : {}),
    };
  },
});
