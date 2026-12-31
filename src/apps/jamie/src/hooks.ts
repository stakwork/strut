// The app's reads and writes, each one step through the kit's client: the
// conversation index (`conversation/*`), a conversation followed live
// (`conversation/get { wait, since }`), the model catalog (`llm/models`)
// and the coding agents beside it (`acp/agents`) with each one's models
// (`acp/models`),
// the Concepts a "/" offers (`graph/find`), and a turn sent
// (`run/launch` of `orchestrator`) or stopped (`run/cancel`); a tribe's
// conversation forked (`conversation/fork`); the viewer's linked accounts
// (`account/*`); the composer's drafts (`app/state`). An admin's Everyone
// (plans/jamie-app.md §2.3) is the same list, read and fork with `everyone`.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { APP_STATE_STEP, filesData, useAppState, useStrutClient, type StrutClient } from "@strut/kit";
import { DEFAULT_EFFORT, draftKey, draftOf, draftText, isConversationNotFoundError, modelParams, sentModel, staleDrafts, validEffort, type Draft } from "./lib/chat";
import { staleSentPrds } from "./lib/prd-sent";
import { conversationJobIds } from "./lib/trace";
import type { AccountLinks, AgentList, AgentModelList, ConversationList, ConversationListItem, ConversationTurn, ConversationView, JobView, LinkOffer, ModelCatalog, ProposalList } from "./lib/types";

export const ASSISTANT = "orchestrator";
/** How long one `conversation/get` is held: under the kit's feeds' 25 s, so a
 *  host that times a tool call out never sees one this long. */
export const WAIT_MS = 25_000;
/** How often the list is read again. */
const LIST_INTERVAL_MS = 5_000;
export const PAGE = 30;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const listKey = (archived: boolean, q: string, limit: number, everyone = false) => ["assistant", "list", archived, q, limit, everyone] as const;

/** The viewer's conversations: the open ones, or the archived ones; for an
 *  admin, `everyone`'s. */
export function useConversationList(opts: { archived?: boolean; q?: string; limit?: number; enabled?: boolean; everyone?: boolean }) {
  const client = useStrutClient();
  const archived = !!opts.archived;
  const everyone = !!opts.everyone;
  const q = opts.q?.trim() ?? "";
  const limit = opts.limit ?? PAGE;
  return useQuery({
    queryKey: listKey(archived, q, limit, everyone),
    queryFn: () =>
      client.run<ConversationList>("conversation/list", { limit, ...(archived ? { archived: true } : {}), ...(q ? { q } : {}), ...(everyone ? { everyone: true } : {}) }),
    refetchInterval: LIST_INTERVAL_MS,
    enabled: opts.enabled !== false,
    placeholderData: (prev) => prev,
  });
}

/** The app's own chats with its viewer, newest first (`scope: "app"`), and
 *  who the viewer is: what a thread inside another app lists. */
export function useAppChats(enabled: boolean) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["assistant", "list", "app"] as const,
    queryFn: () => client.run<ConversationList>("conversation/list", { scope: "app", limit: PAGE }),
    refetchInterval: LIST_INTERVAL_MS,
    enabled,
  });
}

/** Pending proposals waiting on the viewer's approval (`proposal/list`). */
export function usePendingProposals(enabled = true) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["assistant", "proposals", "pending"] as const,
    queryFn: () => client.run<ProposalList>("proposal/list", { status: "pending", limit: 20 }),
    refetchInterval: LIST_INTERVAL_MS,
    staleTime: 3_000,
    enabled,
    retry: false,
    placeholderData: (prev) => prev,
  });
}

/** A conversation's flags: a rename, archive or restore, seen. The list is
 *  read again after, so every row says what the server now says. */
export function useUpdateConversation() {
  const client = useStrutClient();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { session: string; title?: string; archived?: boolean; seen?: boolean; shared?: boolean }) => client.run<ConversationListItem>("conversation/update", v),
    onSettled: () => qc.invalidateQueries({ queryKey: ["assistant", "list"] }),
  });
}

