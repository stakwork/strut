// ── Public API ─────────────────────────────────────────────────────────────

// Re-export zod so consumers can define step schemas without declaring it
// themselves. zod is a peerDependency (AGENTS.md "One copy per process"),
// so this IS the host's zod — the same copy the host's `ai` converts tool
// schemas with, never a second one nested under strut.
export { z } from "zod";

// YAML, for a seeded step: it resolves `strut` and no other package.
export { dumpYaml, loadYaml } from "./yaml.js";
// The env boundary (src/env.ts): a host that embeds strut scrubs its own env
// with scrubProcessEnv() once its steps read through ctx.services.
export { bootEnv, scrubProcessEnv, KEEP_ENV } from "./env.js";
export { lintStepSource, formatStepLint, type StepLintFinding } from "./step-lint.js";

// Core types and builders
export {
  flow,
  step,
  defineStep,
  workflowOf,
  type Flow,
  type PromoteSpec,
  type Step,
  type StepDef,
  type AnyStepDef,
  type StepEffect,
  type StepContext,
  type StepOptions,
  type StepRegistry,
  type RunEvent,
  type RunResult,
  type RunSummary,
  type ArchivedPart,
  type PartState,
  type RunParts,
  logEvicted,
  withPart,
  type RunEventType,
  type RunOrigin,
  type AccessedNode,
  withAccessedNodes,
  accessedNodesOf,
  withMessages,
  messagesOf,
  type MediaPart,
  withMedia,
  mediaOf,
  withStop,
  stopOf,
  type ModelUsage,
  withUsage,
} from "./core.js";

// Runner
export { runWorkflow, type RunCaller, type RunOptions } from "./runner.js";
// Errors a step lets escape fail the step, not the process (createStrut installs it).
export { guardEscapes, installEscapeGuard } from "./escaped-errors.js";

// Run control — cancel / pause / resume for run trees (RUN_CONTROL_SPEC.md)
export {
  RunController,
  CancelledError,
  isCancelledError,
  isAncestorRun,
  type RunControl,
  type ControlState,
} from "./run-control.js";

// Resume journal — replay completed step outputs from the event log
export {
  buildJournal,
  invalidateFrom,
  readRunStart,
  transitiveDependents,
  type InvalidateResult,
} from "./journal.js";

// Expression engine
export {
  evaluateExpr,
  resolveTemplate,
  resolveConfig,
  hasTemplates,
  TemplateError,
} from "./expr.js";

// Persistence
export {
  type RunStore,
  type TailOpts,
  type PartialRunSummary,
  FileRunStore,
  MemoryRunStore,
  generateRunId,
  stepRunKey,
  checkRunKey,
  stepTypeOfRunKey,
  tailJsonl,
  tailFromPolling,
  lastRunAtFromIds,
  summarizeFromEvents,
  localRuns,
} from "./store.js";

// The run archive (plans/run-archive.md, plans/retention.md): what `createStrut({ archive })` takes.
export { type RunArchive, RunArchiveError, archiveFromEnv } from "./run-archive.js";
export { type ObjectStore, type S3Settings, MemoryObjectStore, S3ObjectStore } from "./object-store.js";

// Chat persistence (detached AI-builder background jobs)
export {
  type ChatStore,
  type ChatMeta,
  type ChatEvent,
  type ChatEventType,
  type ChatStatus,
  type ChatContext,
  type StoredMessage,
  FileChatStore,
  MemoryChatStore,
  generateChatId,
  capToolOutput,
  truncateToolMessages,
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  toolResultMaxCharsFromEnv,
  isChatTerminal,
} from "./chat-store.js";

// Registry
export {
  buildRegistry,
  coreRegistry,
  createRegistry,
  type StepSource,
  type StepSources,
  type RegistryBundle,
  resolveStep,
  withStepVersions,
  type ResolvedStep,
  type StepVersionLoader,
} from "./steps/registry.js";

// Workspace
export {
  type WorkspaceStore,
  FileWorkspaceStore,
  WorkspaceManager,
  UNKNOWN_BUILDER_MODEL,
  type WorkflowBuildMetrics,
  type WorkflowMetadata,
  type WorkflowVersionInfo,
  type WorkflowListEntry,
  type StepDirMetadata,
  type StepInfo,
  type StepVersionInfo,
  type StepListEntry,
  type StepVersionsResult,
  type PublishByContentOptions,
  type PublishOptions,
  type VersionSource,
  type AppMetadata,
  type AppVersionInfo,
  type AppVersionSummary,
  type AppListEntry,
  type AppRecord,
  type Upstream,
  type PublishAppOptions,
} from "./workspace.js";

