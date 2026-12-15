import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { Who } from "./Who";
import { errorMessage } from "../helpers";
import { CloseIcon } from "../icons";
import {
  STATE_LABEL,
  appVersionRows,
  defaultOverrideVersion,
  followNote,
  holdNote,
  isHeld,
  isSeeded,
  liveRelease,
  overrideEntries,
  removeAppOverride,
  rowChange,
  setAppOverride,
  sphinxVisitorActor,
  validateOverrideActor,
  when,
  type AppVersionsData,
} from "../app-versions";
import { newestVersion } from "../app-screenshots";
import { AppScreenshots } from "./AppScreenshots";
import { ConfirmButton } from "./ConfirmButton";
import { FlyoutResizer } from "./FlyoutResizer";

// ── An app's versions (plans/app-releases.md) ──────────────────────────────
//
// What people open, and how to change it. On top, the mode: every publish
// goes live (following latest), or the app is held at a version and a
// publish waits as a draft. Then the live version, then one row per version,
// newest first, with View (this browser only: the frame shows it under a
// banner, nobody else's changes), Make live, or Restore for a version that
// was live before (its newest release, `PUT /apps/:name/active { release }`).
// Every change asks first. Release ids stay out of sight but in History.
//
// Not shown yet: what the live release's lock no longer matches (`behind`)
// and what it could not hold (`floating`). Runs do not keep to the lock until
// plans/app-releases.md work item 2, so a "workflows changed since" line
// would offer an Update that changes nothing.

type Target = { version: string } | { release: string };

