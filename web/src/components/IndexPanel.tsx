import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { formatBytes } from "../attachments";
import { errorMessage } from "../helpers";
import { ago } from "./ClaimsPanel";
import { ConfirmButton } from "./ConfirmButton";
import { CopyButton } from "./CopyButton";
import { WAIT_WORDS, viewWords } from "./ListingLines";
import { shortDigest } from "./PackagesPanel";

// ── The Index tab (plans/index-listing.md §3) ──────────────────────────────
//
// Only on a strut with the index role. REPORTS (plans/store-keeps-the-file.md,
// item 2): what anyone reported from a package's store page, each taken down
// — the release, the package or its publisher — or dismissed. TAKEN DOWN:
// what is hidden and refused now, each restored here. WAITING: the listing requests that
// were not listed at once — who asks for which name, from which host, what
// its catalog holds, and why it waits (a takeover in red) — each approved
// or refused with a reason the publisher reads. LISTED: the card's rows with
// their last read, each delisted here. ADD BY HAND: today's `PUT
// /index/:prefix`, for a publisher whose catalog is not on a strut server.

const short = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;
const secs = (iso?: string) => (iso ? Date.parse(iso) / 1000 : undefined);
const DAY_MS = 24 * 60 * 60 * 1000;
type Scope = "release" | "package" | "publisher";
const targetId = (t: { key: string; package?: string; digest?: string }) => `${t.key}/${t.package ?? ""}@${t.digest ?? ""}`;
/** When a takedown's files go, in words. */
const filesWords = (t: api.IndexTakedown) => {
  if (t.deletedAt) return "files deleted";
  const days = Math.ceil((Date.parse(t.until) - Date.now()) / DAY_MS);
  return days <= 0 ? "files deleted soon" : `files deleted in ${days} day${days === 1 ? "" : "s"}`;
};

