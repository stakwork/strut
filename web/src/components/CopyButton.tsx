import { useState } from "preact/hooks";
import { CopyIcon, CheckIcon, ShareIcon } from "../icons";

/** Write text to the clipboard, falling back to a selected textarea when the
 *  Clipboard API is unavailable (e.g. a non-HTTPS or framed context). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      area.remove();
    }
  }
}

/** Icon button that copies a standalone share URL and briefly shows a check. */
export function ShareLinkButton(props: { url: string; label: string; size?: number }) {
  const [copied, setCopied] = useState(false);

  const onShare = async (e: Event) => {
    e.stopPropagation();
    if (!(await copyText(props.url))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      class="copy-btn"
      data-testid="artifact-share"
      onClick={onShare}
      aria-label={copied ? "Link copied" : props.label}
      title={copied ? "Link copied" : "Copy link"}
    >
      {copied ? <CheckIcon {...(props.size ? { size: props.size } : {})} /> : <ShareIcon {...(props.size ? { size: props.size } : {})} />}
    </button>
  );
}

// ── Copy-to-clipboard button ───────────────────────────────────────────────
//
// Writes the RAW value to the clipboard (no JSON escaping) — so a long string
// field like an optimized prompt copies as clean multi-line text, not a quoted
// `"...\n..."` blob. Shows a brief checkmark on success.

export function CopyButton(props: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = async (e: Event) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(props.value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard API unavailable (e.g. insecure context) — no-op.
    }
  };

  return (
    <button
      class="copy-btn"
      onClick={onCopy}
      aria-label={props.label ?? "Copy"}
      title={copied ? "Copied!" : "Copy"}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}
