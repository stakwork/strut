// A turn the coding agent refused because the person is not signed in to it
// (acp/prompt's `sign_in:`, read by `signInOf`): the agent's name, the command
// that signs them in with Copy, and Try again, which sends the message again
// on the conversation's agent. strut signs no one in: the person runs the
// command in their own terminal. A message that carried files puts its words
// back in the composer instead (Edit), since Try again would send them alone.
import { useState } from "react";
import { KeyRound, Loader2, Pencil, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "./bits";

export function SignInCard({ agent, command, onRetry, onEdit }: { agent: string; command?: string; onRetry?: () => Promise<unknown>; onEdit?: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="rounded-lg border bg-card p-3 text-card-foreground" data-testid="sign-in-card">
      <div className="flex items-center gap-2 text-sm font-medium">
        <KeyRound className="size-4 shrink-0 text-amber-600" />
        <span className="min-w-0 flex-1 truncate">{agent} isn't signed in</span>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">{command ? "Run this in a terminal, then try again." : `Sign in to ${agent}, then try again.`}</p>
      {command && (
        <div className="mt-2 flex items-center gap-1 rounded-md bg-muted py-1 pl-2.5 pr-1">
          <code className="min-w-0 flex-1 break-all font-mono text-xs" data-testid="sign-in-command">
            {command}
          </code>
          <CopyButton text={command} label="Copy command" />
        </div>
      )}
      {onRetry ? (
        <Button
          size="sm"
          className="mt-2"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onRetry().finally(() => setBusy(false));
          }}
        >
          {busy ? <Loader2 className="animate-spin" /> : <RotateCw />}
          Try again
        </Button>
      ) : onEdit ? (
        <Button size="sm" variant="outline" className="mt-2" onClick={onEdit}>
          <Pencil />
          Edit
        </Button>
      ) : null}
    </div>
  );
}