// Content-hash versioning (internal dedup) + sequential version labels
export { contentHash, nextVersionLabel, treeHash, treeFiles } from "./version.js";
// Apps (plans/apps.md): the manifest, the build, the store's files and the
// capability the app/* steps and the /apps routes are thin over.
export { manifestSchema, parseManifest, readManifest, MANIFEST_FILE, type AppManifest, type AppGrants } from "./apps/manifest.js";
export { buildApp, lintAppSource, readBuildInfo, cspFor, withToken, withoutTokenMeta, DOCUMENT_FILE, BUILD_FILE, TOKEN_META, type BuildDeps, type BuildInfo, type BuildResult, type InstalledApp } from "./apps/build.js";
export { loadKit, defaultKitDir, type Kit, type KitLocation } from "./apps/kit.js";
export { appsRoot, appVersionDir, appFilePath, listAppFiles, validateAppName } from "./apps/files.js";
export { createApps, appErrors, TEMPLATES_DIR, PAID_OR_SHELL_STEPS, APP_ERRORS_MAX, type AppsCapability, type AppView, type AppError, type AppPublishOptions, type AppPublishResult } from "./apps/apps.js";
// The app door (plans/apps.md §5): `step_run`, the one tool a page calls, and
// its grant checks; the runs capability the run/* steps are thin over.
export { buildAppTools, grantRefusal, graphWriteRefusal, keptFromApp, STEP_RUN_TOOL, APP_TOOL_META, GRAPH_WRITES, type AppToolDeps } from "./apps/tools.js";
export { requireRuns, capEvents, fileResult, matchesRunFilter, type RunsCapability, type RunListQuery, type RunListEntry, type RunGetResult, type RunLaunchQuery, type RunLaunchBy, type RunLaunchResult, type RunFile, type WorkflowInfo as RunWorkflowInfo } from "./runs.js";

// LLM token usage (shared by the agent + lab eval/score steps). Pricing and
// cost live in aieo (`computeSessionCost`); `usageForCost` adapts the shape.
export {
  type TokenUsage,
  emptyUsage,
  addUsage,
  coerceUsage,
  usageFromResult,
  usageFromSteps,
  usageForCost,
} from "./pricing.js";

// LLM model resolution — strut's glue over aieo (the chat, agent + llm steps).
export {
  resolveModel,
  listModelOptions,
  canonicalModelName,
  startModelCatalog,
  stepAuth,
  type ResolveModelOptions,
  type ResolvedModel,
  type ModelOption,
  type ModelCatalog,
  type PromptCachePolicy,
  type LlmAuth,
  type LlmAuthContext,
  type LlmAuthResult,
} from "./llm.js";

// Mothership cost control (plans/mothership-cost-control.md) — opt-in: the
// host builds it, passes `llmAuth` to createStrut, mounts its routes.
export {
  createMothership,
  delegationStore,
  checkDelegationMacaroon,
  stepAgentName,
  resolveRunCap,
  explainExhausted,
  STRUT_AGENT,
  STRUT_ASSISTANT,
  DELEGATIONS_FILE,
  type Mothership,
  type MothershipOptions,
  type Delegation,
  type DelegationStore,
  type DelegationSummary,
} from "./mothership.js";

// Auth: the deployment-key middleware and the default actor resolver.
export { requireApiKey, apiKeyMatches, actorFromHeader, scopeFromKey, appIdentity, appOfIdentity, type Scope } from "./auth.js";

// Actor secrets (plans/code-change.md §3.2): per-actor credentials a host
// pushes, resolved for a run's principal by the ordinary secrets boundary.
export { actorSecretStore, ACTOR_SECRETS_FILE, type ActorSecretStore } from "./actor-secrets.js";

// Peers (plans/federation.md §2.2, §3): the struts this one may call — the
// record store, the capability steps get, and the client the step and the
// builder's `peer` tools share.
export {
  peerStore,
  peersCapability,
  launchOnPeer,
  tailPeerRun,
  cancelOnPeer,
  runOnPeer,
  parsePeersEnv,
  PEERS_FILE,
  type Peer,
  type PeerInfo,
  type PeerStore,
  type PeersCapability,
  type PeersCapabilityOpts,
  type MintAppTokenInput,
  type MintedAppToken,
  type PeerRunHandle,
  type PeerRunResult,
} from "./peers.js";

// The events sink: every run's events, the envelope only, batched to one
// URL (`createStrut({ eventsSink })`, STRUT_EVENTS_SINK). The slimmer is
// what a host's own `services.onRunEvent` listener would apply too.
export {
  createEventsSink,
  slimRunEvent,
  SINK_FIELDS,
  type EventsSink,
  type EventsSinkOptions,
  type SinkBatch,
  type SinkEvent,
} from "./events-sink.js";

// A link that opens one run file for a while (`ctx.services.fileLinks`).
export { fileLinks, SMALL_PX, type FileLinksCapability } from "./file-links.js";
// Standard capabilities — the http + secrets + artifacts + shell services adapter steps build on.
export {
  standardServices,
  httpCapability,
  secretsCapability,
  fileArtifactsCapability,
  shellCapability,
  type ArtifactsCapability,
  type ShellCapability,
  type ShellRequest,
  type ShellResult,
  type StrutCapabilities,
  type HttpCapability,
  type HttpRequestOptions,
  type HttpResponse,
  type SecretsCapability,
  type SecretReadable,
  type ActorSecretReadable,
  type FetchLike,
} from "./capabilities.js";