/**
 * One conversation, followed: read once, then held (`wait`) until it
 * changes past the `rev` we have — a turn launched or settled — at most a
 * call a second, none while the page is hidden. `older` are the turns paged
 * in before the newest `PAGE` (settled, read once). `everyone`: an admin
 * reading it as a reader (plans/jamie-app.md §2.3). `embedded`: inside
 * another app, whose page reads its own chats alone (`scope: "app"`).
 * `starting`: a chat this page just launched. strut answers the launch
 * before it writes the conversation down, so a read in between finds none:
 * until a view comes, that is no error, and it is read again soon.
 */
export function useConversation(session: string | null, everyone = false, embedded = false, starting = false) {
  const client = useStrutClient();
  const [view, setView] = useState<ConversationView | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [older, setOlder] = useState<{ turns: ConversationTurn[]; next?: number } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [nudge, setNudge] = useState(0);
  const rev = useRef<number | undefined>(undefined);
  const activeKey = useRef("");
  activeKey.current = `${session ?? ""}:${everyone ? 1 : 0}`;
  const loadingOlderRef = useRef(false);
  const startingRef = useRef(starting);
  startingRef.current = starting;

  useEffect(() => {
    setView(null);
    setError(null);
    setOlder(null);
    setLoadingOlder(false);
    loadingOlderRef.current = false;
    rev.current = undefined;
  }, [session, everyone]);

  useEffect(() => {
    if (!session) return;
    let stop = false;
    (async () => {
      let first = true;
      while (!stop) {
        const started = Date.now();
        try {
          const v = await client.run<ConversationView>("conversation/get", {
            session,
            limit: PAGE,
            ...(embedded ? { scope: "app" } : everyone ? { everyone: true } : {}),
            ...(first || rev.current === undefined ? {} : { wait: WAIT_MS, since: rev.current }),
          });
          if (stop) return;
          first = false;
          setError(null);
          if (v.rev !== rev.current || !rev.current) {
            rev.current = v.rev;
            setView(v);
          }
        } catch (err) {
          if (stop) return;
          if (startingRef.current && rev.current === undefined && isConversationNotFoundError(err)) {
            await sleep(500);
            continue;
          }
          setError(err instanceof Error ? err : new Error(String(err)));
          await sleep(5_000);
        }
        const spent = Date.now() - started;
        if (spent < 1_000) await sleep(1_000 - spent);
        while (!stop && typeof document !== "undefined" && document.hidden) await sleep(1_000);
      }
    })();
    return () => {
      stop = true;
    };
  }, [client, session, everyone, embedded, nudge]);

  const loadOlder = useCallback(async () => {
    const before = older ? older.next : view?.next;
    if (!session || before === undefined || loadingOlderRef.current) return;
    const key = activeKey.current;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const v = await client.run<ConversationView>("conversation/get", {
        session,
        limit: PAGE,
        before,
        ...(embedded ? { scope: "app" } : everyone ? { everyone: true } : {}),
      });
      if (activeKey.current !== key) return;
      setOlder((o) => ({ turns: [...(o?.turns ?? []), ...v.turns], ...(v.next !== undefined ? { next: v.next } : {}) }));
    } finally {
      if (activeKey.current === key) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  }, [client, session, everyone, embedded, older, view?.next]);

  return {
    view,
    error,
    /** Embedded: a chat the app named that has no turn yet. */
    notFound: embedded && !view && isConversationNotFoundError(error),
    /** Newest first: the followed page, then what was paged in. */
    turns: [...(view?.turns ?? []), ...(older?.turns ?? [])],
    hasOlder: older ? older.next !== undefined : view?.next !== undefined,
    loadingOlder,
    loadOlder,
    /** Read again now (after a send). */
    refresh: () => setNudge((n) => n + 1),
  };
}

/** The models this strut can call (`llm/models`), read once. */
export function useModels() {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["assistant", "models"],
    queryFn: () => client.run<ModelCatalog>("llm/models", {}),
    staleTime: Infinity,
    retry: false,
  });
}

/** The coding agents a turn can run on here (`acp/agents`). */
export function useAgents() {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["assistant", "agents"],
    queryFn: () => client.run<AgentList>("acp/agents", {}),
    staleTime: Infinity,
    retry: false,
  });
}

/** The models each of the coding agents `names` offers (`acp/models`), by
 *  name: each read once `read(name)` says so (the picker is open, or the
 *  pick names one of its models), since strut starts the agent to ask, a
 *  second or more. Absent until read. */
