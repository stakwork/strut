// Inline highlight and `?` popover for unfamiliar words flagged on a user's
// message in Jamie chat: clicking the highlighted word or `?` lets any
// signed-in viewer edit the word, add a short description, and save it to
// Lingo (via `lingo/save`) or dismiss the highlight.
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Check, Loader2 } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { buildLingoSavePayload, segmentPromptWithUnknownTerms, unknownTermKey } from "../lib/lingo";
import type { UnknownTerm } from "../lib/types";
import { errorText } from "./bits";

export interface PromptWithLingoProps {
  prompt: string;
  unknownTerms?: readonly UnknownTerm[];
  readOnly?: boolean;
  conversationId?: string | null;
  runId?: string;
  /** Term keys already saved or dismissed in this conversation. */
  resolvedTerms: ReadonlySet<string>;
  onResolved: (keys: string[], savedName?: string) => void;
}

export function PromptWithLingo({
  prompt,
  unknownTerms,
  readOnly = false,
  conversationId,
  runId,
  resolvedTerms,
  onResolved,
}: PromptWithLingoProps) {
  const segments = useMemo(
    () => (readOnly ? [{ kind: "text" as const, text: prompt }] : segmentPromptWithUnknownTerms(prompt, unknownTerms, resolvedTerms)),
    [prompt, unknownTerms, readOnly, resolvedTerms],
  );

  if (segments.length === 1 && segments[0]!.kind === "text") {
    return <>{prompt}</>;
  }

  return (
    <>
      {segments.map((seg, idx) =>
        seg.kind === "text" ? (
          <span key={idx}>{seg.text}</span>
        ) : (
          <UnknownTermChip
            key={`${idx}:${unknownTermKey(seg.term.word)}`}
            matchedText={seg.text}
            term={seg.term}
            prompt={prompt}
            conversationId={conversationId}
            runId={runId}
            onResolved={onResolved}
          />
        ),
      )}
    </>
  );
}

function UnknownTermChip({
  matchedText,
  term,
  prompt,
  conversationId,
  runId,
  onResolved,
}: {
  matchedText: string;
  term: UnknownTerm;
  prompt: string;
  conversationId?: string | null;
  runId?: string;
  onResolved: (keys: string[], savedName?: string) => void;
}) {
  const client = useStrutClient();
  const [open, setOpen] = useState(false);
  const [word, setWord] = useState(term.word);
  const [description, setDescription] = useState(term.suggestion ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setWord(term.word);
      setDescription(term.suggestion ?? "");
      setError(null);
    }
  }, [open, term.word, term.suggestion]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    const trimmed = word.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError(null);
    try {
      await client.run(
        "lingo/save",
        buildLingoSavePayload({
          name: trimmed,
          description,
          conversationId,
          runId,
          quote: prompt,
        }),
      );
      setOpen(false);
      onResolved([unknownTermKey(term.word), unknownTermKey(trimmed)], trimmed);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  function handleDismiss() {
    setOpen(false);
    onResolved([unknownTermKey(term.word)]);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="lingo-unknown-term"
          data-term={term.word}
          aria-label={`Save "${term.word}" to Lingo`}
          className="inline-flex cursor-pointer items-baseline gap-1 rounded bg-primary-foreground/15 px-1 -mx-0.5 text-left underline decoration-primary-foreground/50 decoration-dotted underline-offset-2 transition-colors hover:bg-primary-foreground/25 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-foreground/60"
        >
          <span>{matchedText}</span>
          <span
            aria-hidden="true"
            className="inline-flex size-3.5 shrink-0 translate-y-[-1px] items-center justify-center rounded-full bg-primary-foreground/25 text-[10px] font-semibold leading-none text-primary-foreground"
          >
            ?
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        className="w-72 p-3 text-left"
        data-testid="lingo-save-popover"
        onClick={(e) => e.stopPropagation()}
      >
        <form onSubmit={handleSave} className="flex flex-col gap-2.5">
          <div className="text-xs font-medium text-foreground">Save to Lingo</div>
          <div className="flex flex-col gap-1.5">
            <Input
              value={word}
              onChange={(e) => setWord(e.target.value)}
              placeholder="Word or phrase"
              aria-label="Lingo word"
              data-testid="lingo-word-input"
              className="h-8 text-xs"
              disabled={saving}
              autoFocus
            />
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short description (optional)"
              aria-label="Short description"
              data-testid="lingo-description-input"
              className="h-8 text-xs"
              disabled={saving}
            />
          </div>
          {error && (
            <p className="text-xs text-amber-700 dark:text-amber-300" role="alert" data-testid="lingo-save-error">
              {error}
            </p>
          )}
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              data-testid="lingo-dismiss-button"
              onClick={handleDismiss}
              disabled={saving}
            >
              Dismiss
            </Button>
            <Button
              type="submit"
              size="sm"
              className="h-7 px-2.5 text-xs"
              data-testid="lingo-save-button"
              disabled={saving || !word.trim()}
            >
              {saving ? (
                <>
                  <Loader2 className="mr-1 size-3 animate-spin" />
                  Saving…
                </>
              ) : (
                "Save"
              )}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

/** Brief inline confirmation shown right under a message bubble after saving a Lingo word. */
export function LingoSavedNotice({ name }: { name: string }) {
  return (
    <div
      data-testid="lingo-saved-notice"
      className="inline-flex items-center gap-1 px-1 text-xs text-muted-foreground"
      role="status"
    >
      <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
      <span>Saved &ldquo;{name}&rdquo; to Lingo</span>
    </div>
  );
}