// Speech-to-text (src/audio): the service behind /audio/*, the dictation
// WebSocket attach for hosts that mount `app` themselves, and the catalog.
export {
  createStt,
  loadSherpaEngine,
  SttUnavailableError,
  type SttService,
  type SttStream,
  type SttStreamOptions,
  type SttEvent,
  type SttWord,
  type TranscribeResult,
  type SttEngine,
} from "./audio/stt.js";
export {
  attachAudioWebSocket,
  createAudioUpgradeHandler,
  AUDIO_STREAM_PATH,
  type AttachOptions as AudioAttachOptions,
  type AudioUpgradeHandler,
} from "./audio/ws.js";
// Text-to-speech (src/audio/tts.ts): the service behind POST /audio/speak.
export {
  createTts,
  TtsUnavailableError,
  SpeakRequestError,
  type TtsService,
  type Speech,
  type SpeakOptions,
  type TtsEngine,
} from "./audio/tts.js";
export { STT_MODELS, DEFAULT_MODEL as DEFAULT_STT_MODEL, DICTATION_MODELS, FIXER_MODELS, TTS_MODELS, DEFAULT_TTS_MODEL, type SttModel, type DictationModel, type FixerModel, type TtsModel } from "./audio/models.js";
export { parseHotwords, formatHotwords, HotwordsStore, type Hotword } from "./audio/hotwords.js";

// Agent sessions — the threads an `agent` step with `session` set continues
// (plans/agent-sessions.md), behind the `sessions` capability + `/sessions`.
export {
  type SessionStore,
  type Session,
  type SessionInfo,
  type SessionTurn,
  type NewTurn,
  type SessionsCapability,
  type SessionHolder,
  type OpenSession,
  FileSessionStore,
  MemorySessionStore,
  sessionsCapability,
  idProblem,
} from "./session-store.js";

// Jobs — one kept directory per job (plans/jobs.md), what `job/dir` hands
// out and `git/checkout { workdir }` checks out into; and the deliverables a
// run declares in its output (`artifacts[]`), resolved for the run callback.
export {
  type JobRecord,
  type JobHold,
  type JobsCapability,
  type JobUpdate,
  type JobUpdateInput,
  type ReleaseFn,
  type SweepOptions,
  jobRoot,
  readJobRecord,
  touchJob,
  holdJob,
  reholdJob,
  jobHolder,
  jobTtlMs,
  jobsCapability,
  releaseWith,
  sweepJobs,
  deleteJob,
  listJobFiles,
  jobFilePath,
  setJobCallback,
  // The job-shaped workflows a job's turns may run (`job`, `builder`) and
  // the job's newest turn among them (plans/builder-job.md §2).
  JOB_WORKFLOWS,
  type JobWorkflow,
  turnOf,
} from "./jobs.js";
// Proposals (plans/proposals.md) — a tool call a person approves before it
// runs: the record a gated `agent` tool writes, the decision that applies it.
export {
  type Proposal,
  type ProposalBrief,
  type ProposalStatus,
  type ProposalsCapability,
  type Decision,
  proposalsCapability,
  proposalsRoot,
  listProposals,
  readProposal,
  decideProposal,
  briefOf,
  proposalUrl,
  PROPOSAL_RESULT_PREFIX,
  // Whether a step's person is an admin here: what a package's admin-only step asks.
  isAdmin,
} from "./proposals.js";
// The job INDEX (plans/job-index.md) — what `GET /jobs[/:id]` and the
// `job/*` steps read — and the thread fold it serves (plans/jobs-sidebar.md).
export {
  type JobIndex,
  type JobIndexDeps,
  type JobList,
  type JobListing,
  type JobView,
  type JobRunView,
  type JobArtifact,
  type JobFile,
  type GetJobOptions,
  createJobIndex,
} from "./job-index.js";
export {
  type JobThread,
  type JobTurn,
  type JobTotals,
  type ThreadRun,
  type TurnStatus,
  foldJobThreads,
  jobTotals,
  transcriptUrl,
} from "./job-threads.js";
export {
  type ArtifactEntry,
  type ArtifactRef,
  ARTIFACT_CONTENT_MAX_CHARS,
  artifactKind,
  artifactEntriesOf,
  resolveArtifactRefs,
  jobFileUrl,
  WALKTHROUGH_MANIFEST,
} from "./artifact-refs.js";

// Secret store — deployment-scoped, encrypted credential persistence behind
// the `secrets` capability + the `/secrets` admin endpoints.
export {
  type SecretStore,
  type SecretInfo,
  FileSecretStore,
  MemorySecretStore,
  isValidSecretName,
} from "./secret-store.js";

// Record/replay for the services bag (the adapter "safe inner loop").
export {
  withCassette,
  emptyCassette,
  loadCassette,
  saveCassette,
  type Cassette,
  type CassetteEntry,
  type CassetteMode,
  type WithCassetteOptions,
} from "./cassette.js";

