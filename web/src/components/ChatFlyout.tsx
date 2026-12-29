import { useState, useCallback, useEffect, useRef } from "preact/hooks";
import * as api from "../api";
import { Who } from "./Who";
import * as storage from "../storage";
import { CloseIcon, HistoryIcon, CopyIcon, CheckIcon, MicIcon, StopIcon, PaperclipIcon } from "../icons";
import { startDictation, dictationSupported, type Dictation } from "../dictation";
import { contextMeter } from "../context-meter";
import { ElicitationForm } from "./ElicitationForm";
import { FlyoutResizer } from "./FlyoutResizer";
import { AttachmentList, Transcript } from "./Transcript";
import { readAttachment, type PendingAttachment } from "../attachments";
import { attachResult, groupCalls, updateCall, storedOutputToResult, transcriptToEntries, transcriptText, type ChatEntry, type ToolCall, type ToolResult } from "@strut/kit/folds";
import { replaceUrl } from "../embed";

// ── Chat Flyout (AI workflow builder) ──────────────────────────────────────


// Persist the active chat id so closing/reopening the flyout (or the whole
// browser) reattaches to the same detached session.
const CHAT_ID_KEY = "activeChatId";

// The active chat is also mirrored into the URL (?chat=<id>) so a link
// deep-links straight into it; the param wins over the persisted id.
const CHAT_URL_PARAM = "chat";

function setChatUrlParam(id: string | null) {
  const url = new URL(location.href);
  if (id) url.searchParams.set(CHAT_URL_PARAM, id);
  else {
    url.searchParams.delete(CHAT_URL_PARAM);
    url.searchParams.delete(ELICIT_URL_PARAM);
  }
  replaceUrl(url);
}

// The builder's open question rides along as ?elicit=<id> — the link a host
// shows for a secret opens this app on that chat with the form up (the form
// itself is whatever the SERVER says is open, so a stale id is harmless).
const ELICIT_URL_PARAM = "elicit";

// Server-initiated wake-up messages (a detached run finished; a run was
// verified against its claims) are stored as user-role messages with a
// known prefix (see ../notice); render them as a notice card, not a bubble.

// The picker's "type any model name" option.
const CUSTOM_MODEL = "__custom__";

// While the flyout is open and idle, poll for server-initiated turns (a
// detached run finishing starts a turn no client action triggered).
const TURN_POLL_MS = 4000;
/** The history's page, and the most `GET /chats` lists (CHAT_LIST_MAX_LIMIT). */
const HISTORY_PAGE = 100;
const HISTORY_MAX = 500;




/** Compact relative timestamp (e.g. "3m", "2h", "5d") with absolute fallback. */
function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const secs = Math.round((Date.now() - then) / 1000);
  if (secs < 60) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}


