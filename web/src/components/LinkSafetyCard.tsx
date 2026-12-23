import type { WebAccountMode } from "../link-safety";
import { useHostWords } from "../use-host-words";

// ── First-visit link-safety card (AppHost.tsx) ─────────────────────────────
//
// Centered over a softly dimmed/blurred backdrop (`z-index: 5`, above
// AccountWidget at 4, below CameraSheet at 6), shown once per web (`p256:`)
// visitor — never inside Peel. Styled exclusively with strut's shared
// `/brand`-mapped CSS variables. No Copy link / Show QR buttons here: those
// live quietly inside the Account panel.

export function LinkSafetyCard(props: {
  mode: WebAccountMode;
  onDismiss: () => void;
}) {
  const words = useHostWords();
  const isInvite = props.mode === "invite";
  const title = isInvite ? words.linkSafetyInviteTitle : words.linkSafetyBrowserTitle;
  const p1Title = isInvite ? words.linkSafetyInviteKeepTitle : words.linkSafetyBrowserKeepTitle;
  const p1Body = isInvite ? words.linkSafetyInviteKeepBody : words.linkSafetyBrowserKeepBody;
  const p2Title = isInvite ? words.linkSafetyInvitePrivateTitle : words.linkSafetyBrowserWarnTitle;
  const p2Body = isInvite ? words.linkSafetyInvitePrivateBody : words.linkSafetyBrowserWarnBody;

  return (
    <div
      class="link-safety-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="link-safety-title"
      data-testid="link-safety-card"
      data-mode={props.mode}
    >
      <div class="link-safety-card">
        <div class="link-safety-head">
          <div class="link-safety-emblem" aria-hidden="true">
            {isInvite ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="7.5" cy="15.5" r="4.5" />
                <path d="m21 2-9.6 9.6" />
                <path d="m15.5 7.5 3 3L22 7l-3-3" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="5" y="2" width="14" height="20" rx="2" />
                <path d="M12 18h.01" />
              </svg>
            )}
          </div>
          <h2 class="link-safety-title" id="link-safety-title">{title}</h2>
        </div>

        <ul class="link-safety-points">
          <li class="link-safety-point">
            <span class="link-safety-ico is-keep" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
              </svg>
            </span>
            <div class="link-safety-point-text">
              <strong>{p1Title}</strong>
              <span>{p1Body}</span>
            </div>
          </li>
          <li class="link-safety-point">
            <span class="link-safety-ico is-private" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="11" width="18" height="11" rx="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
            </span>
            <div class="link-safety-point-text">
              <strong>{p2Title}</strong>
              <span>{p2Body}</span>
            </div>
          </li>
        </ul>

        <button
          type="button"
          class="btn btn-primary link-safety-cta"
          data-testid="link-safety-dismiss"
          onClick={props.onDismiss}
        >
          {words.linkSafetyGotIt}
        </button>
      </div>
    </div>
  );
}