export function useAgentModels(names: readonly string[], read: (name: string) => boolean): Record<string, AgentModelList | undefined> {
  const client = useStrutClient();
  const results = useQueries({
    queries: names.map((agent) => ({
      queryKey: ["assistant", "agent-models", agent],
      queryFn: () => client.run<AgentModelList>("acp/models", { agent }),
      staleTime: Infinity,
      retry: false,
      enabled: read(agent),
    })),
  });
  return Object.fromEntries(names.map((name, i) => [name, results[i]?.data]));
}

/** The viewer's model pick, remembered across their conversations
 *  (`useAppState`), and the model a turn sends with it now (`sentModel`).
 *  The composer's picker sets it and flushes at once so a quick close or
 *  host tab switch never drops it; every turn the page launches — a message,
 *  and a job turn a card sends — runs on `sent`. */
export function useModelPick(): { pick: string; set: (v: string) => void; sent: string } {
  const [pick, setPick, { flush }] = useAppState<string>("model", "");
  const models = useModels();
  const set = useCallback(
    (v: string) => {
      setPick(v);
      flush();
    },
    [setPick, flush],
  );
  return { pick, set, sent: sentModel(pick, models.data) };
}

/** The viewer's reasoning effort pick, remembered across new conversations
 *  (`useAppState`, key `"effort"`). Flushes immediately on change so reopening
 *  Jamie always restores it. */
export function useEffortPick(): { pick: string; set: (v: string) => void } {
  const [raw, setPick, { flush }] = useAppState<string>("effort", DEFAULT_EFFORT);
  const set = useCallback(
    (v: string) => {
      setPick(validEffort(v));
      flush();
    },
    [setPick, flush],
  );
  return { pick: validEffort(raw), set };
}

/** Whether the viewer opted in to routing Workflow Builder jobs to the server's
 *  active internal model (`STRUT_WORKFLOW_BUILDER_MODEL`). Off by default;
 *  remembered per viewer (`useAppState`, key `"workflowBuilderModel"`). Only
 *  active while `llm/models` reports one configured on the server. */
export function useWorkflowBuilderModelPick(): {
  available: boolean;
  model?: string;
  enabled: boolean;
  set: (v: boolean) => void;
} {
  const [raw, setPick, { flush }] = useAppState<boolean>("workflowBuilderModel", false);
  const models = useModels();
  const model = models.data?.workflowBuilderModel;
  const available = Boolean(model);
  const set = useCallback(
    (v: boolean) => {
      setPick(Boolean(v));
      flush();
    },
    [setPick, flush],
  );
  return { available, ...(model ? { model } : {}), enabled: available && raw === true, set };
}

/** How long typing pauses before a draft is kept: each write of the viewer's
 *  state draws the whole page again, so not one per key. */
const DRAFT_SAVE_MS = 300;

/**
 * The composer's text in `slot` (a conversation's id, or `NEW_CHAT`), kept
 * for the viewer (lib/chat.ts `draftKey`) so it is there again when they
 * come back: after another chat, or a reload. What is typed shows at once
 * and is kept once typing pauses, or at once when the slot changes or the
 * page goes or is hidden; emptied (deleted, or sent) it is dropped at once.
 * The setter writes the slot it was made in.
 */
export function useDraft(slot: string): [string, (text: string) => void] {
  const [saved, save] = useAppState<Draft | undefined>(draftKey(slot), undefined);
  const [typed, setTyped] = useState<{ slot: string; text: string } | null>(null);
  const pending = useRef<(() => void) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    pending.current?.();
    pending.current = null;
  }, []);
  // Leaving a slot keeps what was typed in it.
  useEffect(() => flush, [slot, flush]);
  // So does the page going or being hidden (a phone switching apps may never
  // fire `pagehide`): capturing on the window, this runs ahead of the kit's
  // own listeners, which send what is still unsent.
  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush, true);
    window.addEventListener("visibilitychange", hidden, true);
    return () => {
      window.removeEventListener("pagehide", flush, true);
      window.removeEventListener("visibilitychange", hidden, true);
    };
  }, [flush]);
  const set = useCallback(
    (text: string) => {
      setTyped({ slot, text });
      pending.current = () => save(draftOf(text, Date.now()));
      clearTimeout(timer.current);
      if (text) timer.current = setTimeout(flush, DRAFT_SAVE_MS);
      else flush();
    },
    [slot, save, flush],
  );
  return [typed?.slot === slot ? typed.text : draftText(saved, Date.now()), set];
}