// Single-step runner (test one step in isolation, with optional cassette).
export {
  runSingleStep,
  runStep,
  persistStepRun,
  persistRunUnder,
  RUN_STEP_FLOW,
  cassettePath,
  type RunStepOptions,
  type RunStepResult,
  type RunStepDeps,
  type KeptRunStepResult,
} from "./run-step.js";

// What a flow can execute (nested subflows, agentTools grants) and the step
// hashes a launch records on `run.start` (plans/claims.md §3–§4).
export { walkSteps, flowClosure, closureIncludes, stepHashesFor, globToRegExp, type FlowClosure } from "./closure.js";
// Sealed — what the meta surface may never run, read the runs of, verify, or
// reach from a publish (EVOLVE_SPEC §6): the sealed namespaces + `sealed: true`.
export { DEFAULT_SEALED_STEPS, sealedStepPatterns, isSealedStep, sealedInClosure } from "./sealed.js";
export { parseStepRef, baseType, formatStepRef, type StepRef } from "./step-ref.js";

// Authoring — the workspace's author/test/inspect operations as one
// injectable service: what the meta/* steps are plumbing over. Auto-provided
// by createStrut as `services.authoring`; embedders can build their own.
export {
  buildAuthoringCapability,
  AI_PUBLISHER,
  type AuthoringCapability,
  type AuthoringDeps,
  type StepPublishDeps,
  type StepPublishResult,
  type RunStepArgs,
} from "./authoring.js";

// Strut factory — the primary entry point for library usage.
export {
  createStrut,
  type Strut,
  type StrutOptions,
  type StrutRunOptions,
} from "./createStrut.js";

// Default filesystem-backed server (a thin wrapper over createStrut).
export { getApp, startServer } from "./server.js";
export { installLogTimestamps, formatLogArgs, type ConsoleLike } from "./log-timestamps.js";

