// The composer (Hive's `SidebarChatInput`): a growing textarea, files by the
// paperclip, a drop or a paste, the model and effort pickers, "/" for a Concept, and
// Send — Stop while a turn runs. Enter sends on desktop (Shift+Enter is a new
// line); on a touch screen Return inserts a new line and the person taps Send.
// Its text is each chat's own draft, kept until it is sent (`useDraft`); files
// are not kept. A chat opened puts the focus in it, except on a touch screen.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Check, ChevronDown, FileText, Loader2, Lock, Paperclip, Square, Wrench, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { EFFORTS, agentPick, composerEnterKeyHint, detectSlash, effortLockedTooltip, effortUnlockedTooltip, enterSends, insertSlash, modelChoices, pickLabel, pickedAgent, pickedAgentModel, turnPick, type EffortLockReason, type SlashTrigger } from "../lib/chat";
import { isImageMediaType } from "../lib/attachments";
import { ConceptNodeIcon, SeededConceptIcon } from "strut/views";
import { useAgentModels, useAgents, useClock, useConcepts, useDraft, useModelPick, useModels } from "../hooks";
import type { AgentModelList, PromptCacheMode } from "../lib/types";
import { ImageThumbnail } from "./Attachments";
import { IconButton } from "./bits";

/** The server's caps on a run's files (src/ai/attachments.ts): checked here
 *  first, so a person hears it before anything is sent. */
const MAX_FILES = 10;
const MB = 1024 * 1024;
const MAX_FILE_BYTES = 200 * MB;
const MAX_TOTAL_BYTES = 200 * MB;

/** A touch screen's primary pointer is coarse: auto-focusing would cover the
 *  thread with the keyboard, and Return inserts a newline instead of sending. */
const touchScreen = () => typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;

/** The focus in the input, its caret after the text. */
function focusEnd(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
}

export interface ComposerProps {
  placeholder: string;
  /** Where its text is kept until sent (`useDraft`): the conversation's id,
   *  or `NEW_CHAT`. Another one starts with its own text and no files. */
  draft: string;
  /** Each time this changes (a chat opened, a new one) the input takes the
   *  focus, its caret after the text. */
  focusKey?: string | null;
  /** Send the text and files with the turn's pick (`turnPick`: a model, a
   *  coding agent's `agent:<name>` or `agent:<name>:<model>`, or `""`);
   *  resolves when it is launched. */
  onSend: (text: string, files: File[], pick: string) => Promise<boolean>;
  /** A turn is running: Send becomes Stop. */
  running?: { onStop: () => void; stopping: boolean } | null;
  /** Put a stopped turn's prompt back into the composer to edit and resend.
   *  `force` replaces non-empty text (explicit Edit click); otherwise empty only. */
  restore?: { id: string; text: string; force?: boolean } | null;
  disabled?: boolean;
  sending?: boolean;
  /** The conversation's effort; no `onChange` while it is held. */
  effort?: { value: string; onChange?: (v: string) => void; cacheExpiresAt?: string; lockReason?: EffortLockReason; cacheMode?: PromptCacheMode };
  /** Opt-in routing of Workflow Builder jobs to the server's active internal
   *  model (`STRUT_WORKFLOW_BUILDER_MODEL`). Absent when none is configured. */
  workflowBuilderModel?: { enabled: boolean; model: string; onChange: (v: boolean) => void };
  /** The conversation has started: its coding agent, when it has one. */
  started?: { agent?: string } | null;
  /** Visual presentation: elevated centered composer on empty New chat, or
   *  compact bottom dock in a thread. */
  variant?: "centered" | "docked";
  /** Direction popovers and the "/" menu open: downward when centered, upward
   *  when docked at the bottom. */
  popoverSide?: "top" | "bottom";
}

