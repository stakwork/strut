import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { workerOf, type CreditView, type PlacementController, type WorkerView } from "../account-widget";
import { hostWallet, type AccountApi } from "../app-host";
import { copyText, inviteCodeOf, inviteUrlOf, urlQrSvg, webAccountMode } from "../link-safety";
import { peelUpgradePanelView, type PeelUpgradeStatus } from "../peel-upgrade";
import { fetchPeelUpgradeStatus, signOutVisitor, visitorInfo } from "../visitor-signin";
import { fiatOfMsat, fiatText, type FiatRate } from "@strut/kit/folds";
import { useHostFormats, useHostWords } from "../use-host-words";

// ── The visitor's account widget ───────────────────────────────────────────
//
// Strut's own, drawn over a visitor's app (components/AppHost.tsx) and never
// inside its frame. A pill that opens a panel: who is signed in (the sheet's
// sign-in flow, the one `useVisitor` draws), the credit held at this seller,
// and — for a signed-in worker on a page that names its package (app.yaml's
// `worker:`) and grants its `me` — what is held
// and what can be withdrawn. Where it sits and whether it is collapsed is the
// controller's (../account-widget): the app may move or collapse it, but a
// collapsed widget is a dot that stays on screen and opens on a click.
// The worker section is the host's own `step_run` of that package's `me` and
// `withdraw` as the app's viewer; refused (not granted, not a worker), or on
// a page that names no package, it is not drawn. In the page's language
// (../words).