export function ChatFlyout(props: {
  onClose: () => void;
  onWorkflowCreated: (name: string) => void;
  onWorkflowRan: (name: string, runId: string) => void;
  /** An app the builder published (app_publish ok) — the host reloads its frame. */
  onAppPublished?: (name: string) => void;
  /** Text to put in the composer (Edit with the builder): applied when `id` changes. */
  draft?: { text: string; id: number } | null;
  /** A message to SEND as the user's (an app's `ui/message`, plans/apps.md
   *  §7.3): sent when `id` changes; while a turn is live it waits in the
   *  composer instead. */
  inbound?: { text: string; id: number } | null;
  /** Dictation preferences (SettingsDialog). The mic shows once the chosen
   *  model is confirmed installed on the server. */
  stt: storage.SttSettings;
}) {
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);

  // ── Attachments ────────────────────────────────────────────────────────
  // Files picked, dropped or pasted wait in the composer as chips and go
  // with the next message (api.sendChat → POST /chat { attachments }).
  const [files, setFiles] = useState<PendingAttachment[]>([]);
  const [fileError, setFileError] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addFiles = useCallback(async (list: FileList | File[]) => {
    setFileError("");
    for (const file of Array.from(list)) {
      try {
        const a = await readAttachment(file);
        setFiles((prev) => [...prev, a]);
      } catch (err) {
        setFileError(err instanceof Error ? err.message : String(err));
      }
    }
  }, []);

  // ── Dictation ──────────────────────────────────────────────────────────
  // Finals accumulate into `dictBase`; the live partial is appended after it
  // and replaced by the next final. Typing while listening takes over.
  const [micReady, setMicReady] = useState(false);
  const [listening, setListening] = useState<"starting" | "on" | "stopping" | false>(false);
  const [micError, setMicError] = useState("");
  const dictRef = useRef<Dictation | null>(null);
  const dictBase = useRef("");
  const { stt } = props;
  useEffect(() => {
    let cancelled = false;
    setMicReady(false);
    if (!stt.enabled || !stt.model || !dictationSupported()) return;
    api.listSttModels().then((r) => {
      if (cancelled) return;
      const ok = (id: string | null) => !id || !!r.models.find((m) => m.id === id)?.installed;
      setMicReady(r.available && ok(stt.model) && ok(stt.partialModel));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [stt.enabled, stt.model, stt.partialModel]);
  useEffect(() => () => dictRef.current?.stop(), []);

  const stopDictation = useCallback(() => {
    if (!dictRef.current) return;
    setListening("stopping");
    dictRef.current.stop();
  }, []);

  const toggleDictation = useCallback(async () => {
    if (listening) return stopDictation();
    setMicError("");
    setListening("starting");
    dictBase.current = input.trim() ? input.replace(/\s*$/, " ") : "";
    try {
      dictRef.current = await startDictation({
        model: stt.model!,
        partialModel: stt.partialModel,
        hotwords: stt.hotwords.split("\n").map((l) => l.trim()).filter(Boolean),
        session: chatId ? `chat-${chatId}` : undefined,
        onReady: () => setListening("on"),
        onPartial: (text) => setInput(dictBase.current + text),
        onFinal: (text) => {
          // The flush on stop can emit a punctuation-only final ("."): attach
          // it to the previous word instead of leaving "word . ".
          if (text) {
            const base = /^[.,!?;:]/.test(text) ? dictBase.current.trimEnd() : dictBase.current;
            dictBase.current = base + text + " ";
          }
          setInput(dictBase.current);
        },
        onError: (msg) => setMicError(msg),
        onClose: () => {
          dictRef.current = null;
          setListening(false);
          inputRef.current?.focus();
        },
      });
    } catch (e) {
      dictRef.current = null;
      setListening(false);
      setMicError(e instanceof Error ? e.message : String(e));
    }
  }, [listening, stopDictation, input, stt]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [chatId, setChatId] = useState<string | null>(() =>
    new URLSearchParams(location.search).get(CHAT_URL_PARAM) ??
    storage.load<string | null>(CHAT_ID_KEY, null),
  );
  const [showHistory, setShowHistory] = useState(false);
  /** How many chats the history asks for: the newest 100, then 100 more a click. */
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE);
  const [chats, setChats] = useState<api.ChatMeta[]>([]);
  const [copied, setCopied] = useState(false);
  // The builder's open question (plans/elicitation.md): what `meta.elicitation`
  // last said — read on load, after each turn, and by the idle poll.
  const [elicitation, setElicitation] = useState<api.Elicitation | null>(null);
  // How full the model's context window is (`meta.context`): read with the
  // meta, and live from each streamed step's end.
  const [context, setContext] = useState<api.ChatContext | null>(null);

  // ── Model picker ─────────────────────────────────────────────────────
  // The catalog is the server's (every model aieo knows + which may be
  // picked: the deployment's list, else which providers have a key; with a
  // list, only the listed ones show). The pick is browser-local and sticky (storage), sent with each
  // message and recorded on the chat by the server. null = server default.
  const [catalog, setCatalog] = useState<api.LlmModelsResponse | null>(null);
  const [model, setModel] = useState<string | null>(() => storage.chatModel.get());
  const [useInternalBuilder, setUseInternalBuilder] = useState<boolean>(() => storage.chatUseWorkflowBuilderModel.get());
  const [customModel, setCustomModel] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api.listLlmModels().then((r) => {
      if (cancelled) return;
      setCatalog(r);
      // No pick yet and the default's provider has no key: start on the
      // first provider that does, so the first message can't fail on a
      // choice the user never made.
      setModel((cur) => {
        if (cur) return cur;
        const defProvider = r.default.split("/")[0];
        if (r.models.some((m) => m.provider === defProvider && m.available)) return cur;
        return r.models.find((m) => m.available)?.name ?? cur;
      });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);
  useEffect(() => { storage.chatModel.set(model); }, [model]);
  useEffect(() => { storage.chatUseWorkflowBuilderModel.set(useInternalBuilder); }, [useInternalBuilder]);
  const internalBuilderModel = catalog?.workflowBuilderModel;
  const internalBuilderActive = Boolean(internalBuilderModel) && useInternalBuilder;
  const noKeys = !!catalog && !catalog.models.some((m) => m.available);
  const providerGroups: [string, api.LlmModelOption[]][] = [];
  for (const m of catalog?.models ?? []) {
    if (catalog?.listed && !m.available) continue;
    const g = providerGroups.find(([p]) => p === m.provider);
    if (g) g[1].push(m);
    else providerGroups.push([m.provider, [m]]);
  }
  const modelIsCustom = !!model && !!catalog && !catalog.models.some((m) => m.name === model);

  const copyTranscript = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(transcriptText(entries));
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard API unavailable (e.g. insecure context) — no-op.
    }
  }, [entries]);

  const toggleExpanded = (key: string) =>
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Highest turn this client has rendered/streamed — the poll below compares
  // against it to notice server-initiated turns (run notifications).
  const seenTurn = useRef(-1);
  // The stream this client is attached to (at most one). Switching chats or
  // starting a new one aborts it — the turn keeps running server-side and
  // `loadChat` reattaches when you come back. Several chats can be live at
  // once; `loading` only means "the chat I'm LOOKING AT has a live turn".
  const streamRef = useRef<AbortController | null>(null);
  const detach = useCallback(() => {
    streamRef.current?.abort();
    streamRef.current = null;
  }, []);
  useEffect(() => detach, [detach]);

  useEffect(() => { inputRef.current?.focus(); }, []);

  // Auto-grow the input with its content (CSS max-height caps it); shrinks
  // back when cleared on send.
  const fitInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);
  useEffect(fitInput, [input, fitInput]);
  // The flyout is drag-resizable, and the wrapped line count changes with
  // its width, so refit on width changes too. Gating on width (not any
  // size change) keeps our own height writes from re-triggering the
  // observer.
  useEffect(() => {
    const el = inputRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitInput();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitInput]);

  // Mirror the active chat into the URL; clear the param when the flyout
  // closes so a reload doesn't unexpectedly reopen the panel.
  useEffect(() => { setChatUrlParam(chatId); }, [chatId]);
  useEffect(() => () => setChatUrlParam(null), []);
  // …and the open question: set while it is open, dropped once answered or
  // closed (so a host's mirrored URL never re-opens a dead form).
  useEffect(() => {
    const url = new URL(location.href);
    const next = chatId && elicitation ? elicitation.elicitationId : null;
    if (url.searchParams.get(ELICIT_URL_PARAM) === next) return;
    if (next) url.searchParams.set(ELICIT_URL_PARAM, next);
    else url.searchParams.delete(ELICIT_URL_PARAM);
    replaceUrl(url);
  }, [chatId, elicitation]);

  // Auto-scroll on new content — only while the reader is at the bottom, so
  // scrolling up to read earlier messages isn't yanked back by a live turn.
  // Sending, loading a chat, or scrolling back down re-pins.
  const pinned = useRef(true);
  const onMessagesScroll = useCallback(() => {
    const el = scrollRef.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  }, []);
  useEffect(() => {
    if (scrollRef.current && pinned.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [entries, elicitation]);

  // Build the incremental stream callbacks. Each `step.finish` starts a fresh
  // bubble; tool calls/results also drive the canvas (workflow created/ran).
  const streamCallbacks = useCallback((signal: AbortSignal): api.ChatCallbacks => {
    let textBuf = "";
    let toolBuf: ToolCall[] = [];
    // A trailing text/tool entry may only be replaced in place by the step
    // that created it — a new step must append, not clobber the previous
    // step's entry (which may be the same kind with no bubble in between).
    let stepHasTextEntry = false;
    let stepHasToolEntry = false;
    // run_workflow reports its run twice — at launch (progress) and at the
    // end (result); open it on the first, so the sidebar and canvas follow
    // it live, and never yank the view back on the second.
    const opened = new Set<string>();
    const openRun = (workflow: unknown, runId: unknown) => {
      if (typeof workflow !== "string" || typeof runId !== "string" || opened.has(runId)) return;
      opened.add(runId);
      props.onWorkflowRan(workflow, runId);
    };
    return {
      onTextDelta: (delta) => {
        if (signal.aborted) return;
        textBuf += delta;
        const content = textBuf;
        const replace = stepHasTextEntry;
        stepHasTextEntry = true;
        setEntries((prev) => {
          const last = prev[prev.length - 1];
          if (replace && last && last.kind === "text") {
            const next = [...prev];
            next[next.length - 1] = { kind: "text", content };
            return next;
          }
          return [...prev, { kind: "text", content }];
        });
      },
      onToolCall: (tc) => {
        if (signal.aborted) return;
        toolBuf.push(tc);
        const groups = groupCalls(toolBuf);
        const replace = stepHasToolEntry;
        stepHasToolEntry = true;
        setEntries((prev) => {
          const last = prev[prev.length - 1];
          if (replace && last && last.kind === "tool") {
            const next = [...prev];
            next[next.length - 1] = { kind: "tool", groups };
            return next;
          }
          return [...prev, { kind: "tool", groups }];
        });
      },
      onToolResult: (tr) => {
        if (signal.aborted) return;
        const result: ToolResult = { output: tr.output, isError: !!tr.isError };
        // Keep the step buffer in sync so a later same-step re-render
        // (another tool call) doesn't drop the result again.
        toolBuf = toolBuf.map((c) => (c.toolCallId === tr.toolCallId ? { ...c, result } : c));
        setEntries((prev) => attachResult(prev, tr.toolCallId, result).entries);
        // The tool-output event carries no input; recover it from the call.
        const input = tr.input ?? toolBuf.find((c) => c.toolCallId === tr.toolCallId)?.input;
        // Select a new workflow only once the tool has actually published it
        // (the call event fires before execution, so the workflow wouldn't
        // exist yet), and by its FINAL name — create_workflow may rename on
        // collision, and a validation failure publishes nothing.
        if (tr.name === "create_workflow" && !tr.isError && tr.output?.ok && tr.output.name) {
          props.onWorkflowCreated(tr.output.name);
        }
        if (tr.name === "run_workflow" && !tr.isError) openRun(input?.name, tr.output?.runId);
        // An app published (the app/publish step as a tool): the host
        // refreshes its list and reloads the frame showing it.
        if (tr.name === "app_publish" && !tr.isError && tr.output?.ok && tr.output.name) props.onAppPublished?.(tr.output.name);
      },
      onToolProgress: (p) => {
        if (signal.aborted) return;
        const add = (c: ToolCall): ToolCall => ({ ...c, progress: [...(c.progress ?? []), p.output] });
        toolBuf = toolBuf.map((c) => (c.toolCallId === p.toolCallId ? add(c) : c));
        setEntries((prev) => updateCall(prev, p.toolCallId, add).entries);
        if (p.name === "run_workflow") openRun(p.output?.workflow, p.output?.runId);
      },
      onStepFinish: (ctx) => {
        textBuf = "";
        toolBuf = [];
        stepHasTextEntry = false;
        stepHasToolEntry = false;
        if (ctx && !signal.aborted) setContext(ctx);
      },
      onFinish: () => {
        if (signal.aborted) return;
        setLoading(false);
      },
    };
  }, [props.onWorkflowCreated, props.onWorkflowRan, props.onAppPublished]);

  /** Attach to a turn's stream (replacing any current attachment) and
   *  follow it to its end. */
  const attach = useCallback(async (id: string, turn: number) => {
    detach();
    const ac = new AbortController();
    streamRef.current = ac;
    setLoading(true);
    try {
      await api.streamChat(id, turn, streamCallbacks(ac.signal), ac.signal);
      // The turn may have ended on a question — show its form.
      if (!ac.signal.aborted) {
        try {
          const meta = await api.getChatMeta(id);
          setElicitation(meta.elicitation ?? null);
          setContext(meta.context ?? null);
        } catch {
          // Server briefly unreachable — the idle poll picks it up.
        }
      }
    } finally {
      if (streamRef.current === ac) streamRef.current = null;
    }
  }, [detach, streamCallbacks]);

  // Load a chat's transcript and — if a turn is still live server-side (we may
  // have closed the tab) — reattach to its stream. Shared by mount-restore and
  // clicking an entry in the history list.
  const loadChat = useCallback(async (id: string) => {
    detach();
    setLoading(false);
    setShowHistory(false);
    setExpanded({});
    pinned.current = true;
    setChatId(id);
    storage.save(CHAT_ID_KEY, id);
    try {
      const { meta, messages } = await api.getChat(id);
      setEntries(transcriptToEntries(messages));
      setElicitation(meta.elicitation ?? null);
      setContext(meta.context ?? null);
      seenTurn.current = meta.currentTurn;
      if (meta.status === "live" && meta.currentTurn >= 0) {
        await attach(id, meta.currentTurn);
      }
    } catch {
      // Stale id (e.g. workspace wiped) — drop it and start fresh.
      storage.remove(CHAT_ID_KEY);
      setChatId(null);
      setEntries([]);
      setElicitation(null);
      setContext(null);
    }
  }, [detach, attach]);

  // On mount: restore the persisted chat (if any).
  useEffect(() => {
    if (chatId) loadChat(chatId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While idle, watch for SERVER-INITIATED turns: when a detached run
  // finishes, the server appends a [run-notification] message and launches a
  // turn on its own — no client action to key off, so poll. The poll asks
  // for the META alone: a long transcript is megabytes, and re-sent every
  // tick it queued behind itself until nothing on the page loaded (swarm38,
  // 2026-09-30). On a new turn: load the transcript (it now holds the
  // notification) and, if the turn is live, attach to its stream. One poll
  // in flight at a time — a slow answer is never joined by the next tick's.
  useEffect(() => {
    if (!chatId || loading || showHistory) return;
    let inFlight = false;
    const t = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const meta = await api.getChatMeta(chatId);
        setElicitation(meta.elicitation ?? null);
        setContext(meta.context ?? null);
        if (meta.currentTurn > seenTurn.current) {
          const { messages } = await api.getChat(chatId);
          seenTurn.current = meta.currentTurn;
          setEntries(transcriptToEntries(messages));
          if (meta.status === "live") {
            await attach(chatId, meta.currentTurn);
          }
        }
      } catch {
        // Server briefly unreachable — keep polling.
      } finally {
        inFlight = false;
      }
    }, TURN_POLL_MS);
    return () => clearInterval(t);
  }, [chatId, loading, showHistory, attach]);

  // Always available — a live turn in the current chat keeps running
  // detached; it's just no longer the one on screen.
  const newChat = useCallback(() => {
    detach();
    setLoading(false);
    storage.remove(CHAT_ID_KEY);
    setChatId(null);
    setEntries([]);
    setElicitation(null);
    setContext(null);
    setExpanded({});
    setShowHistory(false);
    seenTurn.current = -1;
  }, [detach]);

  // Stop the live turn. The server aborts the agent and ends the turn with
  // chat.end, so the attached stream finishes and `loading` clears as usual.
  const stop = useCallback(() => {
    if (chatId) api.cancelChat(chatId).catch(() => {});
  }, [chatId]);

  // Toggle the history list, fetching the latest sessions when opening.
  const toggleHistory = useCallback(async () => {
    if (showHistory) {
      setShowHistory(false);
      return;
    }
    setShowHistory(true);
    setHistoryLimit(HISTORY_PAGE);
    try {
      setChats(await api.listChats(HISTORY_PAGE));
    } catch {
      setChats([]);
    }
  }, [showHistory]);

  const showOlder = useCallback(async () => {
    const limit = historyLimit + HISTORY_PAGE;
    setHistoryLimit(limit);
    setChats(await api.listChats(limit).catch(() => chats));
  }, [historyLimit, chats]);

  const sendText = useCallback(async (text: string, sent: PendingAttachment[]) => {
    if ((!text && !sent.length) || loading) return;
    if (dictRef.current) stopDictation();

    pinned.current = true;
    setEntries((prev) => [
      ...prev,
      { kind: "user", content: text, ...(sent.length ? { attachments: sent.map(({ name, mediaType, size, src }) => ({ name, mediaType, size, src })) } : {}) },
    ]);
    setInput("");
    setFiles([]);
    setFileError("");
    setLoading(true);
    // A typed message closes the open question server-side.
    setElicitation(null);

    try {
      const { chatId: id, turn } = await api.sendChat(
        text,
        chatId ?? undefined,
        internalBuilderActive ? undefined : (model ?? undefined),
        sent.map(({ name, mediaType, data }) => ({ name, mediaType, data })),
        internalBuilderActive ? { useWorkflowBuilderModel: true } : undefined,
      );
      if (!chatId) {
        setChatId(id);
        storage.save(CHAT_ID_KEY, id);
      }
      seenTurn.current = turn;
      await attach(id, turn);
    } catch (err) {
      if ((err as { status?: number }).status === 409 && chatId) {
        // The chat is still working on an earlier message (we were
        // detached, e.g. after switching away) — reattach, keep the draft.
        setInput(text);
        setFiles(sent);
        await loadChat(chatId);
        return;
      }
      // Rejected before anything was persisted (e.g. a model pick whose
      // provider has no key): drop the optimistic bubble, keep the draft.
      const message = err instanceof Error ? err.message : String(err);
      setEntries((prev) => [...prev.slice(0, -1), { kind: "text", content: `Error: ${message}` }]);
      setInput(text);
      setFiles(sent);
      setLoading(false);
    }
  }, [loading, chatId, model, internalBuilderActive, attach, loadChat, stopDictation]);
  const send = useCallback(() => sendText(input.trim(), files), [sendText, input, files]);

  // The host's two ways in (plans/apps.md §7.3): a draft for the composer
  // ("Edit with the builder"), and a message to send as the user's — an
  // app's `ui/message`. Each once per id; a message that arrives while a
  // turn is live waits in the composer.
  const lastDraft = useRef<number | null>(null);
  useEffect(() => {
    if (!props.draft || props.draft.id === lastDraft.current) return;
    lastDraft.current = props.draft.id;
    setInput(props.draft.text);
    inputRef.current?.focus();
  }, [props.draft]);
  const lastInbound = useRef<number | null>(null);
  useEffect(() => {
    if (!props.inbound || props.inbound.id === lastInbound.current) return;
    lastInbound.current = props.inbound.id;
    if (loading) setInput(props.inbound.text);
    else void sendText(props.inbound.text, []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.inbound]);

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div
      class="flyout chat-flyout"
      // A file dropped anywhere on the flyout is attached to the draft.
      onDragOver={(e) => {
        if (loading || !e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer?.files.length) return;
        e.preventDefault();
        setDragging(false);
        if (!loading) addFiles(e.dataTransfer.files);
      }}
    >
      <FlyoutResizer />
      <div class="flyout-header">
        <div>
          <div class="flyout-eyebrow chat-eyebrow">
            {context && chatId && (() => {
              const m = contextMeter(context);
              return (
                <span
                  class={`chat-context${m.warn ? " is-warn" : ""}`}
                  title={`Context: ${context.used.toLocaleString()} of ${context.limit.toLocaleString()} tokens, as of the last model call`}
                >
                  {m.text}
                </span>
              );
            })()}
            <span class="chat-eyebrow-label">AI Builder</span>
          </div>
          <div class="flyout-title">Create Workflow</div>
        </div>
        <div class="chat-header-actions">
          {loading && chatId && (
            <button class="flyout-close chat-stop-btn" onClick={stop} aria-label="Stop" title="Stop">
              <StopIcon />
            </button>
          )}
          {entries.length > 0 && (
            <button
              class="flyout-close chat-history-btn"
              onClick={copyTranscript}
              aria-label="Copy conversation"
              title={copied ? "Copied!" : "Copy conversation"}
            >
              {copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
            </button>
          )}
          <button
            class={`flyout-close chat-history-btn${showHistory ? " is-active" : ""}`}
            onClick={toggleHistory}
            aria-label="Chat history"
            aria-expanded={showHistory}
          >
            <HistoryIcon />
          </button>
          <button class="btn" onClick={newChat}>New chat</button>
          <button class="flyout-close" onClick={props.onClose} aria-label="Close"><CloseIcon /></button>
        </div>
      </div>
      {showHistory ? (
        <div class="chat-history">
          {chats.length === 0 ? (
            <div class="chat-empty">No chat sessions yet.</div>
          ) : (
            chats.map((ch) => (
              <button
                key={ch.id}
                type="button"
                class={`chat-history-item${ch.id === chatId ? " is-current" : ""}`}
                onClick={() => loadChat(ch.id)}
              >
                {ch.status === "live" && (
                  <span class="chat-history-live" title="Working" aria-label="Working" />
                )}
                <span class="chat-history-title">{ch.title || "Untitled chat"}</span>
                {ch.createdBy && (
                  <span class="chat-history-user">
                    <Who actor={ch.createdBy} />
                  </span>
                )}
                {ch.model && (
                  <span class="chat-history-model" title={ch.model}>
                    {ch.model.split("/").slice(1).join("/") || ch.model}
                  </span>
                )}
                <span class="chat-history-time">{relativeTime(ch.updatedAt)}</span>
              </button>
            ))
          )}
          {chats.length >= historyLimit && historyLimit < HISTORY_MAX && (
            <button type="button" class="btn chat-history-more" onClick={() => void showOlder()}>Show older</button>
          )}
        </div>
      ) : (
      <div class="chat-messages" ref={scrollRef} onScroll={onMessagesScroll}>
        {entries.length === 0 && (
          <div class="chat-empty">Describe the workflow you want to build.</div>
        )}
        <Transcript
          entries={entries}
          live={loading}
          expanded={expanded}
          onToggle={toggleExpanded}
          onOpenRun={props.onWorkflowRan}
          chatId={chatId}
        />
        {loading && (entries.length === 0 || entries[entries.length - 1]?.kind === "user") && (
          <div class="chat-msg chat-msg-assistant">
            <div class="chat-msg-text chat-thinking">Thinking...</div>
          </div>
        )}
        {elicitation && chatId && (
          <ElicitationForm
            key={elicitation.elicitationId}
            chatId={chatId}
            elicitation={elicitation}
            onAnswered={() => {
              setElicitation(null);
              // The transcript now holds the answer; the next turn is live
              // (or queued behind one — the idle poll notices it).
              loadChat(chatId);
            }}
          />
        )}
      </div>
      )}
      {noKeys && (
        <div class="chat-notice">
          No LLM API key is configured, so messages will fail. Add one under Secrets
          (e.g. ANTHROPIC_API_KEY) or set it in the server environment.
        </div>
      )}
      {micError && <div class="chat-mic-error">{micError}</div>}
      {fileError && <div class="chat-mic-error">{fileError}</div>}
      <div class="chat-input-row">
        {/* One bordered box: pending files over the textarea over a footer
            toolbar with the model picker on the left and attach + mic +
            Send on the right. */}
        <div class={`chat-composer${dragging ? " is-dragover" : ""}`}>
          {files.length > 0 && (
            <AttachmentList items={files} onRemove={(i) => setFiles((prev) => prev.filter((_, j) => j !== i))} />
          )}
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onInput={(e) => {
              const v = (e.target as HTMLTextAreaElement).value;
              if (listening) dictBase.current = v.trim() ? v.replace(/\s*$/, " ") : "";
              setInput(v);
            }}
            onKeyDown={handleKeyDown}
            onPaste={(e) => {
              // A pasted screenshot is a file; text with a picture of itself
              // (copied from an office app) stays text.
              const pasted = e.clipboardData?.files;
              if (!pasted?.length || e.clipboardData!.getData("text/plain")) return;
              e.preventDefault();
              addFiles(pasted);
            }}
            placeholder={listening === "on" ? "Listening…" : "Describe your workflow..."}
            disabled={loading}
          />
          <div class="chat-composer-footer">
            {catalog && (
              customModel ? (
                <input
                  class="chat-model chat-model-custom"
                  type="text"
                  placeholder="provider/model"
                  title="Any aieo model name — OpenRouter models as openrouter/org/model"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); }
                    if (e.key === "Escape") setCustomModel(false);
                  }}
                  onBlur={(e) => {
                    const v = (e.target as HTMLInputElement).value.trim();
                    if (v) setModel(v);
                    setCustomModel(false);
                  }}
                />
              ) : (
                <select
                  class="chat-model"
                  aria-label="Model"
                  title={internalBuilderActive ? `Overridden by internal Workflow Builder model (${internalBuilderModel})` : "Model for the next message"}
                  disabled={internalBuilderActive}
                  value={model ?? catalog.default}
                  onChange={(e) => {
                    const v = (e.target as HTMLSelectElement).value;
                    if (v === CUSTOM_MODEL) setCustomModel(true);
                    else setModel(v);
                  }}
                >
                  {providerGroups.map(([provider, models]) => (
                    <optgroup key={provider} label={provider}>
                      {models.map((m) => (
                        <option key={m.name} value={m.name} disabled={!m.available}>
                          {m.modelId}{m.available ? "" : ` (no ${catalog.keyNames[provider] ?? "key"})`}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                  {modelIsCustom && <option value={model!}>{model}</option>}
                  <option value={CUSTOM_MODEL}>Custom…</option>
                </select>
              )
            )}
            {internalBuilderModel && (
              <button
                type="button"
                class={`chat-internal-builder${internalBuilderActive ? " is-active" : ""}`}
                aria-pressed={internalBuilderActive}
                aria-label="Use internal model for Workflow Builder"
                data-testid="workflow-builder-model-toggle"
                title={
                  internalBuilderActive
                    ? `Using internal Workflow Builder model (${internalBuilderModel})`
                    : `Use internal Workflow Builder model (${internalBuilderModel})`
                }
                disabled={loading}
                onClick={() => setUseInternalBuilder((cur) => !cur)}
              >
                Internal model
              </button>
            )}
            <div class="chat-composer-actions">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const el = e.target as HTMLInputElement;
                  if (el.files?.length) addFiles(el.files);
                  el.value = "";
                }}
              />
              <button
                type="button"
                class="chat-attach"
                onClick={() => fileInputRef.current?.click()}
                disabled={loading}
                aria-label="Attach files"
                title="Attach files — images, PDFs, Word, text"
              >
                <PaperclipIcon size={14} />
              </button>
              {micReady && (
                <button
                  class={`btn chat-mic${listening ? " is-listening" : ""}`}
                  onClick={toggleDictation}
                  disabled={loading || listening === "starting" || listening === "stopping"}
                  aria-label={listening ? "Stop dictation" : "Start dictation"}
                  title={listening ? "Stop dictation" : "Dictate"}
                >
                  <MicIcon />
                </button>
              )}
              <button class="btn btn-primary chat-send" onClick={send} disabled={loading}>Send</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}