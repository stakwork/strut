import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { satsWithFiat, type FiatRate } from "@strut/kit/folds";
import { copyText, urlQrSvg } from "../link-safety";
import {
  detectUpgradePlatform,
  peelUpgradeErrorText,
  type ActiveUpgradeInvite,
  type PeelUpgradeStatus,
} from "../peel-upgrade";
import { cancelPeelUpgrade, createPeelUpgrade, fetchPeelUpgradeStatus } from "../visitor-signin";
import { useHostFormats, useHostWords } from "../use-host-words";

// ── Self-serve Move-to-Peel confirmation & handoff sheet (AppHost.tsx) ────
//
// Over a public app's frame, never in it. Styled exclusively with strut's
// shared `/brand`-mapped CSS variables. Confirmation signs
// `strut-peel-upgrade:<challenge>:<app>:<msat>` with the browser's P-256 key;
// handoff opens `/public/join#…` (Android / iOS) or shows a QR code (Desktop),
// with "Cancel & return sats" via `DELETE /visitors/upgrade-to-peel`.

const POLL_MS = 2500;

export function PeelUpgradeSheet(props: {
  appName: string;
  status: PeelUpgradeStatus;
  rate?: FiatRate;
  from?: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const words = useHostWords();
  const fmt = useHostFormats();
  const { appName, status, rate, from, onClose, onChanged } = props;
  const [invite, setInvite] = useState<ActiveUpgradeInvite | null>(() => status.active ?? null);
  const [busy, setBusy] = useState<"create" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const platform = useMemo(() => detectUpgradePlatform(), []);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const handoffUrl = invite?.status === "ready" ? (invite.link ?? invite.shortLink) : undefined;

  // Poll while the daemon is still finalizing the invite link (`status: "sending"`).
  useEffect(() => {
    if (!invite || handoffUrl) return;
    let alive = true;
    const poll = async () => {
      if (!alive) return;
      const latest = await fetchPeelUpgradeStatus(from).catch(() => null);
      if (!alive || !latest) return;
      if (latest.active) {
        setInvite(latest.active);
      } else {
        onChanged();
        onClose();
      }
    };
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [invite, handoffUrl, from, onChanged, onClose]);

  const showQr = Boolean(handoffUrl && (platform === "desktop" || qrOpen));
  const qrMarkup = useMemo(() => (showQr && handoffUrl ? urlQrSvg(handoffUrl) : ""), [showQr, handoffUrl]);

  const onConfirm = async () => {
    setBusy("create");
    setError(null);
    try {
      const created = await createPeelUpgrade(appName, status.transferMsat, from);
      setInvite(created);
      onChanged();
    } catch (err) {
      setError(peelUpgradeErrorText(err, words));
    } finally {
      setBusy(null);
    }
  };

  const onCancelInvite = async () => {
    if (!invite) return;
    setBusy("cancel");
    setError(null);
    try {
      await cancelPeelUpgrade(invite.code, from);
      onChanged();
      onClose();
    } catch (err) {
      setError(peelUpgradeErrorText(err, words));
    } finally {
      setBusy(null);
    }
  };

  const onCopy = async () => {
    if (!handoffUrl) return;
    if (await copyText(handoffUrl)) {
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1800);
    }
  };

  const transferDisplay = satsWithFiat(status.transferMsat, rate, fmt);
  const feeDisplay = fmt.sats(status.feeMsat);
  const remainingDisplay = status.remainingMsat > 0 ? fmt.sats(status.remainingMsat) : null;
  const platformHint =
    platform === "android"
      ? words.peelSheetAndroidHint
      : platform === "ios"
        ? words.peelSheetIosHint
        : words.peelSheetDesktopHint;

  return (
    <div
      class="pay-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="peel-upgrade-title"
      data-testid="peel-upgrade-sheet"
      data-step={invite ? "handoff" : "confirm"}
    >
      <div class="pay-sheet peel-upgrade-sheet">
        <div class="pay-sheet-head">
          <div class="pay-sheet-title" id="peel-upgrade-title">
            {invite ? words.peelSheetHandoffTitle : words.peelSheetTitle}
          </div>
        </div>

        {!invite ? (
          <>
            <div class="peel-upgrade-summary" data-testid="peel-upgrade-summary">
              <div class="peel-upgrade-row is-primary">
                <span>{words.peelSheetTransferLabel}</span>
                <span class="peel-upgrade-num">{transferDisplay}</span>
              </div>
              <div class="peel-upgrade-row">
                <span>{words.peelSheetFeeLabel}</span>
                <span class="peel-upgrade-num">{feeDisplay}</span>
              </div>
              {remainingDisplay && (
                <div class="peel-upgrade-row">
                  <span>{words.peelSheetRemainingLabel}</span>
                  <span class="peel-upgrade-num">{remainingDisplay}</span>
                </div>
              )}
            </div>

            <p class="pay-sheet-what">{words.peelSheetCarryoverNote}</p>

            {error && (
              <div class="pay-sheet-status is-expired" role="alert" data-testid="peel-upgrade-error">
                {error}
              </div>
            )}

            <div class="pay-sheet-actions" key="confirm-actions">
              <button type="button" class="btn" key="confirm-cancel" disabled={busy !== null} onClick={onClose}>
                {words.cancel}
              </button>
              <button
                type="button"
                class="btn btn-primary"
                key="confirm-submit"
                disabled={busy !== null}
                data-testid="peel-upgrade-confirm"
                onClick={() => void onConfirm()}
              >
                {busy === "create" ? words.peelSheetCreating : words.peelUpgradeAction}
              </button>
            </div>
          </>
        ) : (
          <>
            {!handoffUrl ? (
              <div class="pay-sheet-status" data-testid="peel-upgrade-preparing">
                <span class="pay-sheet-spinner" aria-hidden="true" />
                <span>{words.peelSheetPreparing}</span>
              </div>
            ) : (
              <>
                <p class="pay-sheet-what" data-testid="peel-upgrade-ready">
                  {words.peelSheetHandoffReady(fmt.sats(invite.msat))}
                </p>

                {platform !== "desktop" && (
                  <a
                    class="btn btn-primary peel-upgrade-open"
                    href={handoffUrl}
                    data-testid="peel-upgrade-open"
                  >
                    {words.openInPeel}
                  </a>
                )}

                {showQr && qrMarkup && (
                  <div class="account-qr-wrap peel-upgrade-qr-wrap" data-testid="peel-upgrade-qr">
                    <div
                      class="account-qr-card"
                      role="img"
                      aria-label={words.peelSheetQrLabel}
                      dangerouslySetInnerHTML={{ __html: qrMarkup }}
                    />
                  </div>
                )}

                <p class="pay-sheet-note peel-upgrade-hint">{platformHint}</p>

                <p class="peel-upgrade-warning" role="note" data-testid="peel-upgrade-warning">
                  {words.peelSheetPrivateWarning}
                </p>

                <div class="peel-upgrade-handoff-actions">
                  <button
                    type="button"
                    class={`account-soft-btn${copied ? " is-ok" : ""}`}
                    data-testid="peel-upgrade-copy"
                    onClick={() => void onCopy()}
                  >
                    {copied ? words.copied : words.peelSheetCopyInvite}
                  </button>
                  {platform === "desktop" ? (
                    <a
                      class="account-soft-btn peel-upgrade-link-btn"
                      href={handoffUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="peel-upgrade-open"
                    >
                      {words.peelSheetOpenJoinPage}
                    </a>
                  ) : (
                    <button
                      type="button"
                      class="account-soft-btn"
                      aria-expanded={qrOpen}
                      data-testid="peel-upgrade-toggle-qr"
                      onClick={() => setQrOpen((v) => !v)}
                    >
                      {qrOpen ? words.hideQr : words.showQr}
                    </button>
                  )}
                </div>
              </>
            )}

            {error && (
              <div class="pay-sheet-status is-expired" role="alert" data-testid="peel-upgrade-error">
                {error}
              </div>
            )}

            <div class="pay-sheet-actions peel-upgrade-footer" key="handoff-actions">
              <button
                type="button"
                class="btn peel-upgrade-cancel-btn"
                key="handoff-cancel-return"
                disabled={busy !== null}
                data-testid="peel-upgrade-cancel-return"
                onClick={() => void onCancelInvite()}
              >
                {busy === "cancel" ? words.peelSheetCancelling : words.peelSheetCancelReturn}
              </button>
              <button type="button" class="btn" key="handoff-close" disabled={busy !== null} onClick={onClose}>
                {words.close}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