export function Composer({ placeholder, draft, focusKey, onSend, running, restore, disabled, sending, effort, workflowBuilderModel, started = null, variant = "docked", popoverSide = "top" }: ComposerProps) {
  const [text, setText] = useDraft(draft);
  const [files, setFiles] = useState<File[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  // A pick no longer listed is Default: the turn sends no model.
  const { pick: remembered, set: setModel } = useModelPick();
  const models = useModels();
  const agents = useAgents();
  // Each agent's models, read when the picker opens, or for the agent whose
  // model the pick names: strut starts the agent to ask.
  const [picking, setPicking] = useState(false);
  const names = useMemo(
    () => (started?.agent ? [started.agent] : started ? [] : (agents.data?.agents ?? []).filter((a) => a.available).map((a) => a.name)),
    [started, agents.data],
  );
  const agentModels = useAgentModels(names, (n) => picking || (n === pickedAgent(remembered) && !!pickedAgentModel(remembered)));
  const model = turnPick(remembered, started, models.data, agents.data, agentModels);
  const [slash, setSlash] = useState<SlashTrigger | null>(null);
  const [slashAt, setSlashAt] = useState(0);
  const [coarse, setCoarse] = useState(touchScreen);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const concepts = useConcepts(slash ? slash.query : null);
  const hits = concepts.data ?? [];

  useEffect(() => {
    const mql = typeof window !== "undefined" ? window.matchMedia?.("(pointer: coarse)") : undefined;
    if (!mql) return;
    const onChange = () => setCoarse(mql.matches);
    onChange();
    mql.addEventListener?.("change", onChange);
    return () => mql.removeEventListener?.("change", onChange);
  }, []);

  const addFiles = (list: FileList | File[] | null) => {
    if (!list) return;
    const next = [...files, ...Array.from(list)];
    const big = next.find((f) => f.size > MAX_FILE_BYTES);
    if (next.length > MAX_FILES) return setFileError(`At most ${MAX_FILES} files a message.`);
    if (big) return setFileError(`${big.name} is over ${MAX_FILE_BYTES / MB} MB.`);
    if (next.reduce((n, f) => n + f.size, 0) > MAX_TOTAL_BYTES) return setFileError(`Over ${MAX_TOTAL_BYTES / MB} MB of files in one message.`);
    setFileError(null);
    setFiles(next);
    if (!touchScreen()) focusEnd(area.current);
  };

  // A drag of files anywhere over the chat lights the composer; a drop
  // anywhere in the page lands in it, through the same addFiles as the button.
  // A file drop never falls to the browser, which would open the file in place
  // of the chat, even while the composer is disabled.
  const [dragging, setDragging] = useState(false);
  const addRef = useRef(addFiles);
  addRef.current = addFiles;
  const offRef = useRef(disabled);
  offRef.current = disabled;
  useEffect(() => {
    // Enter and leave pair up per element. An element replaced under the drag
    // (a reply streaming in) never gets its leave, so the drag also ends once
    // dragover, which the browser repeats while a drag is over the page, stops.
    let depth = 0;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      depth = 0;
      clearTimeout(idle);
      setDragging(false);
    };
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (hasFiles(e) && --depth <= 0) end();
    };
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      clearTimeout(idle);
      idle = setTimeout(end, 1000);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      end();
      if (!offRef.current) addRef.current(e.dataTransfer!.files);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      clearTimeout(idle);
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, []);

  const send = async () => {
    const t = text.trim();
    if ((!t && files.length === 0) || disabled || sending || running) return;
    const prevText = text;
    const prevFiles = files;
    setText("");
    setFiles([]);
    setSlash(null);
    if (!(await onSend(t, prevFiles, model))) {
      setText(prevText);
      setFiles(prevFiles);
    }
  };

  const pick = (name: string) => {
    if (!slash) return;
    const next = insertSlash(text, slash, name);
    setText(next.text);
    setSlash(null);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  useEffect(() => setSlashAt(0), [hits.length]);

  useEffect(() => {
    setFiles([]);
    setFileError(null);
    setSlash(null);
  }, [draft]);

  useLayoutEffect(() => {
    if (!focusKey || disabled || touchScreen()) return;
    focusEnd(area.current);
  }, [focusKey, disabled]);

  const appliedRestore = useRef<string | null>(null);
  useEffect(() => {
    if (!restore || !restore.text || appliedRestore.current === restore.id) return;
    appliedRestore.current = restore.id;
    if (restore.force || !text.trim()) setText(restore.text);
    setSlash(null);
    requestAnimationFrame(() => focusEnd(area.current));
  }, [restore?.id]);

  const lit = dragging && !disabled;

  return (
    <div
      className="jamie-composer relative"
      data-variant={variant}
      data-dragging={lit ? "true" : undefined}
    >
      {lit && (
        <div
          className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-[inherit] border-2 border-dashed border-primary bg-primary/10 text-sm font-medium text-primary"
          data-testid="drop-zone"
        >
          Drop files to attach
        </div>
      )}
      {slash && (
        <div
          className={cn(
            "absolute inset-x-0 z-20 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-md",
            popoverSide === "bottom" ? "top-full mt-1" : "bottom-full mb-1",
          )}
          data-testid="slash-menu"
        >
          {concepts.isPending ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">Looking…</p>
          ) : concepts.isError ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">No Concepts here.</p>
          ) : hits.length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">No Concept matches “{slash.query}”.</p>
          ) : (
            hits.map((c, i) => (
              <button
                key={c.ref_id}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(c.name)}
                className={cn("flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-sm", i === slashAt && "bg-accent text-accent-foreground")}
              >
                <ConceptNodeIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="shrink-0 font-medium">{c.name}</span>
                <SeededConceptIcon seeded={c.seeded} repository={c.seededRepo} size={12} />
                {c.description && <span className="min-w-0 truncate text-xs text-muted-foreground">{c.description}</span>}
              </button>
            ))
          )}
        </div>
      )}
      {files.length > 0 && (
        <div className="flex flex-wrap items-start gap-2 px-2.5 pt-2.5" data-testid="pending-attachments">
          {files.map((f, i) =>
            isImageMediaType(f.type) ? (
              <PendingImage
                key={`${f.name}-${f.lastModified}-${f.size}-${i}`}
                file={f}
                onRemove={() => setFiles((prev) => prev.filter((_, j) => j !== i))}
              />
            ) : (
              <span key={`${f.name}-${f.lastModified}-${f.size}-${i}`} className="inline-flex max-w-56 items-center gap-1 rounded-md border bg-muted/40 px-1.5 py-0.5 text-xs">
                <FileText className="size-3 shrink-0" />
                <span className="truncate">{f.name}</span>
                <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))} className="text-muted-foreground hover:text-foreground">
                  <X className="size-3" />
                </button>
              </span>
            ),
          )}
        </div>
      )}
      <textarea
        ref={area}
        value={text}
        rows={1}
        disabled={disabled}
        placeholder={placeholder}
        aria-label="Message"
        enterKeyHint={composerEnterKeyHint(coarse)}
        onChange={(e) => {
          setText(e.target.value);
          setSlash(detectSlash(e.target.value, e.target.selectionStart ?? e.target.value.length));
        }}
        onPaste={(e) => {
          // A screenshot comes as a file item, often with no name: give it one.
          const pasted = Array.from(e.clipboardData.items)
            .filter((i) => i.kind === "file")
            .map((i) => i.getAsFile())
            .filter((f): f is File => !!f)
            .map((f, n) => (f.name && f.name !== "image.png" ? f : new File([f], `pasted-${Date.now()}-${n}.${(f.type.split("/")[1] || "png").replace("jpeg", "jpg")}`, { type: f.type })));
          if (pasted.length) {
            e.preventDefault();
            addFiles(pasted);
          }
        }}
        onKeyDown={(e) => {
          if (slash && hits.length) {
            if (e.key === "ArrowDown") return void (e.preventDefault(), setSlashAt((i) => (i + 1) % hits.length));
            if (e.key === "ArrowUp") return void (e.preventDefault(), setSlashAt((i) => (i - 1 + hits.length) % hits.length));
            if (e.key === "Enter" || e.key === "Tab") return void (e.preventDefault(), pick(hits[Math.min(slashAt, hits.length - 1)]!.name));
          }
          if (slash && e.key === "Escape") return void (e.preventDefault(), setSlash(null));
          if (enterSends({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing }, touchScreen())) {
            e.preventDefault();
            void send();
          }
        }}
        className="jamie-composer-textarea block max-h-52 min-h-10 w-full resize-none bg-transparent px-3.5 py-2.5 text-base outline-none md:text-sm [field-sizing:content] placeholder:text-muted-foreground/70"
      />
      <div className={cn("flex min-w-0 items-center gap-1 pb-2", variant === "centered" ? "px-3 pb-2.5" : "px-2.5 pb-2")}>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = "";
            if (!touchScreen()) focusEnd(area.current);
          }}
        />
        <IconButton
          label="Attach files"
          onClick={() => {
            (document.activeElement as HTMLElement | null)?.blur?.();
            picker.current?.click();
          }}
          disabled={disabled}
        >
          <Paperclip />
        </IconButton>
        <ModelPicker value={model} onChange={setModel} started={started} agentModels={agentModels} onOpen={setPicking} side={popoverSide} />
        {/* A coding agent thinks as it is set to: strut's effort never reaches it. */}
        {effort && !started?.agent && !pickedAgent(model) && (
          <EffortPicker
            value={effort.value}
            onChange={effort.onChange}
            side={popoverSide}
            {...(effort.cacheExpiresAt ? { cacheExpiresAt: effort.cacheExpiresAt } : {})}
            {...(effort.lockReason ? { lockReason: effort.lockReason } : {})}
            {...(effort.cacheMode ? { cacheMode: effort.cacheMode } : {})}
          />
        )}
        {workflowBuilderModel && !started?.agent && !pickedAgent(model) && (
          <WorkflowBuilderToggle
            enabled={workflowBuilderModel.enabled}
            model={workflowBuilderModel.model}
            onChange={workflowBuilderModel.onChange}
            disabled={disabled}
          />
        )}
        {fileError && <span className="truncate text-xs text-amber-700 dark:text-amber-300">{fileError}</span>}
        <div className="ml-auto shrink-0">
          {running ? (
            <button
              type="button"
              aria-label={running.stopping ? "Stopping…" : "Stop"}
              title={running.stopping ? "Stopping…" : "Stop"}
              disabled={running.stopping}
              onClick={running.onStop}
              className="inline-flex size-8 items-center justify-center rounded-full bg-foreground text-background transition-opacity disabled:opacity-50"
            >
              {running.stopping ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3 fill-current" />}
            </button>
          ) : (
            <button
              type="button"
              aria-label="Send"
              title="Send"
              disabled={disabled || sending || (!text.trim() && files.length === 0)}
              onClick={() => void send()}
              className="inline-flex size-8 items-center justify-center rounded-full bg-foreground text-background transition-opacity disabled:opacity-30"
            >
              <ArrowUp className="size-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** A pending image file in the composer: creates a blob URL for the shared
 *  ImageThumbnail preview and revokes it when removed or sent. */
function PendingImage({ file, onRemove }: { file: File; onRemove: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  if (!src) return null;
  return <ImageThumbnail src={src} name={file.name} showName onRemove={onRemove} />;
}

/** The model picker (Hive's `ModelPicker`): "Default" is the assistant's own
 *  model; a coding agent takes the turn over ACP (`input.agent`), on its own
 *  default or one of the models it offers (`input.model`); any other is the
 *  turn's `params.model`. Remembered per viewer (`useAppState`), so every
 *  conversation uses it. Once a conversation has started on an agent, that
 *  agent's models alone; one on strut's own agent offers the models alone.
 *  `onOpen` says when it is open, which is when the agents' models are read. */
function ModelPicker({
  value,
  onChange,
  started,
  agentModels,
  onOpen,
  side = "top",
}: {
  value: string;
  onChange: (v: string) => void;
  started: { agent?: string } | null;
  agentModels: Record<string, AgentModelList | undefined>;
  onOpen: (open: boolean) => void;
  side?: "top" | "bottom";
}) {
  const [open, setOpen] = useState(false);
  const models = useModels();
  const agents = useAgents();
  const groups = useMemo(() => modelChoices(models.data, agents.data, agentModels, started), [models.data, agents.data, agentModels, started]);
  const coding = groups.some((g) => g.items.some((i) => pickedAgent(i.value)));
  // On a conversation's agent, nothing picked is that agent's Default.
  const current = value || (started?.agent ? agentPick(started.agent) : "");
  const show = (o: boolean) => {
    setOpen(o);
    onOpen(o);
  };
  return (
    <Popover open={open} onOpenChange={show}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Model"
          title="Model"
          data-testid="model-chip"
          className="flex min-w-0 max-w-56 items-center gap-1 rounded-full px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <span className="truncate">{pickLabel(current, models.data, agents.data, agentModels)}</span>
          <ChevronDown className="size-3 shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side={side} className="w-72 p-0">
        <Command>
          <CommandInput placeholder={coding ? "Search" : "Search models"} />
          <CommandList className="max-h-72">
            <CommandEmpty>{models.isError ? "The models could not be read." : coding ? "Nothing matches." : "No models match."}</CommandEmpty>
            {groups.map((g) => {
              const agent = pickedAgent(g.items[0]?.value ?? "");
              return (
                <CommandGroup key={g.heading ?? "all"} heading={g.heading}>
                  {g.items.map((item) => (
                    <CommandItem
                      key={item.value || "default"}
                      value={`${g.heading ?? ""} ${item.name} ${item.value}`}
                      onSelect={() => {
                        onChange(item.value);
                        show(false);
                      }}
                      className="text-xs"
                    >
                      <Check className={cn("size-3.5 shrink-0", current !== item.value && "invisible")} />
                      <span className="truncate">{item.name}</span>
                    </CommandItem>
                  ))}
                  {agent && !agentModels[agent] && (
                    <CommandItem disabled value={`${g.heading ?? ""} loading`} className="text-xs text-muted-foreground">
                      <Loader2 className="size-3.5 shrink-0 animate-spin" />
                      <span>Reading its models…</span>
                    </CommandItem>
                  )}
                </CommandGroup>
              );
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** The effort picker: how hard the model thinks, remembered per viewer
 *  (`useAppState`) for new conversations, held per conversation while a
 *  guaranteed timed prompt cache is warm on the same model, and editable
 *  otherwise (with cache-reset guidance on best-effort providers). Without
 *  `onChange` the conversation holds one: shown, locked. */
function EffortPicker({
  value,
  onChange,
  cacheExpiresAt,
  lockReason,
  cacheMode,
  side = "top",
}: {
  value: string;
  onChange?: (v: string) => void;
  cacheExpiresAt?: string;
  lockReason?: EffortLockReason;
  cacheMode?: PromptCacheMode;
  side?: "top" | "bottom";
}) {
  const [open, setOpen] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);
  const now = useClock(!onChange ? cacheExpiresAt : undefined);
  const name = EFFORTS.find((e) => e.value === value)?.name ?? value;
  const chip = "flex items-center gap-1 rounded-full px-2 py-0.5 text-xs text-muted-foreground";
  if (!onChange) {
    const tooltip = effortLockedTooltip(cacheExpiresAt, now, lockReason);
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span data-testid="effort-chip" data-locked="" tabIndex={0} aria-label={tooltip} className={chip}>
            <Lock className="size-3 shrink-0" />
            <span>{name}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="tabular-nums">
          {tooltip}
        </TooltipContent>
      </Tooltip>
    );
  }
  const tooltip = effortUnlockedTooltip(cacheMode);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setTipOpen(false);
      }}
    >
      <Tooltip open={!open && tipOpen} onOpenChange={setTipOpen}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button type="button" aria-label="Effort" data-testid="effort-chip" className={cn(chip, "transition-colors hover:bg-muted hover:text-foreground")}>
              <span>{name}</span>
              <ChevronDown className="size-3 shrink-0" />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="max-w-72">
          {tooltip}
        </TooltipContent>
      </Tooltip>
      <PopoverContent align="start" side={side} className="w-44 p-1">
        {EFFORTS.map((e) => (
          <button
            key={e.value}
            type="button"
            onClick={() => {
              onChange(e.value);
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-muted"
          >
            <Check className={cn("size-3.5 shrink-0", value !== e.value && "invisible")} />
            {e.name}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** Opt-in toggle for routing Workflow Builder jobs to the server's active
 *  internal model (`STRUT_WORKFLOW_BUILDER_MODEL`). Shown only when the server
 *  configures one; off by default. */
function WorkflowBuilderToggle({
  enabled,
  model,
  onChange,
  disabled,
}: {
  enabled: boolean;
  model: string;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  const tooltip = enabled
    ? `Workflow Builder uses internal model (${model}). Orchestrator and other jobs stay on your selected model.`
    : `Use internal model for Workflow Builder (${model}). Orchestrator and other jobs stay on your selected model.`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-pressed={enabled}
          aria-label="Use internal model for Workflow Builder"
          data-testid="workflow-builder-model-toggle"
          disabled={disabled}
          onClick={() => onChange(!enabled)}
          className={cn(
            "flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs transition-colors disabled:opacity-50",
            enabled
              ? "bg-primary/12 text-foreground font-medium ring-1 ring-inset ring-primary/30 hover:bg-primary/20"
              : "text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          <Wrench className="size-3 shrink-0" />
          <span>Internal builder</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="max-w-72 break-words">
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

