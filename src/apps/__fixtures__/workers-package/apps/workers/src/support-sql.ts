/**
 * Support's reads and writes as a Workers app's page makes them: SQL on
 * the app's own tables (`db/001-support.sql`, in
 * src/apps/__fixtures__/workers-package/). Copied from strut/workers' page
 * (src/apps/workers/src/lib/support.ts) when it left strut in 2026-12, so
 * the tests of the `support/*` steps read what a page reads — and this page
 * holds them, which is what lets it send them (src/apps/page-sql.ts).
 * `:actor` is strut's: the admin viewing the page.
 */

/** A worker's messages no admin marked seen. */
const UNREAD = "m.from_me = 0 AND m.kind != 'contact' AND m.deleted = 0 AND m.key > c.seen_key";

/** The tab's count, and whether Support has anyone yet. */
export const COUNTS_SQL = `SELECT (SELECT count(*) FROM conversations) AS conversations,
  (SELECT count(*) FROM messages m JOIN conversations c ON c.pubkey = m.pubkey WHERE ${UNREAD}) AS unread`;

/** A conversation's columns, its last message's beside them. */
const CONVERSATION = `c.pubkey, c.actor, c.seen_at, c.status, c.welcomed_at,
  CASE WHEN c.assignee IS NULL THEN NULL WHEN c.assignee = :actor THEN 'me' ELSE 'other' END AS assigned,
  (SELECT count(*) FROM messages m WHERE m.pubkey = c.pubkey AND ${UNREAD}) AS unread,
  l.key AS last_key, l.from_me AS last_from_me, l.kind AS last_kind, l.text AS last_text, l.deleted AS last_deleted,
  l.media_type AS last_media_type, l.file_name AS last_file_name, l.sats AS last_sats, l.at AS last_at
FROM conversations c LEFT JOIN messages l ON l.key = (SELECT max(key) FROM messages WHERE pubkey = c.pubkey)`;

/** The list: by status and who took it (`:filter`), unread first, then the newest. */
export const LIST_SQL = `SELECT ${CONVERSATION}
WHERE :filter = 'all' OR (:filter = 'done' AND c.status = 'done')
  OR (:filter != 'done' AND c.status = 'open' AND (:filter = 'open' OR (:filter = 'mine' AND c.assignee = :actor) OR (:filter = 'unassigned' AND c.assignee IS NULL)))
ORDER BY unread > 0 DESC, last_key DESC NULLS LAST LIMIT 500`;

/** One worker's conversation. */
export const CONVERSATION_SQL = `SELECT ${CONVERSATION} WHERE c.actor = :worker`;

/** The thread's newest `:limit` (one more says there are earlier). */
export const THREAD_SQL = `SELECT key, id, from_me, kind, text, reply_to, sats, deleted, by, status, error, media_type, file_name, file_size, file_state, at
FROM messages WHERE pubkey = :pubkey ORDER BY key DESC LIMIT :limit`;

export const STATUS_SQL = "UPDATE conversations SET status = :status WHERE pubkey = :pubkey";
export const TAKE_SQL = "UPDATE conversations SET assignee = :actor WHERE pubkey = :pubkey";
/** The schema's trigger keeps when it was turned on (ruling 8). */
export const SETTINGS_SQL = "SELECT welcome, welcome_since, welcome_saved_at, payout_lines, photo, photo_type, photo_url FROM settings WHERE id = 1";
export const WELCOME_SQL = "UPDATE settings SET welcome = :welcome WHERE id = 1";
export const PAYOUT_LINES_SQL = "UPDATE settings SET payout_lines = :on WHERE id = 1";
