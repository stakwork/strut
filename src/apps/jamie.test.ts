import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStrut, type Strut } from "../createStrut.js";
import { hostConfigFromEnv } from "../server.js";
import { MemoryRunStore, summarizeFromEvents } from "../store.js";
import { FileWorkspaceStore, WorkspaceManager } from "../workspace.js";
import { secp256k1 } from "@noble/curves/secp256k1";
import { appIdentity } from "../auth.js";
import { lnSign, stepCall } from "../test-util/public-door.js";
import { kitForTests } from "../test-util/app-kit.js";
import { treeHash } from "../version.js";
import { ORCHESTRATOR_WORKFLOW } from "../orchestrator-seed.js";
import { createRegistry } from "../steps/registry.js";
import type { StepRegistry } from "../core.js";
import type { KitLocation } from "./kit.js";
import { STEP_RUN_TOOL, buildAppTools } from "./tools.js";
import { JAMIE_APP, JAMIE_DIR, RETIRED_APP, seedJamieApp } from "./jamie-seed.js";
import { readManifest } from "./manifest.js";
import { VIEWS_APP } from "./views-seed.js";
import modelsStep from "../steps/lib/llm/models.js";
import verifyStep from "../steps/lib/job/verify.js";
import type { JobsCapability } from "../jobs.js";
import type { Conversations } from "../conversations.js";
import { BUSY_NOTICE, DEFAULT_EFFORT, DRAFT_TTL_MS, EFFORTS, NEW_CHAT, NOT_SHARED_NOTICE, composerEnterKeyHint, draftKey, draftOf, draftText, effortLockedTooltip, effortUnlockedTooltip, enterSends, modelCachePolicy, resolveEffortState, selectedModelName, turnEffort, validEffort, cacheCountdown, cacheExpired, staleDrafts, NOT_YOURS_NOTICE, readRefusal, detectSlash, groupByDay, hostPlace, insertSlash, isOwn, mayContinue, modelChoices, modelParams, newConversationId, offersConnect, agentPick, pickLabel, pickedAgent, pickedAgentModel, turnPick, ownerLabel, readsAsAdmin, sendRefusal, sentModel, signInOf, silentReply, timeLine, turnContext, wakeCarded, wakeOwnedByCard, withoutAsk, newestJobCards } from "./jamie/src/lib/chat.js";
import { appKey, artifactDownloadLink, artifactLink, artifactShareUrl, cardWord, carded, downloadableFile, evidenceOf, galleryPosition, inlineKind, openable, placeArtifact, placementOf, servedFile, servedPathOf, threadCardKey, threadCards, turnDeliverables } from "./jamie/src/lib/artifacts.js";
import { answeredSince, artifactAnswered, askedSecret, askMarkdown, canStopJob, captchaPrompt, cardTurn, conceptLink, formatTokenCount, followsLive, holdRows, isJobRunning, jobLook, jobRunWorkflow, jobTag, jobUsage, liveApp, livePicture, liveStrip, liveUsage, nextTurn, parseCaptcha, parseUsage, pastedLines, runPeer, secretAlreadySet, secretPrompt, settledChecklist, sinceWords, sortClaims, tapAt, toggleCell, tokenBreakdown } from "./jamie/src/lib/jobs.js";
import { CLEAR_P, SHIFT_WORDS, fisherP, headlineOf, shareText, shiftOf, testTotals } from "./jamie/src/lib/test-result.js";
import { keepPages, keptLine, rulePage } from "./jamie/src/lib/keep.js";
import { amountOf, isPageCard, testChangesLabel, testChangesPrompt } from "./jamie/src/lib/test-changes.js";
import { displayHost, fallbackPath, isRawUrlLabel, shortenedTitle, sidebarLinkHref, webUrlOf } from "./jamie/src/lib/link-metadata.js";
import { makeSentPrdRecord, newerSentPrdRecord, parseSentPrdRecord, prdHasNewAsk, prdSentStateKey, PRD_SENT_TTL_MS, readSentPrd, sentPrdCovers, staleSentPrds, writeSentPrd, type MinimalStorage } from "./jamie/src/lib/prd-sent.js";
import type { Prd } from "../../kit/src/folds/prd.js";
import type { AgentList, LedgerClaim, ModelCatalog } from "./jamie/src/lib/types.js";
import { canFix, canMerge, checksLine, fixLabel, fixPrompt, isPermanentPrError, prExternalLabel, prFixState, prHoverItems, prIconColor, prKey, prLive, prOf, prPill, prRefetchInterval, prSummaryState } from "./jamie/src/lib/pr.js";
import { pullRequestAt } from "../git-hosts.js";
import { acceptLook, applyDraftToEditable, conceptGraphConfig, conceptProposalTarget, inlineDocsField, isUncaughtError, isUnifiedDiffText, mergeInlineEdits, otherEdges, proposalErrorDisplay, PROPOSED_CONCEPT_ID, stepLabel, waitingFor } from "./jamie/src/lib/proposals.js";
import { attachmentShow, isImageMediaType } from "./jamie/src/lib/attachments.js";
import { nodeLabel, nodesOnce } from "./jamie/src/lib/about.js";
import { ancestorsOfRun, collectReplayRuns, conceptsReadBy, conversationDeliverables, conversationLive, conversationRuns, conversationTraceSummary, conversationTraceTree, foldEarlier, groupDeliverables, matchesTraceNode, pickDefaultReplayRun, planConcepts, runErrors, workingLine } from "./jamie/src/lib/trace.js";
import { GAP_HEADER_MS, actorDisplayName, calendarDaysBetween, formatClockTime, formatDayDivider, formatDuration, formatExactDate, formatExactDateTime, hasUserMessage, isTurnVisible, localDayKey, relativeTime, relativeTimeLong, senderLabel, turnMarkers } from "./jamie/src/lib/time.js";
import { FOR_YOU_INITIAL_CAP, NEW_CHAT_PLACEHOLDER, approvalForYouItem, buildForYouItems, candidateInboxPrs, deliverableVisualKind, firstNameOf, greetingLine, greetingParts, nextTriageSelection, prRowDetail, proposalBriefFromRecord, pruneSuppressed, timeOfDayGreeting } from "./jamie/src/lib/inbox.js";

/**
 * `strut/jamie` (plans/jamie-app.md §5): the person's assistant as a
 * first-party app strut ships — its pure parts (the turn's context, the
 * list's days, new ids, what a refused send means, "/" for a Concept, where
 * a deliverable shows, a job's card and captcha), its seed beside
 * strut/views, and the steps it calls through a whole strut as its viewer.
 */

const runs = { byJob: new Map([["j1", { workflow: "job", runId: "r-job" }]]), byRun: new Map([["r-turn", { workflow: "orchestrator", runId: "r-turn" }]]) };

