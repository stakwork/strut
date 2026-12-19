// "Test these changes", above the reply box of a chat that has page cards
// (waiting or accepted): one test of all of them together, the pages
// without them against the pages with them, on the work kept to test them
// by. It asks Jamie, with the amount the person gives as the test's budget:
// in this chat when it is theirs, else in a copy of it that is (an admin
// reading someone else's), naming the chat whose cards are tested.
import { useState } from "react";
import { FlaskConical, Loader2 } from "lucide-react";
import { amountOf } from "../lib/test-changes";
import { errorText } from "./bits";

export function TestChanges({ count, onTest }: { count: number; onTest: (usd: number) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("5");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const usd = amountOf(amount);
  const go = async () => {
    if (!usd) return;
    setBusy(true);
    setError(null);
    try {
      await onTest(usd);
      setOpen(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1" data-testid="test-changes">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border bg-muted/40 px-3 py-2 text-xs">
        <FlaskConical className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 text-muted-foreground">
          {count === 1 ? "A page change in this chat" : `${count} page changes in this chat`}
        </span>
        {open ? (
          <span className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-muted-foreground">
              Up to $
              <input
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                inputMode="decimal"
                className="w-14 rounded-md border bg-background px-1.5 py-0.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="test-changes-amount"
              />
            </label>
            <button type="button" disabled={!usd || busy} onClick={() => void go()} className="inline-flex items-center gap-1 rounded-md border bg-background px-2.5 py-0.5 font-medium hover:bg-muted disabled:opacity-50" data-testid="test-changes-go">
              {busy && <Loader2 className="size-3 animate-spin" />}
              Test
            </button>
            <button type="button" onClick={() => setOpen(false)} className="text-muted-foreground hover:text-foreground">
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" onClick={() => setOpen(true)} className="font-medium hover:underline" data-testid="test-changes-open" title="Test them together on past work, the pages without them against the pages with them">
            Test these changes
          </button>
        )}
      </div>
      {error && <p className="px-1 text-xs text-destructive">{error}</p>}
    </div>
  );
}