export function AppVersionsFlyout(props: {
  app: { name: string; title: string };
  /** `GET /apps/:name/versions`, read by the shell (the topbar's chip counts
   *  the same drafts); null while it loads. */
  data: AppVersionsData | null;
  loadError: string;
  /** The version this browser is viewing in place of the live one. */
  viewing: string | null;
  onView: (version: string | null) => void;
  /** Make a version or a release live, or follow latest: the caller
   *  refreshes the app and its frame. Throws when the server refuses. */
  onSetLive: (target: Target) => Promise<void>;
  /** A new version was published (the Screenshots section): read the app again. */
  onPublished: () => void | Promise<void>;
  onClose: () => void;
}) {
  const { app, data, loadError } = props;
  const [busy, setBusy] = useState(false);
  /** A refusal, and — for a Restore the server refused — the version to make live instead. */
  const [failed, setFailed] = useState<{ message: string; instead?: string } | null>(null);
  const [pendingMode, setPendingMode] = useState<"follow" | "hold" | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [publicSurface, setPublicSurface] = useState<api.PublicViewRecord | null>(null);
  const [myVisitorActor, setMyVisitorActor] = useState<string | null>(null);
  const [actorInput, setActorInput] = useState("");
  const [overrideVersion, setOverrideVersion] = useState("");
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [overrideError, setOverrideError] = useState("");

  useEffect(() => {
    let on = true;
    api.getPublicView().then(
      (res) => { if (on) setPublicSurface(res.surface); },
      () => { if (on) setPublicSurface(null); },
    );
    return () => { on = false; };
  }, [app.name, data?.active, data?.live]);

  useEffect(() => {
    let on = true;
    api.getMyAccounts().then(
      (links) => { if (on) setMyVisitorActor(links ? sphinxVisitorActor(links) : null); },
      () => { if (on) setMyVisitorActor(null); },
    );
    return () => { on = false; };
  }, []);

  useEffect(() => {
    if (!data) return;
    if (!overrideVersion || !(overrideVersion in data.versions)) {
      setOverrideVersion(defaultOverrideVersion(data));
    }
  }, [data, overrideVersion]);

  const saveOverride = async (actor: string, version: string) => {
    if (!publicSurface) return;
    const problem = validateOverrideActor(actor);
    if (problem) { setOverrideError(problem); return; }
    setOverrideBusy(true);
    setOverrideError("");
    try {
      const saved = await api.putPublicView(setAppOverride(publicSurface, app.name, actor, version));
      setPublicSurface(saved.surface);
      if (actor.trim() === actorInput.trim()) setActorInput("");
    } catch (err) {
      setOverrideError(errorMessage(err));
    } finally {
      setOverrideBusy(false);
    }
  };

  const deleteOverride = async (actor: string) => {
    if (!publicSurface) return;
    setOverrideBusy(true);
    setOverrideError("");
    try {
      const saved = await api.putPublicView(removeAppOverride(publicSurface, app.name, actor));
      setPublicSurface(saved.surface);
    } catch (err) {
      setOverrideError(errorMessage(err));
    } finally {
      setOverrideBusy(false);
    }
  };

  const act = async (target: Target, instead?: string) => {
    setBusy(true);
    setFailed(null);
    setPendingMode(null);
    try {
      await props.onSetLive(target);
    } catch (err) {
      setFailed({ message: errorMessage(err), ...(instead ? { instead } : {}) });
    } finally {
      setBusy(false);
    }
  };

  const held = !!data && isHeld(data.live);
  const seeded = !!data && isSeeded(data);
  const rows = data ? appVersionRows(data) : [];
  const release = data ? liveRelease(data) : undefined;
  const shown = props.viewing ?? data?.active;
  const isPublic = !!publicSurface?.apps.some((a) => a.name === app.name);
  const overrides = overrideEntries(publicSurface, app.name);
  const pickedVersion = overrideVersion && data && overrideVersion in data.versions ? overrideVersion : (data ? defaultOverrideVersion(data) : "");

  return (
    <div class="flyout">
      <FlyoutResizer />
      <div class="flyout-header">
        <div class="flyout-title">Versions · {app.title}</div>
        <button class="btn btn-icon" onClick={props.onClose} aria-label="Close"><CloseIcon /></button>
      </div>
      <div class="flyout-body app-versions">
        {loadError && <div class="auto-error">{loadError}</div>}
        {!data && !loadError && <div class="empty">Loading…</div>}
        {data && (
          <>
            {seeded ? (
              <div class="auto-hint">Seeded by strut: every start makes its committed version live, so it cannot be held.</div>
            ) : (
              <div class="app-mode">
                <div class="app-mode-seg" role="group" aria-label="What people open">
                  <button
                    type="button"
                    class={`app-mode-btn${!held ? " is-on" : ""}${pendingMode === "follow" ? " is-pending" : ""}`}
                    aria-pressed={!held}
                    disabled={busy}
                    onClick={() => setPendingMode(held && pendingMode !== "follow" ? "follow" : null)}
                  >Every publish goes live</button>
                  <button
                    type="button"
                    class={`app-mode-btn${held ? " is-on" : ""}${pendingMode === "hold" ? " is-pending" : ""}`}
                    aria-pressed={held}
                    disabled={busy}
                    onClick={() => setPendingMode(!held && pendingMode !== "hold" ? "hold" : null)}
                  >Hold a version</button>
                </div>
                {pendingMode && (
                  <div class="app-mode-confirm">
                    <span class="confirm-note">{pendingMode === "follow" ? followNote(data) : holdNote(data.active)}</span>
                    <button class="btn btn-sm" onClick={() => setPendingMode(null)}>Cancel</button>
                    <button
                      class="btn btn-sm btn-primary"
                      onClick={() => void act(pendingMode === "follow" ? { version: "latest" } : { version: data.active })}
                    >{pendingMode === "follow" ? "Go live with every publish" : `Hold at ${data.active}`}</button>
                  </div>
                )}
              </div>
            )}

            <div class="app-live-card">
              <div class="app-live-head">
                <span class="app-live-version">{data.active}</span>
                <span class="badge badge-ok">live</span>
                {props.viewing && props.viewing !== data.active && (
                  <button class="btn btn-sm app-live-view" onClick={() => props.onView(null)}>View</button>
                )}
              </div>
              <div class="auto-meta">
                {held && release
                  ? <span title={new Date(release.createdAt).toLocaleString()}>
                      Live since {when(release.createdAt)}{release.by ? <>, by <Who actor={release.by} /></> : ""}
                    </span>
                  : <span title={data.versions[data.active] ? new Date(data.versions[data.active]!.createdAt).toLocaleString() : undefined}>
                      Published {data.versions[data.active] ? when(data.versions[data.active]!.createdAt) : ""}
                      {seeded ? "" : " · every publish goes live"}
                    </span>}
              </div>
              {data.versions[data.active]?.summary && (
                <div class="app-live-summary" title={data.versions[data.active]!.summary}>{data.versions[data.active]!.summary}</div>
              )}
            </div>

            {failed && (
              <div class="auto-error">
                {failed.message}
                {failed.instead && (
                  <div class="app-versions-instead">
                    <button class="btn btn-sm" disabled={busy} onClick={() => void act({ version: failed.instead! })}>
                      Make {failed.instead} live as it is now
                    </button>
                  </div>
                )}
              </div>
            )}

            <div class="app-version-list">
              {rows.map((row) => (
                <div key={row.version} class={`app-version-row${row.state === "live" ? " is-live" : ""}${row.version === props.viewing ? " is-viewing" : ""}`}>
                  <span class="app-version-name">{row.version}</span>
                  {row.state && row.state !== "live" && <span class={`app-version-state is-${row.state}`}>{STATE_LABEL[row.state]}</span>}
                  {row.state === "live" && <span class="badge badge-ok">live</span>}
                  {row.version === props.viewing && <span class="badge">viewing</span>}
                  {row.summary && <span class="app-version-summary" title={row.summary}>{row.summary}</span>}
                  <span class="app-version-when" title={new Date(row.createdAt).toLocaleString()}>{when(row.createdAt)}</span>
                  <span class="app-version-actions">
                    {row.version !== shown && (
                      <button class="btn btn-sm" disabled={busy} onClick={() => props.onView(row.state === "live" ? null : row.version)}>View</button>
                    )}
                    {!seeded && (() => {
                      const change = rowChange(row, data.live);
                      return change && (
                        <ConfirmButton
                          popover
                          class="btn btn-sm"
                          label={change.label}
                          note={change.note}
                          confirmLabel={change.confirmLabel}
                          tone="primary"
                          disabled={busy}
                          onConfirm={() => void act(change.target, change.restores)}
                        />
                      );
                    })()}
                  </span>
                </div>
              ))}
            </div>

            {isPublic && (
              <div class="app-overrides">
                <div class="app-overrides-head">
                  <span class="app-overrides-title">Visitor overrides</span>
                  {myVisitorActor && pickedVersion && (
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={overrideBusy}
                      title={`Assign ${pickedVersion} to ${myVisitorActor}`}
                      onClick={() => void saveOverride(myVisitorActor, pickedVersion)}
                    >Add myself</button>
                  )}
                </div>
                <div class="auto-hint">Serve a draft version to specific signed-in visitors in the Public View. Everyone else gets the live version.</div>
                {overrideError && <div class="auto-error">{overrideError}</div>}
                {overrides.length > 0 ? (
                  <ul class="app-overrides-list">
                    {overrides.map((o) => (
                      <li key={o.actor} class="app-override-row">
                        <span class="app-override-actor"><Who actor={o.actor} /></span>
                        <span class="badge">{o.version}</span>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={overrideBusy}
                          onClick={() => void deleteOverride(o.actor)}
                        >Remove</button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div class="app-overrides-empty">No visitor overrides set.</div>
                )}
                <form
                  class="app-override-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (pickedVersion) void saveOverride(actorInput, pickedVersion);
                  }}
                >
                  <input
                    type="text"
                    class="input app-override-input"
                    placeholder="secp:… visitor actor ID"
                    aria-label="Visitor actor ID"
                    value={actorInput}
                    disabled={overrideBusy}
                    onInput={(e) => {
                      setActorInput((e.target as HTMLInputElement).value);
                      if (overrideError) setOverrideError("");
                    }}
                  />
                  <select
                    class="input app-override-select"
                    aria-label="Override version"
                    value={pickedVersion}
                    disabled={overrideBusy}
                    onChange={(e) => setOverrideVersion((e.target as HTMLSelectElement).value)}
                  >
                    {rows.map((r) => (
                      <option key={r.version} value={r.version}>
                        {r.version}{r.state ? ` (${STATE_LABEL[r.state]})` : ""}
                      </option>
                    ))}
                  </select>
                  <button type="submit" class="btn btn-sm btn-primary" disabled={overrideBusy || !actorInput.trim() || !pickedVersion}>
                    Assign
                  </button>
                </form>
              </div>
            )}

            {data.releases.length > 0 && (
              <div class="app-versions-history">
                <button class="flyout-toggle" type="button" onClick={() => setHistoryOpen(!historyOpen)}>
                  <span class={`flyout-toggle-caret${historyOpen ? " open" : ""}`}>▶</span>
                  History
                </button>
                {historyOpen && (
                  <ul class="app-history-list">
                    {[...data.releases].reverse().map((r) => (
                      <li key={r.id} title={`${r.id} · ${new Date(r.createdAt).toLocaleString()}`}>
                        <span class="app-version-name">{r.version}</span> made live {when(r.createdAt)}
                        {r.by ? <> by <Who actor={r.by} /></> : ""}
                        {r.id === data.live && <span class="badge badge-ok">live now</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {!seeded && newestVersion(data.versions) && (
              <AppScreenshots name={app.name} version={newestVersion(data.versions)!} onSaved={props.onPublished} />
            )}
          </>
        )}
      </div>
    </div>
  );
}