describe("strut/jamie — the pure parts", () => {
  it("job token counts: parseUsage, liveUsage, jobUsage, formatTokenCount, tokenBreakdown", () => {
    assert.equal(parseUsage(undefined), undefined);
    assert.equal(parseUsage({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 }), undefined);
    const settled = { inputTokens: 12_340, cacheReadTokens: 180_200, cacheWriteTokens: 4_500, outputTokens: 3_120, totalTokens: 200_160 };
    assert.deepEqual(parseUsage(settled), settled);

    // Live updates sum latest per step id across runId and child runs before `until`, and are excluded from liveStrip tally.
    const updates = [
      { kind: "usage", at: "2026-12-17T00:00:01Z", runId: "1000", id: "1000:job/agent", detail: { inputTokens: 500, cacheReadTokens: 1_000, cacheWriteTokens: 0, outputTokens: 100, totalTokens: 1_600 } },
      { kind: "usage", at: "2026-12-17T00:00:02Z", runId: "1000", id: "1000:job/agent", detail: { inputTokens: 1_200, cacheReadTokens: 3_000, cacheWriteTokens: 400, outputTokens: 250, totalTokens: 4_850 } },
      { kind: "usage", at: "2026-12-17T00:00:03Z", runId: "1050", id: "1050:sub/agent", detail: { inputTokens: 300, cacheReadTokens: 600, cacheWriteTokens: 0, outputTokens: 50, totalTokens: 950 } },
      { kind: "usage", at: "2026-12-17T00:00:04Z", runId: "2000", id: "2000:job/agent", detail: { inputTokens: 9_999, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalTokens: 10_000 } },
    ];
    assert.deepEqual(liveUsage(updates, "1000", "2000"), {
      inputTokens: 1_500,
      cacheReadTokens: 3_600,
      cacheWriteTokens: 400,
      outputTokens: 300,
      totalTokens: 5_800,
    });
    assert.deepEqual(liveStrip(updates, "1000", undefined, "2000").tally, []);

    // jobUsage prefers settled runTotals, then detailsUsage, then live updates.
    assert.deepEqual(jobUsage({ runTotals: settled, updates, runId: "1000", until: "2000" }), settled);
    assert.deepEqual(jobUsage({ detailsUsage: settled, updates, runId: "1000", until: "2000" }), settled);
    assert.deepEqual(jobUsage({ updates, runId: "1000", until: "2000" })?.inputTokens, 1_500);

    // Formatting and hover breakdown
    assert.equal(formatTokenCount(0), "0");
    assert.equal(formatTokenCount(450), "450");
    assert.equal(formatTokenCount(12_340), "12.3k");
    assert.equal(formatTokenCount(1_460_000), "1.5M");
    assert.deepEqual(tokenBreakdown(settled), {
      input: "12.3k",
      cache: "184.7k",
      output: "3.1k",
      title: "Input: 12,340 · Cache: 184,700 (180,200 read, 4,500 write) · Output: 3,120",
    });
  });

  it("relativeTime & relativeTimeLong: full and compact labels across seconds, minutes, hours, calendar days, weeks, months, years", () => {
    const now = Date.parse("2026-12-16T11:52:00.000Z");
    assert.equal(relativeTime("2026-12-16T11:51:45.000Z", now, { timeZone: "UTC" }), "Just now");
    assert.equal(relativeTime("2026-12-16T11:51:45.000Z", now, { compact: true, timeZone: "UTC" }), "now");
    assert.equal(relativeTime("2026-12-16T11:52:30.000Z", now, { timeZone: "UTC" }), "Just now", "slight future clock skew clamps to Just now");
    assert.equal(relativeTime("2026-12-16T11:48:00.000Z", now, { timeZone: "UTC" }), "4m ago");
    assert.equal(relativeTime("2026-12-16T11:48:00.000Z", now, { compact: true, timeZone: "UTC" }), "4m");
    assert.equal(relativeTime("2026-12-16T10:32:00.000Z", now, { timeZone: "UTC" }), "1h ago");
    assert.equal(relativeTime("2026-12-16T10:32:00.000Z", now, { compact: true, timeZone: "UTC" }), "1h");
    // 45.5 hours ago (Dec 14 afternoon when now is Dec 16 morning): 2 calendar days ago, never "1d ago".
    assert.equal(relativeTime("2026-12-14T14:18:00.000Z", now, { timeZone: "UTC" }), "2d ago");
    assert.equal(relativeTime("2026-12-14T14:18:00.000Z", now, { compact: true, timeZone: "UTC" }), "2d");
    assert.equal(relativeTime("2026-12-01T10:00:00.000Z", now, { timeZone: "UTC" }), "2w ago");
    assert.equal(relativeTime("2026-09-10T10:00:00.000Z", now, { timeZone: "UTC" }), "3mo ago");
    assert.equal(relativeTime("2025-11-01T10:00:00.000Z", now, { timeZone: "UTC" }), "1y ago");
    assert.equal(relativeTime(undefined, now), undefined);
    assert.equal(relativeTime("not-a-date", now), undefined);

    assert.equal(relativeTimeLong("2026-12-16T11:51:00.000Z", now, "UTC"), "1 minute ago");
    assert.equal(relativeTimeLong("2026-12-16T11:48:00.000Z", now, "UTC"), "4 minutes ago");
    assert.equal(relativeTimeLong("2026-12-16T10:32:00.000Z", now, "UTC"), "1 hour ago");
    assert.equal(relativeTimeLong("2026-12-14T14:18:00.000Z", now, "UTC"), "2 days ago");
  });

  it("time formatters & senderLabel: zone handling, day dividers, duration, and sender names", () => {
    const now = Date.parse("2026-12-16T11:52:00.000Z");
    assert.equal(localDayKey(new Date("2026-12-16T02:00:00.000Z"), "America/New_York"), "2026-12-15");
    assert.equal(calendarDaysBetween(new Date("2026-12-14T22:00:00.000Z"), new Date("2026-12-16T01:00:00.000Z"), "UTC"), 2);
    assert.equal(formatDayDivider("2026-12-16T08:00:00.000Z", now, "UTC"), "Today");
    assert.equal(formatDayDivider("2026-12-15T18:00:00.000Z", now, "UTC"), "Yesterday");
    assert.match(formatDayDivider("2026-12-14T10:00:00.000Z", now, "UTC") ?? "", /Dec.*14|14.*Dec/);
    assert.match(formatDayDivider("2025-12-14T10:00:00.000Z", now, "UTC") ?? "", /2025/);
    assert.ok(formatExactDateTime("2026-12-16T11:48:00.000Z", "UTC")?.includes("2026"));
    assert.ok(formatExactDateTime("2026-12-16T11:48:00.000Z", "Bad/Zone")?.includes("2026"));
    assert.ok(formatExactDate("2026-12-14T10:00:00.000Z", "UTC")?.includes("2026"));
    assert.ok(formatClockTime("2026-12-16T11:48:00.000Z", "UTC"));
    assert.equal(formatDuration(4200), "4.2s");
    assert.equal(formatDuration(134_000), "2m 14s");
    assert.equal(formatDuration(3_720_000), "1h 02m");
    assert.equal(formatDuration(undefined), undefined);

    assert.equal(actorDisplayName("evanfeenstra-3b007eee77bca36abad1"), "evanfeenstra");
    assert.equal(senderLabel("evanfeenstra-3b007eee77bca36abad1", "evanfeenstra-3b007eee77bca36abad1"), "Sent by you");
    assert.equal(senderLabel("paul-a1b2c3d4e5f6a1b2", "evanfeenstra-3b007eee77bca36abad1"), "Sent by paul");
    assert.equal(senderLabel(undefined, "evan"), "Sent by you");
    assert.equal(senderLabel(undefined, "evan", { readOnly: true }), undefined);
  });

  it("turnMarkers: subtle day dividers, relative-only 15-minute gap headers, and skipping hidden silent wake turns", () => {
    const now = Date.parse("2026-12-16T11:52:00.000Z");
    const mkTurn = (runId: string, at: string, extra: Record<string, unknown> = {}) => ({
      turn: 0,
      runId,
      workflow: "orchestrator",
      at,
      status: "success",
      proposals: [],
      jobs: [],
      ...extra,
    });
    const turns = [
      mkTurn("r1", "2026-12-14T10:00:00.000Z", { prompt: "Day 1 first" }),
      // 5 min later on same day: neither day divider nor gap header
      mkTurn("r2", "2026-12-14T10:05:00.000Z", { prompt: "Day 1 quick follow-up" }),
      // Silent wake owned by carded job at 10:20: hidden, must not emit divider or reset gap clock
      mkTurn("r3", "2026-12-14T10:20:00.000Z", { wake: { job: "j1", runId: "rj1" }, text: "[silent]" }),
      // 25 min after r2 on same day: 15-minute gap header (relative-only: "2d ago")
      mkTurn("r4", "2026-12-14T10:30:00.000Z", { prompt: "Day 1 later" }),
      // Next calendar day: day divider ("Yesterday"), no redundant gap header
      mkTurn("r5", "2026-12-15T10:00:00.000Z", { prompt: "Day 2" }),
      // 20 min later on Yesterday (>24h before now): relative-only gap header ("1d ago")
      mkTurn("r5b", "2026-12-15T10:20:00.000Z", { prompt: "Day 2 later" }),
      // Today first turn: day divider ("Today")
      mkTurn("r6", "2026-12-16T10:32:00.000Z", { prompt: "Today morning" }),
      // Exactly 15 minutes later on Today: relative-only gap header ("1h ago")
      mkTurn("r7", new Date(Date.parse("2026-12-16T10:32:00.000Z") + GAP_HEADER_MS).toISOString(), { prompt: "Today +15m" }),
      // 41 minutes later on Today (24m ago): relative-only gap header ("24m ago")
      mkTurn("r8", "2026-12-16T11:28:00.000Z", { prompt: "Today recent" }),
    ];
    const carded = new Set(["j1"]);
    assert.equal(isTurnVisible(turns[2] as never, carded), false);
    const markers = turnMarkers(turns as never, now, { timeZone: "UTC", carded });
    assert.ok(markers[0]!.day && !markers[0]!.gap, "first turn gets day divider");
    assert.equal(markers[1]!.day, undefined);
    assert.equal(markers[1]!.gap, undefined, "5m gap gets no header");
    assert.deepEqual(markers[2], {}, "hidden silent wake gets no marker");
    assert.equal(markers[3]!.day, undefined);
    assert.equal(markers[3]!.gap?.label, "2d ago", "25m same-day gap shows relative time only");
    assert.ok(markers[3]!.gap?.exact.includes("2026"), "gap header keeps exact date/time tooltip");
    assert.equal(markers[4]!.day?.label, "Yesterday");
    assert.equal(markers[4]!.gap, undefined, "day change gets divider only");
    assert.equal(markers[5]!.day, undefined);
    assert.equal(markers[5]!.gap?.label, "1d ago", "yesterday gap shows relative time only");
    assert.equal(markers[6]!.day?.label, "Today");
    assert.equal(markers[6]!.gap, undefined);
    assert.equal(markers[7]!.gap?.label, "1h ago", "15m same-day gap shows relative time only without clock suffix");
    assert.equal(markers[8]!.gap?.label, "24m ago", "recent same-day gap shows relative time only without clock suffix");
    assert.ok(!markers[8]!.gap?.label.includes("·"), "gap header omits clock separator");
    assert.ok(markers[8]!.gap?.exact.includes("2026"), "recent gap header keeps exact date/time tooltip");
  });

  it("hasUserMessage: guards user bubble and timestamp against empty/missing prompt without attachments", () => {
    assert.equal(hasUserMessage({ prompt: "ok think its live" }), true);
    assert.equal(hasUserMessage({ attachments: [{ name: "a.png", mediaType: "image/png", size: 12, path: "a.png" }] }), true);
    assert.equal(hasUserMessage({}), false, "missing prompt and attachments must not render a floating timestamp");
    assert.equal(hasUserMessage({ prompt: "", attachments: [] }), false, "empty prompt and attachments render nothing");
    assert.equal(hasUserMessage({ wake: true, prompt: "internal wake" }), false, "wake turns never render a user bubble");
  });

  it("conceptsReadBy: what a run READ, in order; a page it was only given or saw in a search is left out", () => {
    const c = (ref_id: string, name: string, uses: string[]) => ({ ref_id, name, uses, at: "t" });
    const concepts = [c("c-job", "Job", ["injected"]), c("c-code", "Code Change", ["opened", "searched"]), c("c-hit", "Email", ["searched"]), c("c-pod", "Pod", ["proposed"]), c("c-orch", "Orchestrator", ["neighbors", "injected"])];
    assert.deepEqual(conceptsReadBy(concepts as never).map((x) => x.name), ["Code Change", "Pod", "Orchestrator"]);
    assert.deepEqual(conceptsReadBy(undefined), []);
  });

  it("workingLine: the newest page read or job started, in the working card's words", () => {
    const page = (name: string, at: string, uses = ["opened"]) => ({ ref_id: name, name, uses, at: `2026-12-28T10:00:${at}Z` });
    const jobs = new Map([["j1", { job: "j1", title: "Fix the login bug", runs: [{ workflow: "job", runId: "r1", status: "running", at: "2026-12-28T10:00:05Z" }] }]]);
    const line = (concepts: unknown[], started: Array<{ job: string; runId: string }> = []) => workingLine({ concepts: concepts as never, jobs: started }, jobs as never);
    assert.equal(line([]), null, "nothing yet: the card keeps its own words");
    assert.equal(line([page("Orchestrator", "00", ["injected"]), page("Email", "01", ["searched"])]), null, "a page it was only given or saw in a search is not a read");
    assert.equal(line([page("Billing", "01"), page("Refund policy", "02")]), "Reading Refund policy");
    assert.equal(line([page("Billing", "01")], [{ job: "j1", runId: "r1" }]), "Started a job: Fix the login bug");
    assert.equal(line([page("Billing", "09")], [{ job: "j1", runId: "r1" }]), "Reading Billing", "a page read after the job started");
    assert.equal(line([page("Billing", "09")], [{ job: "j2", runId: "r2" }]), "Started a job", "a job whose view has not loaded: just appeared, no title yet");
  });

  it("workingLine: what strut says the turn is doing (its newest tool call, its reply), newest of all wins", () => {
    const page = (name: string, at: string) => ({ ref_id: name, name, uses: ["opened"], at: `2026-12-28T10:00:${at}Z` });
    const doing = (text: string, at: string) => ({ text, at: `2026-12-28T10:00:${at}Z` });
    const jobs = new Map([["j1", { job: "j1", title: "Fix the login bug", runs: [{ workflow: "job", runId: "r1", status: "running", at: "2026-12-28T10:00:05Z" }] }]]);
    const line = (d: { text: string; at: string } | undefined, concepts: unknown[] = [], started: Array<{ job: string; runId: string }> = []) =>
      workingLine({ concepts: concepts as never, jobs: started, ...(d ? { doing: d } : {}) }, jobs as never);
    assert.equal(line(doing("Searching the web", "01")), "Searching the web", "a tool call alone");
    assert.equal(line(doing("Searching the web", "01"), [page("Billing", "02")]), "Reading Billing", "a page read after the call");
    assert.equal(line(doing("Reading a web page", "03"), [page("Billing", "02")]), "Reading a web page", "a call after the page");
    assert.equal(line(doing("Searching the web", "01"), [], [{ job: "j1", runId: "r1" }]), "Started a job: Fix the login bug", "a job started after the call");
    assert.equal(line(doing("Writing the reply", "07"), [page("Billing", "02")], [{ job: "j1", runId: "r1" }]), "Writing the reply", "the reply, after the page and the job");
    assert.equal(line(doing("Writing the reply", "07"), [], [{ job: "j2", runId: "r2" }]), "Started a job", "a job just appeared is newest");
    assert.equal(line(undefined, [page("Billing", "02")]), "Reading Billing", "no doing: as before");
  });

  it("planConcepts: each read under the plan step under way then; read before any plan, before it", () => {
    const c = (name: string, step?: string, uses = ["opened"]) => ({ ref_id: `c-${name}`, name, uses, at: "t", ...(step ? { step } : {}) });
    const items = [
      { text: "Find the repository", state: "done" as const },
      { text: "Make the change", state: "doing" as const },
      { text: "Open the pull request", state: "todo" as const },
    ];
    const concepts = [c("Code Change"), c("Job", undefined, ["injected"]), c("strut workspace", "Find the repository"), c("Pod", "Make the change"), c("Architecture Principles", "Make the change"), c("Old", "A step since reworded")];
    const plan = planConcepts(items, concepts as never);
    assert.deepEqual(plan.before.map((x) => x.name), ["Code Change"], "given pages are not reads");
    assert.deepEqual(plan.steps.map((s) => [s.text, s.state, s.concepts.map((x) => x.name)]), [
      ["Find the repository", "done", ["strut workspace"]],
      ["Make the change", "doing", ["Pod", "Architecture Principles"]],
      ["Open the pull request", "todo", []],
      // A step the newest plan no longer names keeps its reads, at the end.
      ["A step since reworded", undefined, ["Old"]],
    ]);
    // No plan at all (the orchestrator's, or a job's before it set one out): everything before it.
    assert.deepEqual(planConcepts([], [c("Code Change")] as never), { before: [c("Code Change")], steps: [] });
  });

  it("foldEarlier: an earlier turn's steps fold only when every one is done", () => {
    const step = (text: string, state: "todo" | "doing" | "done", earlier = false) => ({ text, state, ...(earlier ? { earlier } : {}), concepts: [] });
    const now = [step("Find where it would go on iPhone", "doing"), step("Write the answer", "todo")];
    const done = [step("Read PR", "done", true), step("Write the review", "done", true)];
    assert.deepEqual(foldEarlier([...done, ...now]), { earlier: done, steps: now });
    const stopped = [step("Read PR", "done", true), step("Write the review", "todo", true)];
    assert.deepEqual(foldEarlier([...stopped, ...now]), { earlier: [], steps: [...stopped, ...now] }, "one left undone keeps them all in the list");
    assert.deepEqual(foldEarlier(now), { earlier: [], steps: now });
    assert.deepEqual(foldEarlier(done), { earlier: [], steps: done }, "never folds the whole list away");
    // The flag reaches a plan step from the checklist.
    assert.equal(planConcepts([{ text: "Read PR", state: "done", earlier: true }], []).steps[0]!.earlier, true);
  });

  it("conversationLive: a turn in flight, or a run of one of its jobs", () => {
    const turn = (status: string) => ({ turn: 0, runId: "r", workflow: "orchestrator", at: "", status, proposals: [], jobs: [] });
    const job = (status: string) => new Map([["j1", { job: "j1", runs: [{ workflow: "job", runId: "r-j1", status }] }]]);
    assert.equal(conversationLive([turn("success")] as never, job("success") as never), false);
    assert.equal(conversationLive([turn("running")] as never), true);
    assert.equal(conversationLive([turn("success")] as never, job("running") as never), true);
  });

  it("conversationDeliverables collects and deduplicates turn + child job artifacts newest first", () => {
    const turns = [
      {
        turn: 0,
        runId: "r-1",
        workflow: "orchestrator",
        at: "2026-12-07T10:00:00Z",
        status: "success",
        proposals: [],
        jobs: [{ job: "j1", runId: "r-j1", workflow: "job" }],
        artifacts: [{ id: "notes", kind: "markdown", title: "Notes v1", url: "/jobs/j1/files/notes.md" }],
      },
      {
        turn: 1,
        runId: "r-2",
        workflow: "orchestrator",
        at: "2026-12-07T10:05:00Z",
        status: "success",
        proposals: [],
        jobs: [],
        delivered: [{ job: "j1", runId: "r-j1", workflow: "job", artifacts: [{ id: "notes", kind: "markdown", title: "Notes v2", url: "/jobs/j1/files/notes.md" }, { id: "pr", kind: "pull_request", title: "Fix PR", url: "https://github.com/stakwork/strut/pull/99" }] }],
      },
    ];
    const jobsById = new Map([
      [
        "j1",
        {
          job: "j1",
          title: "Fix login bug",
          runs: [{ workflow: "job", runId: "r-j1", status: "success" }],
          artifacts: [
            { id: "notes", kind: "markdown", title: "Notes v2", url: "/jobs/j1/files/notes.md", runId: "r-j1" },
            { id: "shot", kind: "image", title: "Login screenshot", url: "/jobs/j1/files/shots/001.png", runId: "r-j1" },
          ],
        },
      ],
    ]);
    const { items, runs: convRuns } = conversationDeliverables(turns, jobsById);
    assert.deepEqual(items.map((x) => [x.item.artifact.title, x.turn]), [
      ["Login screenshot", 2],
      ["Fix PR", 2],
      ["Notes v2", 2],
    ]);
    assert.deepEqual(convRuns.byJob.get("j1"), { workflow: "job", runId: "r-j1" });
    assert.deepEqual(items.map((x) => x.jobTitle), ["Fix login bug", "Fix login bug", "Fix login bug"]);
  });

  it("conversationRuns: the trace's runs oldest first — Jamie's turns, each job's own turns numbered, what a job's turn launched under it", () => {
    const turn = (n: number, runId: string, at: string, extra: Record<string, unknown> = {}) => ({ turn: n, runId, workflow: "orchestrator", at, status: "success", proposals: [], jobs: [], ...extra });
    const turns = [
      turn(0, "1000", "2026-12-07T10:00:00Z", { prompt: "Fix the login bug", jobs: [{ job: "j1", runId: "1010", workflow: "job" }] }),
      turn(1, "3000", "2026-12-07T10:30:00Z", { wake: { job: "j1", runId: "1010" }, delivered: [{ job: "j1", runId: "1010", workflow: "job", artifacts: [] }] }),
      turn(2, "4000", "2026-12-07T10:40:00Z", { prompt: "Also the signup page", jobs: [{ job: "j1", runId: "4010", workflow: "job" }, { job: "j2", runId: "4020", workflow: "builder" }] }),
    ];
    const jobsById = new Map([
      [
        "j1",
        {
          job: "j1",
          title: "Fix login bug",
          // Newest first, as job/get lists them; the browser run was launched by the first turn.
          runs: [
            { workflow: "job", runId: "4010", status: "running", at: "2026-12-07T10:40:05Z" },
            { workflow: "browser-explore", runId: "1020", status: "success", at: "2026-12-07T10:05:00Z", parentRunId: "1010" },
            { workflow: "job", runId: "1010", status: "success", at: "2026-12-07T10:00:05Z" },
          ],
        },
      ],
    ]);
    // j2 is not read yet: the run its turn names.
    assert.deepEqual(
      conversationRuns(turns as never, jobsById as never).map((r) => [r.runId, r.workflow, r.job ?? null, r.turn, r.status ?? null, !!r.child, r.prompt ?? (r.wake ? "wake" : null)]),
      [
        ["1000", "orchestrator", null, 1, "success", false, "Fix the login bug"],
        ["1010", "job", "j1", 1, "success", false, null],
        ["1020", "browser-explore", "j1", 1, "success", true, null],
        ["3000", "orchestrator", null, 2, "success", false, "wake"],
        ["4000", "orchestrator", null, 3, "success", false, "Also the signup page"],
        // At the turn that names it, before j1's run, which started 5 s into that turn.
        ["4020", "builder", "j2", 1, null, false, null],
        ["4010", "job", "j1", 2, "running", false, null],
      ],
    );
    assert.equal(conversationRuns(turns as never, jobsById as never).find((r) => r.runId === "1010")?.jobTitle, "Fix login bug");
    assert.deepEqual(conversationRuns([]), []);
  });

  it("conversationTraceTree: nests spawned jobs under their Jamie turn, child runs under their job turn, and attaches deliverables, claims, proposals, and summary", () => {
    const turn = (n: number, runId: string, at: string, extra: Record<string, unknown> = {}) => ({
      turn: n,
      runId,
      workflow: "orchestrator",
      at,
      status: "success",
      proposals: [],
      jobs: [],
      ...extra,
    });
    const prArt = { id: "pr", kind: "pull_request", title: "Fix login", url: "https://github.com/stakwork/strut/pull/99", runId: "1010" };
    const ownArt = { id: "note", kind: "markdown", title: "Summary note" };
    const claim = { id: "cl-1", text: "Login works", status: "supported", assertedOnly: false, unverified: 0, checks: [] };
    const proposal = { id: "p-1", step: "knowledge/edit-page", title: "Edit Concept", status: "pending", url: "/p/1", createdAt: "2026-12-07T10:00:02Z" };
    // Passed newest-first (as conversation/get returns them) to verify chronological sorting.
    const turns = [
      turn(2, "4000", "2026-12-07T10:40:00Z", {
        prompt: "Also signup",
        jobs: [
          { job: "j1", runId: "4010", workflow: "job" },
          { job: "j2", runId: "4020", workflow: "builder" },
        ],
        details: { startedAt: "2026-12-07T10:40:00Z", finishedAt: "2026-12-07T10:40:04Z", durationMs: 4000, tokens: 500, cost: 0.01, modelCalls: 1 },
      }),
      turn(1, "3000", "2026-12-07T10:30:00Z", {
        wake: { job: "j1", runId: "1010" },
        delivered: [{ job: "j1", runId: "1010", workflow: "job", artifacts: [prArt] }],
        details: { startedAt: "2026-12-07T10:30:00Z", finishedAt: "2026-12-07T10:30:02Z", durationMs: 2000, tokens: 300, cost: 0.005, modelCalls: 1 },
      }),
      turn(0, "1000", "2026-12-07T10:00:00Z", {
        prompt: "Fix login",
        jobs: [{ job: "j1", runId: "1010", workflow: "job" }],
        artifacts: [ownArt],
        proposals: [proposal],
        details: { startedAt: "2026-12-07T10:00:00Z", finishedAt: "2026-12-07T10:00:03Z", durationMs: 3000, tokens: 400, cost: 0.008, modelCalls: 1 },
      }),
    ];
    const jobsById = new Map([
      [
        "j1",
        {
          job: "j1",
          title: "Fix login bug",
          runs: [
            { workflow: "job", runId: "4010", status: "running", at: "2026-12-07T10:40:05Z" },
            { workflow: "browser-explore", runId: "1020", status: "error", at: "2026-12-07T10:05:00Z", parentRunId: "1010", durationMs: 5000 },
            {
              workflow: "job",
              runId: "1010",
              status: "success",
              at: "2026-12-07T10:00:05Z",
              details: { startedAt: "2026-12-07T10:00:05Z", finishedAt: "2026-12-07T10:00:25Z", durationMs: 20000, tokens: 2000, cost: 0.05, modelCalls: 4 },
            },
          ],
          artifacts: [prArt],
          claims: [claim],
        },
      ],
    ]);

    const tree = conversationTraceTree(turns as never, jobsById as never);
    // 3 top-level Jamie turns, chronologically ordered.
    assert.deepEqual(
      tree.map((n) => [n.run.runId, n.run.turn, n.children.map((c) => c.run.runId)]),
      [
        ["1000", 1, ["1010"]],
        ["3000", 2, []],
        ["4000", 3, ["4020", "4010"]],
      ],
    );
    // Turn 1 carries its own deliverables, proposals, and turnData.
    assert.equal(tree[0]!.turnData?.runId, "1000");
    assert.deepEqual(tree[0]!.deliverables.map((a) => a.id), ["note"]);
    assert.deepEqual(tree[0]!.proposals.map((p) => p.id), ["p-1"]);

    // Job j1 turn 1 (1010) is nested under Jamie turn 1, with browser-explore (1020) nested under it.
    const j1t1 = tree[0]!.children[0]!;
    assert.equal(j1t1.run.jobTitle, "Fix login bug");
    assert.equal(j1t1.jobView?.job, "j1");
    assert.deepEqual(j1t1.deliverables.map((a) => a.id), ["pr"]);
    assert.deepEqual(j1t1.claims, []); // Claims attach to the newest own run of the job (4010).
    assert.deepEqual(j1t1.children.map((c) => [c.run.runId, c.run.workflow, !!c.run.child]), [["1020", "browser-explore", true]]);

    // Job j1 turn 2 (4010) carries the job's current claims; j2 (4020) is nested under Jamie turn 3 even before job/get loads.
    const j1t2 = tree[2]!.children.find((c) => c.run.runId === "4010")!;
    assert.deepEqual(j1t2.claims.map((c) => c.id), ["cl-1"]);
    const j2t1 = tree[2]!.children.find((c) => c.run.runId === "4020")!;
    assert.equal(j2t1.run.job, "j2");
    assert.equal(j2t1.jobView, undefined);

    // Summary totals roll up across the whole causal tree.
    const sum = conversationTraceSummary(tree);
    assert.deepEqual(sum, {
      turns: 3,
      jobs: 2,
      runs: 7,
      durationMs: 34000,
      tokens: 3200,
      cost: 0.073,
      modelCalls: 7,
      errors: 1,
      retries: 0,
      live: true,
    });
    assert.deepEqual(conversationTraceTree([]), []);

    // Filter pills & search matching across the causal tree.
    assert.equal(matchesTraceNode(tree[0]!, "all", ""), true);
    assert.equal(matchesTraceNode(tree[0]!, "jobs", ""), true, "parent matches Jobs filter via nested job child");
    assert.equal(matchesTraceNode(tree[1]!, "jobs", ""), false, "turn with no nested job excluded by Jobs filter");
    assert.equal(matchesTraceNode(tree[0]!, "errors", ""), true, "matches error via nested child browser-explore");
    assert.equal(matchesTraceNode(tree[1]!, "errors", ""), false, "turn with no errors excluded by Errors filter");
    assert.equal(matchesTraceNode(tree[0]!, "all", "login bug"), true, "search matches nested job title");
    assert.equal(matchesTraceNode(tree[1]!, "all", "login bug"), false);
  });

  it("conversationTraceTree preserves turn details.compactions and merges earlier paged turns in chronological order", () => {
    const makeTurn = (turn: number, runId: string, compactions?: number): ConversationTurn => ({
      turn,
      workflow: "orchestrator",
      runId,
      at: new Date(Date.UTC(2026, 11, 17, 10, turn)).toISOString(),
      status: "success",
      prompt: `Prompt ${turn + 1}`,
      proposals: [],
      jobs: [],
      details: {
        startedAt: new Date(Date.UTC(2026, 11, 17, 10, turn)).toISOString(),
        finishedAt: new Date(Date.UTC(2026, 11, 17, 10, turn, 5)).toISOString(),
        durationMs: 5000,
        tokens: 1000,
        cost: 0.01,
        ...(compactions ? { compactions } : {}),
      },
    });
    const latestWindow = [makeTurn(30, "r31", 1), makeTurn(31, "r32")];
    const initialTree = conversationTraceTree(latestWindow);
    assert.equal(conversationTraceSummary(initialTree).turns, 2);
    assert.equal(initialTree[0]!.turnData?.details?.compactions, 1);
    assert.equal(initialTree[1]!.turnData?.details?.compactions, undefined);

    // Prepending an earlier page keeps chronological turn ordering and updates summary totals.
    const withOlder = conversationTraceTree([makeTurn(28, "r29"), makeTurn(29, "r30", 2), ...latestWindow]);
    assert.deepEqual(withOlder.map((n) => n.run.turn), [29, 30, 31, 32]);
    assert.equal(conversationTraceSummary(withOlder).turns, 4);
    assert.equal(withOlder[1]!.turnData?.details?.compactions, 2);
  });

  it("runErrors: a settled run's failed steps and retries count before its card is opened", () => {
    const at = "2026-12-07T10:00:00Z";
    const details = (extra: Record<string, unknown> = {}) => ({ startedAt: at, finishedAt: at, durationMs: 1000, ...extra });
    const turn = (n: number, runId: string, extra: Record<string, unknown>) =>
      ({ turn: n, runId, workflow: "orchestrator", at, status: "success", proposals: [], jobs: [], ...extra });
    const tree = conversationTraceTree([
      // Succeeded, but a tool call failed and a step retried: nothing opened.
      turn(0, "1000", { details: details({ errors: 2, retries: 1 }) }),
      // Succeeded cleanly.
      turn(1, "2000", { details: details() }),
      // Failed with no counted step (cut off): still one error.
      turn(2, "3000", { status: "error", error: "stopped", details: details() }),
      // Still going: no details yet.
      turn(3, "4000", { status: "running" }),
    ] as never);
    const [failedTools, clean, failedRun, running] = tree;

    assert.deepEqual(runErrors(failedTools!), { errors: 2, retries: 1 });
    assert.deepEqual(runErrors(clean!), { errors: 0, retries: 0 });
    assert.deepEqual(runErrors(failedRun!), { errors: 1, retries: 0 });
    assert.equal(matchesTraceNode(failedTools!, "errors", ""), true, "in the Errors filter unopened");
    assert.equal(matchesTraceNode(clean!, "errors", ""), false);

    // A settled run keeps its details' counts once opened; a running one takes its loaded timeline's.
    const meta = { "1000": { errors: 5, retries: 0 }, "4000": { errors: 1, retries: 2 } };
    assert.deepEqual(runErrors(failedTools!, meta["1000"]), { errors: 2, retries: 1 });
    assert.deepEqual(runErrors(running!), { errors: 0, retries: 0 });
    assert.deepEqual(runErrors(running!, meta["4000"]), { errors: 1, retries: 2 });

    const sum = conversationTraceSummary(tree, meta);
    assert.equal(sum.errors, 4);
    assert.equal(sum.retries, 3);
  });

  it("groupDeliverables: the artifacts index, a section per job under its title and one for Jamie's own, ordered by their newest", () => {
    const d = (title: string, job?: string, jobTitle?: string) => ({
      item: { artifact: { id: title, title }, ...(job ? { job } : {}) },
      turn: 1,
      runId: "r",
      ...(jobTitle ? { jobTitle } : {}),
    });
    const groups = groupDeliverables([d("Page", "j2", "Landing page"), d("Summary"), d("Plan", "j1", "Onboarding plan"), d("Notes", "j2", "Landing page"), d("Old", "j3")]);
    assert.deepEqual(
      groups.map((g) => [g.label, g.items.map((x) => x.item.artifact.title)]),
      [
        ["Landing page", ["Page", "Notes"]],
        ["From Jamie", ["Summary"]],
        ["Onboarding plan", ["Plan"]],
        ["Job j3", ["Old"]],
      ],
    );
  });

  it("with an ask, the reply drops its closing question and request sentences, so the question shows once, in its box", () => {
    const plan = "Here's my plan:\n\n- **Pay:** $4 per visit. Please change this if you want.";
    const ask = "Does the plan work for you? Please send the names of your 6 shops.";
    // What the model wrote in real runs, the question again at the end of the reply.
    assert.equal(withoutAsk(`${plan}\n\nIs $4 per visit right, and do you want "any time" rather than a weekly round? I'd also need the names of your 6 shops.`, ask), plan);
    assert.equal(withoutAsk(`${plan}\n\nI need two things from you: the names and addresses of your 6 shops, and whether $4 is right.`, ask), plan);
    assert.equal(withoutAsk(`${plan}\n\nIs that OK, or what would you change?`, ask), plan);
    assert.equal(withoutAsk(`${plan}\n\nTwo things I need from you: the names of the 6 shops, and whether $4 suits you.`, ask), plan);
    assert.equal(
      withoutAsk(`${plan}\n\nI need one thing from you. Please attach the spreadsheet, with the shop name and phone number. Also tell me whether workers should say anything specific, such as a short pitch.`, ask),
      plan,
    );
    // And one that tells them how to answer.
    assert.equal(
      withoutAsk(`${plan}\n\nTo build it I need two things from you: your spreadsheet (attach it, or tell me the column names), and a couple of lines on what the caller should say. Reply "yes" with those, or change anything above.`, ask),
      plan,
    );
    // Only the CLOSING asks: a statement before them stays.
    assert.equal(withoutAsk("Built it. The pay is $4. Want me to change it?", ask), "Built it. The pay is $4.");
    // Left as it is: no ask; a reply that does not ask; a list; one that would be empty.
    assert.equal(withoutAsk(`${plan}\n\nIs that OK?`, undefined), `${plan}\n\nIs that OK?`);
    const done = `${plan}\n\nAfter it's built, you'll approve the pay and put the worker page online.`;
    assert.equal(withoutAsk(done, ask), done);
    assert.equal(withoutAsk(plan, ask), plan, "a list ends it: never cut");
    assert.equal(withoutAsk("Which repo?", ask), "Which repo?", "never an empty reply");
  });

  it("askMarkdown prefixes a job's ask inline for prose and on its own paragraph before a markdown block", () => {
    assert.equal(askMarkdown("Which **repo**?"), "**Asks:** Which **repo**?");
    assert.equal(askMarkdown("  Pick one:\n\n1. A\n2. B"), "**Asks:** Pick one:\n\n1. A\n2. B");
    assert.equal(askMarkdown("1. **First**\n2. **Second**"), "**Asks:**\n\n1. **First**\n2. **Second**");
    assert.equal(askMarkdown("- item one\n- item two"), "**Asks:**\n\n- item one\n- item two");
    assert.equal(askMarkdown("> quoted"), "**Asks:**\n\n> quoted");
    assert.equal(askMarkdown("## Choices\n- a"), "**Asks:**\n\n## Choices\n- a");
  });

  it("a turn's context: the time where the person is, then where the reply is read; UTC for a bad zone", () => {
    const now = new Date("2026-11-04T14:02:00Z");
    // Hive's format (`orchestratorContextLine`); ICU puts a comma after the weekday or not.
    assert.match(timeLine(now, "Europe/London"), /^Wed,? 4 Nov 2026, 14:02, Europe\/London\. $/);
    assert.match(timeLine(now, "Not/AZone"), /^Wed,? 4 Nov 2026, 14:02, UTC\. $/);
    assert.match(timeLine(now), /, UTC\. $/);
    const c = turnContext(now, "America/New_York");
    assert.equal(c.timeZone, "America/New_York");
    assert.match(c.line, /^Wed,? 4 Nov 2026, 09:02, America\/New_York\. /);
    assert.ok(c.line.endsWith(c.where), "`line` carries the medium too: a person's turn reads `line` alone");
    assert.match(c.where, /assistant app/);
    assert.equal(turnContext(now).timeZone, undefined);
  });

  it("the list's days: Today, Yesterday, a date, in the order the rows came", () => {
    const now = new Date(2026, 10, 4, 15, 0);
    const at = (d: number, h = 9) => new Date(2026, 10, d, h).toISOString();
    const groups = groupByDay([{ updatedAt: at(4, 14) }, { updatedAt: at(4, 8) }, { updatedAt: at(3) }, { updatedAt: at(1) }, { updatedAt: "nope" }], now);
    assert.deepEqual(groups.map((g) => [g.label === "Today" || g.label === "Yesterday" || g.label === "Earlier" ? g.label : "date", g.items.length]), [
      ["Today", 2],
      ["Yesterday", 1],
      ["date", 1],
      ["Earlier", 1],
    ]);
  });

  it("a new conversation is the viewer's own: <viewer>/<12 hex>", () => {
    let i = 0;
    const id = newConversationId("alice", () => (i++ % 16) / 16);
    assert.equal(id, "alice/0123456789ab");
    assert.ok(isOwn(id, "alice"));
    assert.ok(isOwn("alice", "alice"));
    assert.ok(!isOwn("alicex/1", "alice"));
    assert.ok(!isOwn("c-hive-123", "alice"), "a Hive conversation's bare id");
    assert.ok(!isOwn("alice/1", undefined));
  });

  it("the composer's drafts: one per chat and one for New chat, empty dropped, a month untouched read empty and swept", () => {
    const now = Date.UTC(2026, 11, 4);
    assert.equal(draftKey(NEW_CHAT), "draft:new");
    assert.equal(draftKey("alice/0123456789ab"), "draft:alice/0123456789ab", "a conversation's id never collides with New chat's");
    assert.deepEqual(draftOf("hi", now), { text: "hi", at: now });
    assert.equal(draftOf("", now), undefined, "text deleted is no draft: its key is removed");
    assert.equal(draftText({ text: "hi", at: now - 1000 }, now), "hi");
    assert.equal(draftText({ text: "hi", at: now - DRAFT_TTL_MS }, now), "", "untouched 30 days");
    for (const bad of [undefined, null, "hi", { text: "hi" }, { at: now }]) assert.equal(draftText(bad, now), "");
    const state = {
      model: "x",
      chatsHidden: true,
      "draft:new": { text: "fresh", at: now - 60_000 },
      "draft:alice/1": { text: "old", at: now - DRAFT_TTL_MS - 1 },
      "draft:alice/2": "not a draft",
    };
    assert.deepEqual(staleDrafts(state, now), ["draft:alice/1", "draft:alice/2"], "only drafts, and only those reading empty");
  });

  it("what a refused send means: busy, another person's conversation, else the error", () => {
    assert.deepEqual(sendRefusal("step_run: session_busy: alice/c1 is mid-turn"), { kind: "busy", text: BUSY_NOTICE });
    assert.deepEqual(sendRefusal('step_run: conversation_not_yours: "c-1" is another person\'s conversation'), { kind: "not-yours", text: NOT_YOURS_NOTICE });
    assert.deepEqual(sendRefusal("boom"), { kind: "error", text: "boom" });
    assert.equal(readRefusal('No conversation "bob/1a2b" (or not yours to read)'), NOT_SHARED_NOTICE, "a link to a chat not shared with you");
    assert.equal(readRefusal('step_run: No conversation "bob/1a2b" (or not yours to read)'), NOT_SHARED_NOTICE);
    assert.equal(readRefusal("fetch failed"), null, "any other error is shown as it is");
    assert.ok(silentReply(" [silent]\n"));
    assert.ok(!silentReply("Done."));
  });

  it("wakeOwnedByCard: a wake for carded job(s) that stopped with an ask lets the JobCard own the question and hides redundant wake text/ask", () => {
    const carded = new Set(["j-1", "j-2"]);
    const base = { jobs: [], proposals: [] };
    assert.equal(wakeCarded({ job: "j-1", runId: "r-1" }, carded), true);
    assert.equal(wakeCarded({ job: "j-3", runId: "r-3" }, carded), false);
    assert.equal(wakeCarded(true, carded), false);
    assert.equal(wakeOwnedByCard({ ...base, wake: { job: "j-1", runId: "r-1" }, wakeAsked: true }, carded), true, "single carded job with ask");
    assert.equal(
      wakeOwnedByCard({ ...base, wake: { job: "j-1", runId: "r-1", also: [{ job: "j-2", runId: "r-2" }] }, wakeAsked: true }, carded),
      true,
      "batch of carded jobs all with ask",
    );
    assert.equal(wakeOwnedByCard({ ...base, wake: { job: "j-1", runId: "r-1" } }, carded), false, "job finished without an ask: summary still shows");
    assert.equal(wakeOwnedByCard({ ...base, wake: { job: "j-3", runId: "r-3" }, wakeAsked: true }, carded), false, "uncarded job: no card to own the ask");
    assert.equal(wakeOwnedByCard({ ...base, wake: true, wakeAsked: true }, carded), false, "unmarked wake: cannot confirm a card");
    assert.equal(
      wakeOwnedByCard({ wake: { job: "j-1", runId: "r-1" }, wakeAsked: true, jobs: [{ job: "j-1", runId: "r-2" }], proposals: [] }, carded),
      false,
      "wake continued the job: keep its one-line update",
    );
    assert.equal(
      wakeOwnedByCard({ wake: { job: "j-1", runId: "r-1" }, wakeAsked: true, jobs: [], proposals: [{ id: "p-1", step: "knowledge/edit-page", status: "pending", createdAt: "2026-01-01T00:00:00Z" }] }, carded),
      false,
      "wake proposed something: keep its reply",
    );
    assert.equal(wakeOwnedByCard({ ...base, wakeAsked: true }, carded), false, "not a wake turn");
  });

  it("a turn its coding agent refused until the person signs in: the agent and the command, as acp/prompt words it", () => {
    assert.deepEqual(signInOf("sign_in: Claude Code is not signed in. Run `claude auth login` in a terminal, then try again."), {
      agent: "Claude Code",
      command: "claude auth login",
    });
    assert.deepEqual(
      signInOf("sign_in: Claude Code is not signed in. Run `npx -y @agentclientprotocol/claude-agent-acp@0.119.2 --cli auth login --claudeai` in a terminal, then try again."),
      { agent: "Claude Code", command: "npx -y @agentclientprotocol/claude-agent-acp@0.119.2 --cli auth login --claudeai" },
    );
    assert.deepEqual(signInOf("sign_in: Codex is not signed in. Sign in to it (API Key or ChatGPT), then try again."), { agent: "Codex" }, "no command to run");
    assert.equal(signInOf("acp: Authentication required"), null);
    assert.equal(signInOf("no_login: claude has no model login in a sandbox"), null);
    assert.equal(signInOf(undefined), null);
  });

  it("an admin's Everyone: whose a row is, which open as a reader, and which a reader may still continue", () => {
    assert.equal(ownerLabel({ id: "carol/c1", startedBy: "carol" }), "carol");
    assert.equal(ownerLabel({ id: "root/fork", startedBy: "carol" }), "root", "a fork's first turns are its source's: the id says whose it is");
    assert.equal(ownerLabel({ id: "hive-1", startedBy: "dave" }), "dave", "a bare id: who started it");
    assert.equal(ownerLabel({ id: "host/sphinx/abc", host: "sphinx", startedBy: "alice" }), "alice");
    assert.equal(ownerLabel({ id: "host/sphinx/abc", host: "sphinx" }), "a Sphinx tribe", "a host's with no one named: where it is continued");
    assert.equal(ownerLabel({ id: "hive-2" }), "");
    assert.equal(readsAsAdmin({ id: "carol/c1", startedBy: "carol" }, "root"), true);
    assert.equal(readsAsAdmin({ id: "root/c1" }, "root"), false, "their own id");
    assert.equal(readsAsAdmin({ id: "hive-1", startedBy: "root" }, "root"), false, "one they started");
    const view = (participants: string[], shared?: true) => ({ conversation: shared ? { shared } : {}, participants });
    assert.equal(mayContinue(view(["carol"]), "carol/c1", "root"), false, "someone else's: read-only");
    assert.equal(mayContinue(view(["carol", "root"]), "carol/c1", "root"), true, "one they took a turn in");
    assert.equal(mayContinue(view(["carol"], true), "carol/c1", "root"), true, "a shared one");
    assert.equal(mayContinue(view([]), "root/c1", "root"), true, "their own id");
  });

  it('"/" opens a Concept at the start of a word only, and the pick replaces what was typed', () => {
    assert.deepEqual(detectSlash("look at /Car", 12), { start: 8, query: "Car" });
    assert.deepEqual(detectSlash("/", 1), { start: 0, query: "" });
    assert.equal(detectSlash("https://x.com/a", 15), null, "inside a URL");
    assert.equal(detectSlash("a/b", 3), null, "inside a path");
    assert.equal(detectSlash("/Car x", 6), null, "a space after it closed it");
    const t = detectSlash("see /car please", 8)!;
    assert.deepEqual(insertSlash("see /car please", t, "Cardiology"), { text: "see /Cardiology  please", caret: 16 });
  });

  it("a turn's pick: the remembered one while listed; Default only when its model can run, else the first agent; a started conversation keeps its agent", () => {
    const agents: AgentList = { agents: [{ name: "claude", title: "Claude Code", available: true }, { name: "codex", title: "Codex", available: false }] };
    const keyed: ModelCatalog = { default: "anthropic/claude-opus-5-5", models: [{ name: "anthropic/claude-opus-5-5", provider: "anthropic", modelId: "claude-opus-5-5", default: true, available: true }] };
    const keyless: ModelCatalog = { default: "anthropic/claude-opus-5-5", models: [{ name: "anthropic/claude-opus-5-5", provider: "anthropic", modelId: "claude-opus-5-5", default: true, available: false }] };
    assert.equal(turnPick("", null, keyed, agents), "", "Default runs on the server's model");
    assert.equal(turnPick("", null, keyless, agents), "agent:claude", "no key: the person's own agent");
    assert.equal(turnPick("agent:claude", null, keyed, agents), "agent:claude");
    assert.equal(turnPick("agent:codex", null, keyed, agents), "", "an agent that cannot start here is Default");
    assert.equal(turnPick("agent:codex", null, keyless, agents), "agent:claude");
    assert.equal(turnPick("anthropic/claude-opus-5-5", null, keyed, agents), "anthropic/claude-opus-5-5");
    assert.equal(turnPick("agent:claude", null, undefined, agents), "agent:claude", "until the lists are read, the pick stands");
    // Started: strut holds a conversation on an agent to it; one on strut's own takes a model, never an agent.
    assert.equal(turnPick("anthropic/claude-opus-5-5", { agent: "claude" }, keyed, agents), "");
    assert.equal(turnPick("agent:claude", {}, keyed, agents), "");
    assert.equal(turnPick("agent:claude:opus", {}, keyed, agents), "");
    assert.equal(turnPick("anthropic/claude-opus-5-5", {}, keyed, agents), "anthropic/claude-opus-5-5");
  });

  it("a coding agent's model: picked with the agent, kept on its conversation, its default once the agent no longer offers it", () => {
    const agents: AgentList = { agents: [{ name: "claude", title: "Claude Code", available: true }, { name: "codex", title: "Codex", available: true }] };
    const keyed: ModelCatalog = { default: "anthropic/claude-opus-5-5", models: [{ name: "anthropic/claude-opus-5-5", provider: "anthropic", modelId: "claude-opus-5-5", default: true, available: true }] };
    const offered = { claude: { models: [{ id: "opus", name: "Opus 5.5" }, { id: "sonnet", name: "Sonnet 5.5" }] } };
    assert.equal(agentPick("claude", "opus"), "agent:claude:opus");
    assert.equal(agentPick("claude"), "agent:claude");
    assert.equal(pickedAgent("agent:claude:opus"), "claude");
    assert.equal(pickedAgentModel("agent:claude:opus"), "opus");
    assert.equal(pickedAgentModel("agent:claude:claude-opus-4-6[1m]"), "claude-opus-4-6[1m]");
    assert.equal(pickedAgentModel("agent:claude"), "", "the agent's own default");
    assert.equal(pickedAgentModel("anthropic/claude-opus-5-5"), "");
    // Before the first message.
    assert.equal(turnPick("agent:claude:opus", null, keyed, agents, offered), "agent:claude:opus");
    assert.equal(turnPick("agent:claude:opus", null, keyed, agents), "agent:claude:opus", "until its models are read, the pick stands");
    assert.equal(turnPick("agent:claude:gone", null, keyed, agents, offered), "agent:claude", "no longer offered: the agent's default");
    assert.equal(turnPick("agent:claude:opus", null, keyed, { agents: [{ name: "claude", title: "Claude Code", available: false }] }, offered), "", "the agent can't start here");
    // On a conversation an agent holds: its own picks, its model the person's to change; another agent's is its default.
    assert.equal(turnPick("agent:claude:sonnet", { agent: "claude" }, keyed, agents, offered), "agent:claude:sonnet");
    assert.equal(turnPick("agent:claude", { agent: "claude" }, keyed, agents, offered), "agent:claude");
    assert.equal(turnPick("agent:codex:gpt-5.5", { agent: "claude" }, keyed, agents, offered), "");
    assert.equal(turnPick("agent:claude:gone", { agent: "claude" }, keyed, agents, offered), "agent:claude");
    // What the chip says.
    assert.equal(pickLabel("agent:claude:opus", keyed, agents, offered), "Claude Code · Opus 5.5");
    assert.equal(pickLabel("agent:claude:opus", keyed, agents), "Claude Code · opus", "its id until the agent's models are read");
    assert.equal(pickLabel("agent:claude", keyed, agents, offered), "Claude Code");
    assert.equal(pickLabel("agent:goose", keyed, agents), "goose", "an agent acp/agents doesn't list: its name");
    assert.equal(pickLabel("", keyed, agents), "Default");
    assert.equal(pickLabel("anthropic/claude-opus-5-5", keyed, agents), "anthropic/claude-opus-5-5");
  });

  it("the model picker: Default, then what llm/models lists; a remembered pick no longer listed is Default and sends no model", () => {
    const catalog: ModelCatalog = {
      default: "anthropic/claude-opus-5-5",
      models: [
        { name: "anthropic/claude-opus-5-5", provider: "anthropic", modelId: "claude-opus-5-5", alias: "opus", default: false, available: true },
        { name: "numes/z-ai/glm-5.3-flash", provider: "numes", modelId: "z-ai/glm-5.3-flash", default: false, available: true },
        { name: "xai/grok-4.7", provider: "xai", modelId: "grok-4.7", alias: "grok", default: true, available: false },
      ],
    };
    assert.deepEqual(modelChoices(catalog), [
      {
        items: [
          { value: "", name: "Default" },
          { value: "anthropic/claude-opus-5-5", name: "opus · anthropic" },
          { value: "numes/z-ai/glm-5.3-flash", name: "numes/z-ai/glm-5.3-flash" },
        ],
      },
    ]);
    assert.deepEqual(modelChoices(undefined), [{ items: [{ value: "", name: "Default" }] }]);
    assert.equal(sentModel("anthropic/claude-opus-5-5", catalog), "anthropic/claude-opus-5-5", "still listed");
    assert.equal(sentModel("xai/grok-4.7", catalog), "", "known, but no longer available");
    assert.equal(sentModel("openai/gpt-5", catalog), "", "gone from the list");
    assert.equal(sentModel("", catalog), "");
    assert.equal(sentModel("openai/gpt-5", undefined), "openai/gpt-5", "until the list is read, the pick stands");
    // What a message and a card's job turn carry: the pick, or nothing.
    assert.deepEqual(modelParams("anthropic/claude-opus-5-5"), { params: { model: "anthropic/claude-opus-5-5" } });
    assert.deepEqual(modelParams(""), {}, "Default: the workflow's own model");
    // The coding agents that can start here, each under its title with its
    // own Default and the models it offers (once read), then the models.
    const agents: AgentList = { agents: [{ name: "claude", title: "Claude Code", available: true }, { name: "goose", title: "Goose", available: false }] };
    const offered = { claude: { models: [{ id: "opus", name: "Opus 5.5" }, { id: "sonnet", name: "Sonnet 5.5" }] } };
    const groups = modelChoices(catalog, agents, offered);
    assert.deepEqual(
      groups.map((g) => g.heading),
      ["Claude Code", "Models"],
    );
    assert.deepEqual(groups[0]!.items, [
      { value: "agent:claude", name: "Default" },
      { value: "agent:claude:opus", name: "Opus 5.5" },
      { value: "agent:claude:sonnet", name: "Sonnet 5.5" },
    ]);
    assert.deepEqual(groups[1]!.items.slice(0, 2), [
      { value: "", name: "Default" },
      { value: "anthropic/claude-opus-5-5", name: "opus · anthropic" },
    ]);
    assert.deepEqual(modelChoices(catalog, agents)[0]!.items, [{ value: "agent:claude", name: "Default" }], "its models not read yet");
    assert.deepEqual(modelChoices(catalog, agents, offered, {}).length, 1, "a started conversation on strut's own: models alone");
    assert.ok(!modelChoices(catalog, agents, offered, {})[0]!.items.some((c) => c.value.startsWith("agent:")));
    assert.deepEqual(
      modelChoices(catalog, agents, offered, { agent: "claude" }),
      [groups[0]],
      "one on an agent: that agent's models alone",
    );
    assert.equal(pickedAgent("agent:claude"), "claude");
    assert.equal(pickedAgent("anthropic/claude-opus-5-5"), "");
    // A conversation's effort carries whenever effort is unlocked.
    assert.deepEqual(modelParams("", "high"), { params: { reasoning: "high" } });
    assert.deepEqual(modelParams("anthropic/claude-opus-5-5", "low"), { params: { model: "anthropic/claude-opus-5-5", reasoning: "low" } });
    assert.deepEqual(modelParams("google/gemini-4-neon", "medium", true), { params: { model: "google/gemini-4-neon", reasoning: "medium", useWorkflowBuilderModel: true } });
    assert.deepEqual(modelParams("", "", true), { params: { useWorkflowBuilderModel: true } });
    assert.ok(!EFFORTS.some((e) => e.value === "none"), "never none: the default models cannot turn thinking off");
    assert.ok(EFFORTS.some((e) => e.value === DEFAULT_EFFORT));
    // Remembered effort: validated against EFFORTS and used for new chats without overriding a locked chat's held effort.
    assert.equal(validEffort("high"), "high");
    assert.equal(validEffort("xhigh"), "xhigh");
    assert.equal(validEffort("none"), DEFAULT_EFFORT, "unlisted value falls back to default");
    assert.equal(validEffort(undefined), DEFAULT_EFFORT);
    assert.equal(turnEffort("high", { draft: true, fixed: false, loaded: false }), "high", "new chat restores remembered effort");
    assert.equal(turnEffort(undefined, { draft: true, fixed: false, loaded: false }), DEFAULT_EFFORT, "new chat with nothing saved uses default");
    assert.equal(turnEffort("xhigh", { draft: false, fixed: true, loaded: false }), "xhigh", "draft just sent keeps remembered effort before view loads");
    assert.equal(turnEffort("xhigh", { draft: false, fixed: false, loaded: true, turns: 0 }), "xhigh", "empty conversation uses remembered effort");
    assert.equal(turnEffort("xhigh", { draft: false, fixed: true, loaded: true, turns: 2, held: "low" }), "low", "locked conversation shows its held effort");
    assert.equal(turnEffort("xhigh", { draft: false, fixed: true, loaded: true, turns: 2, held: "low", override: "high" }), "low", "re-locked conversation ignores stale local override");
    assert.equal(turnEffort("xhigh", { draft: false, fixed: true, loaded: true, turns: 2 }), DEFAULT_EFFORT, "pre-effort locked conversation shows medium");
    assert.equal(turnEffort("xhigh", { draft: false, fixed: false, loaded: true, turns: 2, held: "low" }), "low", "unlocked started conversation keeps its held effort by default");
    assert.equal(turnEffort("xhigh", { draft: false, fixed: false, loaded: true, turns: 2, held: "low", override: "high" }), "high", "unlocked started conversation takes an explicit pick");
    assert.equal(turnEffort("xhigh", { draft: false, fixed: false, loaded: true, turns: 2, held: "high", override: null }), "high", "after clearing override on send, follows updated server reasoning");
  });

  it("provider-aware prompt cache state: model resolution, lock rules, mid-chat switching, and tooltips", () => {
    const at = Date.parse("2026-12-06T14:00:00.000Z");
    const expires = new Date(at).toISOString();
    const warm30m = new Date(at + 30 * 60_000).toISOString();
    const warm1h = new Date(at + 60 * 60_000).toISOString();

    const catalog: ModelCatalog = {
      default: "anthropic/claude-opus-5-5",
      models: [
        { name: "anthropic/claude-opus-5-5", provider: "anthropic", modelId: "claude-opus-5-5", alias: "opus", default: true, available: true, cache: { mode: "timed", ttlMs: 300_000, effortInvalidates: true } },
        { name: "anthropic/claude-sonnet-5-5", provider: "anthropic", modelId: "claude-sonnet-5-5", alias: "sonnet", default: false, available: true, cache: { mode: "timed", ttlMs: 300_000, effortInvalidates: true } },
        { name: "openai/gpt-5.6-luna", provider: "openai", modelId: "gpt-5.6-luna", alias: "luna", default: false, available: true, cache: { mode: "timed", ttlMs: 1_800_000, effortInvalidates: true } },
        { name: "openai/gpt-5", provider: "openai", modelId: "gpt-5", default: false, available: true, cache: { mode: "implicit", effortInvalidates: true } },
        { name: "google/gemini-4-neon", provider: "google", modelId: "gemini-4-neon", alias: "neon", default: false, available: true, cache: { mode: "implicit", effortInvalidates: true } },
        { name: "xai/grok-4.7", provider: "xai", modelId: "grok-4.7", alias: "grok", default: false, available: true, cache: { mode: "implicit", effortInvalidates: true } },
        { name: "openrouter/moonshotai/kimi-k3", provider: "openrouter", modelId: "moonshotai/kimi-k3", default: false, available: true, cache: { mode: "implicit", effortInvalidates: true } },
        { name: "openrouter/anthropic/claude-sonnet-4", provider: "openrouter", modelId: "anthropic/claude-sonnet-4", default: false, available: true, cache: { mode: "none", effortInvalidates: false } },
        { name: "maple/llama-4", provider: "maple", modelId: "llama-4", default: false, available: true, cache: { mode: "implicit", effortInvalidates: true } },
        { name: "numes/z-ai/glm-5.3-flash", provider: "numes", modelId: "z-ai/glm-5.3-flash", default: false, available: true, cache: { mode: "implicit", effortInvalidates: true } },
        { name: "tokenfactory/qwen-3", provider: "tokenfactory", modelId: "qwen-3", default: false, available: true, cache: { mode: "implicit", effortInvalidates: true } },
        { name: "custom/my-model", provider: "custom", modelId: "my-model", default: false, available: true, cache: { mode: "none", effortInvalidates: false } },
      ],
    };

    // Model resolution: explicit as it is; Default and ACP -> "" (Default runs
    // on the workflow's own params.model, which only strut knows).
    assert.equal(selectedModelName(""), "", "Default names no model: never the catalog's default");
    assert.equal(selectedModelName("google/gemini-4-neon"), "google/gemini-4-neon");
    assert.equal(selectedModelName("agent:claude"), "", "ACP picks resolve to empty (Effort chip hidden)");
    assert.equal(selectedModelName("agent:claude:opus"), "");
    assert.equal(modelCachePolicy("anthropic/claude-opus-5-5", catalog)?.mode, "timed");
    assert.equal(modelCachePolicy("openai/gpt-5.6-luna", catalog)?.mode, "timed");
    assert.equal(modelCachePolicy("google/gemini-4-neon", catalog)?.mode, "implicit");
    assert.equal(modelCachePolicy("openrouter/anthropic/claude-sonnet-4", catalog)?.mode, "none");
    assert.equal(modelCachePolicy("custom/my-model", catalog)?.mode, "none");
    assert.equal(modelCachePolicy("", catalog), undefined);

    // As Thread does: a model pick's own mode, else (Default) the conversation's.
    const stateFor = (
      pick: string,
      opts: Omit<Parameters<typeof resolveEffortState>[0], "selectedModel" | "cacheMode"> & { convMode?: "timed" | "implicit" },
      cat: ModelCatalog | null = catalog,
    ) => {
      const { convMode, ...rest } = opts;
      const selectedModel = selectedModelName(pick);
      const cacheMode = selectedModel ? modelCachePolicy(selectedModel, cat ?? undefined)?.mode : convMode;
      return resolveEffortState({ ...rest, selectedModel, ...(cacheMode ? { cacheMode } : {}) });
    };

    // Draft / empty / loading / running.
    assert.deepEqual(stateFor("", { draft: true, loaded: false }), { locked: false }, "draft on Default: no model known yet");
    assert.deepEqual(stateFor("anthropic/claude-opus-5-5", { draft: true, loaded: false }), { locked: false, cacheMode: "timed" }, "draft on timed model");
    assert.deepEqual(stateFor("google/gemini-4-neon", { draft: true, loaded: false }), { locked: false, cacheMode: "implicit" }, "draft on implicit model");
    assert.deepEqual(stateFor("openrouter/anthropic/claude-sonnet-4", { draft: true, loaded: false }), { locked: false, cacheMode: "none" }, "draft on no-cache model");
    assert.deepEqual(stateFor("", { draft: false, loaded: false }), { locked: true, lockReason: "loading" }, "loading locks with no countdown");
    assert.deepEqual(stateFor("", { draft: false, loaded: true, turns: 0 }), { locked: false }, "0-turn conversation stays unlocked");
    assert.deepEqual(
      stateFor("anthropic/claude-opus-5-5", { draft: false, loaded: true, turns: 1, running: true, cacheModel: "anthropic/claude-opus-5-5", cacheExpiresAt: warm1h, cacheExpired: false }),
      { locked: true, lockReason: "running", cacheMode: "timed" },
      "running turn locks with no countdown even when prior cacheExpiresAt exists",
    );

    // Warm Anthropic (1h) on same model (explicit and Default), then expired.
    assert.deepEqual(
      stateFor("anthropic/claude-opus-5-5", { draft: false, loaded: true, turns: 2, cacheModel: "anthropic/claude-opus-5-5", cacheExpiresAt: warm1h, cacheExpired: false }),
      { locked: true, lockReason: "cache", cacheExpiresAt: warm1h, cacheMode: "timed" },
    );
    assert.deepEqual(
      stateFor("", { draft: false, loaded: true, turns: 2, cacheModel: "anthropic/claude-opus-5-5", cacheExpiresAt: warm1h, cacheExpired: false, convMode: "timed" }),
      { locked: true, lockReason: "cache", cacheExpiresAt: warm1h, cacheMode: "timed" },
      "Default on a warm timed conversation stays locked with countdown",
    );
    assert.deepEqual(
      stateFor("anthropic/claude-opus-5-5", { draft: false, loaded: true, turns: 2, cacheModel: "anthropic/claude-opus-5-5", cacheExpiresAt: warm1h, cacheExpired: true }),
      { locked: false, cacheMode: "timed" },
      "unlocks automatically once expired",
    );

    // Warm OpenAI GPT-5.6+ (30m) on same model.
    assert.deepEqual(
      stateFor("openai/gpt-5.6-luna", { draft: false, loaded: true, turns: 1, cacheModel: "openai/gpt-5.6-luna", cacheExpiresAt: warm30m, cacheExpired: false }),
      { locked: true, lockReason: "cache", cacheExpiresAt: warm30m, cacheMode: "timed" },
    );

    // Automatic best-effort models: always unlocked with no countdown.
    for (const slug of [
      "google/gemini-4-neon",
      "xai/grok-4.7",
      "openai/gpt-5",
      "openrouter/moonshotai/kimi-k3",
      "maple/llama-4",
      "numes/z-ai/glm-5.3-flash",
      "tokenfactory/qwen-3",
    ]) {
      assert.deepEqual(
        stateFor(slug, { draft: false, loaded: true, turns: 2, cacheModel: slug, cacheExpiresAt: undefined, cacheExpired: false }),
        { locked: false, cacheMode: "implicit" },
        `${slug}: best-effort stays unlocked`,
      );
    }

    // No-cache models: unlocked, cacheMode "none".
    for (const slug of ["openrouter/anthropic/claude-sonnet-4", "custom/my-model"]) {
      assert.deepEqual(
        stateFor(slug, { draft: false, loaded: true, turns: 2, cacheModel: slug, cacheExpiresAt: undefined, cacheExpired: false }),
        { locked: false, cacheMode: "none" },
        `${slug}: no-cache stays unlocked`,
      );
    }

    // Mid-chat model switching from warm Anthropic -> Gemini 4 / GPT-5.6+ / Sonnet / OpenRouter Anthropic -> back to warm Anthropic.
    const warmClaudeConv = { draft: false, loaded: true, turns: 2, cacheModel: "anthropic/claude-opus-5-5", cacheExpiresAt: warm1h, cacheExpired: false };
    assert.deepEqual(stateFor("google/gemini-4-neon", warmClaudeConv), { locked: false, cacheMode: "implicit" }, "switching to Gemini unlocks with no stale timer");
    assert.deepEqual(stateFor("openai/gpt-5.6-luna", warmClaudeConv), { locked: false, cacheMode: "timed" }, "switching to another timed model unlocks with no stale timer");
    assert.deepEqual(stateFor("anthropic/claude-sonnet-5-5", warmClaudeConv), { locked: false, cacheMode: "timed" }, "switching to another Claude model unlocks");
    assert.deepEqual(stateFor("openrouter/anthropic/claude-sonnet-4", warmClaudeConv), { locked: false, cacheMode: "none" }, "switching to no-cache model unlocks");
    assert.deepEqual(
      stateFor("anthropic/claude-opus-5-5", warmClaudeConv),
      { locked: true, lockReason: "cache", cacheExpiresAt: warm1h, cacheMode: "timed" },
      "switching back to warm model before sending restores lock and countdown",
    );

    // Default follows the conversation, never the catalog's default: with the
    // deployment's default on Gemini, a turn on Default still runs on the
    // workflow's own model (here Claude, warm), so strut holds its effort.
    const googleDefaultCatalog: ModelCatalog = { ...catalog, default: "google/gemini-4-neon" };
    assert.deepEqual(
      stateFor("", { ...warmClaudeConv, convMode: "timed" }, googleDefaultCatalog),
      { locked: true, lockReason: "cache", cacheExpiresAt: warm1h, cacheMode: "timed" },
      "Default on a warm Claude conversation stays locked whatever the catalog's default",
    );
    // A conversation whose own model caches best-effort: Default stays unlocked, with the cache note.
    assert.deepEqual(
      stateFor("", { draft: false, loaded: true, turns: 2, cacheModel: "google/gemini-4-neon", cacheExpiresAt: undefined, cacheExpired: false, convMode: "implicit" }),
      { locked: false, cacheMode: "implicit" },
    );

    // Legacy conversation record without cacheModel: locks for timed models, unlocks for implicit/none.
    const legacyWarm = { draft: false, loaded: true, turns: 2, cacheModel: undefined, cacheExpiresAt: warm1h, cacheExpired: false };
    assert.deepEqual(stateFor("anthropic/claude-opus-5-5", legacyWarm), { locked: true, lockReason: "cache", cacheExpiresAt: warm1h, cacheMode: "timed" });
    assert.deepEqual(stateFor("google/gemini-4-neon", legacyWarm), { locked: false, cacheMode: "implicit" });
    assert.deepEqual(stateFor("openrouter/anthropic/claude-sonnet-4", legacyWarm), { locked: false, cacheMode: "none" });

    // Started chat with no cacheExpiresAt (e.g. failed turn 1 with 0 model calls): unlocked even on timed model.
    assert.deepEqual(
      stateFor("anthropic/claude-opus-5-5", { draft: false, loaded: true, turns: 1, cacheModel: undefined, cacheExpiresAt: undefined, cacheExpired: false }),
      { locked: false, cacheMode: "timed" },
    );

    // Warm timed chat on Default while catalog is still loading stays locked (no unlocked flash).
    assert.deepEqual(
      stateFor("", warmClaudeConv, null),
      { locked: true, lockReason: "cache", cacheExpiresAt: warm1h },
    );

    // Expiration, countdown, and locked/unlocked tooltip copy.
    assert.equal(cacheExpired(undefined, at), false, "a conversation that keeps none never expires");
    assert.equal(cacheExpired(expires, at - 1), false);
    assert.equal(cacheExpired(expires, at), true);
    assert.equal(cacheCountdown(undefined, at), undefined);
    assert.equal(cacheCountdown(expires, at - 3_600_000), "1:00:00");
    assert.equal(cacheCountdown(expires, at - 2_527_000), "42:07");
    assert.equal(cacheCountdown(expires, at - 9_400), "0:10", "a part second counts as left");
    assert.equal(cacheCountdown(expires, at), undefined);
    assert.equal(cacheCountdown(expires, at + 60_000), undefined);
    assert.equal(effortLockedTooltip(expires, at - 2_527_000), "Effort is held while the prompt cache is warm (expires in 42:07)");
    assert.equal(effortLockedTooltip(expires, at), "Effort is held while the conversation's prompt cache is warm");
    assert.equal(effortLockedTooltip(undefined, at), "Effort is held while the conversation's prompt cache is warm");
    assert.equal(effortLockedTooltip(expires, at - 2_527_000, "running"), "Effort is held while this turn is running");
    assert.equal(effortLockedTooltip(undefined, at, "loading"), "Effort is held while the conversation loads");
    assert.equal(effortUnlockedTooltip("timed"), "Effort: how hard Jamie thinks. Held while the prompt cache is warm.");
    assert.equal(effortUnlockedTooltip("implicit"), "Effort: how hard Jamie thinks. Changing effort mid-chat clears the prompt cache.");
    assert.equal(effortUnlockedTooltip("none"), "Effort: how hard Jamie thinks.");
    assert.equal(effortUnlockedTooltip(undefined), "Effort: how hard Jamie thinks.");
    assert.ok(!/cache/i.test(effortUnlockedTooltip("none")), "no-cache model tooltip says nothing about a prompt cache");
  });

  it("where a deliverable shows: what draws better in the thread in place, the rest handed to the host on the first click", () => {
    const place = (ref: Parameters<typeof placeArtifact>[0]) => placeArtifact(ref, runs);
    assert.deepEqual(servedFile("/jobs/a%2Fb/files/plan.md?t=x"), { job: "a/b", rel: "plan.md" });
    assert.deepEqual(servedFile("/artifacts/r1/out/x.png"), { runId: "r1", rel: "out/x.png" });
    // A page, markdown or text opens beside the chat, whole: in place it would be a stripped copy.
    assert.deepEqual(place({ id: "p", kind: "markdown", title: "Plan", url: "/jobs/j1/files/plan.md?t=tok" }), { show: "link", href: "?artifact=%2Fjobs%2Fj1%2Ffiles%2Fplan.md&title=Plan", external: false, what: "" });
    assert.deepEqual(place({ id: "h", kind: "html", title: "Mockup", url: "/jobs/j1/files/mockup/index.html" }), { show: "link", href: "?artifact=%2Fjobs%2Fj1%2Ffiles%2Fmockup%2Findex.html&title=Mockup", external: false, what: "page" });
    assert.deepEqual(place({ id: "l", kind: "log", title: "Build log", url: "/artifacts/r-turn/build.log" }), { show: "link", href: "?artifact=%2Fartifacts%2Fr-turn%2Fbuild.log&title=Build+log", external: false, what: "log" });
    assert.deepEqual(place({ id: "c", kind: "table", title: "Rows", url: "/jobs/j9/files/rows.csv" }), { show: "file", kind: "table", path: "rows.csv", job: "j9" }, "a job the turn did not start: the card finds its run");
    assert.deepEqual(place({ id: "s", kind: "image", title: "Shot", url: "/artifacts/r-turn/shot.png" }), { show: "file", kind: "image", path: "shot.png", run: { workflow: "orchestrator", runId: "r-turn" } });
    assert.deepEqual(place({ id: "pdf", kind: "pdf", title: "Brief", url: "/jobs/j1/files/brief.pdf?t=x" }), { show: "link", href: "?artifact=%2Fjobs%2Fj1%2Ffiles%2Fbrief.pdf&title=Brief", external: false, what: "PDF" }, "a PDF the page cannot frame: the host's");
    assert.equal(place({ id: "v", kind: "video", title: "Clip", url: "/artifacts/r-other/clip.mp4" }).show, "link", "an unknown run's file");
    assert.deepEqual(place({ id: "a", kind: "app", title: "Dash", url: "/apps/acme/dash/v3/files/dist/index.html", app: { name: "acme/dash", version: "v3" } }), { show: "link", href: "?app=acme%2Fdash%40v3", external: false, what: "app" });
    assert.deepEqual(
      place({ id: "a2", kind: "app", title: "Initiative: Foo", label: "Canvas", url: "/apps/stadeum%2Fcanvas%2Fcanvas/v32/files/dist/index.html", app: { name: "stadeum/canvas/canvas", version: "v32", input: { at: "ref-1" } } }),
      { show: "link", href: "?app=stadeum%2Fcanvas%2Fcanvas%40v32&input=at%3Dref-1", external: false, what: "Canvas" },
      "an app artifact with deep-link input passes input through and keeps its label",
    );
    assert.equal(appKey({ id: "a", kind: "app", title: "x", peer: "web", app: { name: "dash", version: "v2" } }), "@web/dash", "a peer's app is its live version there");
    assert.deepEqual(place({ id: "t", kind: "claims", title: "Journey tests", url: "/apps/glimmer/v2/files/dist/index.html", app: { name: "glimmer", version: "v2" } }), { show: "claims", app: "glimmer" }, "an app's claims are drawn in place, not opened");
    assert.equal(cardWord({ kind: "claims" }), "tests");
    assert.deepEqual(place({ id: "w", kind: "claims", title: "stadeum tests", node: "Workspace/stadeum" }), { show: "claims", node: "Workspace/stadeum" }, "a workspace's claims too: no link, drawn in place");
    assert.equal(openable({ id: "w", kind: "claims", title: "stadeum tests", node: "Workspace/stadeum" }), true);
    // A test of a page change: drawn in place from what was judged, never a link, a download or a share.
    const testRef = { id: "t", kind: "test", title: "Plan test", test: "t5774f7acc2", concept: "Plan" };
    assert.deepEqual(place(testRef), { show: "test", test: "t5774f7acc2", concept: "Plan" });
    assert.equal(openable(testRef), true);
    assert.equal(downloadableFile(testRef), null);
    assert.equal(artifactShareUrl(testRef, "https://strut.example/"), null);
    assert.equal(cardWord(testRef), "test");
    assert.deepEqual(place({ id: "f", kind: "markdown", title: "Report", peer: "acme-web", via: "lab", job: "j7", path: "report.md" }), { show: "link", href: "?artifact=%2Fpeers%2Facme-web%2Fpeers%2Flab%2Fjobs%2Fj7%2Ffiles%2Freport.md&title=Report", external: false, what: "@acme-web" });
    assert.deepEqual(place({ id: "g", kind: "sheet", title: "Matrix", url: "https://docs.google.com/spreadsheets/d/abc_123/edit" }), { show: "sheet", spreadsheet: "abc_123" });
    assert.deepEqual(place({ id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/a/b/pull/1" }), { show: "link", href: "https://github.com/a/b/pull/1", external: true, what: "github.com" });
    assert.deepEqual(place({ id: "n", kind: "markdown", title: "Note", content: "# Hi" }), { show: "content", kind: "markdown", text: "# Hi" });
    assert.deepEqual(place({ id: "k", kind: "captcha", title: "Captcha", url: "/jobs/j1/files/shots/captcha-1.json" }), { show: "captcha", job: "j1", path: "shots/captcha-1.json", run: { workflow: "job", runId: "r-job" } });
    assert.deepEqual(place({ id: "prd", kind: "prd", title: "Cakes", label: "Requirements", url: "/jobs/j1/files/prd.json" }), { show: "prd", job: "j1", path: "prd.json", run: { workflow: "job", runId: "r-job" } }, "a Requirements card is drawn in place, to answer");
    assert.deepEqual(place({ id: "ar", kind: "action_required", title: "Enable schedule", url: "/jobs/j1/files/action-required.json" }), { show: "action_required", job: "j1", path: "action-required.json", run: { workflow: "job", runId: "r-job" } }, "an Action Required card from a file is drawn in place");
    assert.deepEqual(place({ id: "ar2", kind: "action_required", title: "Enable schedule", content: '{"actions":[{"id":"a1","title":"Enable"}]}' }), { show: "action_required", content: '{"actions":[{"id":"a1","title":"Enable"}]}' }, "an inline Action Required card is drawn in place");
    assert.equal(cardWord({ kind: "action_required" }), "action required");
    assert.equal(downloadableFile({ id: "ar", kind: "action_required", title: "Enable schedule", url: "/jobs/j1/files/action-required.json" }), null);
    assert.equal(artifactShareUrl({ id: "ar", kind: "action_required", title: "Enable schedule", url: "/jobs/j1/files/action-required.json" }, "https://strut.example"), null);
    assert.equal(threadCardKey({ id: "ar", kind: "action_required", title: "Enable schedule", url: "/jobs/j1/files/action-required.json?t=1" }), "action_required:/jobs/j1/files/action-required.json");
    assert.deepEqual(place({ id: "j", kind: "json", title: "Data", url: "/jobs/j1/files/prd.json" }), { show: "link", href: "?artifact=%2Fjobs%2Fj1%2Ffiles%2Fprd.json&title=Data", external: false, what: "JSON" }, "only a declared prd is a card: never read off the name");
    assert.deepEqual(place({ id: "m", kind: "markdown", title: "Gone", error: "not found: x.md" }), { show: "missing", text: "not found: x.md" });
    // The declared kind where it says more than the path: a recording listed
    // by its directory plays from its manifest; a spreadsheet file is the host's.
    assert.deepEqual(place({ id: "w", kind: "walkthrough", title: "Sign in", url: "/jobs/j1/files/walkthroughs/001" }), { show: "file", kind: "walkthrough", path: "walkthroughs/001/walkthrough.json", run: { workflow: "job", runId: "r-job" }, job: "j1" });
    assert.equal(place({ id: "x", kind: "table", title: "Book", url: "/jobs/j1/files/book.xlsx" }).show, "link", "an .xlsx is no CSV");
    assert.equal(inlineKind("rows.json", "table"), "table");
    assert.equal(inlineKind("src/App.tsx"), null, "source opens beside the chat");
    assert.equal(inlineKind("shots/001.png"), "image");
    // A document's HTML rendition draws inline.
    assert.deepEqual(place({ id: "d", kind: "docx", title: "Contract", url: "/jobs/j1/files/c.docx", render: "/jobs/j1/files/c.html" }), { show: "file", kind: "html", path: "c.html", run: { workflow: "job", runId: "r-job" }, job: "j1" });
    // Words of a plain-text kind are text, not markdown: a diff's lines are no list.
    assert.deepEqual(place({ id: "df", kind: "diff", title: "Patch", content: "- a\n+ b" }), { show: "content", kind: "text", text: "- a\n+ b" });
    // The card's word: the agent's label, else its kind's.
    assert.equal(cardWord({ kind: "walkthrough" }), "recording");
    assert.equal(cardWord({ kind: "markdown", label: "Plan" }), "Plan");
    assert.equal(cardWord({ kind: "url" }, "notes/x.bin"), "file");
    assert.equal(cardWord({ kind: "markdown" }), "");
  });

  it("how deliverables lay out: pictures as thumbnails, reference material folded, the rest as rows; a claim's evidence drawn in place", () => {
    const lay = (ref: Parameters<typeof placeArtifact>[0]) => placementOf(ref, placeArtifact(ref, runs));
    assert.equal(lay({ id: "s", kind: "image", title: "Shot", url: "/jobs/j1/files/shots/001.png" }), "thumb");
    assert.equal(lay({ id: "w", kind: "walkthrough", title: "Flow", url: "/jobs/j1/files/walkthroughs/001/walkthrough.json" }), "thumb");
    assert.equal(lay({ id: "v", kind: "video", title: "Clip", url: "/jobs/j1/files/clip.mp4" }), "thumb");
    assert.equal(lay({ id: "l", kind: "log", title: "Build log", url: "/jobs/j1/files/build.log" }), "folded");
    assert.equal(lay({ id: "j", kind: "json", title: "Data", url: "/jobs/j1/files/data.json" }), "folded", "a file of reference material, opening beside the chat");
    assert.equal(lay({ id: "c", kind: "code", title: "Gist", url: "https://example.com/gist.ts" }), "row", "a link out is no reference file");
    assert.equal(lay({ id: "d", kind: "diff", title: "Patch", content: "- a" }), "folded");
    assert.equal(lay({ id: "p", kind: "markdown", title: "Plan", url: "/jobs/j1/files/plan.md" }), "row");
    assert.equal(lay({ id: "n", kind: "text", title: "Notes", url: "/jobs/j1/files/notes.txt" }), "row", "notes are no log");
    assert.equal(lay({ id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/a/b/pull/1" }), "row");
    assert.deepEqual(evidenceOf({ url: "/jobs/j1/files/shots/002.png?t=x" }), { show: "image", path: "shots/002.png", href: "?artifact=%2Fjobs%2Fj1%2Ffiles%2Fshots%2F002.png" });
    assert.deepEqual(evidenceOf({ url: "/jobs/j1/files/walkthroughs/001/walkthrough.json" }), { show: "walkthrough", path: "walkthroughs/001/walkthrough.json", href: "?artifact=%2Fjobs%2Fj1%2Ffiles%2Fwalkthroughs%2F001%2Fwalkthrough.json" });
    assert.deepEqual(evidenceOf({ url: "/jobs/j1/files/out.html" }), { show: "link", href: "?artifact=%2Fjobs%2Fj1%2Ffiles%2Fout.html", external: false });
    assert.deepEqual(evidenceOf({ url: "https://pod.example/settings" }), { show: "link", href: "https://pod.example/settings", external: true });
    assert.equal(evidenceOf(undefined), null);
  });

  it("downloadableFile: served files (videos, images, documents, peer files) get a direct download link; apps, links out, folders and recordings do not", () => {
    assert.equal(downloadableFile({ id: "v", kind: "video", title: "Clip", url: "/jobs/j1/files/clip.mp4?t=tok" }), "/jobs/j1/files/clip.mp4");
    assert.equal(downloadableFile({ id: "s", kind: "image", title: "Shot", url: "/jobs/j1/files/shots/001.png" }), "/jobs/j1/files/shots/001.png");
    assert.equal(downloadableFile({ id: "p", kind: "pdf", title: "Report", url: "/artifacts/17/report.pdf" }), "/artifacts/17/report.pdf");
    assert.equal(downloadableFile({ id: "d", kind: "docx", title: "Doc", url: "/jobs/j1/files/doc.docx", render: "/jobs/j1/files/doc.html" }), "/jobs/j1/files/doc.docx");
    assert.equal(downloadableFile({ id: "f", kind: "video", title: "Peer clip", peer: "acme", job: "j2", path: "clip.mp4" }), "/peers/acme/jobs/j2/files/clip.mp4");
    assert.equal(artifactDownloadLink("/jobs/j1/files/clip.mp4"), "?artifact=%2Fjobs%2Fj1%2Ffiles%2Fclip.mp4&open=download");
    assert.equal(downloadableFile({ id: "w", kind: "walkthrough", title: "Flow", url: "/jobs/j1/files/walkthroughs/001/walkthrough.json" }), null);
    assert.equal(downloadableFile({ id: "w2", kind: "url", title: "Flow", url: "/jobs/j1/files/walkthroughs/001/walkthrough.json" }), null);
    assert.equal(downloadableFile({ id: "dir", kind: "directory", title: "Dir", url: "/jobs/j1/files/out/" }), null);
    assert.equal(downloadableFile({ id: "a", kind: "app", title: "App", url: "/apps/x/v1/files/dist/index.html" }), null);
    assert.equal(downloadableFile({ id: "u", kind: "url", title: "Web", url: "https://example.com/clip.mp4" }), null);
    assert.equal(downloadableFile({ id: "c", kind: "markdown", title: "Inline", content: "# Hi" }), null);
    assert.equal(downloadableFile({ id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/a/b/pull/1" }), null);
  });

  it("artifactShareUrl: builds standalone solo URLs for served files, walkthroughs, folders, peer files and apps; keeps external URLs; omits non-shareable items", () => {
    const ui = "https://strut.test/lab/";
    assert.equal(
      artifactShareUrl({ id: "m", kind: "markdown", title: "Plan", url: "/jobs/j1/files/plan.md?t=tok" }, ui),
      "https://strut.test/lab/?artifact=%2Fjobs%2Fj1%2Ffiles%2Fplan.md&title=Plan&solo=1",
    );
    assert.equal(
      artifactShareUrl({ id: "v", kind: "video", title: "Clip", url: "/jobs/j1/files/clip.mp4" }, ui),
      "https://strut.test/lab/?artifact=%2Fjobs%2Fj1%2Ffiles%2Fclip.mp4&title=Clip&solo=1",
    );
    assert.equal(
      artifactShareUrl({ id: "w", kind: "walkthrough", title: "Flow", url: "/jobs/j1/files/walkthroughs/001/walkthrough.json" }, ui),
      "https://strut.test/lab/?artifact=%2Fjobs%2Fj1%2Ffiles%2Fwalkthroughs%2F001%2Fwalkthrough.json&title=Flow&solo=1",
    );
    assert.equal(
      artifactShareUrl({ id: "d", kind: "directory", title: "Out", url: "/jobs/j1/files/out/" }, ui),
      "https://strut.test/lab/?artifact=%2Fjobs%2Fj1%2Ffiles%2Fout%2F&title=Out&solo=1",
    );
    assert.equal(
      artifactShareUrl({ id: "p", kind: "pdf", title: "Peer PDF", peer: "acme", job: "j2", path: "report.pdf" }, ui),
      "https://strut.test/lab/?artifact=%2Fpeers%2Facme%2Fjobs%2Fj2%2Ffiles%2Freport.pdf&title=Peer+PDF&solo=1",
    );
    assert.equal(
      artifactShareUrl({ id: "a", kind: "app", title: "Dash", app: { name: "acme/dash", version: "v2", input: { tab: "runs" } } }, ui),
      "https://strut.test/lab/?app=acme%2Fdash%40v2&input=tab%3Druns&solo=1",
    );
    assert.equal(
      artifactShareUrl({ id: "u", kind: "url", title: "Sheet", url: "https://docs.google.com/spreadsheets/d/abc123/edit" }, ui),
      "https://docs.google.com/spreadsheets/d/abc123/edit",
    );
    assert.equal(artifactShareUrl({ id: "m", kind: "markdown", title: "Plan", url: "/jobs/j1/files/plan.md" }), null, "no uiBase: no strut link");
    assert.equal(artifactShareUrl({ id: "u", kind: "url", title: "Web", url: "https://example.com/doc" }), "https://example.com/doc", "external URL needs no uiBase");
    assert.equal(artifactShareUrl({ id: "c", kind: "markdown", title: "Inline", content: "# Hi" }, ui), null);
    assert.equal(artifactShareUrl({ id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/a/b/pull/1" }, ui), null);
    assert.equal(artifactShareUrl({ id: "k", kind: "claims", title: "Claims", app: { name: "x" } }, ui), null);
  });

  it("galleryPosition tracks prev/next boundaries and artifactLink carries multi-image galleries for the side panel", () => {
    assert.equal(servedPathOf("/jobs/j1/files/shots/001.png?t=tok"), "/jobs/j1/files/shots/001.png");
    assert.equal(servedPathOf("https://example.com/a.png"), null);
    assert.equal(servedPathOf(undefined), null);

    const entries = [
      { key: "j1:s1", path: "/jobs/j1/files/shots/001.png", title: "First shot" },
      { key: "j1:s2", path: "/jobs/j1/files/shots/002.png", title: "Second shot" },
      { key: "j1:s3", path: "/jobs/j1/files/shots/003.png", title: "Third shot" },
    ];
    assert.equal(galleryPosition([entries[0]!], "j1:s1"), null, "single screenshot needs no gallery nav");
    assert.equal(galleryPosition(entries, "j1:missing"), null);

    const first = galleryPosition(entries, "j1:s1")!;
    assert.equal(first.index, 0);
    assert.equal(first.count, 3);
    assert.equal(first.prevKey, undefined);
    assert.equal(first.nextKey, "j1:s2");
    assert.equal(first.links.length, 3);

    const mid = galleryPosition(entries, "j1:s2")!;
    assert.equal(mid.index, 1);
    assert.equal(mid.prevKey, "j1:s1");
    assert.equal(mid.nextKey, "j1:s3");

    const last = galleryPosition(entries, "j1:s3")!;
    assert.equal(last.index, 2);
    assert.equal(last.prevKey, "j1:s2");
    assert.equal(last.nextKey, undefined);

    const link = artifactLink("/jobs/j1/files/shots/001.png", "First shot", first.links);
    const params = new URLSearchParams(link.slice(1));
    assert.equal(params.get("artifact"), "/jobs/j1/files/shots/001.png");
    assert.equal(params.get("title"), "First shot");
    assert.deepEqual(JSON.parse(params.get("gallery")!), [
      { p: "/jobs/j1/files/shots/001.png", t: "First shot" },
      { p: "/jobs/j1/files/shots/002.png", t: "Second shot" },
      { p: "/jobs/j1/files/shots/003.png", t: "Third shot" },
    ]);
    assert.equal(new URLSearchParams(artifactLink("/jobs/j1/files/shots/001.png", "Only", [first.links[0]!]).slice(1)).get("gallery"), null, "single-item gallery omitted");
    const withConv = new URLSearchParams(artifactLink("/jobs/j1/files/report.html", "Report", undefined, "paul/chat-1").slice(1));
    assert.equal(withConv.get("conversation"), "paul/chat-1");
    assert.deepEqual(
      placeArtifact({ id: "r", kind: "html", title: "Report", url: "/jobs/j1/files/report.html" }, runs, "paul/chat-1"),
      { show: "link", href: "?artifact=%2Fjobs%2Fj1%2Ffiles%2Freport.html&title=Report&conversation=paul%2Fchat-1", external: false, what: "page" },
    );
  });

  it("an app named only by its document's link is still an app; an entry that opens nothing is no card", () => {
    assert.equal(appKey({ id: "a", kind: "app", title: "Ask X", url: "/apps/x-research/v2/files/dist/index.html?t=tok" }), "x-research@v2");
    assert.equal(appKey({ id: "a", kind: "app", title: "Dash", url: "/apps/acme%2Fdash/v3/files/dist/index.html" }), "acme/dash@v3");
    assert.deepEqual(placeArtifact({ id: "a", kind: "app", title: "Ask X", url: "/apps/x-research/v2/files/dist/index.html" }, runs), { show: "link", href: "?app=x-research%40v2", external: false, what: "app" });
    assert.equal(openable({ id: "x", kind: "url", title: "Ask X", summary: "The app" }), false, "a copy that kept only its title and summary");
    assert.equal(openable({ id: "m", kind: "markdown", title: "Gone", error: "not found" }), false);
    assert.equal(carded({ id: "m", kind: "markdown", title: "Gone", error: "not found" }), true, "a job's deliverable says why it is missing");
    assert.equal(carded({ id: "x", kind: "url", title: "Ask X" }), false);
    assert.equal(openable({ id: "a", kind: "app", title: "Ask X", app: { name: "x-research", version: "v2" } }), true);
    assert.equal(openable({ id: "n", kind: "markdown", title: "Note", content: "# Hi" }), true);
    assert.equal(openable({ id: "f", kind: "markdown", title: "Far", peer: "acme-web", job: "j7", path: "report.md" }), true);
  });

  it("a turn's deliverables: under a wake's reply what the job delivered, a failed one saying why; the reply's copy of one, or its entry that opens nothing, never shows", () => {
    const app = { id: "ask-x", kind: "app", title: "Ask X", url: "/apps/x-research/v2/files/dist/index.html", app: { name: "x-research", version: "v2" } };
    const plan = { id: "plan", kind: "markdown", title: "Plan", url: "/jobs/j1/files/plan.md" };
    const { delivered, own } = turnDeliverables({
      delivered: [{ job: "j1", runId: "r-b", workflow: "builder", artifacts: [app, plan, { id: "gone", kind: "markdown", title: "Gone", error: "not found" }] }],
      artifacts: [
        { id: "app", kind: "url", title: "Ask X", summary: "The app" }, // the copy the wake's reply made: nothing to open
        { id: "x", kind: "app", title: "Ask X again", app: { name: "x-research", version: "v2" } }, // the same app
        { id: "p2", kind: "markdown", title: "The plan", url: "/jobs/j1/files/plan.md?t=tok" }, // the same file
        { id: "plan", kind: "markdown", title: "Plan", content: "# Plan" }, // the same id
        { id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/a/b/pull/1" },
      ],
    });
    assert.deepEqual(delivered.map((d) => d.artifact.id), ["ask-x", "plan", "gone"]);
    assert.deepEqual(own.map((s) => s.artifact.id), ["pr"]);
    // Two deliverables for the same app with DIFFERENT deep-link inputs are distinct items, not duplicates.
    const c1 = { id: "c1", kind: "app", title: "Initiative A", url: "/apps/canvas/v1/files/dist/index.html", app: { name: "canvas", version: "v1", input: { at: "ref-1" } } };
    const c2 = { id: "c2", kind: "app", title: "Milestone B", url: "/apps/canvas/v1/files/dist/index.html", app: { name: "canvas", version: "v1", input: { at: "ref-2" } } };
    const c1Copy = { id: "c1-copy", kind: "app", title: "Initiative A", url: "/apps/canvas/v1/files/dist/index.html", app: { name: "canvas", version: "v1", input: { at: "ref-1" } } };
    const split = turnDeliverables({
      delivered: [{ job: "j1", runId: "r-c", workflow: "job", artifacts: [c1] }],
      artifacts: [c1Copy, c2],
    });
    assert.deepEqual(split.delivered.map((d) => d.artifact.id), ["c1"]);
    assert.deepEqual(split.own.map((s) => s.artifact.id), ["c2"]);
    assert.deepEqual(turnDeliverables({}), { delivered: [], own: [] });
  });

  it("the thread shows one card per pull request and per Requirements card, in the newest turn naming it; a card's count is its version", () => {
    const prd = (q = "") => ({ id: "prd", kind: "prd", title: "Cakes", label: "Requirements", url: `/jobs/j1/files/prd.json${q}` });
    const pr = { id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/a/b/pull/1" };
    const cards = threadCards([
      { runId: "t1", delivered: [{ job: "j1", runId: "r1", workflow: "job", artifacts: [prd("?t=1")] }] },
      { runId: "t2", artifacts: [pr, { id: "plan", kind: "markdown", title: "Plan", url: "/jobs/j1/files/plan.md" }] },
      { runId: "t3", delivered: [{ job: "j1", runId: "r2", workflow: "job", artifacts: [prd("?t=2"), pr] }], artifacts: [prd()] },
      { runId: "t4", delivered: [{ job: "j2", runId: "r3", workflow: "job", artifacts: [{ ...prd(), url: "/jobs/j2/files/prd.json" }] }] },
    ]);
    assert.deepEqual([...cards], [
      ["prd:/jobs/j1/files/prd.json", { runId: "t3", count: 2 }],
      ["https://github.com/a/b/pull/1", { runId: "t3", count: 2 }],
      ["prd:/jobs/j2/files/prd.json", { runId: "t4", count: 1 }],
    ]);
  });

  it("a job card reads its run as the workflow it is: the turn's word, else the job's record; `job` only for a job not on file", () => {
    const view = { workflow: "builder", runs: [{ workflow: "builder", runId: "r1", status: "success" }, { workflow: "browser-captcha", runId: "r2", status: "success" }] };
    assert.equal(jobRunWorkflow("r1", "builder", undefined), "builder", "the turn's word, no read");
    assert.equal(jobRunWorkflow("r3", undefined, undefined), undefined, "the record is being read");
    assert.equal(jobRunWorkflow("r3", undefined, view), "builder", "a continue saved before job/continue returned its workflow");
    assert.equal(jobRunWorkflow("r2", undefined, view), "browser-captcha", "the run's own line");
    assert.equal(jobRunWorkflow("r9", undefined, { runs: [] }), "job");
    assert.equal(jobRunWorkflow("r9", undefined, null), "job", "no record");
  });

  it("a job card names the server a build ran on when it is another one, from the run's start", () => {
    // In flight: run/get answers with the summary the log gives so far, whose input is run.start's.
    const start = { type: "run.start", path: "builder", ts: "2026-11-29T10:00:00Z", input: { prompt: "Make a dashboard", peer: "openlaw-1" } };
    const running = summarizeFromEvents("builder", "r1", [start] as Parameters<typeof summarizeFromEvents>[2], "running");
    assert.equal(runPeer(running ?? undefined), "openlaw-1", "the launch names it before any step ends");
    assert.equal(jobTag("builder", runPeer(running ?? undefined)), "build on @openlaw-1");
    // Ended: the input still names it, and so does the reply.
    const done = { status: "success", input: { prompt: "x", peer: "openlaw-1" }, output: { text: "Built it.", peer: "openlaw-1" } };
    assert.equal(jobTag("builder", runPeer(done)), "build on @openlaw-1");
    assert.equal(runPeer({ output: { text: "x", peer: " openlaw-1 " } }), "openlaw-1", "the reply's, when the input does not say");
    // Here: nothing beside the title but what was there before.
    for (const local of [{ input: { prompt: "x" }, output: { text: "x" } }, { input: { prompt: "x", peer: "" }, output: { peer: null } }, { input: "x" }, undefined]) {
      assert.equal(runPeer(local), undefined, JSON.stringify(local));
    }
    assert.equal(runPeer({ input: { prompt: "x", workspace: "openlaw-1" } }), undefined, "the peer's own run of the build is local there");
    assert.equal(jobTag("builder", undefined), "build");
    assert.equal(jobTag("job", undefined), undefined);
    assert.equal(jobTag(undefined, undefined), undefined, "the workflow is still being read");
  });

  it("a build that asks for a secret: its NAME, the turn that says it is stored, and when the question is answered", () => {
    assert.equal(askedSecret({ message: "I need your Acme token.", secret: "ACME_TOKEN" }), "ACME_TOKEN");
    assert.equal(askedSecret({ message: "x", secret: " ACME_TOKEN " }), "ACME_TOKEN");
    for (const ask of [undefined, null, "Which repo?", { message: "x" }, { secret: "not a name" }, { secret: "1ABC" }, { secret: 7 }]) assert.equal(askedSecret(ask), null, JSON.stringify(ask));
    // The job's next turn names the secret, never a value.
    assert.equal(secretPrompt("ACME_TOKEN"), "[secret] ACME_TOKEN stored");
    assert.equal(secretPrompt("ACME_TOKEN", true), "[secret] ACME_TOKEN is already set here");
    assert.equal(secretAlreadySet("step_run: secret_set: ACME_TOKEN already has a value here"), true);
    assert.equal(secretAlreadySet("secret_name: bad"), false);
    // A paste of several lines (a cookies file, a key) is kept whole; one
    // line, even with a terminal's trailing newline, is left to the box.
    assert.equal(pastedLines("# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tx\n.youtube.com\tTRUE\t/\tTRUE\t0\tHSID\ty\n"), 3);
    assert.equal(pastedLines("-----BEGIN KEY-----\r\nabc\r\n-----END KEY-----"), 3);
    for (const one of ["sk-abc123", "sk-abc123\n", "  sk-abc123\r\n", ""]) assert.equal(pastedLines(one), 0, JSON.stringify(one));
    // A later top-level turn of the job answered it; a child run did not.
    const runs = [{ runId: "1793900000000" }, { runId: "1793900005000", parentRunId: "1793900000000" }];
    assert.equal(answeredSince(runs, "1793900000000"), false);
    assert.equal(answeredSince([...runs, { runId: "1793900009000" }], "1793900000000"), true);
    assert.equal(answeredSince(undefined, "1793900000000"), false);
    // A Requirements card is answered once the job has taken a turn after the run that delivered it,
    // reading the artifact's own runId from job/get even when the caller holds a newer job run.
    const prdUrl = "/jobs/j1/files/prd.json";
    const jobRuns = [
      { workflow: "job", runId: "1793900009000", status: "success" },
      { workflow: "job", runId: "1793900005000", status: "success", parentRunId: "1793900000000" },
      { workflow: "job", runId: "1793900000000", status: "success" },
    ];
    assert.equal(
      artifactAnswered({ runs: jobRuns.slice(1), artifacts: [{ id: "prd", kind: "prd", title: "Cakes", url: prdUrl, runId: "1793900000000" }] }, prdUrl, "1793900000000"),
      false,
      "no turn after the delivering run",
    );
    assert.equal(
      artifactAnswered({ runs: jobRuns, artifacts: [{ id: "prd", kind: "prd", title: "Cakes", url: prdUrl, runId: "1793900000000" }] }, `${prdUrl}?t=1`, "1793900009000"),
      true,
      "later top-level turn answered it, even when fallbackRunId is newer",
    );
    assert.equal(
      artifactAnswered({ runs: jobRuns, artifacts: [{ id: "prd", kind: "prd", title: "Cakes", url: prdUrl, runId: "1793900009000" }] }, prdUrl, "1793900009000"),
      false,
      "a newer version delivered by the newest turn is open again",
    );
    assert.equal(
      artifactAnswered({ runs: jobRuns, artifacts: [] }, prdUrl, "1793900000000"),
      true,
      "falls back to the turn's runId when job/get omits the artifact",
    );
    assert.equal(artifactAnswered(undefined, prdUrl, "1793900000000"), false);
  });

  it("prd-sent: persists Go in storage and keeps re-delivered unfinished cards Sent unless a brand-new ask appears", () => {
    const basePrd: Prd = {
      v: 1,
      title: "Custom cake orders",
      why: "Take orders online",
      requirements: [
        { id: "r1", text: "Order form", status: "accepted" },
        { id: "r2", text: "SMS alerts", status: "proposed" },
      ],
      decisions: [
        {
          id: "d1",
          question: "Payment?",
          reversible: true,
          options: [
            { id: "a", text: "Pickup", pros: [], cons: [] },
            { id: "b", text: "Card", pros: [], cons: [] },
          ],
          suggested: "a",
          chosen: null,
        },
      ],
      questions: [{ id: "q1", text: "Notice?", type: "number", default: "3", unit: "days", answer: null }],
      out: [],
    };

    // Browser storage round-trip + rollback
    const map = new Map<string, string>();
    const storage: MinimalStorage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
    };
    assert.equal(readSentPrd("j1", "prd.json", storage), null);
    const rec1 = makeSentPrdRecord(basePrd, 1, "r1", 1_000);
    writeSentPrd("j1", "prd.json", rec1, storage);
    assert.deepEqual(readSentPrd("j1", "prd.json", storage), rec1);

    // Part 1: leaving and returning before job/get reflects the Go turn
    assert.equal(sentPrdCovers(basePrd, 1, "r1", rec1), true, "same version and runId stays Sent");
    assert.equal(sentPrdCovers(basePrd, 1, undefined, rec1), true, "same version with unknown runId stays Sent");
    assert.equal(sentPrdCovers(basePrd, 1, "r1", null), false, "no record -> not Sent");

    // Part 3: later turn re-delivers prd.json with unsettled items already submitted -> stays Sent
    assert.equal(sentPrdCovers(basePrd, 2, "r2", rec1), true, "unedited re-delivery stays Sent");
    const partiallySettled: Prd = {
      ...basePrd,
      requirements: [
        { id: "r1", text: "Order form", status: "accepted" },
        { id: "r2", text: "SMS alerts", status: "proposed" }, // still proposed
      ],
      decisions: [{ ...basePrd.decisions[0]!, chosen: "a" }],
    };
    assert.equal(sentPrdCovers(partiallySettled, 2, "r2", rec1), true, "partially settled re-delivery stays Sent");

    // Part 3: later turn introduces a brand-new unanswered requirement, decision, or question -> Go active again
    const withNewReq: Prd = {
      ...basePrd,
      requirements: [...basePrd.requirements, { id: "r3", text: "Delivery radius", status: "proposed" }],
    };
    assert.equal(prdHasNewAsk(withNewReq, rec1.submitted), true);
    assert.equal(sentPrdCovers(withNewReq, 2, "r2", rec1), false, "brand-new proposed requirement re-enables Go");

    const withNewAcceptedReq: Prd = {
      ...basePrd,
      requirements: [...basePrd.requirements, { id: "r3", text: "Delivery radius", status: "accepted" }],
    };
    assert.equal(sentPrdCovers(withNewAcceptedReq, 2, "r2", rec1), true, "brand-new already-accepted requirement stays Sent");

    const withNewDecision: Prd = {
      ...basePrd,
      decisions: [
        ...basePrd.decisions,
        {
          id: "d2",
          question: "Theme?",
          reversible: true,
          options: [
            { id: "a", text: "Light", pros: [], cons: [] },
            { id: "b", text: "Dark", pros: [], cons: [] },
          ],
          suggested: "a",
          chosen: null,
        },
      ],
    };
    assert.equal(sentPrdCovers(withNewDecision, 2, "r2", rec1), false, "brand-new open decision re-enables Go");

    const withNewQuestion: Prd = {
      ...basePrd,
      questions: [...basePrd.questions, { id: "q2", text: "Store name?", type: "text", default: "Bakery", answer: null }],
    };
    assert.equal(sentPrdCovers(withNewQuestion, 2, "r2", rec1), false, "brand-new unanswered question re-enables Go");

    // Rollback clears storage
    writeSentPrd("j1", "prd.json", null, storage);
    assert.equal(readSentPrd("j1", "prd.json", storage), null);

    // newerSentPrdRecord + parseSentPrdRecord + staleSentPrds
    const rec2 = makeSentPrdRecord(withNewDecision, 2, "r2", 2_000);
    assert.deepEqual(newerSentPrdRecord(rec1, rec2), rec2);
    assert.deepEqual(newerSentPrdRecord(rec2, rec1), rec2);
    assert.equal(parseSentPrdRecord({ version: "bad" }), null);
    const now = 100_000 + PRD_SENT_TTL_MS;
    assert.deepEqual(
      staleSentPrds(
        {
          chatsHidden: true,
          [prdSentStateKey("j1", "prd.json")]: { ...rec1, at: 1_000 },
          [prdSentStateKey("j2", "prd.json")]: { ...rec2, at: now - 1_000 },
          [prdSentStateKey("j3", "prd.json")]: "corrupt",
        },
        now,
      ),
      [prdSentStateKey("j1", "prd.json"), prdSentStateKey("j3", "prd.json")],
    );
  });

  it("a job's card: a row for each hold with an address, opened beside the chat by the job and kind — never the address", () => {
    const pod = "https://p1a2b3-3000.stakwork.bot/_pods/open/tok";
    assert.deepEqual(holdRows("j 1", undefined, { pod }), [{ id: "pod", kind: "pod", links: [{ kind: "pod", label: "Open pod", url: pod, beside: "?job=j%201&hold=pod" }] }], "a server with no holds: a row for each address");
    assert.deepEqual(holdRows("j", undefined, undefined), []);
    assert.deepEqual(holdRows("j", undefined, { pod: "javascript:alert(1)", box: "/relative" }), [], "only an http(s) address");
  });

  it("a job's card: one row per pod, its workspace and links together, starting until it has an address", () => {
    const since = "2026-11-04T14:02:00Z";
    const pod = "https://p1-3000.example/_pods/open/a";
    const admin = "https://p1-5173.example/_pods/open/b";
    const other = "https://p2-3000.example/_pods/open/c";
    const holds = [
      { id: "p1", kind: "pod", note: "hive", since, url: pod, links: { admin, pod } },
      { id: "p2", kind: "pod", note: " ", url: other },
      { id: "p3", kind: "pod", note: "web", since },
    ];
    const rows = holdRows("j", holds, { pod, admin });
    assert.deepEqual(rows[0], {
      id: "p1",
      kind: "pod",
      note: "hive",
      page: "hive workspace",
      since,
      links: [
        { kind: "pod", label: "Open app", url: pod, beside: "?job=j&hold=pod" },
        { kind: "admin", label: "Open admin", hint: "Another app in this pod: admin · p1-5173.example", url: admin, beside: "?job=j&hold=admin" },
      ],
    }, "its own address first, then its named ones, in one row; a named link repeating the kind is not twice");
    assert.deepEqual(rows[1], { id: "p2", kind: "pod", links: [{ kind: "pod", label: "Open app", url: other, beside: other }] }, "a second pod's address is not the job's `urls.pod`: beside opens the address; a blank note names nothing");
    assert.deepEqual(rows[2]!.links, [], "no address yet: starting");
    const workers = "https://p4-8080.example/_pods/open/d";
    const labels = (h: (typeof holds)[number]) => holdRows("j", [h], {})[0]!.links.map((l) => l.label);
    assert.deepEqual(labels({ id: "p4", kind: "pod", url: pod }), ["Open app"], "only its main link");
    assert.deepEqual(labels({ id: "p4", kind: "pod", url: pod, links: { workers } }), ["Open app", "Open workers"], "a named link by its name, never bare");
    assert.equal(holdRows("j", [{ id: "p4", kind: "pod", url: pod, links: { workers } }], {})[0]!.links[1]!.hint, "Another app in this pod: workers · p4-8080.example");
    assert.equal(rows[2]!.page, "web workspace");
    assert.deepEqual(holdRows("j", [{ id: "b1", kind: "browser", note: "login" }], {})[0]!.page, undefined, "only a pod's note names a workspace page");
    assert.equal(conceptLink("abc 1"), "?app=strut%2Fknowledge&input=node%3Dabc%201");
    assert.equal(conceptLink("abc 1", { open: "tab" }), "?app=strut%2Fknowledge&input=node%3Dabc%201&open=tab");
    const now = new Date(2026, 10, 4, 18, 0);
    assert.match(sinceWords(new Date(2026, 10, 4, 14, 2).toISOString(), now)!, /14:02|2:02/);
    assert.match(sinceWords(new Date(2026, 10, 2, 9, 5).toISOString(), now)!, /2.*(09:05|9:05)/, "another day: the day too");
    assert.equal(sinceWords(undefined, now), undefined);
    assert.equal(sinceWords("not a date", now), undefined);
  });

  it("a job's live strip counts each pod once, by its id, as its newest update left it, named by its workspace", () => {
    const at = "2026-11-04T10:00:00Z";
    const url = "https://p1-3000.example/_pods/open/a";
    const updates = [
      { kind: "pod", at, id: "p1", state: "held" },
      { kind: "pod", at, id: "p1", state: "held", url },
    ];
    assert.deepEqual(liveStrip(updates, "r1").tally, ["pod held"], "a link rewrites the hold: still one pod");
    assert.deepEqual(liveStrip(updates, "r1", [{ id: "p1", kind: "pod", note: "hive" }]).tally, ["pod held: hive"]);
    assert.deepEqual(liveStrip([...updates, { kind: "pod", at, id: "p1", state: "released" }], "r1").tally, [], "let go: none held");
    assert.deepEqual(
      liveStrip([...updates, { kind: "pod", at, id: "p2", state: "held" }], "r1", [{ id: "p1", kind: "pod", note: "hive" }, { id: "p2", kind: "pod", note: "web" }]).tally,
      ["2 pods held: hive, web"],
    );
  });

  it("a job's checklist on its card: as sent while the turn runs; once it ended, all done on success, nothing under way on a failure or a stop", () => {
    const items = [
      { text: "Read the repo", state: "done" as const },
      { text: "Play one journey", state: "doing" as const },
      { text: "Report", state: "todo" as const },
    ];
    const states = (status: string | undefined) => settledChecklist(items, status).map((i) => i.state);
    assert.deepEqual(states("running"), ["done", "doing", "todo"]);
    assert.deepEqual(states("waiting"), ["done", "doing", "todo"]);
    assert.deepEqual(states("success"), ["done", "done", "done"]);
    assert.deepEqual(states("error"), ["done", "todo", "todo"]);
    assert.deepEqual(states("cancelled"), ["done", "todo", "todo"]);
  });

  it("a job's card follows the job's newer turns once it is continued, on the job's newest card in the thread", () => {
    // The card's turn asked; the person pressed Go and the job runs again.
    const asked = { workflow: "job", runId: "1793900000000" };
    const runs = [
      { workflow: "job", runId: "1793900009000", status: "running" },
      { workflow: "browser-explore", runId: "1793900008000", status: "success", parentRunId: "1793900000000" },
      { workflow: "job", runId: "1793900000000", status: "success" },
    ];
    assert.deepEqual(cardTurn(asked, runs, true), { workflow: "job", runId: "1793900009000" }, "the turn the Go started");
    assert.deepEqual(cardTurn(asked, runs, false), asked, "a newer card in the thread shows that turn");
    assert.deepEqual(cardTurn(asked, runs.slice(1), true), asked, "a run a turn launched is not a turn");
    assert.deepEqual(cardTurn(asked, undefined, true), asked, "the job is being read");
    assert.deepEqual(cardTurn({ runId: "1793900009000" }, runs, true), { runId: "1793900009000" }, "already the newest");
    // The question it asked is answered once the job took a turn since.
    assert.equal(answeredSince(runs, asked.runId), true);
    assert.equal(answeredSince(runs, "1793900009000"), false);
    // Each job's newest card in a thread, oldest turn first.
    const cards = newestJobCards([
      { jobs: [{ job: "j1", runId: "r1" }] },
      { jobs: [] },
      { jobs: [{ job: "j2", runId: "r2" }, { job: "j1", runId: "r3" }] },
    ]);
    assert.deepEqual([...cards], [["j1", "r3"], ["j2", "r2"]]);
  });

  it("a job's card: its pill, and the live strip's line and tally for the run in flight", () => {
    assert.deepEqual(jobLook("success", "Which repo?"), { label: "Needs an answer", tone: "attention" });
    assert.deepEqual(jobLook("success"), { label: "Done", tone: "ok" });
    assert.deepEqual(jobLook("running"), { label: "Running", tone: "running" });
    assert.deepEqual(jobLook("error"), { label: "Failed", tone: "failed" });
    assert.deepEqual(jobLook("cancelling"), { label: "Stopping", tone: "running" });
    // Stop: a run in flight, its workflow known, a thread the viewer may act in.
    assert.equal(canStopJob("running", "job", false), true);
    assert.equal(canStopJob("cancelling", "job", false), true, "still shown, as Stopping");
    assert.equal(canStopJob("running", "job", true), false, "a read-only thread");
    assert.equal(canStopJob("running", undefined, false), false, "no workflow to cancel");
    assert.equal(canStopJob("success", "job", false), false);
    const at = "2026-11-04T10:00:00Z";
    const strip = liveStrip(
      [
        { kind: "status", at, runId: "r1", title: "Reading the repo" },
        { kind: "status", at, runId: "r0", title: "an older turn's line" },
        { kind: "image", at, runId: "r1", url: "/jobs/j/files/shots/001.png" },
        { kind: "image", at, runId: "r1", url: "/jobs/j/files/shots/002.png" },
        { kind: "walkthrough", at, runId: "r1", url: "/jobs/j/files/w/walkthrough.json", state: "stopped" },
        { kind: "pod", at, id: "pod-1", state: "held" },
        { kind: "evidence", at, runId: "r1", id: "e1", state: "supported" },
        { kind: "evidence", at, runId: "r1", id: "e2", state: "planned" },
        { kind: "graph", at, runId: "r1", id: "r1" },
      ],
      "r1",
    );
    assert.equal(strip.status, "Reading the repo");
    assert.deepEqual(strip.items, [], "a line with no checklist");
    assert.deepEqual(strip.tally, ["1 recording, 1 stopped", "2 shots", "pod held", "2 checks: 1 supported, 1 waiting on a look"]);
    assert.equal(strip.shot?.url, "/jobs/j/files/w/walkthrough.json");
  });

  it("the live strip's checklist: the newest status's items, what is whole of them; an older status's never", () => {
    const at = "2026-11-04T10:00:00Z";
    const first = { kind: "status", at, runId: "r1", title: "Reading the repo", detail: { items: [{ text: "Read the repo", state: "doing" }, { text: "Write the fix", state: "todo" }] } };
    assert.deepEqual(liveStrip([first], "r1").items, [{ text: "Read the repo", state: "doing" }, { text: "Write the fix", state: "todo" }]);
    // The feed keeps one status per run, the newest: its list is the list.
    const next = {
      kind: "status",
      at,
      runId: "r1",
      title: "Writing the fix",
      detail: { round: 2, items: [{ text: "Read the repo", state: "done" }, { text: "Write the fix", state: "doing" }, { text: "", state: "todo" }, { text: "Ship it", state: "later" }, null] },
    };
    const strip = liveStrip([{ kind: "status", at, runId: "r0", title: "an older turn's", detail: { items: [{ text: "x", state: "done" }] } }, next], "r1");
    assert.equal(strip.status, "Writing the fix");
    assert.deepEqual(strip.items, [{ text: "Read the repo", state: "done" }, { text: "Write the fix", state: "doing" }], "an empty step or an unknown state is dropped");
    assert.deepEqual(liveStrip([{ kind: "status", at, runId: "r1", title: "x", detail: { items: "not a list" } }], "r1").items, []);
  });

  it("the live strip shows the frames of a run the turn started (a journey's play), never its line, nor an earlier or later turn's", () => {
    const at = "2026-12-12T22:22:49Z";
    const turn = "1797114169000";
    const updates = [
      { kind: "status", at, runId: turn, title: "Running the journeys", detail: { items: [{ text: "Run the tests", state: "doing" }] } },
      { kind: "walkthrough", at, runId: "1797114100000", url: "/jobs/j/files/walkthroughs/001/walkthrough.json", state: "done" },
      // The `journeys` run's check, playing a journey: a run of its own.
      { kind: "walkthrough", at, runId: "1797114170084", url: "/jobs/j/files/walkthroughs/002/walkthrough.json", state: "recording" },
      { kind: "status", at, runId: "1797114169484", title: "a child's own line" },
    ];
    const strip = liveStrip(updates, turn);
    assert.equal(strip.shot?.url, "/jobs/j/files/walkthroughs/002/walkthrough.json");
    assert.deepEqual(strip.tally, ["1 recording"], "the earlier turn's recording is not this turn's");
    assert.equal(strip.status, "Running the journeys", "the checklist stays the turn's own");
    // Once the job took another turn, what ran after it is that turn's.
    const runs = [{ runId: "1797114200000" }, { runId: "1797114169484", parentRunId: turn }, { runId: turn }, { runId: "1797114100000" }];
    assert.equal(nextTurn(runs, turn), "1797114200000");
    assert.equal(nextTurn(runs, "1797114200000"), undefined);
    const later = [...updates, { kind: "image", at, runId: "1797114200500", url: "/jobs/j/files/shots/009.png" }];
    assert.equal(liveStrip(later, turn, undefined, nextTurn(runs, turn)).shot?.url, "/jobs/j/files/walkthroughs/002/walkthrough.json");
  });

  it("the live strip carries a live page a run the turn started put on the card (a scale run's wall), opened as the app with its input", () => {
    const at = "2026-12-17T20:00:00Z";
    const turn = "1797114169000";
    const updates = [
      { kind: "status", at, runId: turn, title: "Load-testing the box" },
      { kind: "app", at, runId: "1797114170000", id: "scale:1797114170000", title: "Scale run", state: "live", detail: { app: "strut/scale", input: { run: "1797114170000" } } },
    ];
    const strip = liveStrip(updates, turn);
    assert.deepEqual(strip.app, { title: "Scale run", href: `?app=${encodeURIComponent("strut/scale")}&input=${encodeURIComponent("run=1797114170000")}` });
    assert.deepEqual(strip.tally, [], "a page is not counted");
    assert.equal(liveStrip(updates, "1797114200000").app, undefined, "a later turn's card has none");
    assert.equal(liveApp({ kind: "app", at, detail: {} }), null, "no app, no link");
    assert.equal(liveApp({ kind: "image", at, url: "/jobs/j/files/a.png" }), null);
  });

  it("the live strip's tile: a shot is its own picture, a recording its newest frame; only the job's own files", () => {
    const at = "2026-11-04T10:00:00Z";
    assert.deepEqual(livePicture({ kind: "image", at, url: "/jobs/j/files/shots/002.png" }, "j"), { open: "/jobs/j/files/shots/002.png", picture: "shots/002.png" });
    const rec = { kind: "walkthrough", at, url: "/jobs/j/files/walkthroughs/001/walkthrough.json", state: "recording" };
    // Until its manifest is read, a recording has no picture yet.
    assert.deepEqual(livePicture(rec, "j"), { open: rec.url, manifest: "walkthroughs/001/walkthrough.json" });
    const manifest = JSON.stringify({ status: "recording", frames: [{ file: "01.png", caption: "Sign-in page" }, { file: "02.png", caption: "Signed in" }] });
    assert.deepEqual(livePicture(rec, "j", manifest), {
      open: rec.url,
      manifest: "walkthroughs/001/walkthrough.json",
      picture: "walkthroughs/001/02.png",
      frame: { caption: "Signed in" },
    });
    // A journey's frame carries its step, drawn under the picture as the player draws it.
    const journey = JSON.stringify({ status: "stopped", frames: [{ file: "01.png", caption: 'expect: {"text":["Under review"]}', step: { expect: { text: ["Under review"] } }, failed: "not on the page" }] });
    assert.deepEqual(livePicture(rec, "j", journey)?.frame, { caption: 'expect: {"text":["Under review"]}', step: { expect: { text: ["Under review"] } }, failed: "not on the page" });
    assert.deepEqual(livePicture(rec, "j", "not json"), { open: rec.url, manifest: "walkthroughs/001/walkthrough.json" });
    assert.equal(livePicture({ kind: "image", at, url: "/jobs/other/files/shots/001.png" }, "j"), null, "another job's file");
    assert.equal(livePicture({ kind: "image", at, url: "/artifacts/r1/shots/001.png" }, "j"), null, "a run's own artifacts");
    assert.equal(livePicture({ kind: "image", at }, "j"), null);
  });

  it("claims: what is wrong first — refuted, then never verified, then stale, then supported", () => {
    const claim = (id: string, status: LedgerClaim["status"]): LedgerClaim => ({ id, text: id, status, assertedOnly: false, unverified: 0, checks: [] });
    const sorted = sortClaims([claim("ok", "supported"), claim("old", "stale"), claim("new", "unknown"), claim("bad", "refuted")]);
    assert.deepEqual(sorted.map((c) => c.id), ["bad", "new", "old", "ok"]);
  });

  it("a captcha: its manifest, taps on a grid toggle cells, the answer is the job's next turn", () => {
    const m = parseCaptcha(JSON.stringify({ image: "captcha-2.png", instruction: "Pick the buses", site: "x.com", mode: "tap", round: 2, maxRounds: 5, grid: { rows: 3, cols: 3 }, state: "waiting", expiresAt: "2026-11-04T10:00:00Z" }))!;
    assert.deepEqual([m.image, m.mode, m.round, m.grid], ["captcha-2.png", "tap", 2, { rows: 3, cols: 3 }]);
    assert.equal(parseCaptcha("{}"), null);
    assert.equal(parseCaptcha("not json"), null);
    const tap = tapAt(150, 50, { left: 100, top: 0, width: 300, height: 300 });
    assert.deepEqual(tap, { nx: 1 / 6, ny: 1 / 6 });
    const once = toggleCell([], tap, m.grid!);
    assert.deepEqual(once, [{ nx: 1 / 6, ny: 1 / 6 }]);
    assert.deepEqual(toggleCell(once, { nx: 0.05, ny: 0.3 }, m.grid!), [], "the same cell again clears it");
    assert.equal(captchaPrompt({ round: 2, site: "x.com", taps: once }), '[captcha-answer] {"round":2,"site":"x.com","taps":[{"nx":0.16666666666666666,"ny":0.16666666666666666}]}');
  });

  it("a pull request: which artifact is one, its pill, its checks in a line, Merge and Fix", () => {
    const at = { repo: "a/b", number: 5, url: "https://github.com/a/b/pull/5" };
    assert.deepEqual(prOf({ kind: "pull_request", url: "https://github.com/a/b/pull/5/files" }), at);
    assert.deepEqual(prOf({ kind: "pull_request", content: '{"url":"https://github.com/a/b/pull/5","state":"open"}' }), at);
    assert.deepEqual(prOf({ kind: "pull_request", content: "https://github.com/a/b/pull/5" }), at, "a bare link");
    assert.equal(prOf({ kind: "markdown", url: "https://github.com/a/b/pull/5" }), null);
    // Any forge's, read as the server reads one (src/git-hosts.ts pullRequestAt).
    for (const url of ["https://gitlab.com/g/sub/b/-/merge_requests/5/diffs", "https://codeberg.org/a/b/pulls/5", "http://localhost:3000/a/b/pulls/5", "http://git.acme.test/a/b/pulls/5", "https://example.com/pull/5"]) {
      assert.deepEqual(prOf({ kind: "pull_request", url }), pullRequestAt(url), url);
    }
    assert.deepEqual(prOf({ kind: "pull_request", url: "https://gitlab.com/g/sub/b/-/merge_requests/5/diffs" }), { repo: "g/sub/b", number: 5, url: "https://gitlab.com/g/sub/b/-/merge_requests/5" });
    assert.equal(prKey({ url: "https://github.com/A/B/pull/5" }), prKey(at), "one card per pull request, whatever the case");
    assert.notEqual(prKey({ url: "https://codeberg.org/a/b/pulls/5" }), prKey(at), "a repository's #5 on another forge is another");
    assert.deepEqual(prPill("merged"), { label: "Merged", tone: "merged" });
    assert.deepEqual(prPill("draft"), { label: "Draft", tone: "muted" });
    assert.match(prIconColor("open"), /emerald/);
    assert.match(prIconColor("merged"), /violet/);
    assert.equal(prIconColor("closed"), "text-muted-foreground");
    assert.equal(prIconColor("draft"), "text-muted-foreground");
    assert.equal(prIconColor(undefined), "text-muted-foreground");
    assert.equal(prSummaryState([]), undefined);
    assert.equal(prSummaryState([undefined]), undefined);
    assert.equal(prSummaryState(["closed"]), "closed");
    assert.equal(prSummaryState(["closed", "merged"]), "merged");
    assert.equal(prSummaryState(["merged", "draft"]), "draft");
    assert.equal(prSummaryState(["merged", "open", "closed"]), "open");
    assert.deepEqual(
      prHoverItems(
        [
          { url: "https://github.com/a/b/pull/5", repo: "a/b", number: 5, title: "Old title", state: "open" },
          { url: "https://github.com/A/B/pull/5", repo: "A/B", number: 5 },
          { url: "https://github.com/a/b/pull/6", repo: "a/b", number: 6 },
        ],
        new Map([[prKey({ url: "https://github.com/a/b/pull/5" }), { title: "Live title", state: "merged" }]]),
      ),
      [
        { url: "https://github.com/a/b/pull/5", repo: "a/b", number: 5, title: "Live title", state: "merged" },
        { url: "https://github.com/a/b/pull/6", repo: "a/b", number: 6, title: "Pull request", state: undefined },
      ],
    );
    assert.equal(checksLine({ passed: 2, failed: 1, running: 1, skipped: 0, total: 4 }), "2 of 4 checks passed · 1 failed · 1 running");
    assert.equal(checksLine({ passed: 0, failed: 0, running: 0, skipped: 0, total: 0 }), "");
    assert.equal(canMerge({ state: "open", mergeable: null }), true, "GitHub still checking: offered, it refuses a conflict itself");
    assert.equal(canMerge({ state: "open", mergeable: false }), false);
    assert.equal(canMerge({ state: "draft", mergeable: true }), false);
    assert.equal(prLive("open"), true);
    assert.equal(prLive("merged"), false);
    assert.equal(prLive("closed"), false);
    assert.equal(isPermanentPrError(new Error("pr_no_provider: nothing here reads a pull request on git.acme.test")), true);
    assert.equal(isPermanentPrError(new Error("pr_bad_url: not https")), true);
    assert.equal(isPermanentPrError(new Error("github_unauthorized: bad token")), true);
    assert.equal(isPermanentPrError(new Error("github_not_found: HTTP 404")), true);
    assert.equal(isPermanentPrError(new Error("Request timed out")), false);
    assert.equal(isPermanentPrError(new Error("github_rate_limited: limit used up")), false);
    assert.equal(isPermanentPrError(new Error("github_error: could not read (502: bad gateway)")), false);
    assert.equal(prRefetchInterval({ data: { state: "open" }, error: null }, 30_000), 30_000);
    assert.equal(prRefetchInterval({ data: { state: "draft" }, error: null }, 30_000), 30_000);
    assert.equal(prRefetchInterval({ data: { state: "merged" }, error: null }, 30_000), false);
    assert.equal(prRefetchInterval({ data: { state: "closed" }, error: null }, 30_000), false);
    assert.equal(prRefetchInterval({ data: { state: "open" }, error: new Error("Request timed out") }, 30_000), 30_000, "timeout keeps polling so the card recovers");
    assert.equal(prRefetchInterval({ data: undefined, error: new Error("Request timed out") }, 30_000), 30_000, "initial timeout keeps polling");
    assert.equal(prRefetchInterval({ data: { state: "open" }, error: new Error("github_rate_limited: limit used up") }, 30_000), 30_000, "rate limit keeps polling");
    assert.equal(prRefetchInterval({ data: { state: "open" }, error: new Error("github_error: 502") }, 30_000), 30_000, "transient forge error keeps polling");
    assert.equal(prRefetchInterval({ data: undefined, error: new Error("pr_no_provider: unsupported") }, 30_000), false, "permanent refusal stops polling");
    assert.equal(prRefetchInterval({ data: { state: "open" }, error: new Error("github_unauthorized: bad token") }, 30_000), false, "auth refusal stops polling");
    assert.equal(prRefetchInterval({ data: { state: "open" }, error: new Error("github_not_found: 404") }, 30_000), false, "not found stops polling");
    const lintFailed = [{ name: "lint", status: "failed" as const }, { name: "test", status: "passed" as const }, { name: "e2e", status: "failed" as const }];
    assert.equal(
      fixPrompt({ repo: "a/b", number: 5, head: "fix/login", base: "main", mergeable: true, checks: lintFailed }),
      "The checks on a/b#5 failed: lint, e2e. Find out why, fix it, and push the fix to fix/login — the same pull request.",
    );
    // A conflicted PR runs no checks (GitHub can't make the merge commit), so
    // conflicts alone offer Fix, with words of their own.
    assert.equal(canFix({ state: "open", mergeable: false, checks: [] }), true, "conflicts alone: Fix");
    assert.equal(canFix({ state: "open", mergeable: true, checks: lintFailed }), true, "failed checks: Fix");
    assert.equal(fixLabel({ mergeable: false, checks: [] }), "Fix conflicts");
    assert.equal(fixLabel({ mergeable: true, checks: lintFailed }), "Fix failing checks");
    assert.equal(fixLabel({ mergeable: false, checks: lintFailed }), "Fix conflicts & checks");
    assert.equal(canFix({ state: "open", mergeable: null, checks: [] }), false, "nothing wrong yet: no Fix");
    assert.equal(canFix({ state: "open", mergeable: true, checks: [{ name: "test", status: "running" }] }), false);
    assert.equal(canFix({ state: "draft", mergeable: false, checks: lintFailed }), false, "only an open PR");
    assert.equal(canFix({ state: "merged", mergeable: false, checks: lintFailed }), false);
    assert.equal(
      fixPrompt({ repo: "a/b", number: 5, head: "fix/login", base: "main", mergeable: false, checks: [] }),
      "a/b#5 has conflicts with main. Merge main into fix/login, resolve them, and push to fix/login — the same pull request.",
    );
    assert.equal(
      fixPrompt({ repo: "a/b", number: 5, head: "fix/login", base: "main", mergeable: false, checks: lintFailed }),
      "The checks on a/b#5 failed: lint, e2e. Find out why, fix it, and push the fix to fix/login — the same pull request. a/b#5 has conflicts with main. Merge main into fix/login, resolve them, and push to fix/login — the same pull request.",
      "both: the checks' sentence first, as strut's own fix turn words it",
    );
  });

  it("a proposal only an admin accepts: Accept for an admin, the line for anyone else, neither until the live read says who the viewer is", () => {
    assert.equal(acceptLook(undefined, undefined), "accept", "any other proposal: Accept, as before");
    assert.equal(acceptLook(undefined, { admin: false }), "accept");
    assert.equal(acceptLook("admin", { admin: true }), "accept");
    assert.equal(acceptLook("admin", { admin: false }), "admin");
    assert.equal(acceptLook("admin", undefined), "unknown");
    // Someone else's card in a shared conversation: whose ask it was, by name.
    assert.equal(waitingFor("evanfeenstra-cd06a17ecfb5779b4a71"), "Waiting for evanfeenstra to decide: it was their ask.");
    assert.equal(waitingFor(undefined), "Waiting for the person who asked to decide.");
  });

  it("stepLabel: follows Naming Concepts for knowledge/* steps and formats other steps normally", () => {
    assert.equal(stepLabel("knowledge/add-page"), "Knowledge · add concept");
    assert.equal(stepLabel("knowledge/edit-page"), "Knowledge · edit concept");
    assert.equal(stepLabel("knowledge/write-pages"), "Knowledge · write concepts");
    assert.equal(stepLabel("graph/create-node"), "Graph · create node");
    assert.equal(stepLabel("package/install"), "Package · install");
    assert.equal(stepLabel("exec"), "exec");
  });

  it("conceptProposalTarget and conceptGraphConfig: pending add, applied add, rejected add, edit, and non-PARENT_OF edges", () => {
    // Pending knowledge/add-page under Job
    const addTarget = conceptProposalTarget("knowledge/add-page", {
      source_ref_id: "root",
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "senza-lnd Deprecated", docs: "Long enough docs." },
    });
    assert.deepEqual(addTarget, {
      kind: "add",
      parentRefId: "root",
      name: "senza-lnd Deprecated",
      edgeType: "PARENT_OF",
    });

    assert.deepEqual(conceptGraphConfig(addTarget!, "pending"), {
      refId: "root",
      knowledgeRefId: "root",
      proposed: {
        id: PROPOSED_CONCEPT_ID,
        name: "senza-lnd Deprecated",
        nodeType: "Concept",
        edgeType: "PARENT_OF",
        badge: "New",
      },
    });

    assert.equal(conceptGraphConfig(addTarget!, "rejected")?.proposed?.badge, "Not added");

    // Applied knowledge/add-page centres on the newly created Concept ref_id
    const appliedTarget = conceptProposalTarget(
      "knowledge/add-page",
      { source_ref_id: "root", edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Old" } },
      { resultOutput: { target_ref_id: "new-id" }, edits: { name: "Browser" } },
    );
    assert.equal(appliedTarget?.refId, "new-id");
    assert.deepEqual(conceptGraphConfig(appliedTarget!, "applied"), {
      refId: "new-id",
      knowledgeRefId: "new-id",
    });

    // knowledge/edit-page centres on the Concept with Editing badge while pending
    const editTarget = conceptProposalTarget("knowledge/edit-page", { ref_id: "setup" });
    assert.deepEqual(editTarget, { kind: "edit", refId: "setup" });
    assert.deepEqual(conceptGraphConfig(editTarget!, "pending"), {
      refId: "setup",
      knowledgeRefId: "setup",
      centerBadge: "Editing",
    });
    assert.deepEqual(conceptGraphConfig(editTarget!, "applied"), {
      refId: "setup",
      knowledgeRefId: "setup",
    });

    // Non-Concept proposals return null
    assert.equal(conceptProposalTarget("package/install", { package: "a/b" }), null);
    assert.equal(conceptProposalTarget("graph/create-triplet", { source_ref_id: "a", edge_type: "ABOUT", target_type: "Person" }), null);

    // otherEdges filters PARENT_OF and sorts by count descending
    assert.deepEqual(otherEdges({ PARENT_OF: 3, "<-PARENT_OF": 1, "<-ACCESSED": 42, ABOUT: 5, "<-DERIVED_FROM": 5 }), [
      { type: "ACCESSED", direction: "in", count: 42 },
      { type: "ABOUT", direction: "out", count: 5 },
      { type: "DERIVED_FROM", direction: "in", count: 5 },
    ]);
  });

  it("inlineDocsField, mergeInlineEdits, and applyDraftToEditable: inline docs editing for Add Concept proposals", () => {
    const editable = [
      { key: "name", label: "Name", value: "Company and Product Research", required: true },
      { key: "description", label: "Description", value: "Open when asked to research a company." },
      { key: "docs", label: "Text", value: "Initial concept docs.", kind: "multiline" as const },
    ];
    const addTarget = { kind: "add" as const, parentRefId: "root", name: "Company and Product Research", edgeType: "PARENT_OF" };
    const editTarget = { kind: "edit" as const, refId: "existing" };

    // Only Add Concept proposals expose the inline docs field.
    assert.equal(inlineDocsField(addTarget, editable)?.key, "docs");
    assert.equal(inlineDocsField(editTarget, editable), undefined);
    assert.equal(inlineDocsField(null, editable), undefined);
    assert.equal(inlineDocsField(addTarget, undefined), undefined);

    // Unmodified draft returns undefined so Accept does not mark the proposal as Edited.
    assert.equal(mergeInlineEdits(editable, "docs", null), undefined);
    assert.equal(mergeInlineEdits(editable, "docs", "Initial concept docs."), undefined);

    // Modified draft returns all editable fields with the updated docs value.
    assert.deepEqual(mergeInlineEdits(editable, "docs", "Updated concept docs."), {
      name: "Company and Product Research",
      description: "Open when asked to research a company.",
      docs: "Updated concept docs.",
    });

    // Opening Edit carries the inline docs draft into the full edit form.
    assert.equal(applyDraftToEditable(editable, "docs", null), editable);
    assert.deepEqual(applyDraftToEditable(editable, "docs", "Draft in progress"), [
      editable[0],
      editable[1],
      { ...editable[2], value: "Draft in progress" },
    ]);
  });

  it("proposalErrorDisplay & isUncaughtError: plain-language notes for handled git/proposal states, red reserved for uncaught exceptions", () => {
    assert.equal(proposalErrorDisplay(undefined), null);
    assert.equal(proposalErrorDisplay("   "), null);

    // Non-fast-forward git push rejection (normal state needing a pull first)
    const rawPushRejected =
      "push_rejected: the push to main on https://github.com/stakwork/strut-canvas failed — main moved on the remote: Pull, then Commit again — To https://github.com/stakwork/strut-canvas ! [rejected] HEAD -> main (fetch first) error: failed to push some refs";
    assert.deepEqual(proposalErrorDisplay(rawPushRejected), {
      summary: "Remote branch main has new commits. Pull the latest changes, then commit again.",
      detail: rawPushRejected,
      uncaught: false,
    });

    // Other handled git/package refusal codes stay amber (uncaught: false)
    const noPerm = proposalErrorDisplay("no_push_permission: the push to https://github.com/org/repo was refused — 403");
    assert.equal(noPerm?.uncaught, false);
    assert.match(noPerm?.summary ?? "", /Permission denied/);
    assert.ok(noPerm?.detail?.includes("403"));

    const merging = proposalErrorDisplay("package_repo_merging: a pull's merge waits in the working copy");
    assert.equal(merging?.uncaught, false);
    assert.match(merging?.summary ?? "", /merge conflicts/i);

    const admin = proposalErrorDisplay("admin_required: only an admin may approve this");
    assert.equal(admin?.uncaught, false);
    assert.equal(admin?.summary, "An admin must approve this.");

    // Generic refusal with raw technical stderr splits headline from detail and stays non-uncaught
    const generic = proposalErrorDisplay("custom_refusal: could not apply patch — fatal: corrupt patch at line 10");
    assert.deepEqual(generic, {
      summary: "Could not apply patch.",
      detail: "custom_refusal: could not apply patch — fatal: corrupt patch at line 10",
      uncaught: false,
    });

    // Uncaught exceptions and HTTP 5xx are flagged uncaught: true (red)
    assert.equal(isUncaughtError("TypeError: Cannot read properties of undefined"), true);
    assert.equal(isUncaughtError("Request failed with HTTP 500 Internal Server Error"), true);
    assert.equal(isUncaughtError("push_rejected: fetch first"), false);
    assert.deepEqual(proposalErrorDisplay("TypeError: Cannot read properties of undefined"), {
      summary: "TypeError: Cannot read properties of undefined",
      uncaught: true,
    });
  });

  it("parseUnifiedDiff: parses hunk headers, section anchors, line numbers, gaps, and counts", async () => {
    const { parseUnifiedDiff } = await import("./jamie/src/lib/proposals.js");
    const parsed = parseUnifiedDiff(
      [
        "@@ -42,4 +42,5 @@ ## Milestones: names and order",
        " ## Milestones: names and order",
        " - Do not append a new milestone.",
        "+- Organize features as a mini-roadmap inside each milestone.",
        " - A milestone name is short.",
        "@@ -80,2 +81,1 @@ ## Tools",
        "-Old line",
        " Keep line",
      ].join("\n"),
    );
    assert.equal(parsed.adds, 1);
    assert.equal(parsed.dels, 1);
    assert.equal(parsed.section, "## Milestones: names and order");
    assert.equal(parsed.hunks.length, 2);
    assert.equal(parsed.hunks[0]!.gapBefore, 41);
    assert.equal(parsed.hunks[0]!.rows[2]!.op, "add");
    assert.equal(parsed.hunks[0]!.rows[2]!.b, 44);
    assert.equal(parsed.hunks[1]!.gapBefore, 35);
    assert.equal(parsed.truncated, false);
  });

  it("an attached file: an image a thumbnail, text to read, the rest a chip; nothing without a path", () => {
    const at = (name: string, mediaType: string, path: string | null = `attachments/${name}`) => attachmentShow({ name, mediaType, ...(path ? { path } : {}) });
    assert.equal(at("a.png", "image/png"), "image");
    assert.equal(at("a.svg", "image/svg+xml"), "file", "an SVG is a document, never drawn as an image here");
    assert.equal(at("notes.md", "application/octet-stream"), "text", "by its name");
    assert.equal(at("data.json", "application/json"), "text");
    assert.equal(at("brief.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "file");
    assert.equal(at("a.png", "image/png", null), "file", "a turn read before strut said where");
    assert.equal(isImageMediaType("image/png"), true);
    assert.equal(isImageMediaType("image/jpeg"), true);
    assert.equal(isImageMediaType("image/webp"), true);
    assert.equal(isImageMediaType("image/svg+xml"), false, "SVG is never drawn as an image thumbnail");
    assert.equal(isImageMediaType("application/pdf"), false);
    assert.equal(isImageMediaType(""), false);
  });

  it("Connect's icon: once account/links has answered, unless the host links Peel in its own settings", () => {
    assert.equal(offersConnect(undefined), false, "nothing before the answer, so it never shows and then goes");
    assert.equal(offersConnect({ jamieConnect: true }), true);
    assert.equal(offersConnect({ jamieConnect: false }), false, "STRUT_HOST_CONFIG's \"jamieConnect\": false");
  });

  it("STRUT_HOST_CONFIG's `jamieConnect`: false or nothing, a key of its own beside `jamie`", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-jamie-connect-"));
    const file = join(dir, "host.json");
    try {
      await writeFile(file, JSON.stringify({ jamieConnect: false }));
      assert.deepEqual(hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), { jamieConnect: false });
      await writeFile(file, JSON.stringify({ knowledge: false }));
      assert.deepEqual(hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), { knowledge: false }, "absent: Jamie offers Connect");
      for (const bad of [true, "false", 0, null, { connect: false }]) {
        await writeFile(file, JSON.stringify({ jamieConnect: bad }));
        assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"jamieConnect" must be false/, JSON.stringify(bad));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("STRUT_HOST_CONFIG's `jamie`: false or nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-jamie-host-"));
    const file = join(dir, "host.json");
    try {
      await writeFile(file, JSON.stringify({ jamie: false }));
      assert.deepEqual(hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), { jamie: false });
      await writeFile(file, JSON.stringify({ jamie: { title: "x" } }));
      assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"jamie" must be false/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a chat's and its jobs' linked nodes: each once, the chat's first, named by type and name", () => {
    const n = (node: string, o: Record<string, unknown> = {}) => ({ node, by: "alice", at: "t", open: `?app=x&input=node%3D${node}`, ...o });
    const chat = [n("f1", { type: "Feature", name: "Passkey login", why: "linked by hand" })];
    const job = [n("f1", { type: "Feature", name: "Passkey login", by: "acme/upkeep" }), n("m1", { type: "Milestone", name: "Sign-in" })];
    assert.deepEqual(nodesOnce(chat, undefined, job).map((x) => [x.node, x.why]), [["f1", "linked by hand"], ["m1", undefined]]);
    assert.equal(nodeLabel(job[1]!), "Milestone: Sign-in");
    assert.equal(nodeLabel(n("c1", { name: "Billing" })), "Billing");
    assert.equal(nodeLabel(n("bare")), "bare");
  });

  it("knows no app's node types: the pill reads the chat's and job's links, never every card", async () => {
    const src = join(JAMIE_DIR, "src");
    const files = ["hooks.ts", "components/Thread.tsx", "components/JobCard.tsx", "components/NodePill.tsx"];
    for (const f of files) {
      const text = await readFile(join(src, f), "utf-8");
      assert.doesNotMatch(text, /stadeum\/canvas|Initiative|Milestone|"Feature"/, `${f} names no app's node types`);
    }
  });

  it("greetingLine & firstNameOf: personalized first name when stored, clean time-of-day fallback for Peel/owner/raw actor IDs", () => {
    const morning = new Date("2026-12-18T09:15:00.000Z");
    const afternoon = new Date("2026-12-18T14:30:00.000Z");
    const evening = new Date("2026-12-18T20:45:00.000Z");
    assert.equal(timeOfDayGreeting(morning, "UTC"), "Good morning");
    assert.equal(timeOfDayGreeting(afternoon, "UTC"), "Good afternoon");
    assert.equal(timeOfDayGreeting(evening, "UTC"), "Good evening");
    assert.equal(timeOfDayGreeting(morning, "Bad/Zone"), "Good morning");

    assert.equal(firstNameOf("Tom Smith"), "Tom");
    assert.equal(firstNameOf("  Evan  "), "Evan");
    assert.equal(firstNameOf("owner"), undefined, "never greet local Peel owner placeholder");
    assert.equal(firstNameOf("OWNER"), undefined);
    assert.equal(firstNameOf("tomsmith-fa66b19bc00d9a6ebb8b"), undefined, "never greet raw actor ID");
    assert.equal(firstNameOf("secp:02deadbeef"), undefined);
    assert.equal(firstNameOf("sphinx:03abcdef"), undefined);
    assert.equal(firstNameOf("0123456789abcdef0123"), undefined);
    assert.equal(firstNameOf(undefined), undefined);

    assert.deepEqual(greetingParts(morning, "Tom Smith", "UTC"), { greeting: "Good morning", name: "Tom" });
    assert.deepEqual(greetingParts(afternoon, "owner", "UTC"), { greeting: "Good afternoon" });
    assert.equal(greetingLine(morning, "Tom Smith", "UTC"), "Good morning Tom");
    assert.equal(greetingLine(afternoon, "owner", "UTC"), "Good afternoon");
    assert.equal(greetingLine(evening, undefined, "UTC"), "Good evening");
    assert.equal(FOR_YOU_INITIAL_CAP, 3);
    assert.equal(prExternalLabel("https://github.com/stakwork/strut/pull/1371"), "Open on GitHub");
    assert.equal(prExternalLabel("https://gitlab.com/acme/app/-/merge_requests/4"), "Open on GitLab");
    assert.equal(prExternalLabel("https://git.internal.example/acme/app/pulls/9"), "Open pull request");
    assert.equal(deliverableVisualKind({ id: "w", kind: "walkthrough", title: "Recording", path: "walkthroughs/001/walkthrough.json", at: "" }), "walkthrough");
    assert.equal(deliverableVisualKind({ id: "s", kind: "image", title: "Shot", path: "shots/001.png", at: "" }), "image");
    assert.equal(deliverableVisualKind({ id: "h", kind: "html", title: "Proto", path: "index.html", at: "" }), "html");
    assert.equal(nextTriageSelection(["a", "b", "c"], "a"), "b");
    assert.equal(nextTriageSelection(["a", "b", "c"], "c"), "b");
    assert.equal(nextTriageSelection(["a"], "a"), null);
    assert.equal(isUnifiedDiffText("@@ -1,2 +1,2 @@\n-old\n+new"), true);
    assert.equal(isUnifiedDiffText("plain code snippet"), false);
  });

  it("For you inbox: surfaces only pending approvals, unreviewed deliverables, open PRs, and paused questions — never generic recent chats", () => {
    const now = Date.parse("2026-12-18T10:00:00.000Z");
    const proposals = [
      { id: "p-pending", step: "stadeum/code/promote", title: "Promote strut to prod", status: "pending" as const, url: "/proposals/p-pending", createdAt: "2026-12-18T09:56:00.000Z", session: "tom/c1" },
      { id: "p-replaced", step: "stadeum/code/promote", title: "Old proposal", status: "pending" as const, url: "/proposals/p-replaced", createdAt: "2026-12-18T09:50:00.000Z", replacedBy: "p-pending" },
      { id: "p-applied", step: "stadeum/code/promote", title: "Done proposal", status: "applied" as const, url: "/proposals/p-applied", createdAt: "2026-12-18T09:40:00.000Z" },
    ];
    const conversations = [
      {
        id: "tom/plain",
        title: "Just a normal recent chat",
        createdAt: "2026-12-18T09:00:00.000Z",
        updatedAt: "2026-12-18T09:59:00.000Z",
        turns: 2,
        unread: true,
      },
      {
        id: "tom/proto",
        title: "Prototype Jamie screen",
        createdAt: "2026-12-18T09:00:00.000Z",
        updatedAt: "2026-12-18T09:55:00.000Z",
        turns: 2,
        unread: true,
        deliverable: { id: "d1", kind: "html", label: "Prototype", title: "Jamie Options", url: "/jobs/j1/files/index.html", job: "j1", path: "index.html", at: "2026-12-18T09:55:00.000Z" },
      },
      {
        id: "tom/read-proto",
        title: "Already read prototype",
        createdAt: "2026-12-18T08:00:00.000Z",
        updatedAt: "2026-12-18T08:30:00.000Z",
        seenAt: "2026-12-18T08:35:00.000Z",
        turns: 2,
        unread: false,
        deliverable: { id: "d2", kind: "html", title: "Old Mockup", url: "/jobs/j2/files/index.html", at: "2026-12-18T08:30:00.000Z" },
      },
      {
        id: "tom/pr-chat",
        title: "Fix header",
        createdAt: "2026-12-18T07:00:00.000Z",
        updatedAt: "2026-12-18T09:54:00.000Z",
        turns: 2,
        unread: false,
        jobs: [
          {
            job: "j-pr",
            prs: [
              { url: "https://github.com/stakwork/strut/pull/1395", repo: "stakwork/strut", number: 1395, title: "PR freshness", state: "open" },
              { url: "https://github.com/stakwork/strut/pull/1388", repo: "stakwork/strut", number: 1388, title: "Already merged", state: "merged" },
            ],
          },
        ],
      },
      {
        id: "tom/question",
        title: "Canvas brainstorm",
        createdAt: "2026-12-18T06:00:00.000Z",
        updatedAt: "2026-12-18T09:53:00.000Z",
        turns: 2,
        unread: true,
        asking: { text: "Ship both themes?", at: "2026-12-18T09:53:00.000Z", job: "j-q", jobTitle: "Canvas design" },
      },
    ];
    const prStatuses = new Map([
      [
        "https://github.com/stakwork/strut/pull/1395",
        {
          url: "https://github.com/stakwork/strut/pull/1395",
          repo: "stakwork/strut",
          number: 1395,
          title: "PR freshness",
          state: "open" as const,
          head: "feat/pr",
          base: "main",
          headSha: "abc123",
          mergeable: true,
          checks: [{ name: "ci", status: "passed" as const }],
          counts: { passed: 1, failed: 0, running: 0, skipped: 0, total: 1 },
        },
      ],
    ]);
    assert.deepEqual(candidateInboxPrs(conversations).map((p) => p.number), [1395]);
    assert.deepEqual(prRowDetail(prStatuses.get("https://github.com/stakwork/strut/pull/1395")), { detail: "All checks passing", mergeable: true });

    const items = buildForYouItems({ proposals, conversations, prStatuses, now, timeZone: "UTC" });
    assert.deepEqual(
      items.map((i) => [i.kind, i.title]),
      [
        ["approval", "Promote strut to prod"],
        ["deliverable", "Jamie Options"],
        ["pr", "PR freshness"],
        ["question", "Ship both themes?"],
      ],
    );
    assert.equal(items[2]?.kind === "pr" ? items[2].mergeable : false, true);
    // Plain recent chats and read prototypes never appear
    assert.deepEqual(buildForYouItems({ proposals: [], conversations: [conversations[0]!, conversations[2]!], now, timeZone: "UTC" }), []);

    // Deep-linked proposal record (`proposal/get`) converts cleanly to a ForYouApproval item
    const brief = proposalBriefFromRecord({
      id: "UWSBToIpXmpy",
      step: "cause/apply-fix",
      title: "Concept fix: Add sequencing gate",
      summary: "Updates Requirements First",
      approver: "admin",
      status: "pending",
      input: { lever: "concept" },
      createdAt: "2026-12-18T09:00:00.000Z",
      by: { actor: "paul", conversation: "app/stadeum/canvas/canvas/paul/c1", job: "j-canvas" },
    });
    assert.equal(brief.session, "app/stadeum/canvas/canvas/paul/c1");
    assert.equal(brief.job, "j-canvas");
    assert.equal(brief.url, "/proposals/UWSBToIpXmpy");
    const item = approvalForYouItem(brief, now, "UTC");
    assert.equal(item.id, "approval:UWSBToIpXmpy");
    assert.equal(item.kind, "approval");
    assert.equal(item.title, "Concept fix: Add sequencing gate");
    assert.equal(item.session, "app/stadeum/canvas/canvas/paul/c1");
  });

  it("For you inbox: hides PRs/items while backing job or conversation is running, clears temporary suppression when server reflects it, and lets PR reappear when done", () => {
    const now = Date.parse("2026-12-18T10:00:00.000Z");
    const prUrl = "https://github.com/stakwork/strut/pull/1420";
    const prRef = { url: prUrl, repo: "stakwork/strut", number: 1420, title: "Fix conflicts" };
    const openStatus = {
      url: prUrl,
      repo: "stakwork/strut",
      number: 1420,
      title: "Fix conflicts",
      state: "open" as const,
      head: "fix/conflicts",
      base: "main",
      headSha: "sha1",
      mergeable: false,
      checks: [],
      counts: { passed: 0, failed: 0, running: 0, skipped: 0, total: 0 },
    };
    const prStatuses = new Map([[prUrl, openStatus]]);

    // 1. Before clicking Fix: job is idle, PR appears in both candidateInboxPrs and buildForYouItems
    const idleConv = {
      id: "tom/pr-fix",
      title: "Fix PR",
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:50:00.000Z",
      turns: 2,
      unread: false,
      jobs: [{ job: "j-fix", prs: [prRef] }],
    };
    assert.deepEqual(candidateInboxPrs([idleConv], "tom").map((p) => p.number), [1420]);
    const beforeFix = buildForYouItems({ conversations: [idleConv], prStatuses, viewer: "tom", now, timeZone: "UTC" });
    assert.deepEqual(beforeFix.map((i) => i.id), [`pr:${prUrl}`]);

    // 2. Right after clicking Fix (before conversation/list polls j.running: true):
    // local suppression keeps the item hidden while it is still in liveItems (no flicker)
    const suppressedAfterClick = new Set([`pr:${prUrl}`]);
    const stillSuppressed = pruneSuppressed(suppressedAfterClick, new Set(beforeFix.map((i) => i.id)));
    assert.equal(stillSuppressed, suppressedAfterClick, "keeps suppression while server has not reflected running state yet");
    assert.equal(beforeFix.filter((i) => !stillSuppressed.has(i.id)).length, 0);

    // 3. Server polls j.running: true: PR disappears from candidateInboxPrs & buildForYouItems,
    // and temporary local suppression clears automatically.
    const runningJobConv = {
      ...idleConv,
      jobs: [{ job: "j-fix", running: true as const, prs: [prRef] }],
    };
    assert.deepEqual(candidateInboxPrs([runningJobConv], "tom"), []);
    const whileJobRuns = buildForYouItems({ conversations: [runningJobConv], prStatuses, viewer: "tom", now, timeZone: "UTC" });
    assert.deepEqual(whileJobRuns, []);
    const cleared = pruneSuppressed(stillSuppressed, new Set(whileJobRuns.map((i) => i.id)));
    assert.equal(cleared.size, 0, "clears local suppression once item leaves liveItems");

    // 4. Also hidden while the backing conversation itself is running (e.g. wake turn)
    const runningConv = { ...idleConv, running: true as const };
    assert.deepEqual(candidateInboxPrs([runningConv], "tom"), []);
    assert.deepEqual(buildForYouItems({ conversations: [runningConv], prStatuses, viewer: "tom", now, timeZone: "UTC" }), []);

    // 5. Running job also hides its own deliverable/question
    const runningDeliverableConv = {
      id: "tom/deliv",
      title: "Revise page",
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:51:00.000Z",
      turns: 2,
      unread: true,
      jobs: [{ job: "j-deliv", running: true as const }],
      deliverable: { id: "d-run", kind: "html", title: "Draft page", url: "/jobs/j-deliv/files/index.html", job: "j-deliv", path: "index.html", at: "2026-12-18T09:50:00.000Z" },
      asking: { text: "Looks good?", at: "2026-12-18T09:50:00.000Z", job: "j-deliv" },
    };
    assert.deepEqual(buildForYouItems({ conversations: [runningDeliverableConv], viewer: "tom", now, timeZone: "UTC" }), []);

    // 6. Fix finishes (j.running flips back off): PR reappears cleanly without needing reload
    const afterFix = buildForYouItems({ conversations: [idleConv], prStatuses, viewer: "tom", now, timeZone: "UTC" });
    assert.deepEqual(afterFix.filter((i) => !cleared.has(i.id)).map((i) => i.id), [`pr:${prUrl}`]);
  });

  it("For you inbox: never flashes unloaded, merged, or closed PRs — only shows confirmed live open or draft PRs", () => {
    const now = Date.parse("2026-12-18T10:00:00.000Z");
    const openUrl = "https://github.com/stakwork/strut/pull/1401";
    const draftUrl = "https://github.com/stakwork/strut/pull/1402";
    const mergedUrl = "https://github.com/stakwork/strut/pull/1403";
    const closedUrl = "https://github.com/stakwork/strut/pull/1404";
    const unloadedUrl = "https://github.com/stakwork/strut/pull/1405";
    const conversations = [
      {
        id: "tom/prs",
        title: "Many PRs",
        createdAt: "2026-12-18T08:00:00.000Z",
        updatedAt: "2026-12-18T09:55:00.000Z",
        turns: 2,
        unread: false,
        jobs: [
          {
            job: "j1",
            prs: [
              // conversation/list does not carry live GitHub state (or may carry stale "open")
              { url: openUrl, repo: "stakwork/strut", number: 1401, title: "Confirmed open" },
              { url: draftUrl, repo: "stakwork/strut", number: 1402, title: "Confirmed draft" },
              { url: mergedUrl, repo: "stakwork/strut", number: 1403, title: "Already merged on GitHub" },
              { url: closedUrl, repo: "stakwork/strut", number: 1404, title: "Closed on GitHub" },
              { url: unloadedUrl, repo: "stakwork/strut", number: 1405, title: "Still loading status", state: "open" },
            ],
          },
        ],
      },
    ];

    // Before live statuses arrive, candidateInboxPrs lists them to fetch, but buildForYouItems shows 0 PRs (no 22 -> 4 flash)
    assert.deepEqual(candidateInboxPrs(conversations).map((p) => p.number), [1401, 1402, 1403, 1404, 1405]);
    assert.deepEqual(buildForYouItems({ conversations, prStatuses: new Map(), now, timeZone: "UTC" }), []);
    assert.deepEqual(buildForYouItems({ conversations, now, timeZone: "UTC" }), []);

    // Once live statuses arrive, only confirmed open & draft PRs appear; merged, closed, and still-undefined stay hidden
    const mkStatus = (url: string, number: number, title: string, state: "open" | "draft" | "merged" | "closed") => ({
      url,
      repo: "stakwork/strut",
      number,
      title,
      state,
      head: `b-${number}`,
      base: "main",
      headSha: `sha-${number}`,
      mergeable: true,
      checks: [],
      counts: { passed: 0, failed: 0, running: 0, skipped: 0, total: 0 },
    });
    const prStatuses = new Map([
      [openUrl, mkStatus(openUrl, 1401, "Confirmed open", "open")],
      [draftUrl, mkStatus(draftUrl, 1402, "Confirmed draft", "draft")],
      [mergedUrl, mkStatus(mergedUrl, 1403, "Already merged on GitHub", "merged")],
      [closedUrl, mkStatus(closedUrl, 1404, "Closed on GitHub", "closed")],
      [unloadedUrl, undefined],
    ]);
    const items = buildForYouItems({ conversations, prStatuses, now, timeZone: "UTC" });
    assert.deepEqual(
      items.map((i) => (i.kind === "pr" ? [i.pr.number, i.status?.state] : [])),
      [
        [1401, "open"],
        [1402, "draft"],
      ],
    );
  });

  it("For you inbox: excludes shared chats started by another actor (even after opening), while keeping viewer's own and solo/local chats", () => {
    const now = Date.parse("2026-12-18T10:00:00.000Z");
    const evanPrUrl = "https://github.com/stakwork/strut/pull/1501";
    const tomPrUrl = "https://github.com/stakwork/strut/pull/1502";
    const soloPrUrl = "https://github.com/stakwork/strut/pull/1503";
    const mkOpen = (url: string, number: number, title: string) => ({
      url,
      repo: "stakwork/strut",
      number,
      title,
      state: "open" as const,
      head: `b-${number}`,
      base: "main",
      headSha: `sha-${number}`,
      mergeable: true,
      checks: [],
      counts: { passed: 0, failed: 0, running: 0, skipped: 0, total: 0 },
    });
    const conversations = [
      // Opened shared chat started by Evan (c.team is gone because Tom opened it once)
      {
        id: "evanfeenstra-abc123/27d9264e98df",
        title: "Evan's shared chat",
        startedBy: "evanfeenstra-abc123",
        shared: true as const,
        createdAt: "2026-12-18T08:00:00.000Z",
        updatedAt: "2026-12-18T09:58:00.000Z",
        turns: 3,
        unread: true,
        asking: { text: "Evan's paused question?", at: "2026-12-18T09:58:00.000Z", job: "j-evan" },
        deliverable: { id: "d-evan", kind: "html", title: "Evan's mockup", url: "/jobs/j-evan/files/index.html", job: "j-evan", path: "index.html", at: "2026-12-18T09:57:00.000Z" },
        jobs: [{ job: "j-evan", prs: [{ url: evanPrUrl, repo: "stakwork/strut", number: 1501, title: "Evan PR" }] }],
      },
      // Viewer's own chat (startedBy === viewer), even if shared
      {
        id: "tomsmith-111/aaaa1111bbbb",
        title: "Tom's chat",
        startedBy: "tomsmith-111",
        shared: true as const,
        createdAt: "2026-12-18T08:00:00.000Z",
        updatedAt: "2026-12-18T09:55:00.000Z",
        turns: 2,
        unread: true,
        asking: { text: "Tom's question?", at: "2026-12-18T09:55:00.000Z" },
        jobs: [{ job: "j-tom", prs: [{ url: tomPrUrl, repo: "stakwork/strut", number: 1502, title: "Tom PR" }] }],
      },
      // Solo/local chat where startedBy is absent
      {
        id: "local-chat-1",
        title: "Local solo chat",
        createdAt: "2026-12-18T08:00:00.000Z",
        updatedAt: "2026-12-18T09:50:00.000Z",
        turns: 2,
        unread: true,
        deliverable: { id: "d-solo", kind: "html", title: "Solo deliverable", url: "/jobs/j-solo/files/index.html", job: "j-solo", path: "index.html", at: "2026-12-18T09:50:00.000Z" },
        jobs: [{ job: "j-solo", prs: [{ url: soloPrUrl, repo: "stakwork/strut", number: 1503, title: "Solo PR" }] }],
      },
    ];
    const prStatuses = new Map([
      [evanPrUrl, mkOpen(evanPrUrl, 1501, "Evan PR")],
      [tomPrUrl, mkOpen(tomPrUrl, 1502, "Tom PR")],
      [soloPrUrl, mkOpen(soloPrUrl, 1503, "Solo PR")],
    ]);

    assert.deepEqual(candidateInboxPrs(conversations, "tomsmith-111").map((p) => p.number), [1502, 1503]);
    const items = buildForYouItems({ conversations, prStatuses, viewer: "tomsmith-111", now, timeZone: "UTC" });
    assert.deepEqual(
      items.map((i) => [i.kind, i.title]),
      [
        ["question", "Tom's question?"],
        ["pr", "Tom PR"],
        ["deliverable", "Solo deliverable"],
        ["pr", "Solo PR"],
      ],
    );
    // When viewer is absent (e.g. unauthenticated solo strut), nothing is filtered by startedBy
    assert.deepEqual(candidateInboxPrs(conversations, undefined).map((p) => p.number), [1501, 1502, 1503]);
  });

  it("PullRequestCard Fix button state: disabled while backing job is busy or running (even after page refresh)", () => {
    const conflictsPr = { mergeable: false as const, checks: [] };
    const failedPr = { mergeable: true as const, checks: [{ name: "ci", status: "failed" as const }] };

    assert.equal(isJobRunning(undefined), false);
    assert.equal(isJobRunning({ runs: [{ workflow: "job", runId: "1", status: "success" }] }), false);
    assert.equal(isJobRunning({ runs: [{ workflow: "job", runId: "1", status: "error" }, { workflow: "job", runId: "2", status: "stale" }] }), false);
    assert.equal(isJobRunning({ busy: "run-123", runs: [{ workflow: "job", runId: "1", status: "success" }] }), true, "busy lock marks job running");
    assert.equal(isJobRunning({ runs: [{ workflow: "job", runId: "1", status: "running" }] }), true, "running turn marks job running");
    assert.equal(isJobRunning({ runs: [{ workflow: "job", runId: "1", status: "pending" }] }), true);
    assert.equal(isJobRunning({ runs: [{ workflow: "job", runId: "1", status: "cancelling" }] }), true);

    // A long thread mounts a card per turn before any run is read: none
    // follows its job live until its own run reads in flight.
    assert.equal(followsLive(undefined), false, "a run not read yet is not followed");
    assert.equal(followsLive({ status: "success" }), false);
    assert.equal(followsLive({ status: "error" }), false);
    assert.equal(followsLive({}), false);
    assert.equal(followsLive({ status: "running" }), true);
    assert.equal(followsLive({ status: "paused" }), true);

    assert.deepEqual(prFixState(conflictsPr, {}), { disabled: false, label: "Fix conflicts", title: "Ask the job to fix it" });
    assert.deepEqual(prFixState(failedPr, {}), { disabled: false, label: "Fix failing checks", title: "Ask the job to fix it" });
    assert.deepEqual(prFixState(conflictsPr, { jobRunning: true }), { disabled: true, label: "Fixing…", title: "The job is already working on this" });
    assert.deepEqual(prFixState(conflictsPr, { pending: true }), { disabled: true, label: "Asking…", title: "Asking the job to fix it" });
    assert.deepEqual(prFixState(conflictsPr, { sent: true }), { disabled: true, label: "Asked the job to fix it", title: "The job has been asked to fix it" });
    assert.deepEqual(prFixState(conflictsPr, { sent: true, jobRunning: true }), { disabled: true, label: "Fixing…", title: "The job is already working on this" });
  });

  it("composer Enter key sends on desktop, inserts a newline on touch screens and Shift+Enter", () => {
    // Desktop: Enter sends; Shift+Enter, IME composition, and other keys do not
    assert.equal(enterSends({ key: "Enter", shiftKey: false, isComposing: false }, false), true);
    assert.equal(enterSends({ key: "Enter", shiftKey: true, isComposing: false }, false), false);
    assert.equal(enterSends({ key: "Enter", shiftKey: false, isComposing: true }, false), false);
    assert.equal(enterSends({ key: "a", shiftKey: false, isComposing: false }, false), false);

    // Touch / mobile: Return never sends (inserts newline; user taps Send)
    assert.equal(enterSends({ key: "Enter", shiftKey: false, isComposing: false }, true), false);
    assert.equal(enterSends({ key: "Enter", shiftKey: true, isComposing: false }, true), false);

    // Keyboard hint matches the Return key's behavior
    assert.equal(composerEnterKeyHint(true), "enter");
    assert.equal(composerEnterKeyHint(false), "send");
  });
});

describe("strut/jamie — seeded at boot beside strut/views", () => {
  let kit: KitLocation;
  const dirs: string[] = [];
  const tmp = async (p: string) => {
    const d = await mkdtemp(join(tmpdir(), p));
    dirs.push(d);
    return d;
  };
  const quiet = { serveUi: false, enableChat: false, scheduler: false } as const;
  before(async () => {
    kit = await kitForTests();
  });
  after(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it("publishes strut/jamie built against the kit with strut/views compiled in; a reboot is a no-op; `jamie: false` seeds nothing; strut/assistant, its old name, goes", async () => {
    const dataDir = await tmp("strut-jamie-seed-");
    const first = await createStrut({ ...quiet, workspace: new FileWorkspaceStore(dataDir), store: new MemoryRunStore(), kit });
    const app = await first.apps.get(JAMIE_APP);
    assert.ok(app, "seeded");
    assert.deepEqual([app.version, app.publisher, app.versions[app.version]?.source, app.stale], ["v1", "strut", "seed", false]);
    assert.equal(app.hash, await treeHash(JAMIE_DIR));
    assert.equal(app.manifest.title, "Jamie");
    assert.deepEqual(app.manifest.grants.workflows, ["orchestrator", "job", "builder", "prd-choice-points"]);
    const info = JSON.parse(await readFile(join(app.dir, "dist", "build.json"), "utf8"));
    const views = (await first.apps.get(VIEWS_APP))!;
    assert.deepEqual(info.imports, [{ name: VIEWS_APP, version: views.version, hash: views.hash }], "strut/views compiled in");
    assert.deepEqual(info.warnings, [], "no global fetch, nothing the build warns about");
    const html = await readFile(join(app.dir, "dist", "index.html"), "utf8");
    assert.match(html, new RegExp(NEW_CHAT_PLACEHOLDER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.ok(app.manifest.grants.steps.includes("people/names"), "grants people/names for personalized greeting");
    assert.ok(app.manifest.grants.steps.includes("proposal/list"), "grants proposal/list for For you approvals");
    assert.ok(app.manifest.grants.steps.includes("lingo/save"), "grants lingo/save for inline unknown-term saving");
    assert.doesNotMatch(html, /SPRINT-AF/, "the views gallery's fixtures stay out");
    assert.ok(info.bytes < 2_000_000, `${info.bytes} bytes`);

    const again = await createStrut({ ...quiet, workspace: new FileWorkspaceStore(dataDir), store: new MemoryRunStore(), kit });
    assert.deepEqual(Object.keys((await again.apps.get(JAMIE_APP))!.versions), ["v1"], "no second version");
    assert.deepEqual(await seedJamieApp({ workspace: again.workspace, kit }), { version: "v1", changed: false });

    const off = await createStrut({ ...quiet, workspace: new FileWorkspaceStore(await tmp("strut-jamie-off-")), store: new MemoryRunStore(), kit, jamie: false });
    assert.equal(await off.apps.get(JAMIE_APP), null);
    const noViews = await createStrut({ ...quiet, workspace: new FileWorkspaceStore(await tmp("strut-jamie-noviews-")), store: new MemoryRunStore(), kit, views: false });
    assert.equal(await noViews.apps.get(JAMIE_APP), null, "nothing to build it against: none, and no warning");

    // The app it was before it was Jamie: the next boot takes it out.
    const old = join(await tmp("strut-jamie-old-"), "app");
    await cp(JAMIE_DIR, old, { recursive: true });
    assert.ok((await again.apps.publish(old, RETIRED_APP, { surface: "person", source: "seed" })).ok);
    await createStrut({ ...quiet, workspace: new FileWorkspaceStore(dataDir), store: new MemoryRunStore(), kit });
    assert.equal(await again.apps.get(RETIRED_APP), null, "strut/assistant is gone");
    assert.ok(await again.apps.get(JAMIE_APP), "strut/jamie stays");
  });
});

describe("strut/jamie — its steps, as its viewer", () => {
  const KEY = "assistant-key";
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS"];
  let saved: Record<string, string | undefined> = {};
  let root = "";
  let server: http.Server;
  let strut: Strut;
  let registry: StepRegistry;
  const store = new MemoryRunStore();

  const sse = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
  const reply = (input: unknown) =>
    sse({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }) +
    sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "final_answer", input: {} } }) +
    sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
    sse({ type: "content_block_stop", index: 0 }) +
    sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }) +
    sse({ type: "message_stop" });
  const lines: string[] = [];

  /** The seeded app's `step_run`, as `actor` (none: no person); `admin`
   *  when the door holds full scope (an admin's session). */
  const page = (name: string, actor?: string, admin = false) => {
    const tools = buildAppTools({ apps: strut.apps, registry, services: strut.services, ...(actor ? { actor } : {}), admin, runStepDeps: { store, workspace: strut.workspace } });
    const app = appIdentity(name, "v1");
    const call = async (type: string, config: Record<string, unknown> = {}) =>
      (await (tools[STEP_RUN_TOOL] as any).execute({ type, config, app }, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
    const ok = async (type: string, config: Record<string, unknown> = {}) => {
      const r = await call(type, config);
      assert.equal(r.error, undefined, r.error);
      return r.result;
    };
    return { call, ok };
  };

  before(async () => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env["STRUT_API_KEY"] = KEY;
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    root = await mkdtemp(join(tmpdir(), "strut-jamie-steps-"));
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw);
        lines.push(JSON.stringify(body.messages.filter((m: any) => m.role === "user").at(-1)));
        res.writeHead(200, { "content-type": "text/event-stream" }).end(reply({ text: "Hello from the assistant.", artifacts: [] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as any).port}`;
    registry = await createRegistry([]);
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
      store,
      registry,
      kit: await kitForTests(),
      serveUi: false,
      enableChat: false,
      // The app door, as a page reaches it (Connect's link challenge).
      enableMcp: true,
      scheduler: false,
      builder: false,
      autoResume: false,
      browserWorkflows: false,
      privacyWorkflows: false, mediaWorkflows: false,
    });
    await strut.workspace.publishWorkflow("job", "v-test", { steps: [{ id: "result", type: "pack", config: { text: "{{ input.prompt }}: done", artifacts: [] } }] });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    server?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  it("the seeded app is first-party: the list says who it is for, a turn opens the viewer's own conversation, rename and archive are theirs", async () => {
    const alice = page(JAMIE_APP, "alice");
    const empty = await alice.ok("conversation/list");
    assert.deepEqual([empty.conversations, empty.viewer], [[], "alice"], "who the list is for: a new chat is <viewer>/<id>");

    const context = { line: "Wed 4 Nov 2026, 14:02, UTC. In the assistant app. ", where: "In the assistant app. ", timeZone: "UTC" };
    const { runId } = await alice.ok("run/launch", { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt: "hello there", session: "alice/c1", context }, params: { model: "claude-sonnet-5-5" } });
    const done = await alice.ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId, wait: 20_000 });
    assert.equal(done.status, "success", JSON.stringify(done.error));
    assert.ok(lines.some((l) => l.includes("hello there") && l.includes("Wed 4 Nov 2026, 14:02, UTC")), "the context line heads the prompt");

    const view = await alice.ok("conversation/get", { session: "alice/c1" });
    assert.deepEqual([view.turns[0].prompt, view.turns[0].text, view.turns[0].status], ["hello there", "Hello from the assistant.", "success"]);
    const held = await alice.ok("conversation/get", { session: "alice/c1", wait: 50, since: view.rev });
    assert.equal(held.rev, view.rev, "nothing moved: held, then the same view");

    await alice.ok("conversation/update", { session: "alice/c1", title: "Greetings" });
    await alice.ok("conversation/update", { session: "alice/c1", archived: true });
    assert.deepEqual((await alice.ok("conversation/list")).conversations, []);
    const archived = await alice.ok("conversation/list", { archived: true });
    assert.deepEqual(archived.conversations.map((c: any) => [c.id, c.title, c.archived]), [["alice/c1", "Greetings", true]]);
    assert.deepEqual((await page(JAMIE_APP, "bob").ok("conversation/list", { archived: true })).conversations, [], "never another person's");
  });

  it("an attached file is read from its turn: the viewer's own, and a teammate's once the conversation is shared", async () => {
    const alice = page(JAMIE_APP, "alice");
    const bob = page(JAMIE_APP, "bob");
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
    const { runId } = await alice.ok("run/launch", {
      workflow: ORCHESTRATOR_WORKFLOW,
      input: { prompt: "what is this?", session: "alice/c-pic" },
      attachments: [{ name: "pic.png", mediaType: "image/png", data: png }],
    });
    assert.equal((await alice.ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId, wait: 20_000 })).status, "success");
    const [turn] = (await alice.ok("conversation/get", { session: "alice/c-pic" })).turns;
    assert.deepEqual(turn.attachments, [{ name: "pic.png", mediaType: "image/png", size: 16, path: "attachments/pic.png" }]);
    const read = { workflow: ORCHESTRATOR_WORKFLOW, runId, path: turn.attachments[0].path };
    assert.equal((await alice.ok("run/files", read)).base64, png);
    assert.match((await bob.call("run/files", read)).error!, /No file/, "not bob's to read");

    await alice.ok("conversation/update", { session: "alice/c-pic", shared: true });
    const row = (await bob.ok("conversation/list")).conversations.find((c: any) => c.id === "alice/c-pic");
    assert.deepEqual([row.team, row.startedBy], [true, "alice"], "in bob's list as the team's");
    assert.equal((await bob.ok("run/files", read)).base64, png, "shared: a teammate reads its turns' files");
    await alice.ok("conversation/update", { session: "alice/c-pic", shared: false });
    assert.match((await bob.call("run/files", read)).error!, /No file/, "unshared, and bob never opened it");
  });

  it("an admin's Everyone (plans/jamie-app.md §2.3): anyone's conversation listed and read as it is, its files too, never a member's; a turn in it still refused; Continue here forks the admin's own", async () => {
    const carol = page(JAMIE_APP, "carol");
    const root = page(JAMIE_APP, "root", true);
    const conversations = (strut.services as unknown as { conversations: Conversations }).conversations;
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
    const { runId } = await carol.ok("run/launch", {
      workflow: ORCHESTRATOR_WORKFLOW,
      input: { prompt: "how do I start?", session: "carol/c-new" },
      attachments: [{ name: "pic.png", mediaType: "image/png", data: png }],
    });
    assert.equal((await carol.ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId, wait: 20_000 })).status, "success");
    for (let i = 0; i < 500 && !(await conversations.record("carol/c-new"))?.turns.at(-1)?.status; i++) await new Promise((r) => setTimeout(r, 10));
    const carolsRow = async () => (await carol.ok("conversation/list")).conversations.find((c: any) => c.id === "carol/c-new");
    const before = { row: await carolsRow(), record: await conversations.record("carol/c-new") };

    // The list says who may ask: an admin's page; anyone else is refused.
    assert.deepEqual([(await root.ok("conversation/list")).admin, (await carol.ok("conversation/list")).admin], [true, undefined]);
    assert.match((await carol.call("conversation/list", { everyone: true })).error!, /conversation\/list \{ everyone \} is an admin's/);
    assert.match((await carol.call("conversation/get", { session: "carol/c-new", everyone: true })).error!, /conversation\/get \{ everyone \} is an admin's/);

    const listed = (await root.ok("conversation/list", { everyone: true, q: "carol" })).conversations;
    assert.deepEqual(listed.map((c: any) => [c.id, c.startedBy, c.unread]), [["carol/c-new", "carol", false]]);
    const view = await root.ok("conversation/get", { session: "carol/c-new", everyone: true });
    assert.deepEqual([view.turns[0].prompt, view.conversation.unread, view.participants], ["how do I start?", false, ["carol"]]);
    const file = { workflow: ORCHESTRATOR_WORKFLOW, runId, path: view.turns[0].attachments[0].path };
    assert.equal((await root.ok("run/files", file)).base64, png, "its turns' files too");
    assert.match((await page(JAMIE_APP, "bob").call("run/files", file)).error!, /No file/, "never a member's");
    assert.match((await root.call("conversation/get", { session: "carol/c-new" })).error!, /No conversation/, "without everyone it is not theirs");

    // Reading leaves no trace: not a viewer, not in the admin's list, carol's row as it was.
    assert.deepEqual(await conversations.record("carol/c-new"), before.record);
    assert.deepEqual(await carolsRow(), before.row);
    assert.ok(!(await root.ok("conversation/list")).conversations.some((c: any) => c.id === "carol/c-new"));

    // Reading is not a turn.
    assert.match((await root.call("run/launch", { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt: "let me", session: "carol/c-new" } })).error!, /conversation_not_yours/);

    // Continue here: a copy that is the admin's, and theirs to continue.
    const fork = await root.ok("conversation/fork", { session: "carol/c-new", everyone: true });
    assert.match(fork.id, /^root\/[0-9a-f]{12}$/);
    assert.equal(fork.forkedFrom, "carol/c-new");
    assert.deepEqual((await root.ok("conversation/list")).conversations.map((c: any) => c.id), [fork.id]);
    const next = await root.ok("run/launch", { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt: "carrying on", session: fork.id } });
    assert.equal((await root.ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId: next.runId, wait: 20_000 })).status, "success");
    assert.ok(!(await carol.ok("conversation/list")).conversations.some((c: any) => c.id === fork.id), "never carol's");
  });

  it("the model picker's list: llm/models is GET /llm/models", async () => {
    const alice = page(JAMIE_APP, "alice");
    const viaStep = await alice.ok("llm/models");
    const viaRoute = await (await strut.app.request("/llm/models", { headers: { authorization: `Bearer ${KEY}` } })).json();
    assert.deepEqual(viaStep, viaRoute);
    assert.ok(viaStep.models.some((m: any) => m.provider === "anthropic" && m.available), "the key set here");
    assert.equal(viaStep.models.find((m: any) => m.provider === "anthropic")?.cache?.mode, "timed", "Anthropic models carry timed cache policy");
    assert.equal(viaStep.models.find((m: any) => m.provider === "google")?.cache?.mode, "implicit", "Google models carry implicit cache policy");
    assert.equal(viaStep.models.find((m: any) => m.name === "openai/gpt-5.6-luna")?.cache?.mode, "timed", "OpenAI GPT-5.6+ carries timed cache policy");
    assert.equal(typeof viaStep.default, "string");
    const bare = (await modelsStep.run({}, { services: {} } as never)) as { models: unknown[]; default: string };
    assert.ok(bare.models.length > 0, "a bare bag still lists the catalog");
    // The page reads a coding agent's models too: none on a server where no agent runs for a person.
    assert.deepEqual(await alice.ok("acp/models", { agent: "claude" }), { models: [] });

    // A host's list, written as stadeum writes it: the picker offers exactly
    // it, whatever keys strut holds, and its default is the host's.
    const put = (name: string, value: string) =>
      strut.app.request(`/secrets/${name}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ value }),
      });
    const drop = (name: string) => strut.app.request(`/secrets/${name}`, { method: "DELETE", headers: { authorization: `Bearer ${KEY}` } });
    assert.equal((await put("STRUT_MODELS", JSON.stringify(["numes/z-ai/glm-5.3-flash", "google/gemini-helium", "google/gemini-4-neon", "anthropic/claude-opus-5-5"]))).status, 200);
    assert.equal((await put("STRUT_DEFAULT_MODEL", "anthropic/claude-opus-5-5")).status, 200);
    try {
      const listed = await alice.ok("llm/models");
      assert.deepEqual(modelChoices(listed).flatMap((g) => g.items.map((c) => c.value)), [
        "",
        "anthropic/claude-opus-5-5",
        "google/gemini-4-neon",
        "google/gemini-helium",
        "numes/z-ai/glm-5.3-flash",
      ]);
      assert.equal(listed.default, "anthropic/claude-opus-5-5");
      assert.equal(sentModel("anthropic/claude-sonnet-5-5", listed), "", "a pick the host took off the list is Default");
    } finally {
      await drop("STRUT_MODELS");
      await drop("STRUT_DEFAULT_MODEL");
    }
  });

  it("the card reads and merges through the host's forge steps; Merge is the viewer's own, a model-written page never", async () => {
    const alice = page(JAMIE_APP, "alice");
    // No token on file for alice: github/merge-pr's own refusal, past the app's grant and both person gates.
    assert.match((await alice.call("git/merge-pull-request", { url: "https://github.com/a/b/pull/5" })).error!, /no GitHub token for you|github_/, "a GITHUB_TOKEN in this env reaches GitHub, which knows no a/b");
    assert.match((await page("acme/other", "alice").call("git/merge-pull-request", { url: "https://github.com/a/b/pull/5" })).error!, /not|no app/i, "another app holds no grant of it");
    // A host nothing here serves: the seam says so (a forge package's host: src/packages/forge.test.ts).
    assert.match((await alice.call("git/pull-request-status", { url: "https://git.acme.test/a/b/pulls/5" })).error!, /pr_no_provider: nothing here reads a pull request on git\.acme\.test/);
    assert.match((await alice.call("git/merge-pull-request", { url: "https://git.acme.test/a/b/pulls/5" })).error!, /pr_no_provider: nothing here merges a pull request on git\.acme\.test/);
  });

  it("a job turn names the viewer's own conversation (a captcha's answer), never another's; a model-written page none of theirs", async () => {
    const alice = page(JAMIE_APP, "alice");
    // A launch answers before its run's first event lands: run/get waits on the run, then its log has `run.start`.
    const startOf = async (runId: string) => {
      await alice.ok("run/get", { workflow: "job", runId, wait: 20_000 });
      return (await alice.ok("run/events", { workflow: "job", runId })).find((e: any) => e.type === "run.start");
    };
    const { runId } = await alice.ok("run/launch", { workflow: "job", job: "alice-j1", input: { prompt: "[captcha-answer] {}" }, conversation: "alice/c1" });
    const start = await startOf(runId);
    assert.deepEqual([start.conversation, start.job, start.wakeAsked], ["alice/c1", "alice-j1", true]);
    assert.match((await alice.call("run/launch", { workflow: "job", job: "alice-j2", input: { prompt: "x" }, conversation: "bob/c1" })).error!, /conversation_not_yours: "bob\/c1"/);
    // A conversation she took a turn in under a bare id (a Hive one: launched with the key) is hers to name (plans/jamie-app.md §2.2).
    const hive = await strut.app.request(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "x-strut-actor": "alice" },
      body: JSON.stringify({ input: { prompt: "from hive", session: "c-hive-1" } }),
    });
    assert.equal(hive.status, 202);
    const hiveRun = ((await hive.json()) as { runId: string }).runId;
    assert.equal((await alice.ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId: hiveRun, wait: 20_000 })).status, "success");
    const named = await alice.ok("run/launch", { workflow: "job", job: "alice-j3", input: { prompt: "x" }, conversation: "c-hive-1" });
    assert.equal((await startOf(named.runId)).conversation, "c-hive-1");
    assert.match((await page(JAMIE_APP, "bob").call("run/launch", { workflow: "job", job: "bob-j1", input: { prompt: "x" }, conversation: "c-hive-1" })).error!, /conversation_not_yours/, "never one bob had no turn in");
    assert.match((await alice.call("run/launch", { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt: "x", session: "alice/c3" }, conversation: "alice/c1" })).error!, /a JOB turn belongs to/);

    // A model-written app names only a chat of its own (jamie-embed.test.ts), never the person's.
    const dir = join(root, "plain");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), "title: Plain\ngrants:\n  workflows: [job]\n");
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return <p>hi</p>; }\n");
    const published = await strut.apps.publish(dir, "plain", { surface: "person" });
    assert.ok(published.ok, JSON.stringify(published));
    const plain = page("plain", "alice");
    assert.match((await plain.call("run/launch", { workflow: "job", job: "j", input: { prompt: "x" }, conversation: "alice/c1" })).error!, /conversation_not_yours: "app\/plain\/alice\/alice\/c1"/);
  });

  it("Connect and tribe conversations (plans/people-and-hosts.md §2.1; plans/jamie-in-tribes.md §5.1): the viewer's own link challenge and links; a host's conversation forked, never continued here", async () => {
    assert.equal(hostPlace("sphinx"), "a Sphinx tribe");
    assert.equal(hostPlace("email"), "email");
    const alice = page(JAMIE_APP, "alice");
    // Link Peel, as the page asks on the app door: a challenge naming her,
    // bound to strut's address as the request reached it.
    const made = await stepCall((p, i) => strut.app.request(`http://jamie.box${p}`, i), "/mcp", "account/link", {}, { authorization: `Bearer ${KEY}`, "x-strut-actor": "alice" }, appIdentity(JAMIE_APP, "v1"));
    assert.equal(made.error, undefined, made.error);
    const offer = made.result as { challenge: string; link: string };
    assert.equal(new URL(offer.link).searchParams.get("url"), "http://jamie.box");
    // Peel signs it with its Sphinx key and posts it where the link says.
    const priv = secp256k1.utils.randomPrivateKey();
    const KEY_HEX = Buffer.from(secp256k1.getPublicKey(priv, true)).toString("hex");
    const res = await strut.app.request("http://jamie.box/people/link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: offer.challenge, key: KEY_HEX, sig: Buffer.from(lnSign(priv, offer.challenge)).toString("hex"), name: "alice on sphinx" }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(((await res.json()) as { actor: string }).actor, "alice");
    assert.deepEqual((await alice.ok("account/links")).links.map((l: any) => [l.account, l.name]), [[`sphinx:${KEY_HEX}`, "alice on sphinx"]]);
    assert.equal((await alice.ok("account/links")).jamieConnect, true, "no host config: Jamie offers Connect");
    const viaDoor = await stepCall((p, i) => strut.app.request(`http://jamie.box${p}`, i), "/mcp", "account/links", {}, { authorization: `Bearer ${KEY}`, "x-strut-actor": "alice" }, appIdentity(JAMIE_APP, "v1"));
    assert.equal(viaDoor.error, undefined, viaDoor.error);
    assert.equal((viaDoor.result as { jamieConnect: boolean }).jamieConnect, true, "and so does the page's own call");
    assert.deepEqual((await page(JAMIE_APP, "bob").ok("account/links")).links, [], "never another's");
    assert.deepEqual(await page(JAMIE_APP, "bob").ok("account/unlink", { account: `sphinx:${KEY_HEX}` }), { removed: false });
    assert.deepEqual(await alice.ok("account/unlink", { account: `sphinx:${KEY_HEX}` }), { removed: true });

    // A host's conversation: its host alone takes a turn in it.
    const hosted = await alice.call("run/launch", { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt: "from the app", session: "host/sphinx/0123456789ab" } });
    assert.match(hosted.error!, /conversation_hosted: "host\/sphinx\/0123456789ab"/);
    assert.match((await alice.call("run/launch", { workflow: "job", job: "alice-jh", input: { prompt: "x" }, conversation: "host/sphinx/0123456789ab" })).error!, /conversation_hosted/);
  });

  it("a run launched elsewhere is the viewer's before its first event lands: run/get waits on it, never 'not found'", async () => {
    const alice = page(JAMIE_APP, "alice");
    // Hold the run's `run.start` until run/get has read the log to decide
    // whether the run is hers (ownRun reads its head, `getRunStart`) — the
    // window between the launch's 202 and the first event, which a loaded
    // machine widens.
    const { append, getRunStart } = store;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let runId = "";
    store.append = async (workflow, id, event) => {
      if (workflow === ORCHESTRATOR_WORKFLOW && event.type === "run.start") await released;
      return append.call(store, workflow, id, event);
    };
    store.getRunStart = async (workflow, id) => {
      const start = await getRunStart.call(store, workflow, id);
      if (runId && id === runId) release();
      return start;
    };
    try {
      const res = await strut.app.request(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "x-strut-actor": "alice" },
        body: JSON.stringify({ input: { prompt: "from hive", session: "c-hive-race" } }),
      });
      assert.equal(res.status, 202);
      runId = ((await res.json()) as { runId: string }).runId;
      assert.equal((await alice.ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId, wait: 20_000 })).status, "success");
      assert.match((await page(JAMIE_APP, "bob").call("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId })).error!, /not found/, "and never another viewer's");
    } finally {
      release();
      store.append = append;
      store.getRunStart = getRunStart;
    }
  });

  it("job/verify: a person's act, from strut's own app, on a job they ran", async () => {
    const dataDir = (strut.services as { dataDir: string }).dataDir;
    await (strut.services as { jobs: JobsCapability }).jobs.recordRun!("alice-jobs", { runId: "r1", workflow: "job", at: new Date().toISOString(), actor: "alice" } as never);
    const fp = { name: JAMIE_APP, version: "v1", firstParty: true as const };
    const calls: unknown[] = [];
    const services = {
      dataDir,
      jobs: {
        verify: async (job: string, o: unknown) => (calls.push(["verify", job, o]), { job, started: true }),
      },
    };
    const ctx = (over: Record<string, unknown> = {}) => ({ app: fp, actor: "alice", workflow: "__run_step__", services, ...over }) as never;
    const cfg = { job: "alice-jobs", detach: true };
    await assert.rejects(() => verifyStep.run(cfg, ctx({ app: { name: "plain", version: "v1" } })), /a person's act/);
    await assert.rejects(() => verifyStep.run(cfg, ctx({ workflow: ORCHESTRATOR_WORKFLOW })), /a person's act/, "never an agent's tool");
    await assert.rejects(() => verifyStep.run(cfg, ctx({ actor: "bob" })), /not one you started/);
    await assert.rejects(() => verifyStep.run({ job: "nope" }, ctx()), /No job "nope"/);
    assert.deepEqual(await verifyStep.run(cfg, ctx()), { job: "alice-jobs", started: true });
    assert.deepEqual(calls, [["verify", "alice-jobs", { detach: true }]]);
    // A filesystem workspace keeps no claims: the step says so.
    await assert.rejects(() => verifyStep.run(cfg, ctx({ services: { dataDir, jobs: {} } })), /Claims need a graph/);
    // And through the page's door, on this (filesystem) strut.
    const alice = page(JAMIE_APP, "alice");
    assert.match((await alice.call("job/verify", { job: "alice-jobs", detach: true })).error!, /Claims need a graph/);
    assert.match((await page(JAMIE_APP, "bob").call("job/verify", { job: "alice-jobs" })).error!, /not one you started/);
  });

  it("collectReplayRuns, pickDefaultReplayRun, and ancestorsOfRun select and expand the right run for Graph Replay", () => {
    const tree = conversationTraceTree(
      [
        {
          turn: 0,
          workflow: "orchestrator",
          runId: "r-turn-1",
          at: "2026-12-17T10:00:00Z",
          status: "success",
          prompt: "Ship trace redesign",
          jobs: [{ job: "job-1", workflow: "job", runId: "r-job-1" }],
          artifacts: [],
          proposals: [],
        },
        {
          turn: 1,
          workflow: "orchestrator",
          runId: "r-turn-2",
          at: "2026-12-17T10:05:00Z",
          status: "success",
          prompt: "Check status",
          jobs: [],
          artifacts: [],
          proposals: [],
          concepts: [{ ref_id: "c-1", name: "Job", uses: ["read"] }],
        },
      ],
      new Map([
        [
          "job-1",
          {
            job: "job-1",
            title: "Build Graph Replay",
            runs: [
              {
                workflow: "job",
                runId: "r-job-1",
                at: "2026-12-17T10:00:05Z",
                status: "success",
                concepts: [{ ref_id: "c-2", name: "Code Change", uses: ["read"] }],
              },
            ],
            artifacts: [],
            claims: [],
            holds: [],
            urls: {},
            files: [],
            repos: [],
            sessions: [],
          },
        ],
      ]),
    );

    const runs = collectReplayRuns(tree);
    assert.deepEqual(
      runs.map((r) => ({ runId: r.runId, label: r.label, hasGraphActivity: r.hasGraphActivity })),
      [
        { runId: "r-turn-1", label: "Jamie · Turn 1", hasGraphActivity: false },
        { runId: "r-job-1", label: "Build Graph Replay", hasGraphActivity: true },
        { runId: "r-turn-2", label: "Jamie · Turn 2", hasGraphActivity: true },
      ],
    );

    // Default picks the first run with graph activity when nothing is selected
    assert.equal(pickDefaultReplayRun(runs)?.runId, "r-job-1");
    // Selected span's run wins over default
    assert.equal(pickDefaultReplayRun(runs, "r-turn-1")?.runId, "r-turn-1");
    // Manual selector wins over selected span
    assert.equal(pickDefaultReplayRun(runs, "r-turn-1", "r-turn-2")?.runId, "r-turn-2");
    // Ancestors for nested job run include its parent Jamie turn
    assert.deepEqual(ancestorsOfRun(tree, "r-job-1"), ["r-turn-1"]);
    assert.deepEqual(ancestorsOfRun(tree, "r-turn-1"), []);
  });

  it("people/names and proposal/list are granted to strut/jamie and scoped to the viewer", async () => {
    await strut.people.setName("alice", "Alice Rivera", "self");
    const alice = page(JAMIE_APP, "alice");
    const named = await alice.ok("people/names", { actors: ["alice", "owner"] });
    assert.deepEqual(named, { people: { alice: { name: "Alice Rivera" }, owner: {} } });

    const pending = await alice.ok("proposal/list", { status: "pending", limit: 10 });
    assert.ok(Array.isArray(pending.proposals));
  });
});