// Graph backend — Neo4j writes/reads over bolt, or one LadybugDB file
// (plans/jarvis-graph-compat.md, plans/ladybug-backend.md). Opt-in: nothing
// here runs unless a consumer opens a backend.
export {
  Bolt,
  graphConfigFromEnv,
  int as neo4jInt,
  type Neo4jConfig,
} from "./graph/bolt.js";
export {
  STRUT_SCHEMAS,
  STRUT_EDGES,
  STRUT_DOMAIN,
  STRUT_DOMAIN_LABEL,
  getStrutSchema,
  isStrutType,
  effectiveAttributes,
  typeLabelOf,
  type StrutSchema,
  type StrutEdgeDef,
  type AttrType,
} from "./graph/strut-schemas.js";
export { seedStrutDomain, type SeedReport } from "./graph/schema-seed.js";
export { migrateVeinToStrut, VeinMigrationCollision, type VeinMigrationReport } from "./graph/vein-migration.js";
// The truth layer — claims, checks, evidence (plans/claims.md).
export {
  ClaimsReader,
  claimsReaderFor,
  claimStatus,
  newEpistemicId,
  isEpistemicId,
  evidenceId,
  isExternalCheck,
  subjectName,
  subjectOf,
  activeTurnOf,
  SUBJECT_KINDS,
  CLAIM_TYPE,
  CHECK_TYPE,
  EVIDENCE_TYPE,
  CLAIM_EDGES,
  SEALED_CLAIMS_NAMESPACE,
  isSealedNamespace,
  DEFAULT_FRESHNESS_DAYS,
  COMPARE_ALPHA,
  claimCountOf,
  clopperPearsonLow,
  compareClaimStats,
  fisherExactTwoSided,
  canonicalParams,
  testCaseId,
  type ClaimCount,
  type CompareOutcome,
  type ConceptVersionScope,
  type SubjectRef,
  type VersionRef,
  type ClaimsReaderDeps,
  type ClaimRow,
  type CheckRow,
  type EvidenceRow,
  type ClaimStatus,
  type ClaimStatusValue,
  type ClaimStatusInput,
  type SubjectLedgerRow,
  type RunCheckSubject,
  type PublishCheckSubject,
  type CheckResult,
  type SourceContext,
  type RunWhen,
  type CheckPolicy,
  type EvidenceMode,
  type EvidenceStatus,
} from "./graph/claims.js";
export {
  conceptVersionOf,
  conceptTreeVersionOf,
  readConceptVersion,
  readConceptTreeVersion,
  type ConceptPageForVersion,
  type ConceptTreeNodeForVersion,
} from "./graph/concept-version.js";
export { ClaimsWriter, ClaimsError, boundedName, type CheckData, type ClaimsErrorCode } from "./graph/claims-writer.js";
export {
  buildClaimsAuthoring,
  nodeClaimsCapability,
  toSubjectRef,
  type ClaimsAuthoring,
  type ClaimsAuthoringDeps,
  type ClaimActor,
  type ClaimSpecInput,
  type CheckSpecInput,
  type SubjectInput,
  type ClaimListing,
  type ClaimsResult,
} from "./claims-authoring.js";
export { subjectSchema, personSubjectSchema, checkSpecSchema, claimSpecSchema, claimsArgSchema } from "./claims-schemas.js";
export { claimsRoutes, type ClaimsRoutesDeps } from "./claims-routes.js";
export {
  generateRefutedTestCases,
  prioritizeCases,
  isOpenRefutedEvidence,
  evidenceTimeMs,
  canonicalCaseId,
  diversityBucket,
  TESTABLE_SUBJECT_KINDS,
  DEFAULT_MAX_CASES_PER_CLAIM,
  type TestableSubjectKind,
  type TestableSubjectRef,
  type RefutedCasesDeps,
  type GenerateRefutedCasesOptions,
  type GenerateRefutedCasesResult,
  type ClaimCaseGenerationResult,
  type SkippedFailure,
  type CandidateCase,
  type PrioritizedSelection,
} from "./refuted-cases.js";
// Candidate fixes & 5-lever isolated trial execution (Epistemic Graph).
export {
  FIX_LEVERS,
  fixLeverSchema,
  conceptFixDiffSchema,
  promptFixDiffSchema,
  modelFixDiffSchema,
  toolFixDiffSchema,
  workflowFixDiffSchema,
  candidateFixSchema,
  parseCandidateFix,
  applySourceEdits,
  isolateCandidateFix,
  CandidateFixError,
  type FixLever,
  type IsolationMode,
  type SourceEdit,
  type ConceptFixDiff,
  type PromptFixDiff,
  type ModelFixDiff,
  type ToolFixDiff,
  type WorkflowFixDiff,
  type CandidateFixDiff,
  type DiffForLever,
  type CandidateFix,
  type CandidateRunOptions,
  type CandidateFixHandle,
  type IsolateCandidateFixDeps,
  type IsolateCandidateFixOptions,
} from "./candidate-fix.js";
// Budgeted before-and-after branch trials & statistical Compare reports (Epistemic Graph).
export {
  DEFAULT_CANDIDATE_TRIAL_BUDGET_USD,
  DEFAULT_SAMPLES_PER_CASE,
  CandidateTrialError,
  formatCandidateFixDiff,
  flattenCauseChain,
  scoreCompareReport,
  determineDisposition,
  runCandidateTrial,
  type ReviewCardCauseNode,
  type CompareSide,
  type CompareClaimRow,
  type TrialBudgetReport,
  type CompareSummary,
  type TrialDisposition,
  type CandidateReviewCard,
  type TrialClaimRef,
  type TrialVerdict,
  type EvaluateRunContext,
  type TrialTestCase,
  type CandidateTrialRunRecord,
  type CandidateTrialResult,
  type CandidateTrialInput,
  type CandidateTrialDeps,
  type RunCandidateTrialOptions,
} from "./candidate-trial.js";
// StrutProposal-gated Cause apply & one-click rollback (Epistemic Graph, Milestone 4).
export {
  CAUSE_APPLY_STEP,
  CAUSE_ROLLBACK_STEP,
  CauseApplyError,
  causeChainRungSchema,
  gitArtifactTargetSchema,
  causeFixProposalInputSchema,
  parseCauseFixProposalInput,
  isCauseProposal,
  buildCauseProposalCard,
  depsFromStepContext,
  proposeCauseFix,
  applyCauseFixFromProposal,
  rollbackCauseFix,
  getCauseRollback,
  type CauseApplyErrorCode,
  type CauseChainRung,
  type GitArtifactTarget,
  type CauseFixProposalInput,
  type CauseRollbackSnapshot,
  type CauseApplyReceipt,
  type CauseRollbackReceipt,
  type GitApplyContext,
  type GitApplyResult,
  type CauseGitHandlers,
  type CauseApplyDeps,
  type ProposeCauseFixOptions,
  type ProposeCauseFixResult,
  type RollbackCauseFixOptions,
} from "./cause-apply.js";
// Epistemic Graph end-to-end automation orchestrator (Milestone 5).
export {
  DEFAULT_EPISTEMIC_BUDGET_USD,
  MAX_EPISTEMIC_BUDGET_USD,
  DEFAULT_EPISTEMIC_MAX_NEW_CAUSES,
  DEFAULT_EPISTEMIC_MAX_SIGNALS,
  MAX_EPISTEMIC_MAX_SIGNALS,
  DEFAULT_EPISTEMIC_MAX_ROOTS,
  MAX_EPISTEMIC_MAX_ROOTS,
  runEpistemicLoop,
  type EpistemicDiagnosisOutcome,
  type EpistemicDiagnoser,
  type EpistemicLoopDeps,
  type EpistemicLoopOptions,
  type EpistemicLoopProposalRef,
  type EpistemicLoopResult,
} from "./epistemic-loop.js";
// Opt-in Glimmer dynamic prompt & toolset assembly from verified Epistemic Graph context.
export {
  DEFAULT_GLIMMER_FRESHNESS_DAYS,
  DEFAULT_GLIMMER_MAX_CONCEPTS,
  DEFAULT_GLIMMER_MAX_DOCS_CHARS,
  aggregateCoverageStatus,
  evaluateSubjectCoverage,
  scoreTaskRelevance,
  renderGlimmerPromptSection,
  assembleGlimmerContext,
  type CoverageStatus,
  type SubjectCoverage,
  type EvaluatedConcept,
  type EvaluatedTool,
  type ExclusionReason,
  type ExcludedCandidate,
  type GlimmerContextOptions,
  type GlimmerAssemblyInput,
  type GlimmerAssemblyResult,
} from "./glimmer-context.js";
// Automations — run a workflow on a schedule (plans/automations.md).
export {
  triggerSchema,
  automationDraftSchema,
  automationPatchSchema,
  automationInputSchema,
  normalizeTrigger,
  nextFire,
  nextFires,
  describeTrigger,
  checkInputTemplates,
  resolveAutomationInput,
  type Automation,
  type AutomationDraft,
  type AutomationPatch,
  type Trigger,
  type TriggerDraft,
  type LastRun,
} from "./automations.js";
export {
  createAutomations,
  type Automations,
  type AutomationsDeps,
  type AutomationsResult,
  type AutomationView,
  type Fired,
} from "./scheduler.js";
export { automationsRoutes } from "./automations-routes.js";
// The verify pass — how evidence is produced (plans/claims.md §4).
export {
  createVerifier,
  subjectsOfRun,
  jobSubjectPath,
  conceptSubjectPath,
  mapCheckResult,
  policyFires,
  sampleFires,
  reportedCost,
  type Verifier,
  type VerifierDeps,
  type VerifyResult,
  type JobVerifyResult,
  type NodeCheckSubject,
  type NodeVerifyOptions,
  type NodeVerifyResult,
  type VerifiedCheck,
  type LastVerify,
  type SkipReason,
  type ObservedSubject,
  type MappedCheck,
  type AddEvidenceInput,
} from "./verify.js";
// The ledger — the contract as a tool result, and the wake-up that carries it.
export {
  buildLedger,
  subjectsOfFlow,
  formatVerifyNotification,
  formatLedgerLines,
  ledgerIsEmpty,
  VERIFY_NOTIFICATION_PREFIX,
  type Ledger,
  type LedgerClaim,
  type LedgerCheck,
} from "./ledger.js";
export { createVerifyWaker, type VerifyWaker } from "./ai/verify-waker.js";
export {
  NodeWriter,
  GraphValidationError,
  validateNode,
  composeNodeKey,
  buildSearchText,
  type Embedder,
  type NodeInput,
  type NodeWriteResult,
  type NodeUpdate,
  type NodeUpdateResult,
  type WriteMode,
  type WriteOptions,
  type GraphValidationCode,
} from "./graph/node-writer.js";
export { EdgeWriter, type EdgeInput, type EdgeWriteResult } from "./graph/edge-writer.js";
export { SchemaResolver, type NodeSchema, type EdgeSchemaMatch } from "./graph/schema-resolver.js";
export { MiniLMEmbedder, EmbeddingPass, EMBEDDING_DIM, type EmbeddingPassOptions, type EmbeddingPassStatus } from "./graph/embeddings.js";
export {
  type GraphReader,
  Neo4jReader,
  GraphReadError,
  type NodeEnvelope,
  type EdgeEnvelope,
  type SearchParams,
  type SearchResult,
  type NeighborsParams,
  type ConnectionCount,
  type SchemaEnvelope,
  type OntologyEdge,
} from "./graph/search.js";
export {
  openGraphBackend,
  openGraphBackendFromEnv,
  closeGraphBackends,
  type GraphBackend,
  type GraphBackendBase,
  type GraphConfig,
  type Neo4jBackend,
  type LadybugBackend,
  type LadybugConfig,
  type GraphBackendOptions,
} from "./graph/backend.js";
// The engine seams (plans/ladybug-backend.md §4): what the graph layer
// needs from a database, with one implementation per engine.
export type { GraphEngine, GraphKind, GraphTx, Dialect, NodeEngine, EdgeEngine, SchemaSource, EngineLike, Params, Row } from "./graph/engine.js";
export { Neo4jEngine, asEngine, NEO4J_DIALECT } from "./graph/neo4j-engine.js";
// The Ladybug engine: the graph layer strut owns on one file (plans/ladybug-backend.md).
export { LadybugEngine, LADYBUG_DIALECT } from "./graph/ladybug/engine.js";
export { LadybugReader, type LadybugReaderOptions } from "./graph/ladybug/reader.js";
export { openLadybug, loadLadybug, ddlStatements as ladybugDdl, type LadybugHandle } from "./graph/ladybug/db.js";
export { LADYBUG_SCHEMAS, LADYBUG_EDGES, LADYBUG_EDGE_TYPES, ladybugSchema, ladybugEdge, nodeColumns as ladybugNodeColumns, ontologySeed as ladybugOntologySeed } from "./graph/ladybug/registry.js";
// Read-only raw Cypher (the chat builder's graph_query tool).
export { readQuery, findWriteKeyword, compactValue, ReadOnlyViolation, type ReadQueryOptions, type ReadQueryResult } from "./graph/query.js";
// Graph-backed workspace + the run/chat projector (plans/generic-storage.md §7).
export { GraphWorkspaceStore, Neo4jWorkspaceStore, type GraphWorkspaceStoreOptions, type Neo4jWorkspaceStoreOptions } from "./graph/workspace-store.js";
export { graphWorkspaceFromEnv, graphWorkspaceRequested, graphMaterializeDir } from "./graph/wiring.js";
export {
  projectRuns,
  projectRun,
  projectChats,
  projectChat,
  projectAll,
  projectRunEvents,
  ensureJobNode,
  runsThatRead,
  type NodeRead,
  type ProjectRunsOptions,
  type ProjectReport,
} from "./graph/projector.js";
// The `job` workflow strut ships (plans/jobs.md §5): seeded at boot by
// createStrut; a host's delta rides on `createStrut({ job })`.
export { seedJobWorkflow, jobWorkflowYaml, JOB_WORKFLOW, JOB_CATEGORY, JOB_DESCRIPTION, type JobSeedOptions } from "./job-seed.js";
export {
  seedConcepts,
  parseConceptFile,
  planConceptSeed,
  stampOf,
  STRUT_CONCEPTS,
  PERSONAL_CONCEPTS,
  type ConceptSet,
  type ConceptFile,
  type ConceptSeedOutcome,
  type ExistingConcept,
  type SeedAction,
} from "./concept-seed.js";
export { builderSystem, renderBuilderSystem, BUILDER_ENTRY, type ConceptPage } from "./ai/builder-system.js";
// The browser the browser/* lib steps drive (src/browser/service.ts):
// createStrut builds one from BROWSER_* as `services.browser` unless the
// host passes its own, which implements `StrutBrowser` (the types below are
// what its verbs take and answer); and the browser workflows it seeds beside them.
export {
  BrowserService,
  type BrowserServiceOptions,
  type StrutBrowser,
  type Target,
  type Viewport,
  type Navigated,
  type Observations,
  type KeptSession,
  type CaptureStep,
} from "./browser/service.js";
export type { Shot, ShotSink } from "./browser/shot.js";
// BROWSER_MCP_URL: a Browser MCP server over HTTP (src/browser/mcp.ts).
export { McpBrowser, browserFromEnv, type McpBrowserOptions } from "./browser/mcp.js";
export { seedBrowserWorkflows, BROWSER_WORKFLOWS, BROWSER_CATEGORY } from "./browser/seed.js";
// Pseudonymization (src/privacy/, specs/PRIVACY_SPEC.md): the privacy/* steps' logic and the `private-ask` seed.
export * from "./privacy/index.js";
export { seedPrivacyWorkflows, PRIVACY_WORKFLOWS, PRIVACY_CATEGORY } from "./privacy/seed.js";
export { seedMediaWorkflows, MEDIA_WORKFLOWS, MEDIA_CATEGORY } from "./media-seed.js";
export {
  seedClaimTemplates,
  seedClaimTemplateWorkflows,
  readCollectorWorkflowYaml,
  STARTER_CLAIM_TEMPLATES,
  CLAIM_TEMPLATE_CATEGORY,
  CLAIM_TEMPLATE_PUBLISHER,
  type StarterClaimTemplate,
  type SeededCollectorWorkflow,
  type SeededClaimTemplateOutcome,
} from "./claim-templates-seed.js";
export {
  GENERALIZED_WORK_KINDS,
  normalizeWorkKind,
  isTemplateApplicableToSubject,
  isDeterministicCheck,
  assessTemplateTinkerReadiness,
  buildTemplateDatasetLines,
  exportTemplateDataset,
  resolveTemplateTinkerRouting,
  buildTemplateTinkerCandidateFix,
  type GeneralizedWorkKind,
  type TemplateTinkerReadiness,
  type AssessTemplateReadinessOptions,
  type TemplateDatasetLine,
  type TemplateDatasetSample,
  type TemplateDatasetSummary,
  type BuildTemplateDatasetOptions,
  type ExportTemplateDatasetDeps,
  type ExportTemplateDatasetOptions,
  type ExportTemplateDatasetResult,
  type TemplateTinkerRoutingInput,
  type TemplateTinkerRoutingDecision,
  type BuildTemplateTinkerFixOptions,
} from "./claim-template-tinker.js";
// The `orchestrator` workflow strut ships, seeded the same way; a host's
// delta rides on `createStrut({ orchestrator })`.
export {
  seedOrchestratorWorkflow,
  orchestratorWorkflowYaml,
  personalOrchestratorSystem,
  ORCHESTRATOR_WORKFLOW,
  ORCHESTRATOR_CATEGORY,
  ORCHESTRATOR_DESCRIPTION,
  type OrchestratorSeedOptions,
} from "./orchestrator-seed.js";
// The `builder` workflow strut ships (plans/builder-job.md): a workflow
// build as a job, `peer: true`; a host's delta rides on `createStrut({ builder })`.
export {
  seedBuilderWorkflow,
  builderWorkflowYaml,
  BUILDER_WORKFLOW,
  BUILDER_CATEGORY,
  BUILDER_DESCRIPTION,
  type BuilderSeedOptions,
} from "./builder-seed.js";
// Paid runs, the wallet and the rate (plans/paid-runs.md §9): the receive
// capability `ctx.services.lightning`, its providers (the Sphinx daemon, NWC,
// a fake for tests), `payments.json`, and the exchange rate a quote is
// priced at. `strut.payments` is the instance's.
export {
  lightningCapability,
  LightningError,
  isLightningError,
  type LightningCapability,
  type LightningErrorCode,
  type LightningProvider,
  type Invoice,
  type InvoiceLookup,
  type InvoiceState,
  type ReceivedPayment,
} from "./payments/lightning.js";
export { SphinxDaemonProvider, type SphinxDaemonOptions } from "./payments/sphinx-daemon.js";
export { NwcProvider, type NwcProviderOptions } from "./payments/nwc.js";
export { parseNwcUrl, type NwcConnection } from "./payments/nwc-url.js";
export { FakeWallet, type FakeInvoice, type FakeWalletOptions } from "./payments/fake-wallet.js";
export {
  PaymentsSettings,
  PAYMENTS_FILE,
  PAYMENTS_KEYS,
  WALLET_ENV,
  walletFromEnv,
  walletInfo,
  type WalletCredentials,
  type WalletSettings,
  type WalletInfo,
} from "./payments/settings.js";
export {
  createRate,
  urlRateSource,
  satsForUsd,
  usdForMsat,
  RateUnavailableError,
  isRateUnavailable,
  DEFAULT_RATE_URL,
  type ExchangeRate,
  type Rate,
  type RateSource,
} from "./payments/rate.js";
export { createPayments, receiveProvider, type Payments } from "./payments/wallet.js";
// The pay door (src/payments/package-pay.ts): what a package with
// `requires.pay` holds as `ctx.services.pay`.
export type { PayCapability, PackageEarning, PackageAdjustment, PayBookInput, PayAdjustInput, PayTakeBackResult, PayRestoreResult, PayAccount, PayHoldInput, PayCharge } from "./payments/package-pay.js";
// A package invites people to its own pages (`ctx.services.invites`, `requires.invites`).
export type { InvitesCapability, PackageInvite, PackageInviteInput, TakenInvite } from "./payments/package-invites.js";
export type { PayeeBalance } from "./payments/ledger.js";
// A person's own door to their balance and withdrawal (`ctx.services.payouts`
// on a call they make on an app door), for a package's step that types it.
export type { PayoutAnswer, PayoutsCapability, PayoutView } from "./payments/payouts.js";
// The files a page sends, read as strut's own steps read them
// (src/ai/attachments.ts): inline, or sent in parts first (`upload`, the
// kit's fileData over 10 MB) and taken by the call that names it, held to the
// same caps. For a package's worker steps, which take a page's files too.
export { parseAttachments, normalizeType, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_IMAGE_BYTES, MAX_ATTACHMENTS_TOTAL_BYTES, type Attachment, type AttachmentInput } from "./ai/attachments.js";
// The credit token (plans/paid-runs.md §4): L402 macaroons as strut mints and
// reads them — for a host or a client that holds one, narrows one before
// handing it on, or reads what it was sold.
export {
  addCaveat,
  decodeIdentifier,
  decodeMacaroon,
  encodeMacaroon,
  macaroonFromBase64,
  macaroonToBase64,
  parseAuthorization,
  readCaveats,
  L402Error,
  type Macaroon,
  type StrutCaveats,
  type StrutQuote,
} from "./l402.js";
export { createCredit, type Credit, type CreditView, type Challenge as CreditChallenge } from "./public-credit.js";
export { hiddenFromSteps } from "./env.js";
export { hideSecrets } from "./capabilities.js";
// What a host gate in front of strut lets anyone reach: the public view's
// reads by path, and its POSTs by name.
export { PUBLIC_PATH, PUBLIC_POST } from "./public-routes.js";
// Durable per-actor inbox (`GET /inbox`, `GET /inbox/changes`, `deliver` step).
export {
  createInbox,
  envelopeOf,
  inboxPath,
  INBOX_IN_MEMORY,
  INBOX_DEFAULT_LIMIT,
  INBOX_READ_MAX,
  INBOX_MAX_WAIT_MS,
  INBOX_SEVERITIES,
  type Inbox,
  type InboxCapability,
  type InboxEnvelope,
  type InboxMessage,
  type InboxPointer,
  type InboxSeverity,
  type DeliverInput,
  type DeliverResult,
  type InboxListOptions,
  type InboxListRead,
  type InboxChangesOptions,
  type InboxChangesRead,
  type InboxOptions,
} from "./inbox.js";
