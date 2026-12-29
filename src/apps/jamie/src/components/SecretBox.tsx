// A secret a reply asks the person for (plans/member-rights.md "Adding a
// secret"): a job's reply (JobCard) or the assistant's own (Thread) names it
// in `ask.secret`, and this box sits under the question. Save stores what the
// person typed with `secret/add` — which fills a blank and never overwrites
// one — then sends the next turn, `[secret] NAME stored`: a job's, naming the
// conversation so strut wakes it when that turn ends, or the next message in
// the thread (`tell`). The value goes to strut once and is dropped here: it
// reaches no model, no run log, no transcript.
//
// The box is one line, which runs a pasted cookies file or key together, so
// a paste of several lines and a chosen file are kept whole, as they came,
// and the box shows the file's name or the line count in their place.
import { useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, FileText, KeyRound, Paperclip, X } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { pastedLines, secretAlreadySet, secretPrompt } from "../lib/jobs";
import { modelParams, sendRefusal } from "../lib/chat";
import { jobViewQuery, useModelPick } from "../hooks";
import { useOpenInJamie } from "../viewer";
import { IconButton, Notice, OpenInJamie, errorText } from "./bits";

type State = { kind: "idle" | "busy" | "sent" } | { kind: "failed"; error: string; already?: boolean };

export function SecretBox({ name, job, workflow, conversation, tell: tellChat }: { name: string; job?: string; workflow?: string; conversation?: string; tell?: (prompt: string, model: string) => Promise<void> }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const { sent: model } = useModelPick();
  const [value, setValue] = useState("");
  // A value kept whole: the file's name or "N lines pasted", shown in the box's place.
  const [whole, setWhole] = useState<string | null>(null);
  const [state, setState] = useState<State>({ kind: "idle" });
  const picker = useRef<HTMLInputElement>(null);
  const openInJamie = useOpenInJamie();

  const keep = (text: string, label: string) => {
    setValue(text);
    setWhole(label);
    if (state.kind === "failed") setState({ kind: "idle" });
  };
  const clear = () => {
    setValue("");
    setWhole(null);
  };

  const paste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    const lines = pastedLines(text);
    if (!lines) return;
    e.preventDefault();
    keep(text, `${lines} lines pasted`);
  };

  const choose = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      if (!text.trim()) setState({ kind: "failed", error: `${file.name} is empty.` });
      else keep(text, file.name);
    } catch (err) {
      setState({ kind: "failed", error: errorText(err) });
    }
  };

  const tell = async (already: boolean) => {
    try {
      // Jamie's own conversation: the next message in the thread.
      if (tellChat) await tellChat(secretPrompt(name, already), model);
      else await client.run("run/launch", {
        workflow: workflow ?? "job",
        ...(job ? { job } : {}),
        input: { prompt: secretPrompt(name, already) },
        // On the viewer's model, as their message would be.
        ...modelParams(model),
        // The server takes a conversation the viewer may continue (plans/jamie-app.md §2.2).
        ...(conversation ? { conversation } : {}),
      });
      setState({ kind: "sent" });
      // Its card shows the turn this started.
      if (job) void qc.invalidateQueries({ queryKey: jobViewQuery(client, job).queryKey });
    } catch (err) {
      const r = sendRefusal(errorText(err));
      const who = tellChat ? "Jamie" : "the build";
      const why = r.kind === "busy" ? `${who} is still working — try again in a minute` : r.text;
      setState({ kind: "failed", error: `${already ? `${name} is already set, but` : `${name} is saved, but`} ${who} was not told: ${why}`, already: true });
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!value || state.kind === "busy") return;
    setState({ kind: "busy" });
    const typed = value;
    clear();
    try {
      await client.run("secret/add", { name, value: typed });
    } catch (err) {
      const msg = errorText(err);
      if (secretAlreadySet(msg)) setState({ kind: "failed", error: `${name} already has a value here. Only an admin can change it.`, already: true });
      else setState({ kind: "failed", error: msg });
      return;
    }
    await tell(false);
  };

  if (openInJamie) {
    return (
      <div className="flex items-center gap-1.5 rounded-md border bg-muted/30 p-2" data-testid="secret-box">
        <KeyRound className="size-3.5 shrink-0 text-amber-600" />
        <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium">{name}</span>
        <OpenInJamie onOpen={openInJamie} />
      </div>
    );
  }
  if (state.kind === "sent") {
    return (
      <p className="flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-300" data-testid="secret-sent">
        <Check className="size-3.5" />
        {name} is set.{tellChat ? "" : " The build goes on."}
      </p>
    );
  }
  return (
    <form onSubmit={save} className="space-y-2 rounded-md border bg-muted/30 p-2" data-testid="secret-box">
      <label className="flex items-center gap-1.5 text-xs font-medium" htmlFor={`secret-${job ?? "chat"}-${name}`}>
        <KeyRound className="size-3.5 text-amber-600" />
        <span className="font-mono">{name}</span>
      </label>
      <div className="flex items-center gap-2">
        {whole ? (
          <span className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-background pl-2 text-sm" data-testid="secret-whole">
            <FileText className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{whole}</span>
            <IconButton label="Clear" onClick={clear} disabled={state.kind === "busy"} className="ml-auto">
              <X />
            </IconButton>
          </span>
        ) : (
          <Input
            id={`secret-${job ?? "chat"}-${name}`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onPaste={paste}
            placeholder="Paste the value"
            className="h-8 flex-1"
            disabled={state.kind === "busy"}
          />
        )}
        <input ref={picker} type="file" hidden onChange={(e) => (void choose(e.target.files?.[0]), (e.target.value = ""))} />
        <IconButton label="Choose a file" onClick={() => picker.current?.click()} disabled={state.kind === "busy"}>
          <Paperclip />
        </IconButton>
        <Button type="submit" size="sm" disabled={!value || state.kind === "busy"}>
          {state.kind === "busy" ? "Saving…" : "Save"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">Stored on this server for everyone's workflows. Nobody sees it here again, and {tellChat ? "Jamie" : "the build"} never sees the value.</p>
      {state.kind === "failed" && (
        <div className="space-y-1">
          <Notice tone="error">{state.error}</Notice>
          {state.already && (
            <Button type="button" size="sm" variant="outline" onClick={() => void tell(true)}>
              Tell {tellChat ? "Jamie" : "the build"} to go on
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