describe("a test's card: how often each check held, and whether that is more than chance", () => {
  const side = (held: number, of: number) => ({ held, of, costUsd: 0 });
  it("is a two-sided Fisher exact test, honest at a handful of runs", () => {
    // The end-to-end run's new check: 0 of 12 without the change, 7 of 12 with it.
    assert.ok(Math.abs(fisherP(0, 12, 7, 12) - 0.00458) < 0.0001, String(fisherP(0, 12, 7, 12)));
    assert.equal(fisherP(5, 10, 5, 10), 1, "the same on both sides");
    assert.equal(fisherP(3, 4, 0, 0), 1, "a side with no runs says nothing");
    assert.equal(fisherP(2, 9, 7, 9), fisherP(7, 9, 2, 9), "either way round");
  });

  it("calls a check better or worse only past chance, and says so otherwise", () => {
    assert.equal(shiftOf({ before: side(0, 12), after: side(7, 12) }), "better");
    assert.equal(shiftOf({ before: side(7, 12), after: side(0, 12) }), "worse");
    assert.equal(shiftOf({ before: side(24, 25), after: side(23, 24) }), "unclear", "one run apart is noise");
    assert.equal(shiftOf({ before: side(1, 3), after: side(3, 3) }), "unclear", "too few runs to call");
    assert.equal(shiftOf({ before: side(4, 4), after: side(0, 0) }), "unjudged");
    assert.equal(SHIFT_WORDS.unclear, "No clear difference");
    assert.equal(CLEAR_P, 0.05);
  });

  it("heads the card with what moved, in words, and how often the rules held on each side", () => {
    // The end-to-end run's three checks.
    const run = [
      { before: side(24, 25), after: side(23, 24) },
      { before: side(22, 22), after: side(26, 26) },
      { before: side(0, 12), after: side(7, 12) },
    ];
    const h = headlineOf(run);
    assert.deepEqual([h.words, h.tone, shareText(h.before), shareText(h.after)], ["Better on 1 of 3 rules, none worse", "better", "78%", "90%"]);
    assert.deepEqual(h.before, { held: 46, of: 59 });
    assert.equal(headlineOf([{ before: side(7, 12), after: side(0, 12) }]).words, "Worse on 1 rule");
    assert.equal(headlineOf([{ before: side(0, 12), after: side(7, 12) }]).words, "Better on 1 of 1 rule");
    assert.equal(headlineOf([run[2]!, { before: side(7, 12), after: side(0, 12) }]).tone, "worse", "a loss outweighs a gain in the headline's colour");
    assert.equal(headlineOf([run[0]!]).words, "No clear difference");
    assert.equal(headlineOf([{ before: side(0, 0), after: side(0, 0) }]).words, "Not judged yet");
    assert.equal(shareText({ held: 0, of: 0 }), "–");
  });

  it("counts a run judged by two checks once, with its cost", () => {
    const run = (id: string, costUsd: number) => ({ run: id, held: true, costUsd });
    const checks = [
      { claim: "c1", text: "a", before: { ...side(1, 1), runs: [run("r1", 0.1)] }, after: { ...side(1, 1), runs: [run("r2", 0.2)] } },
      { claim: "c2", text: "b", before: { ...side(1, 1), runs: [run("r1", 0.1)] }, after: { ...side(2, 2), runs: [run("r2", 0.2), run("r3", 0.3)] } },
    ];
    assert.deepEqual(testTotals({ checks }), { runs: 3, costUsd: 0.6 });
    assert.deepEqual(testTotals({}), { runs: 0, costUsd: 0 });
  });
});

