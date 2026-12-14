import { useMemo, useState } from "preact/hooks";
import { satsWithFiat, type FiatRate } from "@strut/kit/folds";
import { savedPayoutAddress, savePayoutAddress, withdrawTo, type WithdrawAnswer } from "../visitor-signin";
import { readWithdrawTo } from "../withdraw-to";
import { useHostFormats, useHostWords } from "../use-host-words";

// ── The sheet a worker withdraws on (plans/browser-workers.md) ─────────────
//
// Over a public app's frame, never in it. A worker who signed in with this
// browser's own key has no Sphinx address for a payout to go to, so the HOST
// asks where it goes: the app's page asked only for an amount
// (`<package>/withdraw`), and never sees what is typed here. One field takes a
// Lightning address or an invoice (../withdraw-to reads it); the address is
// remembered in this browser. The withdrawal is signed by the key that
// signed them in (../visitor-signin `withdrawTo`). Close answers the page
// that nothing was withdrawn. In the page's language (../words).

export function WithdrawSheet(props: {
  /** The most and the least one withdrawal may ask now (`<package>/me`). */
  maxMsat: number;
  minMsat: number;
  /** What the page asked for, when it named an amount. */
  msat?: number;
  rate?: FiatRate;
  /** Another server's app: its base. */
  from?: string;
  onDone: (answer: WithdrawAnswer | null) => void;
}) {
  const words = useHostWords();
  const fmt = useHostFormats();
  const { maxMsat, minMsat, from, onDone } = props;
  const [text, setText] = useState(() => savedPayoutAddress(from) ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useMemo(() => readWithdrawTo(text, { maxMsat, minMsat, ...(props.msat ? { msat: props.msat } : {}) }), [text, maxMsat, minMsat, props.msat]);
  const why = read.kind !== "bad" ? null : read.why === "over" ? words.withdrawOver(fmt.sats(maxMsat)) : read.why === "under" ? words.withdrawUnder(fmt.sats(minMsat)) : read.why === "no_amount" ? words.invoiceNoAmount : read.why === "expired" ? words.invoiceExpired : words.notAnAddress;

  const go = async () => {
    if (read.kind !== "ready") return;
    setBusy(true);
    setError(null);
    try {
      const a = await withdrawTo(read.to, from);
      if (read.address) savePayoutAddress(read.address, from);
      // A payment that failed is back in their balance: they may try another.
      if (a.state === "failed") setError(a.error ? `${words.withdrawFailed} (${a.error})` : words.withdrawFailed);
      else onDone(a);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="pay-sheet-backdrop" role="dialog" aria-modal="true" aria-labelledby="withdraw-sheet-title" data-testid="withdraw-sheet">
      <form
        class="pay-sheet"
        onSubmit={(e) => {
          e.preventDefault();
          void go();
        }}
      >
        <div class="pay-sheet-head">
          <div class="pay-sheet-title" id="withdraw-sheet-title">{words.withdrawTitle}</div>
          <div class="pay-sheet-sats">{words.withdrawUpTo(satsWithFiat(maxMsat, props.rate, fmt))}</div>
        </div>
        <label class="pay-sheet-field">
          <span>{words.withdrawTo}</span>
          <input
            type="text"
            value={text}
            placeholder={words.withdrawToExample}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            disabled={busy}
            onInput={(e) => {
              setText((e.target as HTMLInputElement).value);
              setError(null);
            }}
            data-testid="withdraw-to"
          />
        </label>
        {read.kind === "ready" && <div class="pay-sheet-status" data-testid="withdraw-read">{words.withdrawFee(fmt.sats(read.feeMsat))}</div>}
        {why && <div class="pay-sheet-status is-expired" data-testid="withdraw-read">{why}</div>}
        {error && <div class="pay-sheet-status is-expired" role="alert">{error}</div>}
        <p class="pay-sheet-note">{words.browserAccount}</p>
        <div class="pay-sheet-actions">
          <button type="button" class="btn" disabled={busy} onClick={() => onDone(null)}>
            {words.close}
          </button>
          <button type="submit" class="btn btn-primary" disabled={busy || read.kind !== "ready"}>
            {busy ? words.withdrawing : read.kind === "ready" ? words.withdraw(fmt.sats(read.msat)) : words.withdrawTitle}
          </button>
        </div>
      </form>
    </div>
  );
}