/** Drops the viewer's drafts untouched for `DRAFT_TTL_MS` (they read empty
 *  already), once a page load. */
export function useDraftSweep() {
  const client = useStrutClient();
  useEffect(() => {
    if (!client.app) return;
    void client
      .run<{ state: Record<string, unknown> }>(APP_STATE_STEP, {})
      .then(({ state }) => {
        const now = Date.now();
        const stale = [...staleDrafts(state, now), ...staleSentPrds(state, now)];
        if (stale.length) return client.run(APP_STATE_STEP, { set: Object.fromEntries(stale.map((k) => [k, null])) });
      })
      .catch(() => undefined);
  }, [client]);
}

export interface ConceptHit {
  ref_id: string;
  name: string;
  description?: string;
}

/** The Concepts whose name holds `query` (`graph/find` on `Concept`), for "/". */
export function useConcepts(query: string | null) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["assistant", "concepts", query],
    enabled: query !== null,
    staleTime: 30_000,
    retry: false,
    queryFn: async () => {
      const r = await client.run<{ nodes: Array<{ ref_id: string; name?: string; properties: Record<string, unknown>; seeded?: boolean; seededRepo?: string }> }>("graph/find", {
        node_type: "Concept",
        ...(query ? { where: { name: { contains: query } } } : {}),
        orderBy: "name",
        limit: 8,
      });
      return r.nodes
        .filter((n) => !!n.name)
        .map((n) => ({
          ref_id: n.ref_id,
          name: n.name!,
          ...(typeof n.properties["description"] === "string" ? { description: n.properties["description"] } : {}),
          ...(n.seeded ? { seeded: true } : {}),
          ...(n.seededRepo ? { seededRepo: n.seededRepo } : {}),
        }));
    },
  });
}

/** The ref_id of the Concept page named exactly `name` (`graph/find`), or
 *  null when there is none — or no graph to find it in. */
export function useConceptPage(name: string | undefined) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["assistant", "concept-page", name],
    enabled: !!name,
    staleTime: 300_000,
    retry: false,
    queryFn: async () => {
      try {
        const r = await client.run<{ nodes?: Array<{ ref_id: string }> }>("graph/find", { node_type: "Concept", where: { name }, limit: 1 });
        return r.nodes?.[0]?.ref_id ?? null;
      } catch {
        return null;
      }
    },
  });
}

/** A turn: `run/launch` of the assistant on the conversation's session. */
export function useSend() {
  const client = useStrutClient();
  return useMutation({
    mutationFn: async (v: { session: string; prompt: string; context: Record<string, unknown>; model?: string; agent?: string; agentModel?: string; effort?: string; useWorkflowBuilderModel?: boolean; about?: string; wake?: boolean; files?: readonly File[] }) => {
      const attachments = v.files?.length ? await filesData(v.files, client) : undefined;
      return client.run<{ runId: string }>("run/launch", {
        workflow: ASSISTANT,
        // A coding agent's model is the turn's `input.model`; strut's own is `params.model`.
        input: { prompt: v.prompt, session: v.session, context: v.context, ...(v.agent ? { agent: v.agent, ...(v.agentModel ? { model: v.agentModel } : {}) } : {}) },
        ...modelParams(v.model ?? "", v.effort ?? "", v.useWorkflowBuilderModel ?? false),
        ...(attachments ? { attachments } : {}),
        // A new chat about a node: linked as strut writes the chat.
        ...(v.about ? { about: v.about } : {}),
        // Inside another app: Jamie answers again when a job it started ends.
        ...(v.wake ? { wake: true } : {}),
      });
    },
  });
}

/** Stop a turn that is running. */
export function useStop() {
  const client = useStrutClient();
  return useMutation({
    mutationFn: (v: { workflow: string; runId: string }) => client.run("run/cancel", v),
  });
}