describe("keep as a test: the pages a job used, and the line once kept", () => {
  const concept = (name: string, peer?: string) => ({ ref_id: `r-${name}`, name, uses: [], at: "", ...(peer ? { peer } : {}) });
  it("lists the pages a job's runs used, oldest run first, once each, never another server's", () => {
    const runs = [
      { workflow: "job", runId: "2", status: "success", at: "2026-12-18T10:05:00Z", concepts: [concept("Plan"), concept("Requirements First")] },
      { workflow: "job", runId: "1", status: "success", at: "2026-12-18T10:00:00Z", concepts: [concept("Job"), concept("Plan"), concept("Theirs", "acme")] },
    ];
    assert.deepEqual(keepPages({ runs } as never), ["Job", "Plan", "Requirements First"]);
    assert.deepEqual(keepPages(undefined), []);
    assert.equal(rulePage(["Job", "Plan"]), "Plan", "the page read last: the root comes first");
    assert.equal(rulePage([]), undefined);
  });

  it("says where it is a test now, or that nothing can judge it yet", () => {
    assert.equal(keptLine({ pages: [{ concept: "Plan", checks: 3 }, { concept: "Job", checks: 0 }, { concept: "Tone", checks: 1 }] }), "Kept as a test · Plan (3 rules), Tone (1 rule)");
    assert.equal(keptLine({ pages: [{ concept: "Plan", checks: 0 }] }), "Kept as a test, but the pages it used have no rules to judge it by yet");
    assert.equal(keptLine({ pages: [{ concept: "Plan", checks: 4 }], rule: "c9" }), "Kept as a test · Plan (4 rules) · with your rule");
  });
});