export function IndexPanel(props: { onChanged?: (waiting: number) => void }) {
  const [requests, setRequests] = useState<api.IndexRequests | null>(null);
  const [info, setInfo] = useState<api.IndexOperatorInfo | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refusing, setRefusing] = useState<{ id: string; reason: string } | null>(null);
  const [reports, setReports] = useState<api.IndexReports | null>(null);
  const [taking, setTaking] = useState<{ id: string; scope: Scope; reason: string } | null>(null);
  const [draft, setDraft] = useState({ prefix: "", key: "", url: "", description: "" });

  const load = async () => {
    try {
      const [r, i, rep] = await Promise.all([api.listIndexRequests(), api.getIndexInfo(), api.listIndexReports()]);
      setRequests(r);
      setInfo(i);
      setReports(rep);
      props.onChanged?.((r?.pending.length ?? 0) + (rep?.reports.length ?? 0));
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    setError(null);
    try {
      await fn();
      setRefusing(null);
      setTaking(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
      void load();
    }
  };
  const addByHand = () =>
    act("add", async () => {
      await api.setIndexRow(draft.prefix.trim(), { key: draft.key.trim(), urls: [draft.url.trim()], ...(draft.description.trim() ? { description: draft.description.trim() } : {}) });
      setDraft({ prefix: "", key: "", url: "", description: "" });
    });

  const rows = Object.entries(info?.publishers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const crawl = (prefix: string) => info?.crawled.find((c) => c.prefix === prefix);
  /** A key's names on the card, else the key. */
  const nameOf = (key: string) => rows.filter(([, row]) => row.key === key).map(([prefix]) => prefix).join(", ") || short(key);
  const downOf = (r: api.IndexReport) => reports?.takedowns.find((t) => t.key === r.key && (!t.package || (t.package === r.package && (!t.digest || t.digest === r.digest))));
  const days = reports?.days ?? 30;
  const takeDown = (r: api.IndexReport, t: { scope: Scope; reason: string }) =>
    act(r.id, async () => {
      await api.takeDownOnIndex(r.key, {
        ...(t.scope !== "publisher" ? { package: r.package } : {}),
        ...(t.scope === "release" && r.digest ? { digest: r.digest } : {}),
        reason: t.reason.trim(),
      });
      await api.dismissIndexReport(r.id);
    });

  return (
    <>
      {error && <div class="auto-error">{error}</div>}
      {info && (
        <div class="publisher-head">
          <span class="auto-meta">Index key</span>
          <span class="package-key">
            <code class="package-digest" title="The index key: what a strut server follows">{info.key}</code>
            <CopyButton value={info.key} label="Copy the index key" />
          </span>
        </div>
      )}

      {reports && (
        <div class="flyout-section">
          <div class="flyout-section-title">Reports</div>
          {reports.reports.length === 0 && <div class="auto-hint">No reports.</div>}
          {reports.reports.map((r) => (
            <div class="auto-card" key={r.id}>
              <div class="auto-card-head">
                <span class="package-name">{r.package}</span>
                {downOf(r) && <span class="badge badge-danger">Taken down</span>}
              </div>
              <div class="auto-meta">
                {r.digest && <code class="package-digest" title={r.digest}>{shortDigest(r.digest)}</code>}
                <span title={r.key}>{nameOf(r.key)}</span>
                <span title={new Date(r.at).toLocaleString()}>reported {ago(secs(r.at))}</span>
              </div>
              <div class="auto-hint">{r.reason}</div>
              {taking?.id === r.id ? (
                <div class="listing-form">
                  <label>
                    <span class="auto-meta">Take down</span>
                    <select value={taking.scope} onChange={(e) => setTaking({ ...taking, scope: (e.target as HTMLSelectElement).value as Scope })}>
                      {r.digest && <option value="release">This release</option>}
                      <option value="package">The package</option>
                      <option value="publisher">The publisher</option>
                    </select>
                  </label>
                  <label>
                    <span class="auto-meta">Why (shown with its files)</span>
                    <input type="text" value={taking.reason} maxLength={500} onInput={(e) => setTaking({ ...taking, reason: (e.target as HTMLInputElement).value })} />
                  </label>
                  <div class="auto-hint">Hidden and its files refused at once, deleted after {days} days. Copies already installed are left alone.</div>
                  <div class="auto-card-actions">
                    <button class="btn btn-danger" disabled={!!busy || !taking.reason.trim()} onClick={() => void takeDown(r, taking)}>{busy === r.id ? "Taking down…" : "Take down"}</button>
                    <button class="btn" disabled={!!busy} onClick={() => setTaking(null)}>Cancel</button>
                  </div>
                </div>
              ) : (
                <div class="auto-card-actions">
                  <button class="btn btn-danger" disabled={!!busy} onClick={() => setTaking({ id: r.id, scope: "package", reason: "" })}>Take down</button>
                  <button class="btn" disabled={!!busy} onClick={() => void act(r.id, () => api.dismissIndexReport(r.id))}>Dismiss</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {!!reports?.takedowns.length && (
        <div class="flyout-section">
          <div class="flyout-section-title">Taken down</div>
          {reports.takedowns.map((t) => (
            <div class="auto-card" key={targetId(t)}>
              <div class="auto-card-head">
                <span class="package-name">{t.package ?? nameOf(t.key)}</span>
                <span class="badge">{t.digest ? "release" : t.package ? "package" : "publisher"}</span>
              </div>
              <div class="auto-meta">
                {t.digest && <code class="package-digest" title={t.digest}>{shortDigest(t.digest)}</code>}
                <span title={t.key}>key {short(t.key)}</span>
                <span title={new Date(t.at).toLocaleString()}>{ago(secs(t.at))}{t.by ? ` by ${t.by}` : ""}</span>
                <span title={new Date(t.deletedAt ?? t.until).toLocaleString()}>{filesWords(t)}</span>
              </div>
              <div class="auto-hint">{t.reason}</div>
              <div class="auto-card-actions">
                <ConfirmButton
                  label="Restore"
                  note={t.deletedAt ? "Show it again. Its files come back with the publisher's next send." : t.reason === "delisted" && !t.package ? "Lift the takedown. The name comes back when the publisher asks for it again." : "Show it again and hand out its files."}
                  confirmLabel="Restore"
                  disabled={!!busy}
                  onConfirm={() => void act(targetId(t), () => api.restoreOnIndex(t.key, { ...(t.package ? { package: t.package } : {}), ...(t.digest ? { digest: t.digest } : {}) }))}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      <div class="flyout-section">
        <div class="flyout-section-title">Waiting</div>
        <div class="auto-hint">
          {requests?.autoHosts.length
            ? <>Listed with no person: a new name from <code>{requests.autoHosts.join(", ")}</code>, one per key and host. Everything else waits here.</>
            : <>Every listing request waits here (no host is listed automatically: <code>STRUT_INDEX_AUTO_HOSTS</code>).</>}
        </div>
        {requests === null && info === undefined && !error && <div class="auto-hint">Loading…</div>}
        {requests?.pending.length === 0 && <div class="auto-hint">Nothing waits.</div>}
        {requests?.pending.map((p) => (
          <div class={`auto-card${p.reason === "takeover" ? " is-takeover" : ""}`} key={p.id}>
            <div class="auto-card-head">
              <span class="package-name">{p.prefix}</span>
              <span class={`badge${p.reason === "takeover" ? " badge-danger" : p.reason === "move" || p.reason === "live row" ? " badge-warning" : ""}`} title={WAIT_WORDS[p.reason]}>{p.reason}</span>
            </div>
            <div class="auto-meta">
              <span title={p.key}>key {short(p.key)}</span>
              {p.keep ? <span class="badge">Kept here</span> : <span class="package-url">{p.base}</span>}
              <span title={new Date(p.receivedAt).toLocaleString()}>asked {ago(secs(p.receivedAt))}</span>
            </div>
            {p.description && <div class="auto-hint">{p.description}</div>}
            {p.catalog && <div class="auto-meta">{p.catalog.packages.length ? `Its catalog holds ${p.catalog.packages.join(", ")}` : p.view ? `No package yet: its public view shows ${viewWords(p.view)}` : "Its catalog holds no package"}</div>}
            {p.reason === "takeover" && p.heldBy && <div class="auto-error">The name is held by {short(p.heldBy)}. Approving gives it to the new key: new installs follow it, copies already installed keep the old one.</div>}
            {p.reason === "move" && p.from && <div class="auto-hint">Listed at {p.from} now; approving moves it to {p.keep ? "this store" : p.host}.</div>}
            {p.reason === "live row" && (
              <div class="auto-hint">
                You list {p.prefix} as a live row{p.from ? ` at ${p.from}` : ""}, with no key. Approving lists this key under the name
                {p.live === true ? `, and moves the live row to ${p.host}.` : p.live === false ? ", and drops the live row." : "; the live row stays."}
              </div>
            )}
            {refusing?.id === p.id ? (
              <div class="listing-form">
                <label>
                  <span class="auto-meta">Why (the publisher reads this)</span>
                  <input type="text" value={refusing.reason} maxLength={500} onInput={(e) => setRefusing({ id: p.id, reason: (e.target as HTMLInputElement).value })} />
                </label>
                <div class="auto-card-actions">
                  <button class="btn btn-danger" disabled={!!busy || !refusing.reason.trim()} onClick={() => void act(p.id, () => api.refuseIndexRequest(p.id, refusing.reason.trim()))}>Refuse</button>
                  <button class="btn" disabled={!!busy} onClick={() => setRefusing(null)}>Cancel</button>
                </div>
              </div>
            ) : (
              <div class="auto-card-actions">
                <button class="btn btn-primary" disabled={!!busy} onClick={() => void act(p.id, () => api.approveIndexRequest(p.id))}>{busy === p.id ? "Approving…" : "Approve"}</button>
                <button class="btn" disabled={!!busy} onClick={() => setRefusing({ id: p.id, reason: "" })}>Refuse</button>
              </div>
            )}
          </div>
        ))}
        {!!requests?.refused.length && (
          <div class="auto-hint">
            Refused in the last 30 days: {requests.refused.map((r) => `${r.prefix} (${r.reason})`).join("; ")}
          </div>
        )}
      </div>

      <div class="flyout-section">
        <div class="flyout-section-title">Listed</div>
        {info === null && <div class="auto-hint">No publisher yet. The first row, added by hand below, mints this index's key.</div>}
        {rows.map(([prefix, row]) => {
          const st = crawl(prefix);
          const used = info?.kept?.used[row.key];
          return (
            <div class="auto-card" key={prefix}>
              <div class="auto-card-head">
                <span class="package-name">{prefix}</span>
                {st?.packages !== undefined && <span class="badge">{st.packages} package{st.packages === 1 ? "" : "s"}</span>}
                {used !== undefined && <span class="badge" title="The publisher's files kept on this store, and its space">Kept here · {formatBytes(used)} of {formatBytes(info!.kept!.limit)}</span>}
              </div>
              <div class="auto-meta">
                <span title={row.key}>key {short(row.key)}</span>
                <span class="package-url">{row.urls[0]?.replace(/\?public=1$/, "")}</span>
                {st?.checkedAt && <span title={new Date(st.checkedAt).toLocaleString()}>read {ago(secs(st.checkedAt))}</span>}
              </div>
              {row.description && <div class="auto-hint">{row.description}</div>}
              {st?.error && <div class="auto-error">{st.error}</div>}
              <div class="auto-card-actions">
                <ConfirmButton
                  label="Delist"
                  note={used !== undefined
                    ? `Take ${prefix} off this index and take its publisher down: its files are refused at once and deleted after ${days} days. Copies already installed keep working.`
                    : `Take ${prefix} off this index: new installs stop finding it by name; copies already installed keep working.`}
                  confirmLabel="Delist"
                  tone="danger"
                  disabled={!!busy}
                  onConfirm={() => void act(prefix, () => api.removeIndexRow(prefix))}
                />
              </div>
            </div>
          );
        })}
      </div>

      <div class="flyout-section">
        <div class="flyout-section-title">Add by hand</div>
        <div class="listing-form">
          <label>
            <span class="auto-meta">Name</span>
            <input type="text" value={draft.prefix} placeholder="acme" onInput={(e) => setDraft({ ...draft, prefix: (e.target as HTMLInputElement).value })} />
          </label>
          <label>
            <span class="auto-meta">The publisher's public key</span>
            <input type="text" value={draft.key} placeholder="z-base-32, 52 characters" onInput={(e) => setDraft({ ...draft, key: (e.target as HTMLInputElement).value })} />
          </label>
          <label>
            <span class="auto-meta">Where its public catalog is served</span>
            <input type="text" value={draft.url} placeholder="https://<server>/packages/catalog?public=1" onInput={(e) => setDraft({ ...draft, url: (e.target as HTMLInputElement).value })} />
          </label>
          <label>
            <span class="auto-meta">Description</span>
            <input type="text" value={draft.description} onInput={(e) => setDraft({ ...draft, description: (e.target as HTMLInputElement).value })} />
          </label>
          <div class="auto-card-actions">
            <button class="btn btn-primary" disabled={!!busy || !draft.prefix.trim() || !draft.key.trim() || !draft.url.trim()} onClick={() => void addByHand()}>{busy === "add" ? "Listing…" : "List"}</button>
          </div>
        </div>
      </div>
    </>
  );
}
