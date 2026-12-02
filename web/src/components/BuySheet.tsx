import { createPortal } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import * as api from "../api";
import { BUY_CHECK_MS, BUY_QUIET_CHECKS, browserWalletOf, invoiceOf, notAnswering, saleStateOf, type BuyInvoice } from "../store-buy";
import { formatSats, invoiceQrText, secondsLeft } from "../visitor-pay";
import { qrSvg } from "./PaymentSheet";

// ── The store's Buy sheet (../store-buy has the why) ────────────────────────
//
// Opened by "Buy for N sats" on a package's store page: it asks the box that
// lists the package for an invoice, shows it as a QR code with Copy and a
// `lightning:` link (and "Pay with browser wallet" where the browser has a
// WebLN wallet), asks the box every few seconds until it is paid, and thanks
// the buyer. A box that does not answer is said so.

type Stage = { at: "asking" } | { at: "invoice"; inv: BuyInvoice } | { at: "paid"; sats: number } | { at: "expired" } | { at: "refused"; message: string; down: boolean };

export function BuySheet(props: { pkg: string; publisher: string; at: string; onClose: () => void }) {
  const { pkg, publisher, at } = props;
  const who = { pkg, publisher };
  const [stage, setStage] = useState<Stage>({ at: "asking" });
  const [note, setNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const open = useRef(true);
  const wallet = useMemo(() => browserWalletOf(globalThis), []);
  const inv = stage.at === "invoice" ? stage.inv : undefined;
  const svg = useMemo(() => (inv ? qrSvg(invoiceQrText(inv.invoice)) : ""), [inv?.invoice]);
  const host = at.replace(/^https?:\/\//, "");

  const ask = async () => {
    setStage({ at: "asking" });
    setNote(null);
    let got: ReturnType<typeof invoiceOf>;
    try {
      const a = await api.liveBuy(at, pkg);
      got = invoiceOf(a.status, a.body, who);
    } catch {
      got = invoiceOf(0, null, who);
    }
    if (!open.current) return;
    setStage("invoice" in got ? { at: "invoice", inv: got.invoice } : { at: "refused", message: got.error, down: got.down });
  };

  useEffect(() => {
    open.current = true;
    void ask();
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      open.current = false;
      clearInterval(t);
    };
  }, []);

  // Ask the box until the invoice is paid or ends; one ask at a time.
  useEffect(() => {
    if (!inv) return;
    let quiet = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const check = async () => {
      let state;
      try {
        const a = await api.liveSale(at, inv.payment_hash);
        state = saleStateOf(a.status, a.body);
      } catch {
        state = undefined;
      }
      if (!live || !open.current) return;
      if (state === "settled") return setStage({ at: "paid", sats: inv.sats });
      if (state === "expired") return setStage({ at: "expired" });
      quiet = state ? 0 : quiet + 1;
      setNote(quiet >= BUY_QUIET_CHECKS ? `${notAnswering(publisher)} Still checking.` : null);
      timer = setTimeout(() => void check(), BUY_CHECK_MS);
    };
    timer = setTimeout(() => void check(), BUY_CHECK_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [inv?.payment_hash]);

  const left = inv ? secondsLeft(inv.expires, now) : undefined;
  useEffect(() => {
    if (left === 0) setStage((s) => (s.at === "invoice" ? { at: "expired" } : s));
  }, [left]);

  const copy = async () => {
    if (!inv) return;
    try {
      await navigator.clipboard.writeText(inv.invoice);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard here: the invoice is selectable.
    }
  };
  const payInBrowser = async () => {
    if (!wallet || !inv) return;
    setNote(null);
    try {
      await wallet.enable();
      await wallet.sendPayment(inv.invoice);
    } catch (err) {
      if (open.current) setNote(`The browser wallet didn't pay: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const price = stage.at === "invoice" ? stage.inv.sats : stage.at === "paid" ? stage.sats : undefined;

  // Over the whole page, whatever the button sits in.
  return createPortal(
    <div class="pay-sheet-backdrop is-page" role="dialog" aria-modal="true" aria-labelledby="buy-sheet-title" data-testid="buy-sheet" data-stage={stage.at} onClick={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div class="pay-sheet">
        <div class="pay-sheet-head">
          <div class="pay-sheet-title" id="buy-sheet-title">
            Buy {pkg}
            <div class="pay-sheet-seller">from {publisher} · {host}</div>
          </div>
          {price !== undefined && (
            <div class="pay-sheet-price">
              <span class="pay-sheet-usd">{formatSats(price)}</span>
            </div>
          )}
        </div>

        {stage.at === "asking" && (
          <div class="pay-sheet-status">
            <span class="pay-sheet-spinner" aria-hidden="true" />
            Asking {publisher}'s server for an invoice
          </div>
        )}
        {stage.at === "invoice" && (
          <>
            <p class="pay-sheet-what">Paid straight to {publisher}'s own wallet. Install stays open to everyone: buying pays the lister and unlocks nothing.</p>
            <a class="pay-sheet-qr" href={`lightning:${stage.inv.invoice}`} title="Open in a wallet on this device" aria-label="Lightning invoice QR code" dangerouslySetInnerHTML={{ __html: svg }} />
            <div class="pay-sheet-invoice">
              <code title={stage.inv.invoice}>{stage.inv.invoice}</code>
              <button type="button" class="btn" onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</button>
              <a class="btn" href={`lightning:${stage.inv.invoice}`}>Open wallet</a>
            </div>
            {note && <p class="pay-sheet-note">{note}</p>}
            <div class="pay-sheet-status">
              <span class="pay-sheet-spinner" aria-hidden="true" />
              Waiting for the payment{left !== undefined ? ` · the invoice ends in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : ""}
            </div>
          </>
        )}
        {stage.at === "paid" && (
          <div class="buy-sheet-thanks" data-testid="buy-sheet-thanks">
            <div class="buy-sheet-thanks-title">Thanks, you bought {pkg}</div>
            <p class="pay-sheet-what">{formatSats(stage.sats)} went to {publisher}'s server.</p>
          </div>
        )}
        {stage.at === "expired" && <div class="pay-sheet-status is-expired">The invoice expired before it was paid.</div>}
        {stage.at === "refused" && <p class="pay-sheet-note is-warning" data-testid="buy-sheet-refused">{stage.message}</p>}

        <div class="pay-sheet-actions">
          {stage.at === "invoice" && wallet && (
            <button type="button" class="btn btn-primary" onClick={() => void payInBrowser()}>Pay with browser wallet</button>
          )}
          {(stage.at === "expired" || (stage.at === "refused" && stage.down)) && (
            <button type="button" class="btn btn-primary" onClick={() => void ask()}>{stage.at === "expired" ? "New invoice" : "Try again"}</button>
          )}
          <button type="button" class="btn" onClick={props.onClose}>{stage.at === "paid" ? "Done" : "Close"}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