describe("test these changes: a chat's page cards, and what Jamie is asked", () => {
  it("counts the page cards still in play: waiting or applied, never replaced, rejected or another kind", () => {
    assert.equal(isPageCard({ step: "knowledge/edit-page", status: "pending" }), true);
    assert.equal(isPageCard({ step: "knowledge/add-page", status: "applied" }), true);
    assert.equal(isPageCard({ step: "knowledge/edit-page", status: "rejected" }), false);
    assert.equal(isPageCard({ step: "knowledge/edit-page", status: "pending", replacedBy: "p2" }), false);
    assert.equal(isPageCard({ step: "package/install", status: "pending" }), false);
  });

  it("names the chat and the amount the person gave", () => {
    assert.equal(testChangesLabel(1), "1 Concept change in this chat");
    assert.equal(testChangesLabel(5), "5 Concept changes in this chat");
    assert.equal(testChangesPrompt("ann/chat-1", 5), "Test the Concept changes from the chat ann/chat-1 on past work: the Concepts without them against the Concepts with them. Spend up to $5.");
    assert.deepEqual(["5", "$7.5", " 12 ", "0", "-3", "abc", ""].map(amountOf), [5, 7.5, 12, null, null, null, null]);
  });
});

describe("link-metadata: web URL cards in chat messages", () => {
  it("parses http(s) URLs and rejects non-web schemes", () => {
    assert.equal(webUrlOf("https://github.com/stakwork/strut/blob/main/src/concepts/Job.md")?.hostname, "github.com");
    assert.equal(webUrlOf("http://example.com/a")?.hostname, "example.com");
    assert.equal(webUrlOf("mailto:ada@example.com"), null);
    assert.equal(webUrlOf("canvas://node/123"), null);
    assert.equal(webUrlOf("javascript:alert(1)"), null);
    assert.equal(webUrlOf("#section"), null);
  });

  it("formats hostname, decoded fallback path, shortened title, raw-label detection, and sidebar link", () => {
    const u = webUrlOf("https://github.com/stakwork/strut/blob/main/src/concepts/Workflow%20Builder.md")!;
    assert.equal(displayHost(u), "github.com");
    assert.equal(fallbackPath(u, 36), "/stakwork/strut/blob/main/src/conce…");
    assert.equal(fallbackPath(webUrlOf("https://example.com/")!), null);
    assert.equal(shortenedTitle("  A   very   long   title   here ", 15), "A very long ti…");
    assert.equal(isRawUrlLabel("https://github.com/stakwork/strut", "https://github.com/stakwork/strut"), true);
    assert.equal(isRawUrlLabel("github.com/stakwork/strut", "https://github.com/stakwork/strut"), true);
    assert.equal(isRawUrlLabel("Job Concept", "https://github.com/stakwork/strut/blob/main/src/concepts/Job.md"), false);
    assert.equal(sidebarLinkHref("https://example.com/a?b=1"), "?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1");
  });

  it("a link in a reply asks nothing of its site until it is clicked", async () => {
    const read = await readManifest(JAMIE_DIR);
    assert.ok(read.ok);
    assert.deepEqual(read.manifest.grants.steps.filter((s) => /^(http\/|\*)/.test(s)), [], "no step that fetches an address the page names");
    const block = await readFile(join(JAMIE_DIR, "src", "components", "LinkObjectBlock.tsx"), "utf-8");
    assert.doesNotMatch(block, /useQuery|useStrutClient|useStep|fetch\(|<img/, "drawn from the link alone");
  });
});