export function AccountWidget(props: {
  appName: string;
  placement: PlacementController;
  api: AccountApi;
  from?: string;
  /** Bumped when the page signed the visitor in or out: read again. */
  tick: number;
  /** The widget signed the visitor in or out: the page starts again as the new viewer. */
  onSession: () => void;
  /** Open the host-level Move-to-Peel confirmation/handoff sheet. */
  onMoveToPeel?: (status: PeelUpgradeStatus, rate?: FiatRate) => void;
}) {
  const words = useHostWords();
  const fmt = useHostFormats();
  const { appName, placement, api, from } = props;
  /** The page's worker steps: its package's (`worker:`); none on a page that names no package. */
  const steps = api.steps;
  const [state, setState] = useState(placement.state());
  useEffect(() => placement.subscribe(() => setState(placement.state())), [placement]);
  const [open, setOpen] = useState(false);
  const [actor, setActor] = useState<string | undefined>(undefined);
  const [canSignIn, setCanSignIn] = useState(false);
  const [credit, setCredit] = useState<CreditView | null>(null);
  const [worker, setWorker] = useState<WorkerView | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [walletName, setWalletName] = useState<string | undefined>(undefined);
  const [upgradeStatus, setUpgradeStatus] = useState<PeelUpgradeStatus | null>(null);
  const [qrOpen, setQrOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  useEffect(() => {
    if (!open) {
      setQrOpen(false);
      setCopied(false);
    }
  }, [open, actor]);

  useEffect(() => {
    let on = true;
    hostWallet(window).then(
      (w) => on && setWalletName(w?.cap.wallet?.trim() || undefined),
      () => on && setWalletName(undefined),
    );
    return () => {
      on = false;
    };
  }, []);

  const readWorker = async () => {
    try {
      setWorker(api.run && steps ? workerOf(await api.run(steps.me, {}), words, fmt, walletName) : null);
    } catch {
      setWorker(null);
    }
  };
  // Who is signed in: read at start and when the page signs in or out.
  useEffect(() => {
    let on = true;
    visitorInfo(from).then(
      (i) => on && (setActor(i.actor), setCanSignIn(!!api.signIn)),
      () => on && setActor(undefined),
    );
    return () => {
      on = false;
    };
  }, [from, props.tick]);
  // Credit, earnings, and Move-to-Peel eligibility: read when the panel opens (and who changed).
  useEffect(() => {
    if (!open) return;
    let on = true;
    api.credit().then((c) => on && setCredit(c), () => on && setCredit(null));
    if (actor) {
      void readWorker();
      if (actor.startsWith("p256:") && walletName?.trim() !== "Peel") {
        fetchPeelUpgradeStatus(from).then(
          (s) => on && setUpgradeStatus(s),
          () => on && setUpgradeStatus(null),
        );
      } else {
        setUpgradeStatus(null);
      }
    } else {
      setWorker(null);
      setUpgradeStatus(null);
    }
    return () => {
      on = false;
    };
  }, [open, actor, props.tick, walletName, from]);
  // A collapse by the app closes the panel.
  useEffect(() => {
    if (state.collapsed) setOpen(false);
  }, [state.collapsed]);

  const signIn = async () => {
    setBusy(true);
    setNote(null);
    try {
      if (await api.signIn!()) props.onSession();
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const signOut = async () => {
    await signOutVisitor(from);
    props.onSession();
  };
  const withdraw = async () => {
    if (!worker || !api.run || !steps) return;
    setBusy(true);
    setNote(null);
    try {
      // A sign-in with no Sphinx address: strut's sheet asks where it goes
      // (plans/browser-workers.md). Closed, nothing was withdrawn.
      if (worker.lightning && api.withdraw) {
        const r = await api.withdraw(worker.maxMsat);
        if (r) setNote(r.state === "pending" ? words.withdrawPendingLightning : words.withdrawnLightning);
        return;
      }
      const r = (await api.run(steps.withdraw, { msat: worker.maxMsat })) as { state?: string; error?: string };
      setNote(r.state === "failed" ? r.error ?? words.withdrawFailed : r.state === "pending" ? words.withdrawPending(walletName) : words.withdrawn(walletName));
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      await readWorker();
    }
  };

  const inviteCode = from ? undefined : inviteCodeOf(appName);
  const inviteUrl = from ? undefined : inviteUrlOf(appName);
  const webMode = webAccountMode({ visitor: true, actor, walletName, inviteCode });
  const peelView = peelUpgradePanelView(upgradeStatus, { actor, walletName });
  const qrMarkup = useMemo(() => (qrOpen && inviteUrl ? urlQrSvg(inviteUrl) : ""), [qrOpen, inviteUrl]);
  const workerFiat = useMemo(() => {
    if (!worker) return null;
    const v = fiatOfMsat(worker.withdrawableMsat, worker.rate);
    return v !== undefined ? fiatText(v, undefined, fmt.locale) : null;
  }, [worker, fmt.locale]);

  const onCopyLink = async () => {
    if (!inviteUrl) return;
    if (await copyText(inviteUrl)) {
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div class={`account-widget at-${state.corner}${state.collapsed ? " is-collapsed" : ""}`} data-testid="account-widget">
      {state.collapsed ? (
        <button
          type="button"
          class="account-dot"
          aria-label={words.openAccount}
          title={words.account}
          onClick={() => {
            placement.user(false);
            setOpen(true);
          }}
        />
      ) : (
        <>
          {/* Signed in: a person, never the key — the key is no name. */}
          <button
            type="button"
            class={`account-pill${actor ? " is-icon" : ""}`}
            aria-expanded={open}
            aria-label={actor ? words.accountSignedIn : undefined}
            title={actor ? words.account : undefined}
            onClick={() => setOpen(!open)}
          >
            {actor ? (
              <>
                <svg class="account-person" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="8.5" r="4" />
                  <path d="M4.5 20.5c0-4.1 3.4-7 7.5-7s7.5 2.9 7.5 7" />
                </svg>
                <span class="account-pill-dot is-on is-badge" aria-hidden="true" />
              </>
            ) : (
              <>
                <span class="account-pill-dot" aria-hidden="true" />
                {canSignIn ? words.signIn : words.account}
              </>
            )}
          </button>
          {open && (
            <div class="account-panel" role="dialog" aria-label={words.account}>
              <div class="account-row account-head">
                {actor ? (
                  <>
                    <span class="account-status" title={actor}>
                      <span class="account-status-dot" aria-hidden="true" />
                      {words.signedIn}
                    </span>
                    <button type="button" class="account-ghost-btn" onClick={() => void signOut()}>{words.signOut}</button>
                  </>
                ) : (
                  <>
                    <span>{words.notSignedIn}</span>
                    {canSignIn && <button type="button" class="btn btn-primary" disabled={busy} onClick={() => void signIn()}>{words.signIn}</button>}
                  </>
                )}
              </div>
              {/* A worker's page is about what they earn: their credit only when they hold some. */}
              {(credit || !worker) && (
                <div class="account-row">
                  <span>{words.credit}</span>
                  <span class="account-num">{credit ? `$${credit.usd.toFixed(2)}${credit.sats ? ` · ${fmt.sats(credit.sats * 1000)}` : ""}` : words.noCredit}</span>
                </div>
              )}
              {worker && (
                <div class="account-balance-card" data-testid="account-balance">
                  <div class="account-balance-line">
                    <span class="account-balance-sats">{fmt.sats(worker.withdrawableMsat)}</span>
                    {workerFiat && <span class="account-balance-fiat">{workerFiat}</span>}
                  </div>
                  {worker.canWithdraw ? (
                    <button type="button" class="btn btn-primary account-withdraw-btn" disabled={busy} onClick={() => void withdraw()}>
                      {words.withdrawTitle}
                    </button>
                  ) : (
                    worker.blocked && <div class="account-note" data-testid="withdraw-blocked">{worker.blocked}</div>
                  )}
                </div>
              )}
              {note && <div class="account-note">{note}</div>}
              {peelView.kind !== "hidden" && upgradeStatus && props.onMoveToPeel && (
                <div class="account-peel" data-testid="account-peel" data-state={peelView.kind}>
                  <div class="account-recovery-head">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M5 12h14" />
                      <path d="m12 5 7 7-7 7" />
                    </svg>
                    <span>{words.peelUpgradeTitle}</span>
                  </div>
                  {peelView.kind === "active" ? (
                    <>
                      <p class="account-recovery-text">{words.peelUpgradeActiveBody(fmt.sats(peelView.active.msat))}</p>
                      <button
                        type="button"
                        class="btn btn-primary account-peel-btn"
                        data-testid="account-peel-continue"
                        onClick={() => {
                          setOpen(false);
                          props.onMoveToPeel!(upgradeStatus, worker?.rate);
                        }}
                      >
                        {words.peelUpgradeContinue}
                      </button>
                    </>
                  ) : peelView.kind === "eligible" ? (
                    <>
                      <p class="account-recovery-text">{words.peelUpgradeReadyBody}</p>
                      <button
                        type="button"
                        class="btn btn-primary account-peel-btn"
                        data-testid="account-peel-start"
                        onClick={() => {
                          setOpen(false);
                          props.onMoveToPeel!(upgradeStatus, worker?.rate);
                        }}
                      >
                        {words.peelUpgradeAction}
                      </button>
                    </>
                  ) : peelView.kind === "payout_out" ? (
                    <p class="account-recovery-text" data-testid="account-peel-payout-out">{words.peelUpgradePayoutOut}</p>
                  ) : (
                    <>
                      <div class="account-peel-progress" data-testid="account-peel-progress">
                        <div class="account-peel-progress-bar" role="progressbar" aria-valuenow={peelView.percent} aria-valuemin={0} aria-valuemax={100}>
                          <div class="account-peel-progress-fill" style={{ width: `${peelView.percent}%` }} />
                        </div>
                        <div class="account-peel-progress-label">
                          {words.peelUpgradeProgress(fmt.sats(peelView.currentMsat), fmt.sats(peelView.neededMsat))}
                        </div>
                      </div>
                      <p class="account-recovery-text">{words.peelUpgradeProgressNote(fmt.sats(peelView.remainingMsat))}</p>
                    </>
                  )}
                </div>
              )}
              {webMode && (
                <div class="account-recovery" data-testid="account-recovery" data-mode={webMode}>
                  <div class="account-recovery-head">
                    {webMode === "invite" ? (
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <circle cx="7.5" cy="15.5" r="4.5" />
                        <path d="m21 2-9.6 9.6" />
                        <path d="m15.5 7.5 3 3L22 7l-3-3" />
                      </svg>
                    ) : (
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <circle cx="12" cy="12" r="10" />
                        <path d="M12 16v-4" />
                        <path d="M12 8h.01" />
                      </svg>
                    )}
                    <span>{webMode === "invite" ? words.accountLinkTitle : words.browserOnlyTitle}</span>
                  </div>
                  <p class="account-recovery-text">{webMode === "invite" ? words.accountLinkBody : words.browserOnlyBody}</p>
                  {webMode === "invite" && inviteUrl && (
                    <>
                      <div class="account-recovery-actions">
                        <button
                          type="button"
                          class={`account-soft-btn${copied ? " is-ok" : ""}`}
                          data-testid="account-copy-link"
                          onClick={() => void onCopyLink()}
                        >
                          {copied ? (
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                          ) : (
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              <rect x="9" y="9" width="13" height="13" rx="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          )}
                          <span>{copied ? words.copied : words.copyLink}</span>
                        </button>
                        <button
                          type="button"
                          class="account-soft-btn"
                          data-testid="account-show-qr"
                          aria-expanded={qrOpen}
                          onClick={() => setQrOpen((v) => !v)}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <rect x="3" y="3" width="7" height="7" />
                            <rect x="14" y="3" width="7" height="7" />
                            <rect x="3" y="14" width="7" height="7" />
                            <path d="M14 14h3v3h-3zM20 14v3h-1M14 20h6" />
                          </svg>
                          <span>{qrOpen ? words.hideQr : words.showQr}</span>
                        </button>
                      </div>
                      {qrOpen && qrMarkup && (
                        <div class="account-qr-wrap" data-testid="account-link-qr">
                          <div class="account-qr-card" role="img" aria-label={words.accountLinkQrLabel} dangerouslySetInnerHTML={{ __html: qrMarkup }} />
                          <div class="account-qr-cap">{words.accountLinkQrCaption}</div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
              <button type="button" class="account-collapse" onClick={() => placement.user(true)}>{words.collapse}</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