/** A copy of a conversation the viewer continues here (`conversation/fork`):
 *  a tribe's, which its host alone continues, or one an admin read in
 *  Everyone (`everyone`). Answers its row. */
export function useFork() {
  const client = useStrutClient();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { session: string; everyone?: boolean }) => client.run<ConversationListItem>("conversation/fork", v),
    onSettled: () => qc.invalidateQueries({ queryKey: ["assistant", "list"] }),
  });
}

/** The viewer's linked accounts (`account/links`): every few seconds while
 *  a link challenge waits, so the link shows once Peel has signed it. */
export function useLinks(waiting: boolean) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["assistant", "links"],
    queryFn: () => client.run<AccountLinks>("account/links", {}),
    refetchInterval: waiting ? 3_000 : false,
  });
}

/** A new link challenge naming the viewer, for Peel to sign (`account/link`). */
export function useLinkOffer() {
  const client = useStrutClient();
  return useMutation({ mutationFn: () => client.run<LinkOffer>("account/link", {}) });
}

/** Removes one of the viewer's links (`account/unlink`). */
export function useUnlink() {
  const client = useStrutClient();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { account: string }) => client.run<{ removed: boolean }>("account/unlink", v),
    onSettled: () => qc.invalidateQueries({ queryKey: ["assistant", "links"] }),
  });
}

/** The time now, ticking each second until `until` (an ISO time) has come,
 *  then still: what a countdown draws. */
export function useClock(until: string | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const end = until ? Date.parse(until) : NaN;
    setNow(Date.now());
    if (Number.isNaN(end) || end <= Date.now()) return;
    const t = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= end) clearInterval(t);
    }, 1000);
    return () => clearInterval(t);
  }, [until]);
  return now;
}

/** Has `at` (an ISO time) come? Re-renders once, when it does. */
export function useReached(at: string | undefined): boolean {
  const [, bump] = useState(0);
  const end = at ? Date.parse(at) : NaN;
  const reached = !Number.isNaN(end) && end <= Date.now();
  useEffect(() => {
    if (Number.isNaN(end) || reached) return;
    // A timer longer than setTimeout's 32-bit cap fires at once: re-check then.
    const t = setTimeout(() => bump((n) => n + 1), Math.min(end - Date.now() + 50, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [end, reached]);
  return reached;
}

/** The time now (epoch ms), ticking periodically while the tab is visible so
 *  relative timestamps ("4m ago", "1h ago") stay fresh without wasting work
 *  in the background. Refreshes immediately when the tab becomes visible. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const id = setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) tick();
    }, intervalMs);
    const onVisible = () => {
      if (!document.hidden) tick();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    };
  }, [intervalMs]);
  return now;
}

/** `job/get` as Jamie reads a job, with each run's Concepts: one entry that
 *  `JobCard`, `CaptchaCard`, `PullRequestCard` and `useConversationJobs`
 *  share, so each reads it the same way. */
export function jobViewQuery(client: StrutClient, job: string) {
  return {
    queryKey: ["assistant", "job-view", job] as const,
    queryFn: () => client.run<JobView>("job/get", { job, concepts: true }),
  };
}

/** Read `job/get` for every job in the conversation (`jobViewQuery`, the
 *  entry `JobCard`'s `useJob` refetches while the job runs), so nothing is
 *  fetched twice: every job's runs and artifacts, for the artifacts panel.
 *  Folded only when a read lands: `useQueries` hands back a new array every
 *  render, and the thread renders every second while a turn's cache counts
 *  down. */
export function useConversationJobs(turns: readonly ConversationTurn[], enabled = true, extraJobs?: readonly string[]) {
  const client = useStrutClient();
  const jobIds = useMemo(() => (enabled ? conversationJobIds(turns, extraJobs) : []), [turns, enabled, extraJobs]);
  const combine = useCallback(
    (results: ReadonlyArray<{ data?: JobView }>) => {
      const map = new Map<string, JobView>();
      results.forEach((q, i) => {
        if (q.data) map.set(jobIds[i]!, q.data);
      });
      return map;
    },
    [jobIds],
  );
  const jobsById = useQueries({
    queries: jobIds.map((job) => ({
      ...jobViewQuery(client, job),
      staleTime: 5_000,
      retry: false,
    })),
    combine,
  });
  return { jobsById };
}

