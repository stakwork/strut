import { exportBundle, importBundle, parseBundle } from "./workflow-bundle.js";
import { fetchLinkPreview } from "./link-preview.js";
import { Hono, type Context } from "hono";
import { logger } from "hono/logger";
import type { DatabaseSync } from "node:sqlite";
import { compress } from "hono/compress";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { serve } from "@hono/node-server";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { accessedNodesOf, type AnyStepDef, type Flow, type McpServer, type OnNodeMark, type OnWriteMark, type PeerOpen, type RunAttachment, type StepRegistry, type RunEvent, type RunResult, type RunSummary, type RunTrial, type StepContext } from "./core.js";
import type { RunStore } from "./store.js";
import { FileRunStore, MemoryRunStore, countSteps, generateRunId, localRuns, stepRunKey, summarizeFromEvents } from "./store.js";
import { RunArchiveError, archiveFromEnv, checkArchive, errorText, type RunArchive } from "./run-archive.js";
import type { ChatStore, ChatEvent, ChatMeta } from "./chat-store.js";
import {
  CHAT_LIST_DEFAULT_LIMIT,
  CHAT_LIST_MAX_LIMIT,
  FileChatStore,
  MemoryChatStore,
  generateChatId,
  capToolOutput,
  toolResultMaxCharsFromEnv,
  truncateToolMessages,
} from "./chat-store.js";
import { CHAT_RETAIN, cachedSystem, compactAtFromEnv, compactionMessage, overMark, resultCapChars, summarize } from "./compaction.js";
import { createDrain, DrainingError, parseDrainBody } from "./drain.js";
import { assertWorkflowEnabled, workflowDisabled, FileWorkspaceStore, claimsBlockOf, provenance, publishedBy, readClaimsBlock, versionLabelOrder, workflowProvenance, type PublishedBy, type PublishOptions, type WorkspaceStore } from "./workspace.js";
import type { InputBlock } from "./input-block.js";
import { buildRegistry, resolveStep, strutSources } from "./steps/registry.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { resolveTemplate } from "./expr.js";
import { parseStepRef } from "./step-ref.js";
import { zodToFields } from "./ai/schemaHelpers.js";
import { loadAieo, resolveModel, resolveCanonicalModel, listModelOptions, defaultModel, workflowBuilderModel, createWebTools, type LlmAuth } from "./llm.js";
import { addUsage, emptyUsage, reportedCost, usageForCost, usageFromResult, type TokenUsage } from "./pricing.js";
import type { StepSources } from "./steps/registry.js";
import { bindPrincipal, runWorkflow, settleUnfinishedRun, summaryFromLog } from "./runner.js";
import { RunController, runLineage } from "./run-control.js";
import { buildJournal, changedSteps, invalidateFrom, invalidateSteps, readRunStart } from "./journal.js";
import { principalRequired } from "./auth.js";
import { appIdentity, appUserTag, publicAppIdentity, publicAppOfIdentity, carriesApiKey, carriesPeerKey, carriesFileToken, carriesBadFileToken, catalogToken, catalogTokenOf, CATALOG_TOKEN_DAYS, publicPackageRead, fileToken, warnIfUnconfigured, channelTicket, channelTicketOf, deviceTokenOf, DEVICE_SOCKET_PATH, DEVICE_HOST, pairedOf, actorFromHeader, inProcessOf, inProcessRequest, lookRequest, scopeFromKey, hostKeys, hostOf, isPeerScope, isRole, memberOf, namedAppsOf, personOf, personToken, PERSON_TOKEN_DAYS, unauthorized, issueSession, redeemSignInTicket, trustedEmbedOrigin, frameAncestors, foreignUpgrade, signInTicket, signInUrl, sessionCookie, sessionOf, isSecureRequest, visitorOf, startVisitorSession, visitorSessionCookie, visitorChallenge, readVisitorChallenge, redeemVisitorChallenge, linkChallenge, readLinkChallenge, linkChallengeFault, redeemLinkChallenge, LINKED_TOKEN_DAYS, RENEW_CHALLENGE_MS, type LinkChallenge, type Scope, type VisitorKeyMode } from "./auth.js";
import { createTests, testsPath, TEST_HEADER, TEST_MINUTES_MAX } from "./tests.js";
import { appStateOf, clearTestPeople, graphOf, runsOf, sessionOfPeople, type CleanupDeps } from "./test-cleanup.js";
import { VISITOR_SESSION_DAYS } from "./auth.js";
import { createLnurlLogins, createVisitorBudget, fromHex, hostOfRequest, isVisitorMethod, lnurlLogin, METHOD_INFO, nostrSigner, offeredMethods, keptSphinxAddress, signedInRefusal, visitorLimits, visitorWrite, VERIFIERS } from "./visitors.js";
import { standardServices, fileArtifactsCapability, hideSecrets, secretFor } from "./capabilities.js";
import { archivedArtifacts, type ArchivedArtifacts } from "./artifacts-archive.js";
import { fileResponse, type FileRequest } from "./file-response.js";
import { fileLinks } from "./file-links.js";
import type { ArtifactsCapability, HttpCapability, SecretsCapability, StrutCapabilities } from "./capabilities.js";
import { PAYMENTS_FILE } from "./payments/settings.js";
import { createPayments, type Payments } from "./payments/wallet.js";
import type { LightningCapability } from "./payments/lightning.js";
import type { RateSource } from "./payments/rate.js";
import { walletRoutes } from "./payments/wallet-routes.js";
import { earningsRoutes } from "./payments/earnings-routes.js";
import { payoutRoutes } from "./payments/payout-routes.js";
import { sphinxCapability, type SphinxDaemon } from "./payments/sphinx-dm.js";
import { payoutLine } from "./steps/lib/support/_shared.js";
import { readEarnings, type EarningsDeps, type EarningsQuery } from "./payments/earnings.js";
import type { EarningsAdminDoor } from "./steps/lib/earnings/_door.js";
import { EARNINGS_ROUTES, inProcessDoor, SELLING_ROUTES, STAFF_ROUTES, type AdminDoor } from "./steps/lib/_admin-door.js";
import { createWithdrawals, TEST_PERSON_REFUSAL, WithdrawError, WITHDRAWALS_FILE } from "./payments/withdrawals.js";
import { browserKeyOf, createPayouts, PayoutError, payoutMessage, walletBalanceMsat, WORKER_ADDRESS, type Payouts, type PayoutTo } from "./payments/payouts.js";
import { invoiceFromLightningAddress, LightningAddressError, LIGHTNING_ADDRESS_TIMEOUT_MS, parseLightningAddress } from "./payments/lightning-address.js";
import { createInvites, fileInviteNotes, GRANT_LINK_PREFIX, memoryInviteNotes } from "./payments/invites.js";
import { createPeelUpgrade, peelUpgradeCancelMessage, PeelUpgradeError, peelUpgradeMessage } from "./payments/peel-upgrade.js";
import { invitesDoor } from "./payments/package-invites.js";
import { commitBranch, followRef, PUSH_REPLACES } from "./steps/lib/package/_shared.js";
import { createDeposits, DEPOSITS_FILE } from "./payments/deposits.js";
import { createRemote, ENTITLEMENTS_FILE, REMOTE_CALL_TIMEOUT_MS, type RemoteService } from "./remote.js";
import { guardedHttp as strangerHttp } from "./guarded-http.js";
import type { Payer } from "./payments/payer.js";
import { ledgerPath, openLedger, priceOf, type LedgerStore } from "./payments/ledger.js";
import { MemoryLedgerStore } from "./payments/ledger-memory.js";
import { createDevices, deviceAccount, deviceActor } from "./devices.js";
import { ACCOUNT_HEADER, ACCOUNT_NAME_HEADER, accountAddress, accountKey, accountText, cleanPhotoUrl, createPeople, ownName, parseAccount, PHOTO_URL_MAX, placeInput, PEOPLE_IN_MEMORY, PEOPLE_READ_MAX, peoplePath, peopleReader, accountsCapability, placesCapability, type Account, type AccountActor, type People } from "./people.js";
import { isPriced, listRunnable, recentCosts, runnableCan, runnableProblems, runnableSubject, salesOf, type RunnableDeps } from "./public-runnable.js";
import { createCredit } from "./public-credit.js";
import { createPublicTools, guardedHttp, publicToolServices } from "./public-tools.js";
import type { SecretStore } from "./secret-store.js";
import {
  FileSessionStore,
  MemorySessionStore,
  PEER_NAMESPACE,
  HOST_NAMESPACE,
  hostOfSession,
  APP_NAMESPACE,
  appSessionId,
  idProblem,
  peerSessionId,
  SESSION_LIST_DEFAULT_LIMIT,
  SESSION_LIST_MAX_LIMIT,
  sessionInfo,
  sessionsCapability,
  type SessionStore,
} from "./session-store.js";
import {
  FileSecretStore,
  MemorySecretStore,
  isValidSecretName,
  secretBlanks,
} from "./secret-store.js";
import { runStep, runSingleStep, cassettePath, RUN_STEP_FLOW } from "./run-step.js";
import { applyScreenshots, screenshotsProblem, type ScreenshotEntry } from "./apps/screenshots.js";
import { shotProblem } from "./steps/lib/app/look.js";
import { tagArtifacts } from "./steps/lib/strut/run-workflow.js";
import { buildProvenance } from "./provenance.js";
import { RUN_GET_MAX_WAIT_MS, RUN_LIST_DEFAULT_LIMIT, RUN_LIST_MAX_LIMIT, RUN_LIST_SCAN_MAX, capEvents, capTranscript, fileResult, hiddenFrom, launchedAt, leftOutTrial, listEntryOf, matchesRunFilter, ofSample, runSeen, runsAsOf, runsPage, runsPageWhere, sinceMs, type RunCaller, type RunLaunchBy, type RunListEntry, type RunTranscript, type RunsCapability } from "./runs.js";
import { blankSecrets, launchedBy, runSecrets, secretsReader } from "./run-secrets.js";
import type { AppManifest } from "./apps/manifest.js";
import type { GraphReader } from "./graph/search.js";
import { isFirstParty, knowsActor, type AppRef, type PublicVia, type PreparedJob, type StartedBy, type WakeMark } from "./core.js";
import { WAKE_MAX, artifactsOf, createWakes, parseWakeDoor, replyOf, unmarked, type WakeEnd, type WakeOutcome } from "./wake.js";
import { createPeerJobs, readPeerJob } from "./peer-jobs.js";
import { createConversations, isAppConversation, isConversationFlow, outsideConversations, type ConversationStart, type ConversationViewer } from "./conversations.js";
import { graphLingoMatcher } from "./steps/lib/dictation/_graph.js";
import { createVerifier, type Verifier, type VerifyResult } from "./verify.js";
import { recordCaused } from "./work.js";
import { CLAIMS_OFF, type ClaimsBlock } from "./claims-schemas.js";
import { PERSON, claimsRoutes } from "./claims-routes.js";
import { automationsRoutes } from "./automations-routes.js";
import { createAutomations, type Automations } from "./scheduler.js";
import { AUTOMATION_CALLBACKS_FILE } from "./automations.js";
import { WORKFLOW_KEYS_FILE, workflowKeys, type WorkflowKey } from "./workflow-keys.js";
import { createVerifyWaker, type VerifyWaker } from "./ai/verify-waker.js";
import type { RunEndInfo } from "./runner.js";
import { FileWaitingIndex, MemoryWaitingIndex, createParking, type ParkSource, type ParkWaker, type ParkingCapability } from "./park.js";
import { packageSecretStore } from "./package-secrets.js";
import { ACTOR_SECRETS_FILE, actorSecretStore, connectRefresher, isValidProvider, type ActorSecretStore, type SecretRefresh } from "./actor-secrets.js";
import { JOB_WORKFLOW, packageJobGrants, seedJobWorkflow, strutGrantProblem, withJobGrants, type JobSeedOptions } from "./job-seed.js";
import { installedSchedules } from "./packages/schedules.js";
import { eventMatches, installedTriggers, jobEndedInput, matches, ON_CHAIN_MAX, payoutMatches, payoutPaidInput, type EventBy, type InstalledTrigger, type PaidPayout } from "./packages/on.js";
import { conceptFiles, findConcept, hostConcepts, seedConcepts, SHIPPED_CONCEPTS, STRUT_CONCEPTS, type ConceptFiles } from "./concept-seed.js";
import { builderSystem } from "./ai/builder-system.js";
import { ORCHESTRATOR_WORKFLOW, seedOrchestratorWorkflow, type OrchestratorSeedOptions } from "./orchestrator-seed.js";
import { seedBuilderWorkflow, type BuilderSeedOptions } from "./builder-seed.js";
import { installSystemWorkflows } from "./system-workflows.js";
import { PEERS_FILE, checkPeer, checkSelf, parsePeersEnv, parseSelfEnv, peerIdProblem, peerInfo, peerStore, peersCapability, personProblem, type Peer, type ReachedPeer, type SelfInfo } from "./peers.js";
import { globToRegExp, grantWidenedBy, stepHashesFor } from "./closure.js";
import { stepStats } from "./step-stats.js";
import { aiWroteVersion, buildAuthoringCapability, type Origin } from "./authoring.js";
import type { ReachPolicy } from "./reach.js";
import { llmSummarizer } from "./apps/summary.js";
import { appErrors, appManifests, createApps, watchAppWrites, type AppsCapability, type AppPublishOptions, type AppPublishResult } from "./apps/apps.js";
import { fileAppGrants } from "./apps/grants.js";
import { appMoves } from "./apps/moves.js";
import { createAppMonitor, type AppCallStatus, type AppMonitor } from "./apps/monitor.js";
import { pulse, waited } from "./pulse.js";
import { seedViewsApp } from "./apps/views-seed.js";
import { createAppDatabases } from "./apps/data.js";
import { JAMIE_APP, RETIRED_APP, seedJamieApp } from "./apps/jamie-seed.js";
import { renamedApp } from "./apps/renamed.js";
import { carryRenamedRecords, retireRenamedApps } from "./apps/renamed-boot.js";
import { seedKnowledgeApp } from "./apps/knowledge-seed.js";
import { seedEarningsApp } from "./apps/earnings-seed.js";
import { seedSellingApp } from "./apps/selling-seed.js";
import { mayBeWorkersApp, moveAppState, takesOverFrom, takesWorkersPlace, WORKERS_APP, workersAppOf } from "./apps/workers-app.js";
import { boxWorkerPage, TASKS_APP } from "./apps/tasks-link.js";
import { createKnowledge, type KnowledgeCapability } from "./knowledge.js";
import type { KitLocation } from "./apps/kit.js";
import { appsRoot, isPreviewLabel, listAppFiles, readAppFile, reservedAppName, validateAppName, writeAppFiles } from "./apps/files.js";
import { oneLine, unowned } from "./apps/page-sql.js";
import { createSharedData, databasesBeside, sharedDataMode } from "./apps/shared-data.js";
import { createPeerPages, type PeerPagesDoor } from "./apps/peer-pages.js";
import { DOCUMENT_FILE, readBuildInfo, withFileLinks, withPublicIdentity, withToken, withoutTokenMeta } from "./apps/build.js";
import { MAX_UNPACKED_BYTES, packArchive, packTar, packZip, readCapped, unpackZip } from "./packages/archive.js";
import { packageTorrent } from "./packages/torrent.js";
import { buildPackage, type BuildRequest } from "./packages/build.js";
import { createRepos, type RepoItem, type Repos } from "./packages/repos.js";
import { originResolver, refRepository, strutRepository } from "./packages/origin.js";
import { MEMBERS_PUSH, PUBLIC_CHANNEL, PUBLISHER_FILE, PUBLISHER_NAME, catalogStore, ensurePublicCatalog, moveChannel, publicCatalogStore, publishRelease, publisherStore, type MembersPush } from "./packages/publisher.js";
import { PUSH_CHANNEL, PUSHES_FILE, PushRefusal, RELEASE_CHANNEL, RELEASE_MESSAGE_HEADER, createPushSender, createPushes, subscriptionIdFor, type PushRecord, type RunThere } from "./packages/pushes.js";
import { createAppPublisher } from "./packages/publish-app.js";
import { SUBSCRIPTIONS_FILE, createSubscriptions, subscriptionProblem, type Subscription, type SubscriptionInfo, type SyncOutcome, type Subscriptions } from "./packages/subscriptions.js";
import { TOKEN_SECRET_GONE } from "./packages/git-source.js";
import { createPackageIndex, indexDir, indexRowProblem, liveRowProblem, withoutConceptDocs, type PackageIndex } from "./packages/index.js";
import { INSTALL_PINGS_PER_MINUTE, type InstallPing } from "./packages/index-installs.js";
import { BOX_ID_FILE, boxIdOf, createInstallPings } from "./packages/install-pings.js";
import { INDEXES_FILE, createIndexes, indexSubscriptionProblem, parseIndexesEnv, type IndexSubscription, type PackageIndexes, type PackagesCapability } from "./packages/indexes.js";
import { PUBLISHER_PREFIX, Z32_KEY, releaseFor, type IndexLiveRow, type IndexRow } from "./packages/card.js";
import { LISTING_MAX_BYTES, baseProblem, hostPatternProblem, perMinute, reposProblem } from "./packages/listing.js";
import { LISTING_ERROR_STATUS, LISTING_REQUESTS_PER_MINUTE, createRequestsDesk, type RequestsDesk } from "./packages/index-requests.js";
import { KEEP_DEFAULTS, KEPT_CATALOG_MAX_BYTES, KEPT_ERROR_STATUS, KEPT_SENDS_PER_MINUTE, keepLimitsFromEnv, keptUrlsFor, type KeepLimits } from "./packages/index-kept.js";
import { REPORTS_PER_MINUTE, REPORT_MAX_BYTES, TAKEDOWN_ERROR_STATUS, takedownDaysFromEnv, type Takedown } from "./packages/index-takedowns.js";
import { LISTINGS_FILE, createPublisherListings } from "./packages/publisher-listings.js";
import { packageCache } from "./packages/cache.js";
import { graphTypesResolver, workspaceFences } from "./packages/fence.js";
import { payDoor } from "./payments/package-pay.js";
import { PACKAGE_DIGEST, PACKAGE_NAME } from "./packages/format.js";
import { latestFirst, type BeforeEdit, type ItemKind } from "./packages/latest-first.js";
import {
  installPackage,
  installPackages,
  isAsReleased,
  repoOwned,
  uninstallPackage,
  type InstallOptions,
  type InstallResult,
  type PackageDeps,
  type PackageDoor,
  type UninstallResult,
} from "./packages/install.js";
import { holdsItsOwn, imagesOf, listInstalledPackages, withMissing, type InstalledPackage, type PackageHome } from "./packages/installed.js";
import { boxGitHosts, gitSecretOf, STRUT_GIT_HOSTS, type GitHost, type GitHostsCapability, type GitSecretOf } from "./git-hosts.js";
import { boxHumanProvider, declareToPackage, firstAsk, humanTargetOf, HUMAN_PARK_PREFIX, packageTaskProblems, type HumanAsks, type HumanProvider, type HumanStarts } from "./human-provider.js";
import { createInstallTracker, type InstallTracker } from "./packages/progress.js";
import { checkBootPackages, installBootPackages, parseBootPackagesEnv, type BootPackage, type BootPackageOutcome } from "./packages/boot.js";
import { createServe, lucideIconSvg, SERVE_FILE, SERVE_IMAGE_PATH, SERVE_POLL_MINUTES, serveRefOf, servedHtml, type ServeRef, type ServeService } from "./packages/serve.js";
import type { AppRelease, Upstream } from "./workspace.js";
import type { CassetteMode } from "./cassette.js";
// Type-only: the graph backend stays a lazy, opt-in dependency.
import type { GraphBackend } from "./graph/backend.js";
import { BranchError, branchNameProblem, createBranches, overridesOn, type BranchesCapability, type BranchParams } from "./branches.js";
import { createTrials, SEED_SPEAKER, type TrialsCapability } from "./trials.js";
import type { PageClaim } from "./claims-schemas.js";
import { MergeConflict, MergeRefused } from "./branch-merge.js";
import { createConceptSources, DEV_CONCEPTS_ENV, devConcepts, type ConceptSources } from "./concept-sources.js";
import { graphFor, graphView, mayQueryRaw, sealedHeldBy, readerFor, listFor, type GraphReaders, type PrivateDomains } from "./graph/scope.js";
import { isStrutType } from "./graph/strut-schemas.js";
import { createUsagePass } from "./usage.js";
import { CRASH_KEY, noteChecks, noteCrash, noteUse, type ChecksRead } from "./graph/errors.js";
import { backfillPeople, jobNodeRef, projectChatOnce, projectProposalOnce, projectRunOnce, type ConversationReader } from "./graph/projector.js";
import {
  ARTIFACT_EDIT_STATUSES,
  ARTIFACT_EDIT_TARGET_KINDS,
  createArtifactEdit,
  listArtifactEdits,
  type ArtifactEditStatus,
  type ArtifactEditTargetKind,
} from "./graph/artifact-edits.js";
import { createArtifactEditQueue, type ArtifactEditQueue } from "./artifact-edit-queue.js";
import { createGraphChangeFeed, GRAPH_FEED_READ_MAX, type NodeValues, type OnWrites, type WriteBy } from "./graph-writes.js";
import { bindNodeFiles, nodeFilesCapability, nodeFileStore } from "./node-files.js";
// No runtime graph dependency in here either (type-only imports inside).
import type { ClaimsReader } from "./graph/claims.js";
import { buildClaimsAuthoring, nodeClaimsCapability, type ClaimsReconcileOutcome } from "./claims-authoring.js";
import { withoutSealed } from "./ledger.js";
import { createStt, type SttService } from "./audio/stt.js";
import { createTts, type TtsService } from "./audio/tts.js";
import { audioRoutes, speakRoutes } from "./audio/routes.js";
import { readLexicon } from "./steps/lib/dictation/_shared.js";
import { createAudioUpgradeHandler } from "./audio/ws.js";
import { driveLookStream, LOOK_STREAM_PATH, type LookTarget } from "./browser/look-stream.js";
import { roomsFor } from "./rooms.js";
import { holdFolder } from "./folder-maps.js";
import { createInbox, envelopeOf, INBOX_DEFAULT_LIMIT, INBOX_IN_MEMORY, INBOX_READ_MAX, inboxPath, type Inbox } from "./inbox.js";
import { createChannels, type ChannelApp, type ChannelConnection, type Channels, type ChannelTransport } from "./channels.js";
import { pipeChannelToPeer } from "./channels-peer.js";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { STATUS_CODES, type IncomingMessage } from "node:http";
import { Readable, type Duplex } from "node:stream";
import { bootEnv, hiddenFromSteps } from "./env.js";
import { SECRET_NAME } from "./datasets.js";
import { fmtBytes, positiveBytes } from "./output-cap.js";
import { installEscapeGuard } from "./escaped-errors.js";
import { lintStepSource } from "./step-lint.js";
// Static import is safe: notifier depends only on chat-store, never the AI
// SDK (which stays lazy-loaded inside launchChatTurn).
import { createChatNotifier, formatRestartNotification, formatRunNotification } from "./ai/notifier.js";
import { createTurnCallbacks, finalAssistantText } from "./ai/turn-callback.js";
import { messageParts, parseAttachments, saveAttachments, saveRunAttachments, type Attachment } from "./ai/attachments.js";
import { callbackOrigin, parseCallback, parseLaunchCallback, postCallback, roomActorOf, roomTarget } from "./callback.js";
import { createEventsSink, parseSinkUrl, type EventsSink } from "./events-sink.js";
import { listServerTools, parseMcpServers } from "./mcp-servers.js";
import { fileMcpRegistry, gatedByDefault, mcpStepDef, parseRegistration, resolveRegistration, type McpRegistration } from "./mcp-registry.js";
import { createTurnDoors, listenBase, sandboxListenBase } from "./turn-doors.js";
import { PROPOSAL_FEED_READ_MAX, createProposalFeed } from "./proposal-feed.js";
import { briefOf, decideProposal, proposalEnd, threadOf, visibleTo, listProposals, proposalsCapability, proposalsRoot, readProposal, DECIDED, PROPOSAL_LIST_DEFAULT, PROPOSAL_PARK_PREFIX, type Decision, type Proposal, type ProposalsCapability, type ProposalStatus } from "./proposals.js";
import { isCauseProposal } from "./cause-apply.js";
import { recordCauseProposalDecision, trackCauseFeedback } from "./cause-feedback.js";
import type { AssistantChatDoor } from "./ai/assistant-tools.js";
import { shellCapability, type ShellCapability } from "./capabilities.js";
import { launcherMode, launcherSettings, sandboxRule } from "./agent-launcher/runs.js";
import { sandboxedSteps, type SandboxedSteps } from "./step-runner.js";
import { inOwnSandbox, type RunSandbox, type SandboxFor } from "./shell.js";
import { CARRIED_INPUTS, JOB_WORKFLOWS, archiveIdleJobs, deleteJob, isWorkflowBuilderJob, jobBudgetOf, jobBudgetProblem, jobFileExists, jobFilePath, jobRoot, jobsCapability, jobsStay, listJobFiles, openJobFiles, useJobArchive, parseBudgetUsd, readJobRecord, recordingJobSessions, releaseWith, setJobBudget, setJobCallback, settleJobChecklist, turnOf, wakeJobFeeds, withLock, type JobRecord, type JobRun, type JobsCapability } from "./jobs.js";
import { createPrChecks, type Reporter } from "./pr-checks.js";
import type { PullRequestStatus as PrStatus } from "./steps/lib/git/_forge.js";
import { createFollowUps } from "./follow-ups.js";
import { createJobIndex, holdUrls } from "./job-index.js";
import { transcriptUrl } from "./job-threads.js";
import { bootTiming } from "./boot-timing.js";
import { ARCHIVE_LOCAL_WINDOW, createRetention, fleetRetentionFromEnv, formatRetention, type Retainer } from "./retention.js";
import { resolveArtifactRefs, type ArtifactRef } from "./artifact-refs.js";
import { searchWorkflows } from "./search.js";
import type { AutomationStepsCapability, AutomationStepsOptions } from "./steps/lib/automation/_shared.js";
import { BrowserService } from "./browser/service.js";
import { createJourneys, type JourneyClaimsDeps, type JourneysCapability } from "./journeys/runner.js";
import { sourcePackages } from "./journeys/copy.js";
import { seedJourneyWorkflows } from "./journeys/seed.js";
import { seedScaleApp, seedScaleWorkflow } from "./scale/seed.js";
import { createScale } from "./scale/scale.js";
import { BROWSER_MCP_SERVER, RunBrowser, browserFromEnv, playwrightOf, registeredBrowserIn } from "./browser/mcp.js";
import { watchImages } from "./packages/images.js";
import { seedBrowserWorkflows } from "./browser/seed.js";
import { openHistory, type History, type HistoryCapability, type HistoryTouch } from "./history.js";
import "./privacy/register.js";
import { seedPrivacyWorkflows } from "./privacy/seed.js";
import { seedMediaWorkflows } from "./media-seed.js";
import { seedClaimTemplates } from "./claim-templates-seed.js";
import { HOME_POSTS, homeSyncRole, homeSyncRoutes, seedHomeSyncWorkflow, type HomeSyncRole } from "./home-sync.js";
import { VOICE_POSTS, voiceConfig, voiceRoutes, warmSpeech, type VoiceConfig } from "./voice.js";
import { appOfDomain, createPublicSurface, normalizeSurface, signInOf, surfaceProblem, VISIT_HEADER, visitProblem, visitorOfVisit, visitorRefusal, visitorRuns, type PublicSurface } from "./public-surface.js";
import { brandProblem, brandStyles, brandStylesFor, normalizeBrand, readBrand, writeBrand } from "./brand.js";
import { PUBLIC_PATH, PUBLIC_POST, PUBLIC_REQUESTS_PER_MINUTE, publicRoutes } from "./public-routes.js";
import { DEFAULT_TRUSTED_PROXIES, plainAddress, TRUSTED_PROXIES_ENV, trustedProxies, trustedProxiesFromEnv, visitorAddressFor } from "./visitor-address.js";
/** How long `GET /llms.txt` keeps a page it built, per base URL. */
const LLMS_TXT_CACHE_MS = 30_000;
/** The most an app door's MCP request may be when its caller is known — a
 *  key, a member's or a person's token on `POST /mcp`, a signed-in
 *  visitor's session on `POST /public/mcp` — so a page's files fit, a
 *  worker's photos with an answer among them (plans/human-steps.md §5.6.7):
 *  what a public launch with files may be. A larger file comes in parts
 *  (`app/upload`, 10 MB each), never in one request. An anonymous request
 *  stays at the SDK's 4 MB (`MCP_BODY_MAX_BYTES`). */
const APP_DOOR_BODY_MAX_BYTES = PUBLIC_RUN_FILES_BODY_MAX_BYTES;
/** The most apps a person token may name (`POST /peers/tokens { apps: [...] }`). */
const PERSON_TOKEN_APPS_MAX = 100;
/** The most a HOST's call on `POST /mcp` may be (plans/people-and-hosts.md
 *  §3): a 25 MiB file as base64 (about 33.4 MiB), with room for the rest of
 *  the message. Every other caller keeps its own cap. */
export const HOST_CALL_BODY_MAX_BYTES = 36 * 1024 * 1024;
/** The most a body Peel posts to link or renew may be (`POST /people/link`,
 *  `/people/token`): a challenge, a key, a signature, a name, an address. */
const PEEL_BODY_MAX_BYTES = 8 * 1024;
import { createPublicRuns, publicRunsMaxFromEnv, publicRunsPath, PUBLIC_RUN_FILES_BODY_MAX_BYTES } from "./public-runs.js";
import { resolveRunCap, workflowRunCap } from "./run-cap.js";
import { createPublicViewDoor, publicViewNeeds, type PublicViewDeps, type PublicViewSave } from "./public-view.js";
import { nameInPackageAsync, packagePrefixOf } from "./package-lookup.js";
// Pure (node:crypto only): the ask/answer shapes behind the two elicitation
// tools and endpoints — plans/elicitation.md.
import {
  ELICITATION_ACTIONS,
  callbackElicitation,
  formatElicitationResponse,
  newElicitationId,
  renderElicitationText,
  secretUrl,
  stepAsked,
  validateContent,
  type ElicitationAction,
  type ElicitationRecord,
  type ElicitationRequest,
} from "./ai/elicitation.js";

// ── Public types ───────────────────────────────────────────────────────────

/**
 * Options for constructing a Strut instance. Everything is optional — pass
 * nothing for the default "filesystem-backed server" behavior, or supply
 * any subset to embed strut in your own app.
 */
export interface StrutOptions<TServices = unknown> {
  /** Persistent store for workflows and steps. Defaults to a new
   *  `FileWorkspaceStore()` (reads `STRUT_WORKSPACE` env, falls back to
   *  `./workspace`). Any `WorkspaceStore` implementation works. */
  workspace?: WorkspaceStore;

  /** Where the app KIT is (plans/apps.md §3; `src/apps/kit.ts`): the vendor
   *  layer app builds resolve against. Default: `@strut/kit` when pinned,
   *  else the repo's `kit/` — read at the first build, so a strut without a
   *  built kit boots and the build says what is missing. */
  kit?: KitLocation;

  /** Local directory for the inherently-local things: run artifacts,
   *  step cassettes, the chat builder's shell cwd + scratch/. Defaults to
   *  the file workspace's root (so a file-backed deployment keeps one
   *  directory), else `STRUT_WORKSPACE` / `./workspace`. A non-file
   *  workspace can point this at any scratch volume — losing it loses
   *  blobs and cassettes, never workspace records. */
  dataDir?: string;

  /** Step registry. If supplied, used as-is and `rebuildRegistry` becomes
   *  a no-op (the consumer owns step composition). If omitted, strut
   *  discovers steps via `buildRegistry(await workspace.materializeCustomSteps())`. */
  registry?: StepRegistry;
  /** The supplied `registry` already holds the steps of every package this
   *  server will install: a journey's copy (src/journeys/copy.ts), which runs
   *  the server's own steps. Installs are then allowed, and add nothing to
   *  it. Without it, a supplied registry refuses installs, which could not
   *  add a package's steps to it. */
  registryHoldsPackages?: boolean;
  /** With `registry`: the workspace's own steps, its custom ones and its
   *  packages', are layered over it, as a server's are over core and lib,
   *  so a step publishes and an install adds its steps here as on a server.
   *  A fresh case's strut (src/throwaway.ts), whose work may write a step
   *  and whose start packages bring theirs. */
  ownSteps?: boolean;
  /** A fresh case's strut (src/throwaway.ts, specs/EVAL_SPEC.md §10): its
   *  TEST PERSON, the `actor` every run here is for, says yes to each card
   *  the moment it is made, as its admin: every card, or those of the step
   *  types `approves` names (globs, as `approve:` takes). The proposing call
   *  reads the answer; no thread is woken for it. */
  testPerson?: { actor: string; approves?: true | readonly string[] };
  /** Container mode: the homes its runs' sandboxes mount are its own, not
   *  the people's on this Docker host (the launcher's `homes`), and go with
   *  it at `close`. A throwaway strut's (src/throwaway.ts): no fresh sample
   *  starts from what another left in a home. */
  ownHomes?: boolean;

  /** Where to persist run events + summaries. Defaults to a `FileRunStore`
   *  rooted at the workspace path. Pass `new MemoryRunStore()` for
   *  ephemeral / test environments. */
  store?: RunStore;

  /** Where finished runs' logs are archived before retention evicts them
   *  (plans/run-archive.md). Default: the bucket `STRUT_ARCHIVE_S3_*`
   *  names, and none when no bucket is set. Given to `store` when it can
   *  take one (`RunStore.useArchive`: a `FileRunStore` can). */
  archive?: RunArchive;

  /** Consumer-defined capabilities bag exposed to every step via
   *  `ctx.services`. Use this to inject environment-specific
   *  implementations (Neo4j vs in-memory store, real vs fake LLM, …)
   *  without changing the workflow or registry. */
  services?: TServices;

  /** When true, mount the static web UI under `/` (SPA fallback) and
   *  `/assets/*`. Defaults to true. Disable when embedding strut under a
   *  larger app that owns its own UI routes. */
  serveUi?: boolean;

  /** Mount the `POST /chat` AI workflow-builder endpoint. Defaults to
   *  true; disable to avoid pulling in the `ai`/`@ai-sdk/anthropic` deps. */
  enableChat?: boolean;

  /** Mount strut's MCP doors (src/ai/mcp.ts) for an external agent (Claude
   *  Code, Hermes): `POST /mcp`, the ASSISTANT set (src/ai/assistant-tools.ts
   *  — talk to the workflow builder, read its chats, list and run workflows,
   *  read runs), and `POST /mcp/builder`, the builder's own tools — the same
   *  ones the chat's model gets. Behind the gate like every route. Defaults
   *  to `enableChat`; with the chat off, `/mcp` serves the builder set. */
  enableMcp?: boolean;

  /** This server's public base URL, for links handed to a caller OUTSIDE
   *  the UI — the MCP door's artifact links (absolute, with their read
   *  token) and `ui` deep links. Defaults to the request's own origin
   *  (`x-forwarded-proto` / `x-forwarded-host` honored). `STRUT_PUBLIC_URL`
   *  on the default server. */
  publicUrl?: string;

  /** Where to persist chat sessions (the detached AI-builder background jobs:
   *  `messages.jsonl` + `events.jsonl` + `meta.json`). Defaults to a
   *  `FileChatStore` rooted at the workspace path (or `MemoryChatStore` when
   *  `store` is a `MemoryRunStore`). */
  chatStore?: ChatStore;

  /** Where agent sessions live (session-store.ts; plans/agent-sessions.md):
   *  the threads an `agent` step with `session` set continues. Defaults by
   *  the CHAT store's kind — files under dataDir when chats are on disk
   *  (passed or defaulted), memory otherwise — so a host that keeps chats
   *  across restarts keeps sessions too. */
  sessionStore?: SessionStore;

  /** Deployment-scoped secret store backing `ctx.services.secrets` and the
   *  `/secrets` admin endpoints. Defaults to an encrypted `FileSecretStore`
   *  rooted at the workspace path (or `MemorySecretStore` when `store` is a
   *  `MemoryRunStore`). The default `secrets` capability reads this store with
   *  `process.env` as fallback. Pass your own `services.secrets` to bypass
   *  entirely (then the `/secrets` endpoints return 501). */
  secretStore?: SecretStore;

  /** Per-actor secrets (actor-secrets.ts; plans/code-change.md §3.2), the
   *  store behind `/actors/:actor/secrets` and the runner's per-principal
   *  binding of `ctx.services.secrets`. Defaults by the resolved
   *  `secretStore`'s kind (NOT the workspace's): when that is a
   *  `FileSecretStore` — passed or defaulted — an encrypted
   *  `actor-secrets.json` under dataDir beside `secrets.json`; memory
   *  otherwise. So a graph-workspace host that keeps its deployment
   *  secrets on disk keeps actor secrets across restarts too. */
  actorSecretStore?: SecretStore;

  /** The peer records (peers.ts; plans/federation.md §3) — the struts this
   *  one may call through `ctx.services.peers` and `strut/run-workflow`,
   *  behind `PUT/DELETE/GET /peers`. Defaults like `actorSecretStore`: an
   *  encrypted `peers.json` beside `secrets.json` when the deployment's
   *  secrets are on disk, memory otherwise. */
  peerStore?: SecretStore;
  /** Peers to put on file at boot, beside `STRUT_PEERS` — the paste door
   *  for a strut nobody pushes to (a desktop host, a test). Each replaces
   *  the record of the same id. */
  peers?: Peer[];
  /** Package INDEXES to follow (src/packages/indexes.ts; plans/marketplace.md
   *  §7), put on file at boot after `STRUT_PACKAGE_INDEXES` (else the
   *  built-in defaults) — each `{ id, key, urls, label? }` replaces the
   *  record of the same id. A bare package name installs through them. */
  packageIndexes?: IndexSubscription[];
  /** Packages installed at FIRST BOOT (src/packages/boot.ts), after
   *  `STRUT_PACKAGES` — each `{ ref, url?, digest? }`, what `POST
   *  /packages/install` takes (a `git+` ref is read with the token for its
   *  host, src/git-hosts.ts). A listed package not installed here is
   *  installed in the background once the boot is done; one already here,
   *  at any digest, is left alone. A bad entry fails the boot; a failed
   *  install is a warning, tried again next boot. */
  packages?: BootPackage[];
  /** SERVE MODE (src/packages/serve.ts; plans/app-repos.md §4): the
   *  package this box serves, after `STRUT_SERVE` + `STRUT_SERVE_URL`
   *  (this wins; `false`: none) — `{ ref, url? }`, a ref the install takes. At boot it is installed
   *  through the distro's door, its `serve.yaml` is the public view (`PUT
   *  /public-view` is refused), and `/` is its app alone. A `git+` ref is
   *  fetched every `servePoll` minutes and on `POST /serve/sync`; any other
   *  is followed as a subscription is. A bad ref fails the boot. */
  serve?: ServeRef | false;
  /** How often a served `git+` ref is fetched, in minutes:
   *  `STRUT_SERVE_POLL_MINUTES`, default 5; `0` or `false` = at boot and on
   *  `POST /serve/sync` only. */
  servePoll?: number | false;
  /** This strut's OWN workspace — `{ id?, label?, description?, repos? }`,
   *  what `strut/list-peers` reports as `self` so an agent knows which repos
   *  are here. Seeded at boot after `STRUT_SELF` (this wins); `PUT /self` is
   *  the same door. No baseUrl or token: nothing is dispatched to self. */
  self?: SelfInfo;
  /** The events sink (src/events-sink.ts; `STRUT_EVENTS_SINK` for the
   *  default server): every run's events — the ENVELOPE only, never a
   *  step's input, output or transcript — batched and POSTed to this one
   *  URL as `{ event: "run.events", events }`. Telemetry for a listener set
   *  once: nothing in a run waits on a delivery, and one that fails is
   *  dropped. A URL that is not http(s) fails the boot. */
  eventsSink?: { url: string };
  /** Paid runs (plans/paid-runs.md §9). `rate`: the host's own exchange
   *  rate source, `() => Promise<{ usdPerBtc, at, source }>`, in place of
   *  `STRUT_RATE_URL` and mempool.space (src/payments/rate.ts). The WALLET
   *  is set from `LIGHTNING_*` at boot or `PUT /earnings/wallet`, kept in
   *  `payments.json`; a host's own `services.lightning` wins over both.
   *  `payer`: the host's own payer (src/payments/payer.ts), in place of one
   *  built from the wallet's pay credential — what Withdraw pays through.
   *  `http`: what a worker's Lightning address is asked for its invoice
   *  through (plans/browser-workers.md), in place of the guarded fetch that
   *  reaches no private address — a test's own. `now`: the clock the ledger's
   *  doors read (a payout's day, an earning's hold), for a test. */
  payments?: { rate?: RateSource; payer?: Payer; http?: HttpCapability; now?: () => number };
  /** A strut that BUYS (plans/paid-runs.md §10, src/remote.ts): `http`, the
   *  capability the `remote/*` steps reach a seller through, in place of
   *  the guarded one (src/guarded-http.ts) — a test's in-process seller.
   *  `local`: an http seller on loopback or the LAN is allowed (a dev box,
   *  a home box), as `STRUT_REMOTE_LOCAL=1`; never a link-local address. */
  remote?: { http?: HttpCapability; local?: boolean };
  /** GIT on a person's own machine (src/git-hosts.ts): `local: true`, as
   *  `STRUT_GIT_LOCAL=1`, keeps this machine's own git credentials for a
   *  run with no token for the repository's host — its helpers, config,
   *  `~/.netrc`, askpass and ssh — as git has them set up. Off by default:
   *  a server uses no credential but the run's. With a token, the token
   *  wins, for its host alone, either way. */
  git?: { local?: boolean };
  /** One person's own machine, as `STRUT_LOCAL_AGENTS=1`
   *  (`StrutCapabilities.localAgents`): the coding agents installed here
   *  are offered to its person. */
  localAgents?: boolean;
  /** One person's strut, as `STRUT_SOLO=1` (`StrutCapabilities.solo`, the
   *  desktop's default): `conversation/list` says so, and Jamie offers no
   *  sharing and no Everyone. */
  solo?: boolean;
  /** Public runs (plans/paid-runs.md §6): `principal`, the ONE principal
   *  every public run is billed to — a Mothership delegation of its own (say
   *  `public-runs`), so strangers' runs draw on a budget apart from any
   *  person's. Without it a public run's principal is the workflow's owner,
   *  the automation rule; the save's check asks that a runnable workflow
   *  which spends has one of the two. `maxInFlight`, the most public runs
   *  in flight on this server at once (`STRUT_PUBLIC_RUNS_MAX`, else 10;
   *  src/public-runs.ts): a launch past it is a 429. `STRUT_HOST_CONFIG`'s
   *  `publicRuns` sets `principal`. */
  publicRuns?: { principal?: string; maxInFlight?: number };
  /** Requests one visitor address may make to `/public` and the sign-in in
   *  a minute (src/public-routes.ts `PUBLIC_REQUESTS_PER_MINUTE`, 1200): a
   *  test sets a small one to meet the budget. */
  publicRequestsPerMinute?: number;
  /** How strut reaches the Sphinx daemon on its MESSAGE token (a test's
   *  `fetch`): the `sphinx` capability (plans/people-and-hosts.md §4) and
   *  the account a link code is sent to. */
  sphinx?: { fetch?: typeof fetch };
  /** The proxies whose `x-forwarded-for` names the visitor every public
   *  budget counts (src/visitor-address.ts): IPs and CIDRs, [] for none.
   *  Defaults to `STRUT_TRUSTED_PROXIES`, else loopback, link-local and
   *  private addresses. A peer outside the set is the visitor itself,
   *  whatever its header says. */
  trustedProxies?: readonly string[];

  /** Max agent steps (tool-call iterations) per chat turn. Raise for longer
   *  autonomous "let it rip" loops. Defaults to `STRUT_CHAT_MAX_STEPS` or 100. */
  chatMaxSteps?: number;

  /** Default model for the chat agent — any aieo model name: an alias
   *  (`sonnet`, `gpt`, `kimi`), a full id, or `provider/id` (OpenRouter as
   *  `openrouter/org/model`). A per-chat pick (`POST /chat { model }`, the
   *  flyout's picker) overrides it, and `STRUT_DEFAULT_MODEL` (secret store,
   *  then env, read each turn) comes before it. Defaults to
   *  `STRUT_CHAT_MODEL` or `claude-sonnet-5-5`. */
  chatModel?: string;

  /** The host's section of the builder's system prompt: called once per
   *  CHAT, when its first turn renders the prompt, and its text appended
   *  verbatim after strut's own rules (before the steps tree). The prompt is
   *  then replayed as-is for the chat's life (it heads the cached prefix), so
   *  an edit reaches new chats only. For what the DEPLOYMENT knows and strut
   *  does not — the kinds of thing built here and their conventions; mcp
   *  renders it from its knowledge graph. Nothing returned, or a throw
   *  (logged) → the prompt is strut's alone: a turn never fails on it.
   *  Default, with a graph: the `Workflow Builder` Concept's page and the
   *  kinds under it (src/ai/builder-system.ts); a hook passed here replaces
   *  it. */
  chatSystem?: (ctx: { chatId: string; turn: number; actor?: string }) => string | undefined | Promise<string | undefined>;

  /** How long the chat agent's `run_workflow` tool waits before a still-
   *  running workflow converts to a DETACHED run (the tool returns a
   *  `{ status: "running", runId }` stub and the chat is woken with a
   *  `[run-notification]` message when the run settles). Defaults to
   *  `STRUT_CHAT_RUN_WAIT_MS` or 60000. */
  chatRunWaitMs?: number;

  /** Max consecutive notification-triggered chat turns since the last human
   *  message before the chat PARKS (notifications still append to the
   *  transcript, but no turn launches until a human replies) — the runaway
   *  guard for autonomous launch→wake→relaunch loops. Defaults to
   *  `STRUT_CHAT_MAX_AUTO_TURNS` or 10. */
  chatMaxAutoTurns?: number;

  /** Boot-time auto-resume of runs cut off by a crash/restart
   *  (RUN_CONTROL_SPEC §5.3). Defaults to ON whenever the RUN STORE outlives
   *  the process — anything but `MemoryRunStore`, whatever the workspace's
   *  kind — unless `STRUT_AUTO_RESUME=0`; pass `false` to disable, or an
   *  object to tune the guards. Every root run the last death cut off is
   *  considered (`AutoResumeOptions.since`, from `<dataDir>/boot.json`). */
  autoResume?: boolean | AutoResumeOptions;

  /** How long a WAKE of a parked run (src/park.ts) waits for others of the
   *  same run before it resumes it, in ms: a burst of answers is one resume.
   *  1000 by default. */
  wakeDelayMs?: number;

  /** The largest run log a durable resume will READ, in bytes — boot-time
   *  auto-resume and `POST …/resume` alike: a log past it is skipped (one
   *  line) or refused (413) by its size, never loaded. A run's log is read
   *  whole to replay its journal, and a step that returns megabytes writes
   *  a log the serving process cannot hold (swarm38, 2026-10-30: a 139 MB
   *  log replayed at every boot crashed the process each time). Default
   *  `STRUT_RESUME_MAX_LOG_BYTES` or 64 MB. */
  resumeMaxLogBytes?: number;

  /** Listen for uncaught exceptions and unhandled rejections in this
   *  process (src/escaped-errors.ts): an error a step lets escape — thrown in
   *  a callback, or from a promise it never awaits — fails that step instead
   *  of ending the process, and one no step owns is logged. Without it Node
   *  exits, every run in flight is cut off, and boot's auto-resume replays
   *  the run into the same crash. Default on; `false` for a host that keeps
   *  its own handlers and wants nothing added (an escaped error then ends
   *  the process as before, unless the host's handler says otherwise). */
  escapeGuard?: boolean;

  /** The automations tick loop (plans/automations.md §6): fires scheduled
   *  workflows from inside this process. Defaults to ON unless
   *  `STRUT_SCHEDULER=0`. Pass `false` for a host that owns the clock itself
   *  — `strut.automations` still stores, previews and fires on demand
   *  (`fire`), it just never ticks. Single-process by design: two strut
   *  processes over one workspace would each fire. */
  scheduler?: boolean;

  /** How often each package subscription reads its catalog
   *  (plans/marketplace.md §12.1), in minutes: `STRUT_DISTRO_POLL_MINUTES`,
   *  default 10; `0` = at boot only; `false` = never by itself (only on a
   *  ping, a `PUT`, or `strut.subscriptions.sync`). */
  subscriptionPoll?: number | false;

  /** The claims layer (plans/claims.md): claims, checks, the verify pass, the
   *  claim tools and the Claims panel. Needs a graph-backed workspace; there
   *  it defaults to ON unless `STRUT_CLAIMS=0`. Pass `false` to turn the
   *  whole layer off — `strut.claims` / `strut.verifier` are null, no claim
   *  tool or `claims` arg is offered, the prompt has no claims section, no
   *  run is verified and the panel hides itself. */
  claims?: boolean;

  /** The `job` workflow strut ships (plans/jobs.md §5; `src/job-seed.ts`),
   *  seeded into the workspace at boot by content hash: a changed template
   *  publishes and activates the next version, an unchanged one leaves a
   *  workspace-side edit active. `{ tools, system }` is the HOST's delta —
   *  grants appended to `params.tools` (the lab's `pod/*`), a section
   *  appended to the agent's system prompt after strut's — the twin of
   *  `chatSystem`; the merged text is what is hashed. `false` seeds nothing. */
  job?: false | JobSeedOptions;
  /** The Concept pages strut ships (src/concepts/; `src/concept-seed.ts`):
   *  `Workflow Builder`, which the builder's prompt reads, and `Job`, which
   *  the job workflow puts in its agent's prompt — seeded at boot on a graph, each
   *  reconciled by its source stamp, and like every seed it always matches
   *  git: each boot puts the file's text back over an edit made in the
   *  graph. A host seeds its own pages under them with
   *  `seedConcepts` once this returned. `false` seeds nothing.
   *  `{ personal: true }` also seeds `Personal`, the root of a person's
   *  own knowledge, for a host whose graph is one person's;
   *  `{ organization: true }` seeds `Organization` instead, for a server
   *  that serves one (what strut's own server asks for when its host names no
   *  root: src/server.ts). Either brings `Goals` and `Recent Events` under it,
   *  and the assistant and its jobs are handed that root (`context/memory`);
   *  with an organization's the dream is on until a person switches it off.
   *  Both at once is refused. `{ claims: false }` seeds the pages without the claims and
   *  cases their files carry (src/trials.ts): the checks of strut's own
   *  pages are not recorded, so nothing judges work against them. */
  concepts?: false | { personal?: boolean; organization?: boolean; claims?: boolean };
  /** Starter ClaimTemplate nodes and collector StrutWorkflows
   *  (`src/claim-templates-seed.ts`, plans/claim-templates.md): seeded on a
   *  graph workspace when claims are enabled. `false` seeds nothing. */
  claimTemplates?: boolean;
  /** The `orchestrator` workflow strut ships (`src/orchestrator-seed.ts`):
   *  one conversation turn that answers with its tools and starts jobs
   *  detached. Seeded as `job` is, with the same host delta (`{ tools,
   *  system }`, appended after strut's). `false` seeds nothing. */
  orchestrator?: false | OrchestratorSeedOptions;
  /** The `builder` workflow strut ships (`src/builder-seed.ts`,
   *  plans/builder-job.md): one turn of a WORKFLOW BUILD as a job — the
   *  meta/* authoring twins as its agent's tools, the web tools as its only
   *  built-ins, the `Workflow Builder` page in its prompt — `peer: true`,
   *  so another strut may launch it as published. Seeded as `job` is, with
   *  the same host delta plus `peer: false` to close it to peers, and
   *  `reach`: what a workflow it publishes may touch, and no step code
   *  (src/reach.ts; none set = no limit, as before). `false` seeds nothing. */
  builder?: false | BuilderSeedOptions;
  /** `strut/views` (`src/apps/views-seed.ts`, plans/apps.md §3.3): strut's
   *  own components — RunTimeline, RunGraph, LaunchForm, … — as an app other
   *  apps import, its page the gallery. Seeded at boot by tree hash, as `job`
   *  is by content hash, when the kit is built. `false` seeds nothing. */
  views?: false;
  /** `strut/jamie` (`src/apps/jamie-seed.ts`, plans/jamie-app.md §5): Jamie,
   *  the person's assistant — the `orchestrator`'s conversations, their jobs,
   *  proposals, pull requests and deliverables — as a first-party app,
   *  seeded at boot after `strut/views` (it imports it; none without it).
   *  `false` seeds nothing. */
  jamie?: false;
  /** `false`: Jamie offers no Connect (its "Connect your Sphinx account"
   *  icon), because the host links Peel in its own settings through the
   *  `/people/accounts` routes (plans/people-and-hosts.md §2.1). `account/links`
   *  answers it as `jamieConnect`. From `STRUT_HOST_CONFIG`'s top-level
   *  `"jamieConnect": false`; `STRUT_JAMIE_CONNECT=0` turns it off too.
   *  Absent: Jamie offers Connect. */
  jamieConnect?: false;
  /** `strut/knowledge` (`src/apps/knowledge-seed.ts`, plans/knowledge-app.md):
   *  the organisation's Concept tree and graph, as a first-party app, seeded
   *  at boot after `strut/views` (it imports it; none without it). `false`
   *  seeds nothing. */
  knowledge?: false;
  /** `strut/earnings` (`src/apps/earnings-seed.ts`, specs/API.md §14.14):
   *  the Earnings tab — wallet, Add sats, Withdraw, what was earned, credit
   *  bought elsewhere — as a first-party, ADMIN-ONLY app a host frames for
   *  an admin — and its companion `strut/selling` (`src/apps/selling-seed.ts`):
   *  what anyone may run here and for how much. `false` seeds neither. */
  earnings?: false;
  /** The `automation/*` steps (src/steps/lib/automation/), an agent's own
   *  door onto the automations: the one workflow they schedule, and the
   *  registry step that asks the person before one is made, changed,
   *  deleted or run (`{ intent }` → `{ approved }`, or a `withStop`
   *  output while nobody has answered). Absent: the steps refuse. */
  automation?: AutomationStepsOptions;
  /** The built-in automations strut ships (src/system-workflows.ts),
   *  installed at boot with their automations off. `false` installs none. */
  systemWorkflows?: false;
  /** The browser workflows strut ships beside the `browser/*` steps
   *  (src/browser/seed.ts: browser-capture, browser-explore, browser-watch),
   *  seeded at boot by content hash like `job`. `false` seeds none. */
  browserWorkflows?: false;
  /** The `journeys` workflow strut ships beside `app/journey`
   *  (src/journeys/seed.ts), seeded at boot by content hash. `false` seeds it not. */
  journeyWorkflows?: false;
  /** Scale runs from this strut, as `STRUT_SCALE=1` (the desktop's
   *  default; plans/scale-tests.md item 6): the `scale` workflow and its wall,
   *  `strut/scale`, are seeded at boot by hash, and `app/scale` runs. Off by
   *  default: a box carries neither, and `app/scale` refuses. A box under
   *  test needs none of it. */
  scale?: boolean;
  /** The `private-ask` workflow strut ships beside the privacy/* steps
   *  (src/privacy/seed.ts), seeded at boot by content hash. `false` seeds none. */
  privacyWorkflows?: false;
  /** The `image-gen` workflow strut ships beside the `image` step
   *  (src/media-seed.ts), seeded at boot by content hash. `false` seeds none. */
  mediaWorkflows?: false;
  /** Home sync (src/home-sync.ts, docs/moving.md "Home sync"): `"box"` serves
   *  `POST /home/pull` and `/home/push` to a person's credential, so a strut
   *  that keeps a read copy of this memory can sync with it (on, it hands
   *  the whole memory to any person token this strut minted); `"copy"`
   *  seeds the `home-sync` workflow that copy runs. Off unless set, or
   *  STRUT_HOME_SYNC=box | copy. */
  homeSync?: HomeSyncRole;

  /** `"home"`: an app followed from a linked server that says `data: {
   *  shared: true }` keeps its data on that server (src/apps/shared-data.ts).
   *  For one person's own strut. Off unless set, or STRUT_SHARED_DATA=home. */
  sharedData?: "home";

  /** The voice service beside this strut (src/voice.ts,
   *  plans/private-voice.md §4.1): `POST /voice/calls` forwards a person's
   *  call set-up to `<url>/calls` as that person, with `token` as the
   *  bearer, and answers what it answers. Wins over STRUT_VOICE_URL +
   *  STRUT_VOICE_TOKEN; `false` turns it off. Unset, the route is a 503. */
  voice?: VoiceConfig | false;

  /** The package INDEX role (plans/marketplace.md §7, step 7;
   *  src/packages/index.ts): this strut as the phone book — a signed card
   *  of publisher rows, `PUT /index/:prefix`, served to anyone at `GET
   *  /index/catalog` — and the crawler behind it, which follows every
   *  listed publisher's public catalog and serves `GET /index/packages?q=`
   *  and `GET /index/packages/:publisher/:name`, open to anyone. `true`, or
   *  `{ urls }` — where this index's catalog is served, written into every
   *  card. Off unless set, or STRUT_INDEX=1 (STRUT_INDEX_URLS, a JSON list).
   *  SELF-SERVE LISTING (plans/index-listing.md; src/packages/index-requests.ts):
   *  a publisher asks with `POST /index/requests`, open; `autoHosts` (else
   *  STRUT_INDEX_AUTO_HOSTS, a JSON list of host patterns) are listed with no
   *  person, everything else waits for the operator; `reserved` (else
   *  STRUT_INDEX_RESERVED) adds to the names only the operator lists;
   *  `allowHttp` takes a base on plain http (tests, a LAN).
   *  THE KEPT STORE (plans/store-keeps-the-file.md; src/packages/index-kept.ts):
   *  a publisher listed with `keep: true` sends its catalog and tars to
   *  `/index/kept/:key/…`, open, and the index serves them; `keep` (else
   *  STRUT_INDEX_KEEP_GB, _PACKAGE_MB, _RELEASES, _FLOOR_GB) sets its limits,
   *  in bytes here. REPORTS AND TAKEDOWNS (src/packages/index-takedowns.ts):
   *  `takedownDays` (else STRUT_INDEX_TAKEDOWN_DAYS, 30) is how long a
   *  takedown's kept files are kept before they are deleted. */
  index?: boolean | { urls?: string[]; autoHosts?: string[]; reserved?: string[]; allowHttp?: boolean; keep?: Partial<KeepLimits>; takedownDays?: number };

  /** The HISTORY (src/history.ts, plans/concept-history.md): the whole
   *  workspace as a package directory, committed to `<dataDir>/history.git`
   *  each time strut hears a write; read through `history/read`. On by
   *  default wherever strut has a graph and `git` (STRUT_HISTORY=0 turns it
   *  off); `false` turns it off. */
  history?: boolean;

  /** The strut graph backend, when the deployment has one. Default: the one
   *  behind a graph-backed workspace (`workspace.graph`), so the default
   *  server need not pass it; a host wiring a graph beside a filesystem
   *  workspace does. It is `ctx.services.graph` for the `graph/*` steps,
   *  the chat builder's read-only `graph_query` (+ `graph_get`), and the
   *  `/graph/*` reads; without one none of those is offered. */
  graph?: GraphBackend;

  /** Who may read which namespaces of the graph (src/graph/scope.ts,
   *  plans/graph-memory-plan.md step 6): a list per reader — `assistant`
   *  (with its `workflows`), `builder`, `jobs`, `apps`, `peers`, `ui` —
   *  each `{ namespaces, exclude_domains? }`. Unset: every reader reads
   *  everything, as before. Set: a reader it leaves out reads nothing.
   *  `STRUT_HOST_CONFIG`'s `graphReaders` (src/server.ts). */
  graphReaders?: GraphReaders;

  /** Accepted and ignored: the assistant's memory is always the workspace
   *  graph (plans/graph-memory-plan.md step 7). Kept so a host config that
   *  still says `memory: "graph"` starts. */
  memory?: "graph";

  /** Directory containing the built web UI (the `dist` folder). Defaults
   *  to strut's own bundled UI resolved relative to this module, so it
   *  works regardless of the host process's CWD. The built UI uses
   *  relative asset paths, so it can be mounted at any sub-path (e.g.
   *  `/lab`) as long as the host serves it with a trailing slash. */
  webDist?: string;

  /** Speech-to-text (src/audio): the `/audio/*` routes, the `/audio/stream`
   *  WebSocket (attached by `listen()`), and `ctx.services.stt`. Defaults
   *  to a service rooted at `dataDir` with models under `STRUT_MODEL_DIR`;
   *  pass your own, or `false` to mount nothing. The sherpa addon is an
   *  optionalDependency loaded on first use, so the default costs nothing
   *  at boot and the routes answer 501 without it. */
  stt?: SttService | false;

  /** Text-to-speech (src/audio/tts.ts): `POST /audio/speak` and its listing,
   *  Kokoro through the same optional sherpa addon, in a worker thread of
   *  its own. Defaults to a service with models under `STRUT_MODEL_DIR`;
   *  pass your own, or `false` to mount nothing. Nothing loads until the
   *  first speech, and without the addon the route answers 501. */
  tts?: TtsService | false;

  /** Where an LLM call goes and how it is attributed (plans/mothership-
   *  cost-control.md §1): consulted by the `agent`/`llm` steps and the chat
   *  turn before a model client is built. `undefined` from the hook = call
   *  the provider directly with the secrets boundary's key, as always.
   *  Placed on the services bag as `llmAuth`. Omit and nothing changes. */
  llmAuth?: LlmAuth;
  settings?: Record<string, unknown>;

  /** Who is making this request (§2) — an opaque string strut stores and
   *  forwards, never interprets: the workflow owner stamp, the run's `actor`,
   *  and (with `llmAuth`) who the spend is billed to. The host decides per
   *  request: mcp reads its verified JWT. Default: the `x-strut-actor`
   *  header, honored only alongside a configured, matching `STRUT_API_KEY`. */
  resolveActor?: (c: Context) => string | undefined | Promise<string | undefined>;

  /** What this request may do (plans/federation.md §3), the twin of
   *  `resolveActor`: `"full"`, or `"peer"` — another strut, which may read
   *  every route, launch a run, and cancel / pause / resume a run a peer
   *  launched; everything else answers 403. Asked by the one gate, after the
   *  request has a credential; `undefined` is `"full"`. mcp maps its JWT's
   *  scope. Default: `"peer"` for a request carrying `STRUT_PEER_KEY`
   *  (`scopeFromKey`), else `"full"`. */
  resolveScope?: (c: Context) => Scope | undefined | Promise<Scope | undefined>;
}

/** `STRUT_RESUME_MAX_LOG_BYTES` unset: 64 MB (`StrutOptions.resumeMaxLogBytes`). */
export const DEFAULT_RESUME_MAX_LOG_BYTES = 64 * 1024 * 1024;

/** How far a log's mtime may lag its last event: some filesystems (HFS+,
 *  FAT) keep mtimes to the second or two. The boot scan skips a run by its
 *  mtime only when it is older than `since` by more than this. */
const LOG_MTIME_SLACK_MS = 2_000;

/** `<dataDir>/stopped.json`: written by `markCleanStop` as a process stops
 *  on purpose (a SIGTERM), taken — removed — by the next one as it is
 *  constructed, before any run can start. So it is there only when the
 *  LAST process stopped cleanly: one that crashes later leaves none behind,
 *  and the boot after it counts its resumes again (§5.3). */
const CLEAN_STOP_FILE = "stopped.json";

/** Take the clean-stop marker: true when the process before stopped
 *  cleanly. A marker that cannot be removed counts as a crash: left in
 *  place it would mark every later boot clean. */
function takeCleanStop(dataDir: string): boolean {
  const file = join(dataDir, CLEAN_STOP_FILE);
  if (!existsSync(file)) return false;
  try {
    rmSync(file, { force: true });
    return true;
  } catch (err) {
    console.warn(`[auto-resume] could not remove ${file}; counting the last stop as a crash:`, err);
    return false;
  }
}

export interface AutoResumeOptions {
  /** Ignore cut-off runs whose last event is older than this. Default 7 days. */
  maxAgeMs?: number;
  /** Give up on a run that has already been resumed this many times — a step
   *  that deterministically kills the server must not loop forever. Default 5. */
  maxResumes?: number;
  /** Delay after construction before the scan runs (lets the host finish
   *  booting). Default 3000ms; 0 runs it on the next tick. */
  delayMs?: number;
  /** Look at EVERY cut-off root run whose last event is at or after this
   *  time (epoch ms) — the runs one death cut off — instead of only the
   *  newest root run of each workflow. The boot scan passes when the
   *  previous process started (`<dataDir>/boot.json`, written once each
   *  boot scan is done); with no record of it, newest only. A run whose log
   *  was last written before it (`RunStore.logWrittenAt`) is passed over
   *  unread, summary and all. */
  since?: number;
  /** The process before STOPPED CLEANLY (`markCleanStop`, on a SIGTERM), so
   *  what it cut off was a planned restart, not a crash: each resume is
   *  marked `planned` on its `run.resumed`, which the `maxResumes` guard
   *  does not count. The boot scan passes it when `<dataDir>/stopped.json`
   *  was there. */
  planned?: boolean;
}

/** One line of the boot-time chat auto-resume report (`autoResumeStaleChats`). */
export interface ChatResumeOutcome {
  chatId: string;
  /** The turn that was cut off. */
  turn: number;
  /** `resumed`: a wake-up turn launched (`next`). `finalized`: the dead turn
   *  got its terminal event and no turn launched — `reason` says why. */
  action: "resumed" | "finalized";
  next?: number;
  reason: string;
}

/** One line of the boot-time auto-resume report. */
export interface AutoResumeOutcome {
  workflow: string;
  runId: string;
  action: "resumed" | "finalized" | "skipped";
  reason: string;
}

/**
 * A configured strut instance. Carries the Hono `app` (mount it under your
 * own router, or call `listen()`), the underlying workspace / store /
 * services bag, and a typed `run()` helper that automatically threads
 * `services` into every workflow execution.
 */
export interface Strut<TServices = unknown> {
  /** Hono app with all strut routes mounted. Mount under your own router
   *  with `parent.route("/strut", strut.app)`, or call `strut.listen(port)`. */
  app: Hono;
  workspace: WorkspaceStore;
  /** Resolved local data directory (see `StrutOptions.dataDir`). */
  dataDir: string;
  store: RunStore;
  /** Deployment-scoped secret store backing `ctx.services.secrets` + the
   *  `/secrets` endpoints. */
  secretStore: SecretStore;
  /** Agent sessions — the store behind `ctx.services.sessions` + `/sessions`. */
  sessionStore: SessionStore;
  services: TServices;
  /** Apps (plans/apps.md): what the `/apps` routes and the `app/*` steps are
   *  thin over — `ctx.services.apps`. */
  apps: AppsCapability;
  /** What every app's pages cost the server (src/apps/monitor.ts): each
   *  `step_run` counted, `GET /apps/:name/usage` its report. */
  appMonitor: AppMonitor;

  /** Current registry. Reads through the closure so callers always see
   *  the latest after `rebuildRegistry()`. */
  getRegistry: () => StepRegistry;

  /** Re-scan the workspace for newly-published custom steps. No-op when
   *  the instance was constructed with an explicit `registry`. */
  rebuildRegistry: () => Promise<void>;

  /** Resume runs cut off by a dead process (RUN_CONTROL_SPEC §5.3): every
   *  root run with a log but no summary whose last event is at or after
   *  `since` — without it, the newest root run of each workflow — that was
   *  not paused or cancelling, is younger than `maxAgeMs`, and has fewer
   *  than `maxResumes` prior durable resumes. Runs automatically after boot
   *  when `autoResume` is enabled, with `since` = the previous process's
   *  start; callable directly. */
  autoResumeStaleRuns: (opts?: AutoResumeOptions) => Promise<AutoResumeOutcome[]>;
  /** The builder's twin: every chat left `live` by a dead process gets its
   *  cut-off turn finalized and, with a `[restart-notification]` of what was
   *  lost appended, a wake-up turn — `reconcileStaleChat` in the chat block.
   *  Runs after boot beside `autoResumeStaleRuns`; callable directly, and a
   *  direct call wakes whatever the `autoResume` setting. `[]` without chat. */
  autoResumeStaleChats: (opts?: AutoResumeOptions) => Promise<ChatResumeOutcome[]>;

  /** Record the contracts declared as `claims:` blocks in the workspace's
   *  workflow YAML (plans/claims.md §2, door one) — what a boot seeder's
   *  templates carry. Runs once at construction where the claims layer
   *  exists; callable again after seeding more. Idempotent; empty without
   *  the layer. */
  reconcileClaims: (names?: readonly string[]) => Promise<ClaimsReconcileOutcome[]>;

  /** Run a workflow by name (resolves through the workspace) or by Flow
   *  object. `services` is auto-injected from the instance; pass a
   *  `services` override in `opts` to use a different bag for one run. */
  run: (
    workflow: string | Flow,
    input?: unknown,
    opts?: StrutRunOptions<TServices>,
  ) => Promise<RunResult>;

  /** The speech-to-text service behind `/audio/*` (null when disabled). A
   *  host that mounts `app` itself must call `attachAudioWebSocket(server,
   *  strut.stt)` to get the dictation socket; `listen()` does it. */
  stt: SttService | null;

  /** The text-to-speech service behind `/audio/speak` (null when disabled). */
  tts: TtsService | null;

  /** Strut's WebSocket paths for a Node server's `upgrade` event: `/rooms`
   *  (plans/chained-orchestrators.md §3, src/rooms.ts), `/channels`
   *  (plans/app-channels.md §2, src/channels.ts) and `/apps/look/stream`
   *  (src/browser/look-stream.ts). The upgrade request runs through `app`'s
   *  own gate and hooks — `resolveScope` and `resolveActor` see
   *  `c.env.incoming`, the Node request, as on HTTP — and the socket joins
   *  the actor's room or the app's channels, or streams an app's page as
   *  the actor, or is refused with the gate's status. False (nothing touched) for a path that is not strut's.
   *  `listen()` hooks it; a host that owns the server routes its upgrades
   *  here, with its mount prefix as `basePath` (mcp: `/lab`). */
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer, opts?: { basePath?: string }) => boolean;

  /** App channels (plans/app-channels.md): live messages between the
   *  people on an app. The `/channels` socket hands every host's socket to
   *  it; code an app runs reaches it through `send` / `read`. */
  channels: Channels;

  /** Automations (plans/automations.md): the policy layer behind the
   *  `/automations` routes and the chat tools — list / create / update /
   *  remove / preview / fire. Ticks by itself unless `scheduler: false`. */
  automations: Automations;

  /** The run-retention sweep (src/retention.ts), which with an archive
   *  uploads before it evicts. Sweeps by itself, at boot then hourly,
   *  unless `scheduler: false`: a host that owns the clock calls `sweep()`. */
  retention: Retainer;

  /** Packages (plans/marketplace.md), in process: what `POST
   *  /packages/install` and `DELETE /packages/…` do, one write at a time
   *  with them — plus the distro's door (`door: "distro"`, §12), which
   *  applies a release with no ask and updates an installed package item by
   *  item (§4). No route takes the door: an operator's subscription does. */
  packages: {
    /** `ref` is `file:`, `pk:` (with `url`), `git+<repo>[@<ref>][#<path>]`
     *  (read with the token for its host, src/git-hosts.ts), or a bare name
     *  looked up in the indexes this strut follows — the first that lists
     *  its publisher, or the one `index` names. */
    install(ref: string, opts?: Pick<InstallOptions, "digest" | "url" | "commit" | "actor" | "door" | "adoptLocal" | "takeOver" | "progress"> & { index?: string }): Promise<InstallResult>;
    uninstall(pkg: string, opts?: { door?: PackageDoor }): Promise<UninstallResult>;
    /** The first-boot installs (`STRUT_PACKAGES`, `StrutOptions.packages`;
     *  src/packages/boot.ts): settles once each listed package was installed,
     *  found here, or failed. `[]` when none are listed. */
    booted: Promise<BootPackageOutcome[]>;
    /** Every install as it goes, whichever door started it, and the ones
     *  that ended in the last hour (src/packages/progress.ts) — what
     *  `GET /packages/installs` serves. */
    installs: Pick<InstallTracker, "get" | "list">;
    /** The repos this strut works on as git checkouts (plans/app-repos.md
     *  §3; src/packages/repos.ts): Open, Create, Commit, Pull — what
     *  `/packages/repos` is over. Call them one at a time per package. */
    repos: Repos;
  };

  /** Package subscriptions (plans/marketplace.md §12.1): this strut
   *  following another's catalog by its key — what `/packages/subscriptions`
   *  is over. `sync` reads one now and applies what is new. */
  subscriptions: Subscriptions;

  /** Serve mode (src/packages/serve.ts) — null unless a ref is served
   *  (`StrutOptions.serve`, STRUT_SERVE). `sync` reads the ref and deploys
   *  it when it moved; `status` is `GET /serve`. */
  serve: ServeService | null;

  /** The history (src/history.ts) — null when it is off: no graph, no
   *  `git`, `history: false` or STRUT_HISTORY=0. */
  history: History | null;

  /** The package index (plans/marketplace.md §7) — null unless this strut
   *  has the index role (`StrutOptions.index`, STRUT_INDEX=1). */
  index: PackageIndex | null;

  /** Paid runs (plans/paid-runs.md §9): the wallet's settings in
   *  `payments.json`, its receive side (`lightning()`, what
   *  `ctx.services.lightning` is), and the exchange rate (`rate.read()`,
   *  what a quote is priced at). */
  payments: Payments;

  /** A strut that BUYS (plans/paid-runs.md §10, src/remote.ts): the credit
   *  held at other struts (`held()`, never a token), the purchases still
   *  being paid (`check()` claims them; it runs every minute on its own),
   *  and the capability the `remote/*` steps get as `ctx.services.remote`. */
  remote: RemoteService;

  /** The paid-runs LEDGER (plans/paid-runs.md §5, src/payments/ledger.ts):
   *  opened on first call — `<dataDir>/payments/ledger.db`, or memory where
   *  the run store is — so a strut that sells and gives nothing never makes
   *  the file; closed by `close()`. What the launch and the charge write. */
  ledger(): Promise<LedgerStore>;

  /** A person's own door to what they are owed here and their withdrawal
   *  (src/payments/payouts.ts): `of(actor, address?)`, bound to them and the
   *  Sphinx address their session carries — what a call they make on an
   *  app door carries as `ctx.services.payouts`. */
  payouts: Pick<Payouts, "of">;

  /** PEOPLE (plans/people-and-hosts.md §1, src/people.ts): a name per
   *  person, which a host's ticket and a visitor's own sign-in write and
   *  `nameOf` / `names` read. Opened on the first name —
   *  `<dataDir>/people.db`, or memory where the run store is — closed by
   *  `close()`. */
  people: People;

  /** INBOX (src/inbox.ts): durable per-actor message store (`<dataDir>/inbox.db`,
   *  or memory where the run store is) with persistent monotonic sequence
   *  cursors (`GET /inbox`, `GET /inbox/changes`), `dedupeKey` upsert, and
   *  `GET /rooms` push. Closed by `close()`. */
  inbox: Inbox;

  /** The package indexes this strut FOLLOWS (src/packages/indexes.ts): a
   *  bare name resolves through their cards; `search` reads them and the
   *  peers' installed packages — what `/packages/indexes` and
   *  `/packages/search` are over. */
  indexes: PackageIndexes;

  /** Reads over the claims layer (plans/claims.md) — null unless the
   *  workspace is graph-backed AND the layer is on (`StrutOptions.claims`):
   *  claims hang off the subjects' graph nodes, so on a filesystem workspace
   *  no claim tool is offered and the verify pass is a no-op. */
  claims: ClaimsReader | null;

  /** The verify pass (plans/claims.md §4) — null wherever `claims` is.
   *  Runs by itself after every top-level run; a host calls
   *  `verifyRun` to wait for a run's evidence (single-flighted with the
   *  automatic pass), or `addEvidence` to report what it observed. */
  verifier: Verifier | null;

  /** Boot the Hono server with `@hono/node-server`. Resolves once the
   *  socket is listening, to the *bound* port — so `listen(0)` (or
   *  `STRUT_PORT=0`) lets the OS pick one, which a desktop host that spawns
   *  strut as a child process relies on. `host` (or `STRUT_HOST`) sets the
   *  bind address; unset binds every interface, `127.0.0.1` keeps a local
   *  strut off the LAN. Prints one JSON line on stdout when ready,
   *  `{"event":"ready","port":N,"host":"…"}`, for hosts to parse; with
   *  `STRUT_READY_KEY=1` the line also carries `key` (the `STRUT_API_KEY`),
   *  so a host that spawned strut reads port and credential from one line.
   *  Convenience wrapper — feel free to mount `app` yourself. */
  listen: (port?: number, host?: string) => Promise<number>;

  /** Stop the server started by `listen()` (no-op otherwise). */
  close: () => Promise<void>;

  /** Call as the process stops ON PURPOSE (its SIGTERM: an update, a
   *  backup), before it exits: the next boot resumes the runs this cut off
   *  as a planned restart (`run.resumed { planned }`), which the crash-loop
   *  guard does not count (RUN_CONTROL_SPEC §5.3). A host that never calls
   *  it has every restart counted as a crash. */
  markCleanStop: () => void;

  /** Parked runs (src/park.ts, plans/human-steps.md §2): a SOURCE — what a
   *  step parks on with `ctx.park("<prefix>:<id>")` — registers under its
   *  prefix and gets the way it wakes a run when that settles. Registering
   *  asks it about every run already waiting on the prefix, so a settle the
   *  server never woke for (a restart in between) wakes now. */
  parking: { register(prefix: string, source: ParkSource): ParkWaker };
}

export interface StrutRunOptions<TServices = unknown> {
  runId?: string;
  /** Workflow version (only meaningful when `workflow` is a string). */
  version?: string;
  /** The launching run's id (the calling step's `ctx.runId`) — attaches this
   *  run's controller under the parent's, so cancel/pause on the parent
   *  reach it (RUN_CONTROL_SPEC §2.2 tree linkage). */
  parentRunId?: string;
  /** Per-event hook — useful for SSE streaming. */
  onEvent?: (event: RunEvent) => void | Promise<void>;
  /** Override the instance-level services for a single run. */
  services?: TServices;
  /** Per-run overrides for the workflow's `params` knobs (shallow-merged
   *  over the flow's `params` defaults). */
  params?: Record<string, unknown>;
  /** Per-run overrides keyed by workflow name, applied at every level of the
   *  execution tree (entry + nested subflows). See `RunOptions.paramOverrides`. */
  paramOverrides?: Record<string, Record<string, unknown>>;
  /** Who launched this run; billed to `principal`, else to the actor, else
   *  to the workflow's owner (plans/mothership-cost-control.md §2). */
  actor?: string;
  principal?: string;
  /** The job to launch under (plans/jobs.md §1) — the in-process twin of
   *  `POST …/run { job }`. Not format-checked here, as the route's is. */
  job?: string;
  /** The job's name, recorded on the job (plans/job-index.md §1) — the twin
   *  of `POST …/run { title }`. Ignored without `job`. */
  title?: string;
  /** The caller's MCP servers — the in-process twin of `POST …/run { mcp }`
   *  (src/mcp-servers.ts), handed to the run's steps as `ctx.mcp`. Not
   *  validated here, as the route's is. */
  mcp?: McpServer[];
  /** The Concept branch to run on — the twin of `POST …/run { branch }`
   *  (src/branches.ts). With `parentRunId`, the parent's branch, and no other. */
  branch?: string;
  /** The run is a TRIAL (`RunTrial`, src/trials.ts): what it starts is held. */
  trial?: RunTrial;
  /** The job whose budget the run spends, when not `job`
   *  (`RunOptions.budgetJob`): a trial's sample started by a job's run. */
  budgetJob?: string;
}

// ── Run-output helpers ─────────────────────────────────────────────────────

/** Resolve a dotted/bracketed path (`a.b`, `a[0].b`) into a nested value.
 *  Used to pull a promote spec's `from` value out of a run's output. */
/** A listing's `?limit=`: a positive integer up to `max`, else `fallback`. */
function pageLimit(asked: string | undefined, fallback: number, max: number): number {
  const n = Number(asked);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

function getByPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  const parts = path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/** Split a promote spec's `to` ("<workflow>.<param>") on the FIRST dot. */
function parsePromoteTarget(to: string): { workflow: string; param: string } | null {
  const dot = to.indexOf(".");
  if (dot <= 0 || dot >= to.length - 1) return null;
  return { workflow: to.slice(0, dot), param: to.slice(dot + 1) };
}

// ── Factory ────────────────────────────────────────────────────────────────

/**
 * Build a configured Strut instance. This is the primary entry point for
 * using strut as a library: pass your registry (or let it be discovered
 * from disk), your services bag, and mount the returned Hono `app`
 * wherever you like.
 *
 * ```ts
 * import { createStrut, createRegistry, defineStep } from "strut";
 *
 * interface MyServices { graph: GraphStore; llm: LLMClient }
 *
 * const strut = await createStrut<MyServices>({
 *   registry: await createRegistry([myStep, anotherStep]),
 *   services: { graph: new Neo4jGraph(), llm: new Anthropic() },
 * });
 *
 * await strut.listen(3000);
 * ```
 *
 * The returned `app` can also be mounted under a parent Hono / Express
 * app — strut owns its routes (`/workflows`, `/steps`, `/chat`, `/health`)
 * but nothing else.
 */
export async function createStrut<TServices = unknown>(
  opts: StrutOptions<TServices> = {},
): Promise<Strut<TServices>> {
  // Where the boot's time goes (src/boot-timing.ts): logged once it is done.
  const timing = bootTiming();
  // The packages to install at first boot (src/packages/boot.ts): checked
  // first, so a bad value fails the boot before anything opens; installed
  // once the boot is done.
  const bootPackages = [...parseBootPackagesEnv(bootEnv()["STRUT_PACKAGES"]), ...checkBootPackages(opts.packages ?? [])];
  // The Concept pages the host asks for, and the root of the memory its
  // agents are handed (src/concept-seed.ts): two roots fail the boot.
  const { sets: conceptSets, root: memoryRoot, dream } = hostConcepts(opts.concepts);
  const memory = memoryRoot ? { memoryConcept: memoryRoot } : {};
  // The package this box SERVES (src/packages/serve.ts), checked as early.
  const serveRef = serveRefOf(opts.serve, bootEnv());
  // Who a public request is from: the socket's peer, or `x-forwarded-for`
  // when that peer is a trusted proxy (src/visitor-address.ts). Checked as
  // early: a proxy list strut cannot read fails the boot.
  const visitorAddress = visitorAddressFor(
    trustedProxies(opts.trustedProxies ?? trustedProxiesFromEnv(bootEnv()[TRUSTED_PROXIES_ENV]) ?? DEFAULT_TRUSTED_PROXIES),
  );
  if (opts.escapeGuard !== false) installEscapeGuard();
  const baseWorkspace: WorkspaceStore = opts.workspace ?? new FileWorkspaceStore();
  // The ONE graph backend everything here reads: the host's, else the
  // workspace's own (Neo4j or a LadybugDB file). The claims gate below is
  // deliberately `workspace.graph`: claims hang off the workspace's nodes.
  const graph: GraphBackend | undefined = opts.graph ?? baseWorkspace.graph;
  // The graph writes made through strut, for a reader that shows what the
  // graph holds (plans/live-feeds.md §3): every run's writes land here
  // (bindGraph, src/graph-writes.ts), `graph/changes` and
  // `GET /graph/changes` read it.
  const graphChanges = graph ? createGraphChangeFeed() : undefined;
  // Backend mode, used ONLY to pick unspecified defaults: the run/chat/secret
  // stores follow the workspace's kind (file-backed → file stores under
  // dataDir; anything else → in-memory). No capability is gated on it —
  // every store is the full interface. An explicitly passed store always wins.
  const fileBacked = baseWorkspace instanceof FileWorkspaceStore;
  // Where a run's programs start: `local`, or container mode (below). A
  // value strut doesn't know stops the boot here.
  const programsIn = launcherMode();
  const dataDirAsGiven =
    opts.dataDir ??
    (fileBacked ? baseWorkspace.path : (bootEnv()["STRUT_WORKSPACE"] ?? "./workspace"));
  // In container mode a path a step makes of it is a sandbox's folder, which
  // is absolute (plans/agent-containers.md §2.1: the same path both sides).
  const dataDir = programsIn === "docker" ? resolve(dataDirAsGiven) : dataDirAsGiven;
  // What the modules keep by this folder (src/folder-maps.ts), forgotten at
  // `close()` when no other strut in the process is open over it.
  const releaseFolder = holdFolder(dataDir);
  // FILES ON A NODE (src/node-files.ts, plans/package-seams.md §1): every
  // package's folder on every node, under `<dataDir>/nodes`. A write lands
  // only on a node the graph holds live; a delete for good takes them
  // (`sweepNodeFiles`, below).
  const nodeFiles = nodeFileStore(dataDir, graph ? { live: async (ref) => !!(await graph.reader.getNode(ref)) } : {});
  // The HISTORY (src/history.ts, plans/concept-history.md): the whole
  // workspace committed to `<dataDir>/history.git` each time strut hears a
  // write. The store everything below publishes through is watched, so a
  // publish, a change of the active version, a delete or an app release is
  // heard whoever made it (a route, a seed, an install, the builder's
  // `meta/*`); a run's graph writes are heard through its view (bindGraph);
  // an install is one commit (`recorded`, below); boot is one commit, once
  // the seeds are in (`history.start()`, at the end). The snapshot reads
  // the store as built, never the watched one.
  const history = await openHistory({
    ...(opts.history !== undefined ? { history: opts.history } : {}),
    ...(graph ? { graph } : {}),
    dataDir,
    workspace: baseWorkspace,
    claims: () => claimsAuthoring,
    apps: () => apps,
    // Each Concept branch is a git branch too (plans/concept-evals.md item c).
    branches: () => branchesCap,
  });
  // What the app door remembers of each app version (`apps.manifestOf`,
  // read on every call a page makes): forgotten when the app's record is
  // written through this store, whoever writes it — the apps capability, a
  // seed, a package install.
  const appVersions = appManifests();
  // When a use of each app version was last told (`appMonitor`, below).
  const appUsedAt = new Map<string, number>();
  const appWritten = (name: string): void => {
    appVersions.forget(name);
    // Another version may be live: the next use of any says which people are on.
    for (const key of appUsedAt.keys()) if (key.startsWith(`${name}@`)) appUsedAt.delete(key);
  };
  /** Before a person's write to an item of a package followed on Released:
   *  the move to its latest (package-homes Decided 24). Set with the
   *  subscriptions, below. */
  let beforeEdit: BeforeEdit | undefined;
  const workspace: WorkspaceStore = latestFirst(watchAppWrites(history ? history.watch(baseWorkspace) : baseWorkspace, appWritten), () => beforeEdit);
  /** `fn` as one commit under its own cause (an install, an uninstall). */
  const recorded = <T,>(fn: () => Promise<T>, touchOf: (r: T | undefined) => HistoryTouch): Promise<T> => (history ? history.hold(fn, touchOf) : fn());
  const store: RunStore = opts.store ?? (fileBacked ? new FileRunStore(dataDir) : new MemoryRunStore());
  // The archive tier for run logs (plans/run-archive.md): the store uploads
  // through it and restores from it; the retention sweep (below) drives it.
  const archive = ((): RunArchive | undefined => {
    const configured = opts.archive ?? archiveFromEnv(bootEnv());
    if (!configured) return undefined;
    if (!store.useArchive || !store.archiveRun) {
      console.warn(`[archive] ${configured.label} is configured, but this run store keeps no files to archive: the archive is off`);
      return undefined;
    }
    store.useArchive(configured);
    return configured;
  })();
  // An idle job's files go to the same bucket (plans/retention.md §7.3,
  // src/jobs.ts `archiveIdleJobs`), and come back when something opens them.
  useJobArchive(dataDir, archive);
  /** For a scan over many runs: it reads what is on this disk and never
   *  restores from the archive. */
  const localStore = localRuns(store);
  // Home sync's role here (src/home-sync.ts): a box serves it, a copy runs it.
  const homeRole = opts.homeSync ?? homeSyncRole(bootEnv()["STRUT_HOME_SYNC"]);
  // The voice service a person's call is handed to (src/voice.ts); half a
  // configuration fails the boot.
  const voice = voiceConfig(opts.voice, bootEnv());
  // The package index role (src/packages/index.ts): on, its reads — and
  // its MCP door, `POST /index/mcp` — open to anyone.
  const indexConfig = ((): { urls?: string[]; autoHosts?: string[]; reserved?: string[]; allowHttp?: boolean; keep?: Partial<KeepLimits>; takedownDays?: number } | undefined => {
    /** A JSON list of strings from the environment, each checked. */
    const envList = (name: string, check: (v: string) => string | undefined): string[] | undefined => {
      const raw = bootEnv()[name];
      if (raw === undefined || raw.trim() === "") return undefined;
      let list: unknown;
      try {
        list = JSON.parse(raw);
      } catch (err) {
        throw new Error(`${name} is not JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!Array.isArray(list) || !list.every((v) => typeof v === "string")) throw new Error(`${name} is a JSON list of strings`);
      for (const v of list as string[]) {
        const problem = check(v);
        if (problem) throw new Error(`${name}: ${problem}`);
      }
      return list as string[];
    };
    const listing = (cfg: { autoHosts?: string[]; reserved?: string[]; keep?: Partial<KeepLimits>; takedownDays?: number }) => {
      for (const p of cfg.autoHosts ?? []) {
        const problem = hostPatternProblem(p);
        if (problem) throw new Error(`index.autoHosts: ${problem}`);
      }
      for (const v of cfg.reserved ?? []) if (!PUBLISHER_PREFIX.test(v)) throw new Error(`index.reserved: ${JSON.stringify(v)} is not a publisher name`);
      const autoHosts = cfg.autoHosts ?? envList("STRUT_INDEX_AUTO_HOSTS", hostPatternProblem);
      const reserved = cfg.reserved ?? envList("STRUT_INDEX_RESERVED", (v) => (PUBLISHER_PREFIX.test(v) ? undefined : `${JSON.stringify(v)} is not a publisher name`));
      const keep = { ...keepLimitsFromEnv(bootEnv()), ...cfg.keep };
      const takedownDays = cfg.takedownDays ?? takedownDaysFromEnv(bootEnv());
      return { ...(autoHosts ? { autoHosts } : {}), ...(reserved ? { reserved } : {}), keep, ...(takedownDays !== undefined ? { takedownDays } : {}) };
    };
    if (opts.index !== undefined) return opts.index === false ? undefined : opts.index === true ? listing({}) : { ...opts.index, ...listing(opts.index) };
    if (bootEnv()["STRUT_INDEX"] !== "1") return undefined;
    const urls = envList("STRUT_INDEX_URLS", (u) => (/^https?:\/\/\S+$/.test(u) ? undefined : `${JSON.stringify(u)} is not an http(s) URL`));
    return { ...(urls ? { urls } : {}), ...listing({}) };
  })();
  /** The index's open POSTs (plans/index-listing.md §1, §6): a publisher's
   *  listing request and its ping, each carrying its own proof — the
   *  request its seal, the ping nothing (it only makes the index read a
   *  catalog it already lists). Budgeted per address. */
  const INDEX_POSTS = new Set(["/index/requests", "/index/ping", "/index/installs", "/index/reports"]);
  const INDEX_READ = /^\/index\/(?:catalog|packages(?:\/|$)|concepts(?:\/|$)|icons\/|live$|mcp$|kept\/[^/]+\/packages\/)/;
  /** The kept store's send doors (src/packages/index-kept.ts): a catalog is
   *  POSTed, a tar PUT, each proven by the publisher's own seal. Open,
   *  budgeted per address. */
  const indexKeptSend = (method: string, path: string) =>
    (method === "POST" && /^\/index\/kept\/[^/]+\/catalog$/.test(path)) || (method === "PUT" && /^\/index\/kept\/[^/]+\/tars\/[^/]+$/.test(path));
  /** The index's MCP door (src/packages/index-tools.ts): the one POST the
   *  role opens, the three read tools over the same derived pages. */
  const INDEX_MCP = "/index/mcp";
  const mcpRegistry = fileMcpRegistry(dataDir);
  // Controllers for runs currently executing **in this process** (keyed
  // `${workflow}/${runId}`) — RUN_CONTROL_SPEC §2.2. A controller's presence
  // IS "in-flight" (superseding the old `activeRuns` set): detached execution
  // is in-memory, so a run with no `run.json` summary is only genuinely live
  // if it's in this map; otherwise it never finalized (server restart /
  // crash) and is reported as "stale" — i.e. resumable (§5).
  const controllers = new Map<string, RunController>();
  // Secondary index for tree linkage: a nested launch names only its
  // `parentRunId` (the calling step's ctx.runId), not the parent workflow.
  const controllersByRunId = new Map<string, RunController>();
  // Which Concept pages' text comes from git (src/concept-sources.ts,
  // plans/concept-evals.md item e): never changed automatically, by a merge
  // or the dream; a change to one is a proposal into its checkout — strut's
  // own in dev mode (STRUT_DEV_CONCEPTS=1, strut run from a git checkout),
  // or a package opened here as a repo — and skipped where there is none.
  const devSets = graph && opts.concepts !== false ? await devConcepts(SHIPPED_CONCEPTS) : undefined;
  if (devSets && "sets" in devSets) console.log(`[concepts] dev: a change to strut's own pages is proposed into ${STRUT_CONCEPTS.dir} (${DEV_CONCEPTS_ENV}=1)`);
  else if (devSets && bootEnv()[DEV_CONCEPTS_ENV] === "1") console.log(`[concepts] ${DEV_CONCEPTS_ENV}=1 is not honoured: ${devSets.off}`);
  let reposForSources: Repos | undefined;
  /** An installed package's home, set once the package doors are. */
  let homeForSources: ((pkg: string) => Promise<PackageHome | undefined>) | undefined;
  /** Where a workflow's or step's name comes from — a package installed or
   *  opened here (src/packages/origin.ts) — set once the package doors are. */
  let packageOrigins: (() => Promise<Origin>) | undefined;
  const conceptSources: ConceptSources | undefined = graph
    ? createConceptSources({
        graph,
        dataDir,
        dev: devSets && "sets" in devSets ? devSets.sets : [],
        repos: () => reposForSources,
        home: async (pkg) => homeForSources?.(pkg),
        repository: strutRepository(),
        proposals: () => (services as Record<string, unknown>)["proposals"] as ProposalsCapability | undefined,
        ...(history ? { history } : {}),
      })
    : undefined;
  // Concept branches (src/branches.ts, plans/concept-evals.md item b): a
  // named copy of the Concept tree in a graph namespace of its own, which a
  // launch's `branch` points a run at. One is dropped only with no run on
  // it in flight here. Each is a git branch of the same name in the history
  // (item c): made from main's commit, kept aside when dropped. A merge
  // (item e) applies what one changed onto main, then drops it.
  const branchesCap: BranchesCapability | undefined = graph
    ? createBranches({
        dataDir,
        graph,
        inFlight: (name) => [...controllers.values()].some((c) => c.branch === name),
        ...(history ? { history } : {}),
        ...(conceptSources ? { sources: conceptSources } : {}),
      })
    : undefined;
  // Before anything reads: a read on main leaves the branches out while there are any.
  await branchesCap?.load();
  // Parked runs (src/park.ts, plans/human-steps.md §2): a run that waits
  // leaves memory as `waiting`; a source wakes it, and the wake is the
  // durable resume (§5) marked `woken`. The waiting runs are kept beside the
  // run store's kind, so a source's registration at the next boot finds
  // what settled while no process listened.
  const waitingRuns = store instanceof MemoryRunStore ? new MemoryWaitingIndex() : new FileWaitingIndex(dataDir);
  const parking = createParking({
    index: waitingRuns,
    delayMs: opts.wakeDelayMs ?? 1000,
    isLive: (workflow, runId) => controllers.has(`${workflow}/${runId}`),
    holdReason: () => drain.refusal() ?? null,
    // Under the run's lock, so a cancel of the waiting run never interleaves
    // with its wake (`cancelWaitingRun`).
    wake: (workflow, runId) =>
      withLock(`park:${workflow}/${runId}`, async () => {
        if (controllers.has(`${workflow}/${runId}`)) return { waiting: false as const };
        if (!(await stillWaiting(workflow, runId))) return { waiting: false as const };
        const draining = drain.refusal();
        if (draining) return { refused: draining };
        const prepared = await prepareDurableResume(workflow, runId, {});
        if (!prepared.ok) return { refused: prepared.error };
        // Two resumes never launch onto one log: checked with no await
        // before the launch registers the controller.
        if (controllers.has(`${workflow}/${runId}`)) return { waiting: false as const };
        launchDurableResume(prepared, { woken: true });
        return { woken: true as const };
      }),
  });
  /** Does a run still wait: its summary says so, or its log was cut off
   *  right after `run.waiting`, before the summary (then boot's auto-resume
   *  may have resumed it already, which the caller's liveness check sees). */
  const stillWaiting = async (workflow: string, runId: string): Promise<boolean> => {
    const summary = await store.getRunSummary(workflow, runId);
    if (summary) return summary.status === "waiting";
    if (await logTooBig(workflow, runId)) return true; // the resume refuses, and says why
    const events = await store.getRunEvents(workflow, runId);
    return events[events.length - 1]?.type === "run.waiting";
  };
  /** The live runs a peer launched (`origin: "peer"`), known from the
   *  launch — before `run.start` reaches the log — so a peer's cancel of the
   *  run it has just launched is never refused. A dead run is judged by its
   *  log. */
  const peerLaunched = new WeakSet<RunController>();
  /** The `on:` mark of each run a package's `on:` started, and of the job
   *  runs those start (src/packages/on.ts): what holds their writes to the
   *  chain. A nested run takes its parent's (`onWriteMarkOf`). */
  const onWriteMarks = new WeakMap<RunController, OnWriteMark>();
  const onWriteMarkOf = (c: RunController | undefined): OnWriteMark | undefined => {
    for (let at = c; at; at = at.parent) {
      const mark = onWriteMarks.get(at);
      if (mark) return mark;
    }
    return undefined;
  };
  /** A job turn's end, told to the packages' `on: { event: job.ended }`
   *  entries (src/packages/on.ts, plans/synthesis.md §3) by `wakeOnEnd`:
   *  set once the entries are read, below — before boot's scan finalizes
   *  the runs a dead process left. `end` reads the end once, shared with
   *  the wake. Never throws. */
  let onJobEnded: ((end: () => Promise<WakeEnd>, by: EventBy & { job: string }) => void) | undefined;
  /** A worker's payout paid and booked, told to the packages' `on: { event:
   *  payout.paid }` entries by the withdrawals' `paid` hook: set once the
   *  entries are read, below. Never throws. */
  let onPayoutPaid: ((p: PaidPayout) => void) | undefined;
  /** The runs that never spend credit this strut BOUGHT (plans/paid-runs.md
   *  §10, decision 16 — no ask is for this strut's own agents): a stranger's
   *  public run, a run a peer launched with no person's credential, and a
   *  run either started (a job, `startedBy`). Their child runs are covered
   *  by the run tree (`runLineage`). */
  const noRemoteSpend = new WeakSet<RunController>();
  const treeSpendsNot = (c: RunController | undefined): boolean => {
    for (; c; c = c.parent) if (noRemoteSpend.has(c)) return true;
    return false;
  };
  /** The deployment's drain (src/drain.ts, `PUT /drain`). Lifting it — by
   *  hand or at its deadline — launches the wake turns it held back. */
  const drain = createDrain({
    onLift: () => {
      void wakes.reconcile();
      parking.flush();
    },
  });
  /** The builder chats with a turn running in this process (set by the chat
   *  block; none with the chat off) — what `GET /drain` waits on beside runs. */
  let liveChats = (): string[] => [];
  /** A launch route's answer while draining: 503, and when to ask again. */
  const drainingResponse = (c: Context): Response | undefined => {
    const refused = drain.refusal();
    return refused ? c.json({ error: refused }, 503, { "retry-after": "60" }) : undefined;
  };
  /** Who a live run was launched for — its app and actor, as its `run.start`
   *  will record them — known from the launch, so a run a caller has just
   *  been handed the id of is theirs before its first event lands (`ownRun`).
   *  A dead run is judged by its log. */
  const launchedAs = new WeakMap<RunController, { app?: AppRef; actor?: string; visitor?: string }>();
  /** Register a run as in-flight, creating its controller (attached to the
   *  launching run's controller when `parentRunId` resolves — controls apply
   *  to whole subtrees). Every launch path must register: HTTP
   *  (launchDetached), programmatic (strut.run), in-process nested runs
   *  (authoring's meta/run-workflow), and chat-detached runs. The returned
   *  untrack fn belongs in the launcher's finally. `job` is the launch's
   *  job and title, shown on the run's row until its summary is written. */
  const trackRun = (workflow: string, runId: string, parentRunId?: string, job?: { id: string; title?: string }, branch?: string, trial?: RunTrial) => {
    const key = `${workflow}/${runId}`;
    const parent = parentRunId ? controllersByRunId.get(parentRunId) : undefined;
    // A run on a Concept branch starts every run on it (src/branches.ts):
    // its child inherits it and names no other.
    if (parent?.branch && branch && branch !== parent.branch) {
      throw new Error(`branch_fixed: run ${parent.runId} is on Concept branch "${parent.branch}", and so is every run it starts — it cannot start one on "${branch}"`);
    }
    // While draining (src/drain.ts) nothing new starts: every launch path
    // registers here, so this is where a new ROOT run is refused. A run a
    // run in flight launches is part of that run's work and still starts.
    const draining = parent ? undefined : drain.refusal();
    if (draining) throw new DrainingError(draining);
    const controller = new RunController(runId, workflow, parent);
    if (job) controller.job = job;
    if (parent?.branch ?? branch) controller.branch = (parent?.branch ?? branch)!;
    // A trial's runs are trials (src/trials.ts): what one starts holds what it would start, too.
    // `after` is a turn's own (the turn it answers): a run it starts answers none.
    if (parent?.trial) {
      const { after: _after, ...inherited } = parent.trial;
      controller.trial = inherited;
    } else if (trial) controller.trial = trial;
    controllers.set(key, controller);
    controllersByRunId.set(runId, controller);
    const untrack = () => {
      controllers.delete(key);
      if (controllersByRunId.get(runId) === controller) controllersByRunId.delete(runId);
      controller.detach();
      // A wake held while the run was live goes now (src/park.ts).
      parking.released(workflow, runId);
    };
    return { controller, untrack };
  };
  /** Listing/stream status for a summary-less run: the controller's live
   *  state, or "stale" (orphaned by a crash/restart — resumable). */
  const liveStatus = (workflow: string, runId: string): string => {
    const controller = controllers.get(`${workflow}/${runId}`);
    return controller ? controller.state : "stale";
  };
  /** A live run's job as a listing row carries it: `job`, like the summary
   *  it has yet to write, and `jobTitle`, the launch's name for the job —
   *  the record only has it once the run reaches `run.start`. */
  const liveJob = (controller: RunController | undefined) =>
    controller?.job
      ? { job: controller.job.id, ...(controller.job.title ? { jobTitle: controller.job.title } : {}) }
      : {};
  /** A live public run's visit (plans/paid-runs.md §10), as its summary
   *  will carry it: a visitor's own runs list before they end. */
  const liveVisitor = (controller: RunController | undefined) => {
    const as = controller ? launchedAs.get(controller) : undefined;
    return { ...(as?.visitor ? { visitor: as.visitor } : {}), ...(as?.actor ? { actor: as.actor } : {}) };
  };
  /** Append a control marker (run.paused / run.resumed) to a run's log so
   *  the parked gap is visible in the record (§4 observability). A
   *  `run.resumed` written here is an UNPAUSE of a live run, marked `live`:
   *  the crash-loop guard counts only the durable resumes the runner writes. */
  const appendControlEvent = async (
    workflow: string,
    runId: string,
    type: "run.paused" | "run.resumed" | "run.cancelling",
  ) => {
    await store.append(workflow, runId, {
      ts: new Date().toISOString(),
      runId,
      path: workflow,
      type,
      ...(type === "run.resumed" ? { live: true as const } : {}),
    });
  };
  // Deployment-scoped secret store backing the `secrets` capability + the
  // `/secrets` admin endpoints. Mirrors the run/chat store defaults: encrypted
  // file store for the standard server, in-memory when runs are in-memory.
  const secretStore: SecretStore =
    opts.secretStore ??
    (fileBacked ? new FileSecretStore(dataDir) : new MemorySecretStore());
  // Did the consumer inject their own `secrets` capability? If so we leave it
  // alone and the `/secrets` endpoints (which manage *our* store) report 501.
  const secretsInjected =
    opts.services != null &&
    typeof (opts.services as Record<string, unknown>)["secrets"] === "object";
  // Per-actor secrets, in their own encrypted file — never in `/secrets`.
  // Defaults follow the DEPLOYMENT secret store's kind, not the workspace's:
  // a graph-workspace host that keeps `secrets.json` on disk (mcp's lab)
  // gets `actor-secrets.json` beside it, so a pushed credential survives a
  // restart. Memory only when the deployment's secrets are in memory too.
  // A value pushed with an expiry and a refresh token is renewed through
  // the connect seam (`CONNECT_URL`, `CONNECT_TOKEN`) when a read finds it
  // near its end; without them it is handed over as it is.
  const refresh = connectRefresher();
  const narrowSecrets =
    opts.actorSecretStore ??
    (secretStore instanceof FileSecretStore
      ? new FileSecretStore(dataDir, ACTOR_SECRETS_FILE)
      : new MemorySecretStore());
  const actorSecrets: ActorSecretStore = actorSecretStore(narrowSecrets, refresh ? { refresh } : {});
  // A value for one package's steps alone, in the same file (src/package-secrets.ts).
  const packageSecrets = packageSecretStore(narrowSecrets);
  // Peers (plans/federation.md §3): the struts this one may call, in a
  // fourth encrypted file beside the deployment's secrets — the actor-secret
  // default. Tokens never leave this process: steps and the builder get a
  // capability that names a peer and makes the request.
  const peerRecords = peerStore(
    opts.peerStore ??
      (secretStore instanceof FileSecretStore ? new FileSecretStore(dataDir, PEERS_FILE) : new MemorySecretStore()),
  );
  for (const peer of [...parsePeersEnv(bootEnv()["STRUT_PEERS"]), ...(opts.peers ?? [])]) {
    await peerRecords.set(peer);
  }
  const selfSeed = opts.self ? checkSelf(opts.self) : parseSelfEnv(bootEnv()["STRUT_SELF"]);
  if (selfSeed) await peerRecords.setSelf(selfSeed);
  // The box's view, for what strut reaches for nobody; `peersFor` a person's
  // (their own token for a peer, else the box's — plans/peer-person-links.md).
  const peersCap = peersCapability(peerRecords, undefined, {
    async mintAppToken(input) {
      const actor = typeof input?.actor === "string" ? input.actor.trim() : "";
      if (!actor || actor.length > 120 || /[\r\n]/.test(actor)) {
        throw new Error("actor is required: a short string, the person the token stands for");
      }
      const days = input.days ?? PERSON_TOKEN_DAYS;
      if (typeof days !== "number" || !Number.isFinite(days) || !(days > 0) || days > 365) {
        throw new Error("days must be a positive number, at most 365");
      }
      const rawApps = (input as { apps?: unknown }).apps;
      if (rawApps !== true) {
        if (!Array.isArray(rawApps) || !rawApps.length) {
          throw new Error("apps: name at least one non-admin app, or true for all of them");
        }
        if (rawApps.length > PERSON_TOKEN_APPS_MAX) {
          throw new Error(`apps: at most ${PERSON_TOKEN_APPS_MAX} apps`);
        }
        for (const name of rawApps) {
          if (typeof name !== "string") throw new Error("apps: each is an app's name, a string");
          validateAppName(name);
          if ((await apps.manifestOf(name).catch(() => null))?.manifest.admin === true) {
            throw new Error(`apps: ${name} is an admin's app, which no person token opens`);
          }
        }
      }
      const forApps: true | string[] = rawApps === true ? true : [...new Set(rawApps as string[])];
      const minted = personToken(actor, days * 86_400_000, { apps: forApps });
      if (!minted) throw new Error("nothing to sign a person token with: set STRUT_API_KEY or STRUT_SECRET_KEY");
      return { token: minted.token, actor, exp: minted.exp, apps: forApps };
    },
    publicUrl: () => (opts.publicUrl ? opts.publicUrl.replace(/\/+$/, "") : undefined) ?? lastBase,
  });
  const peersFor = (actor: string | undefined) => (actor ? peersCap.forPrincipal!(actor) : peersCap);
  // Automation callbacks (plans/automations.md): each URL is a host's
  // credential, kept in a fifth encrypted file beside the deployment's
  // secrets — never in `secrets.json`, which every step reads through
  // `ctx.services.secrets` and `GET /secrets` lists.
  const automationCallbacks: SecretStore =
    secretStore instanceof FileSecretStore ? new FileSecretStore(dataDir, AUTOMATION_CALLBACKS_FILE) : new MemorySecretStore();
  // Workflow keys (src/workflow-keys.ts): each key's workflow and a hash of
  // its secret, in an encrypted file of their own beside the deployment's
  // secrets. A request that carries one, as the gate read it.
  const keys = workflowKeys(secretStore instanceof FileSecretStore ? new FileSecretStore(dataDir, WORKFLOW_KEYS_FILE) : new MemorySecretStore());
  const keyedCalls = new WeakMap<Request, WorkflowKey>();
  // Agent sessions follow the chat store's kind: both are conversations a
  // host expects to find again after a restart.
  const sessionStore: SessionStore =
    opts.sessionStore ??
    ((opts.chatStore ? opts.chatStore instanceof FileChatStore : fileBacked)
      ? new FileSessionStore(dataDir)
      : new MemorySessionStore());
  // What commits turns (an agent's, a conversation's fork): each turn made
  // under a job notes its thread on the job's record, which is how the job
  // index lists a job's threads without reading every session.
  const committingSessions = recordingJobSessions(sessionStore, dataDir);
  const sessions = sessionsCapability(committingSessions);
  // A consumer's own `sessions` capability is theirs: the `/sessions`
  // endpoints (which manage OUR store) then report 501, like `/secrets`.
  const sessionsInjected =
    opts.services != null &&
    typeof (opts.services as Record<string, unknown>)["sessions"] === "object";
  // Auto-provide the standard capabilities (http + secrets) every adapter step
  // builds on, with the consumer's bag spread on top so they can override or
  // extend any capability. The default `secrets` capability reads the secret
  // store (UI-managed) with `process.env` as fallback. This is what lets an
  // LLM-authored adapter rely on `ctx.services.http` / `ctx.services.secrets`
  // existing out of the box.
  // Speech-to-text: sessions + hotword lists live under dataDir; models under
  // STRUT_MODEL_DIR. Nothing loads until a stream or transcribe call.
  const stt: SttService | null = opts.stt === false ? null : (opts.stt ?? createStt({ dataDir }));
  // The recognizer thread strut started, stopped by `close()`; a host's own service is the host's.
  const ownStt = opts.stt === undefined ? stt : null;
  // Text-to-speech: models under STRUT_MODEL_DIR; nothing loads until a speech.
  const tts: TtsService | null = opts.tts === false ? null : (opts.tts ?? createTts());
  const ownTts = opts.tts === undefined ? tts : null;
  // What the job index may not read past a run's status (plans/job-index.md
  // §2): a sealed workflow's runs — `job/get` is the meta surface from
  // inside a run (src/sealed.ts).
  const isSealedWorkflow = async (name: string): Promise<boolean> => {
    try {
      return (await workspace.getWorkflow(name)).sealed === true;
    } catch {
      return false;
    }
  };
  // The job INDEX (plans/job-index.md): what `GET /jobs[/:id]`, the job/*
  // steps and the assistant MCP door's get_run { files } read through.
  const jobIndex = createJobIndex({
    dataDir,
    store,
    sessions: sessionStore,
    sessionHolder: sessions.holder,
    isLive: (workflow, runId) => controllers.has(`${workflow}/${runId}`),
    sealed: isSealedWorkflow,
    // Called only once the server is up: `appVersionOf` is defined below.
    appVersion: async (name, version) => appVersionOf(name, version),
    ...(conceptSources ? { conceptSources } : {}),
  });
  // Proposals (plans/proposals.md): the bag's capability — its `decide` is
  // attached with the decide route below, where its deps are. On a graph
  // workspace each change is projected (`StrutProposal`, graph/projector.ts),
  // detached: the record is written first and stays what every list reads.
  const proposalGraph = workspace.graph;
  const projectProposal = proposalGraph
    ? (p: { id: string }) =>
        void projectProposalOnce(proposalGraph, ownProposals, p.id).catch((err) => console.error(`[projector] proposal ${p.id} was not projected:`, err))
    : undefined;
  // Each change is also an event on the proposal feed (plans/live-feeds.md,
  // "Proposal feed"): `proposal/changes` and `GET /proposals/changes` read it.
  const proposalChanges = createProposalFeed();
  /** Wakes the run a decided proposal's step waits in (the `proposal`
   *  park source, registered at the end). */
  let proposalDecided: ((p: Proposal) => void) | undefined;
  const proposalChanged = (p: Proposal) => {
    proposalChanges.push(p);
    projectProposal?.(p);
    proposalDecided?.(p);
  };
  const ownProposals: ProposalsCapability = proposalsCapability(dataDir, {
    changed: proposalChanged,
    // What the host's deltas gate: a step that reaches past this strut
    // checks it whatever the route (proposals.ts `requireApproval`).
    hostApprove: [opts.job, opts.orchestrator, opts.builder].flatMap((d) => (d ? (d.approve ?? []) : [])),
    notify: (job, update) => ((services as Record<string, unknown>)["jobs"] as JobsCapability | undefined)?.notify?.(job, update),
    // Where a proposal shows (proposals.ts `visibleTo`); called at
    // proposal time, long after this function has returned.
    conversationOf: (runId) => conversationOf(runId),
    // Whether a turn's person is an admin here: a proposal only an admin
    // accepts is refused to one who is not (proposals.ts `proposeCall`).
    personIsAdmin: (runId) => personIsAdmin(runId),
  });
  // People (plans/people-and-hosts.md §1, src/people.ts): a name per
  // person, written by a host's ticket and a visitor's own sign-in, read by
  // `GET /people` and the `people/names` step. Opened on the first name;
  // memory where the run store is. A change to a host's places nudges the
  // host (plans/jamie-in-tribes.md §5.4): `{ event: "places" }` to the hook
  // it named, naming nothing; the host reads its places and joins or
  // leaves to match. Posted as a callback is: retried briefly, then dropped.
  const people = createPeople(store instanceof MemoryRunStore ? PEOPLE_IN_MEMORY : peoplePath(dataDir), {
    onPlaces: (host) =>
      void (async () => {
        const self = await people.hostOf(host);
        if (self) await postCallback(self.hook, { event: "places" }, { tag: `[places] ${host} nudge` });
      })().catch((err) => console.error(`[places] ${host} was not nudged:`, err)),
  });
  // The nodes a version's `PUBLISHED` links start from (src/graph/workspace-store.ts).
  if (baseWorkspace instanceof GraphWorkspaceStore) {
    baseWorkspace.setPublishers({ people, jobs: () => (services as Record<string, unknown>)["jobs"] as JobsCapability | undefined });
  }
  // INBOX (src/inbox.ts): durable per-actor message store with persistent
  // sequence cursor and GET /rooms push. Opened lazily on first write; memory
  // where the run store is.
  const inbox = createInbox(store instanceof MemoryRunStore ? INBOX_IN_MEMORY : inboxPath(dataDir), {
    origin: () => bootEnv()["STRUT_PUBLIC_URL"],
    onDeliver: (msg) => {
      roomsFor(dataDir).deliver(msg.actor, { event: "inbox.message", message: envelopeOf(msg) });
    },
  });
  // PAIRED DEVICES (src/devices.ts): a robot pairs with one app by a code it
  // shows, which an admin types into the app; the pairing is a linked
  // account (`device:<id>`) in the same people.db.
  const pairedDevices = createDevices(people);
  // Each app's own SQLite (plans/apps.md §4.4, src/apps/data.ts):
  // `<dataDir>/apps/<name>/data.db`, what the `sqlite/*` steps run on and an
  // app's migrations are applied to. Memory where the run store is.
  const appDb = createAppDatabases(store instanceof MemoryRunStore ? { memory: true } : { dataDir });
  // An app followed from a linked server may keep its data there
  // (src/apps/shared-data.ts): its tables and its jobs' files, by the
  // `sqlite/*` and `job/*` steps that ask this first.
  const sharedData =
    (opts.sharedData ?? sharedDataMode(bootEnv()["STRUT_SHARED_DATA"])) === "home"
      ? createSharedData({
          manifestOf: (name) => apps.manifestOf(name),
          followedFrom: async (pkg) => (await subscriptions.team(pkg))?.peer,
          peers: peersFor,
        })
      : undefined;
  // SENDING AS SUPPORT (plans/people-and-hosts.md §4, src/payments/sphinx-dm.ts):
  // the treasury daemon on its MESSAGE token. Never on the shared bag: on
  // the admin door's (a first-party page shown to an admin), on a run such
  // an app launched (`launchDetached`), and in the payout line's hook alone.
  const sphinxDaemon = async (): Promise<SphinxDaemon | null> => {
    if (payments.injected) return null;
    const w = await payments.settings.wallet().catch(() => null);
    return w?.provider === "sphinx" && w.messageToken ? { url: w.url, token: w.messageToken } : null;
  };
  const sphinx = sphinxCapability({ daemon: sphinxDaemon, ...(opts.sphinx?.fetch ? { fetch: opts.sphinx.fetch } : {}) });
  /** The box's Workers app (src/apps/workers-app.ts): strut/workers, or the
   *  installed package's app that took its place; null when there is none.
   *  Support keeps its tables in its SQLite. */
  const workersApp = async (): Promise<string | null> =>
    workersAppOf(
      (await workspace.listApps().catch(() => [])).filter((a) => a.admin).map((a) => a.name),
      (name) => apps.manifestOf(name),
    );
  /** The Workers app's database, while it holds Support's tables as
   *  strut's `support/*` steps write them (`db/001-support.sql`) — a package
   *  whose own steps are Support keeps its own, and hears a payout through
   *  `on: payout.paid` (src/packages/on.ts) — and the daemon has its message
   *  token. */
  const strutSupportDb = async (): Promise<DatabaseSync | null> => {
    const at = await workersApp();
    if (!at || !appDb.has(at) || !(await sphinxDaemon())) return null;
    const db = await appDb.open(at);
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversations'").get() ? db : null;
  };
  /** A settled payout's line from Support, the engine's own (§4): to a
   *  worker who is Support's contact, while the Workers app has its tables
   *  and the daemon its message token. */
  const supportPayoutLine = async (p: { key: string; worker: string; msat: number }): Promise<void> => {
    try {
      const db = await strutSupportDb();
      if (db) await payoutLine(db, sphinx, p);
    } catch (err) {
      console.warn(`[support] the payout's line could not be sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  /** Does a run for this app carry `sphinx` (§4)? The box's Workers app's
   *  (an installed package's, src/apps/workers-app.ts), so its
   *  `support-outbox`. No other run's. */
  const sendsAsSupport = async (app: AppRef | undefined): Promise<boolean> => {
    if (!app || !mayBeWorkersApp(app.name, await apps.manifestOf(app.name, app.version).catch(() => null))) return false;
    return app.name === (await workersApp());
  };
  // GIT CREDENTIALS BY HOST (src/git-hosts.ts): which secret serves a
  // repository's host — strut's own entry and each installed package's
  // `provides.git`, made again after every package write (`syncGitHosts`,
  // below). What `secrets.git(url)`, strut's git steps and every `git+`
  // read go through.
  let boxGitSecret: GitSecretOf = gitSecretOf(STRUT_GIT_HOSTS);
  const gitSecret: GitSecretOf = Object.assign((url: string) => boxGitSecret(url), { hostOf: (secret: string) => boxGitSecret.hostOf?.(secret) });
  // The box's map itself, with each host's forge steps (plans/package-seams.md
  // §4): what `git/repositories` and `git/pull-request` pick by host.
  let boxHosts: readonly GitHost[] = STRUT_GIT_HOSTS;
  // The package that answers the `human` step here (src/human-provider.ts),
  // read with the git hosts after every package write.
  let humanProvider: HumanProvider | undefined;
  // The graph domains packages keep to themselves (`private.domains`;
  // src/graph/scope.ts `PrivateDomains`), read the same way: every graph
  // door asks this map at each call.
  let privateDomains: ReadonlyMap<string, string> = new Map();
  // The worker steps packages name (`provides.worker`): what a signed-in
  // visitor's page calls with its package's own reach (src/apps/tools.ts).
  let packageWorkerSteps: ReadonlySet<string> = new Set();
  const privates: PrivateDomains = { all: () => privateDomains };
  // A person's own machine: with no token, git keeps its own credentials.
  const gitLocal = opts.git?.local ?? bootEnv()["STRUT_GIT_LOCAL"] === "1";
  // One person's own machine: the coding agents installed here are offered.
  const localAgents = opts.localAgents ?? bootEnv()["STRUT_LOCAL_AGENTS"] === "1";
  // One person's strut: nobody else to share a conversation with.
  const solo = opts.solo ?? bootEnv()["STRUT_SOLO"] === "1";
  // Scale runs start from a person's own machine (the desktop's default).
  const scaleRuns = opts.scale ?? bootEnv()["STRUT_SCALE"] === "1";
  // Jamie's Connect (linking Peel): off when the host links it in its own
  // settings (`jamieConnect: false`), or where Peel cannot reach this strut
  // to link (`STRUT_JAMIE_CONNECT=0`: the desktop's default, on loopback).
  const jamieConnect = opts.jamieConnect !== false && bootEnv()["STRUT_JAMIE_CONNECT"] !== "0";
  /** Who ran one of a job's runs, and where its end went: its `run.start`
   *  — the conversation its end woke (`startedBy.session`, else the
   *  launch's `conversation`), its actor and principal, its `params.model`.
   *  Strut's own read, so a package never names a person (pr-checks,
   *  follow-ups). */
  const turnPerson = async (rec: JobRecord, runId: string): Promise<Reporter | undefined> => {
    const line = rec.runs?.find((r) => r.runId === runId);
    if (!line) return undefined;
    const start = await store.getRunStart(line.workflow, runId).catch(() => null);
    if (!start) return undefined;
    const conversation = start.startedBy?.session ?? start.conversation;
    const model = start.params?.["model"];
    const prompt = (start.input as { prompt?: unknown } | undefined)?.prompt;
    return {
      ...(conversation ? { conversation } : {}),
      ...(start.actor ? { actor: start.actor } : {}),
      ...(knowsActor(start) ? {} : { unknownActor: true as const }),
      ...(start.principal ? { principal: start.principal } : {}),
      ...(typeof model === "string" ? { model } : {}),
      ...(typeof prompt === "string" ? { prompt } : {}),
      ...(start.trial ? { trial: true as const } : {}),
    };
  };
  // What goes wrong is kept in the workspace's graph (src/graph/errors.ts):
  // beside the runs the projector writes, a page's crash and use (below) and
  // a pull request's checks. Detached and best effort, as the projector is.
  const errorGraph = baseWorkspace.graph;
  const errorJob = (job: string) => jobNodeRef(errorGraph!, jobIndex, job);
  const errorNotKept = (what: string) => (err: unknown) => console.warn(`[errors] ${what}:`, err instanceof Error ? err.message : err);
  /** A run of the job is in flight: what `job/start` refuses on. */
  const jobBusy = (job: string) => [...controllers.values()].some((c) => c.job?.id === job);
  /** A job turn's `input` with each of the job's `CARRIED_INPUTS` it leaves
   *  out taken from `last`, the job's newest turn (`turnOf`): its kind, the
   *  peer a build runs on, the coding agent its turns run on with that
   *  agent's mode and model, the folder it works in. Every door that sends
   *  a job its next turn carries them (job/continue, strut's own turns, a
   *  card's run/launch), so a job on a coding agent stays on it. */
  const carryJobInputs = async (last: JobRun | undefined, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const missing = CARRIED_INPUTS.filter((k) => input[k] === undefined);
    if (!last || !missing.length) return input;
    const was = (await store.getRunStart(last.workflow, last.runId).catch(() => null))?.input as Record<string, unknown> | undefined;
    return { ...input, ...Object.fromEntries(missing.flatMap((k) => (typeof was?.[k] === "string" ? [[k, was[k]]] : []))) };
  };
  /** One turn of a job that strut sends as a person (pr-checks,
   *  follow-ups): the job's own workflow, naming the conversation with
   *  `wake: true`, so its end wakes it (src/wake.ts). It carries the job's
   *  `CARRIED_INPUTS` from its newest turn, as `job/continue` does, so it
   *  opens with the kind's page, that page's claims judge it, and a job on
   *  a coding agent stays on it. Refused
   *  `job_budget_spent:` once the job has spent its budget, as every door
   *  is, and `job_busy:` while a run of the job is in flight, checked with
   *  nothing awaited between it and the launch, as `job/start`'s is. */
  const launchJobTurn = async (o: { job: string; workflow: string; prompt: string; conversation?: string; actor?: string; unknownActor?: true; principal?: string; model?: string }): Promise<string> => {
    await assertWorkflowEnabled(workspace, o.workflow);
    const flow = await workspace.getWorkflow(o.workflow);
    const record = await readJobRecord(jobRoot(dataDir, o.job));
    const spent = jobBudgetProblem(o.job, record);
    if (spent) throw new Error(spent);
    const input = await carryJobInputs(turnOf(record?.runs), { prompt: o.prompt });
    if (jobBusy(o.job)) throw new Error(`job_busy: job "${o.job}" has a run in flight`);
    return launchDetached(
      flow,
      { input, job: o.job, ...(o.conversation ? { conversation: o.conversation, wake: true } : {}), ...(o.model ? { params: { model: o.model } } : {}) },
      { ...(o.actor ? { actor: o.actor } : {}), ...(o.unknownActor ? { unknownActor: true } : {}), ...(o.principal ? { principal: o.principal } : {}) },
    );
  };
  // A job's pull request fails its checks (src/pr-checks.ts,
  // plans/pr-checks.md): one turn to fix it, as the person whose turn
  // delivered it, naming that turn's conversation so its end wakes it — the
  // PR card's Fix, made by the server. `job/pr-checks` says when.
  const readPrStatus = async (pr: { url: string }, who: Reporter, logs = false) => {
    const def = registry["git/pull-request-status"];
    if (!def) throw new Error("the step git/pull-request-status is not in this strut's registry");
    const input = def.input.parse({ url: pr.url, ...(logs ? { logs: true } : {}) });
    return (await def.run(input, {
      runId: "pr-checks",
      path: "pr-checks/read",
      scope: {},
      input,
      emit: async () => {},
      services: bindPrincipal(services, who.principal),
      registry,
      ...(who.actor ? { actor: who.actor } : {}),
      ...(who.principal ? { principal: who.principal } : {}),
    })) as PrStatus;
  };
  const prChecks = createPrChecks({
    dataDir,
    artifacts: async (job) => (await jobIndex.get(job, { threads: false }))?.artifacts ?? [],
    reporter: turnPerson,
    // As that person, through the forge's step for the pull request's host
    // (`git/pull-request-status`), outside any run: as a follow-up's look.
    read: (pr, who) => readPrStatus(pr, who),
    readLogs: (pr, who) => readPrStatus(pr, who, true),
    busy: jobBusy,
    launch: launchJobTurn,
    ...(errorGraph ? { note: (r: ChecksRead) => noteChecks(errorGraph, r, errorJob) } : {}),
  });
  // A step says "look again later" (src/follow-ups.ts,
  // plans/job-follow-ups.md): strut runs its look as the asking run's
  // person until it settles, then sends the job one turn the same way.
  // An outside coding agent's turn (acp/prompt, src/turn-doors.ts): strut's
  // tools for it, at a URL on the address `listen()` bound — the agent runs
  // on this machine — else the public URL a host gave. An agent in a run's
  // sandbox gets the address a sandbox reaches strut at
  // (`STRUT_SANDBOX_STRUT_URL`, else the host's name in Docker Desktop).
  let listeningAt: string | undefined;
  let listeningPort: number | undefined;
  const publicBase = opts.publicUrl ? opts.publicUrl.replace(/\/+$/, "") : undefined;
  const sandboxStrutUrl = bootEnv()["STRUT_SANDBOX_STRUT_URL"]?.trim().replace(/\/+$/, "") || undefined;
  const turnDoors = createTurnDoors(
    () => listeningAt ?? publicBase,
    () => sandboxStrutUrl ?? (listeningPort !== undefined ? sandboxListenBase(listeningPort) : publicBase),
  );
  const followUps = createFollowUps({
    dataDir,
    person: turnPerson,
    busy: jobBusy,
    launch: launchJobTurn,
    // Outside any run, as a proposal's apply: the bag bound to the person,
    // the registry, the job. A package's step is fenced by the registry.
    look: async (job, f) => {
      const def = registry[f.look.type];
      if (!def) throw new Error(`the step "${f.look.type}" is not in this strut's registry`);
      const input = def.input.parse(f.look.input);
      const ctx: StepContext<unknown> = {
        runId: `follow-up:${job}/${f.id}`,
        path: `follow-ups/${f.id}`,
        scope: {},
        input,
        emit: async () => {},
        // Its node files name the turn that asked; a grant it makes is held
        // to the job's budget, as one in a run of the job is.
        services: bindNodeFiles(bindPrincipal(services, f.by.principal, job), f.by.runId),
        registry,
        job,
        ...(f.by.actor ? { actor: f.by.actor } : {}),
        ...(f.by.principal ? { principal: f.by.principal } : {}),
      };
      // Container mode: in a sandbox of its own, as a run's step (src/shell.ts).
      return inOwnSandbox(ctx, ctx.runId, (c) => def.run(input, c));
    },
  });
  // Container mode (plans/agent-containers.md §1, `STRUT_AGENT_LAUNCHER`):
  // every run starts its programs in a sandbox of its own, through the
  // launcher in this process (`sandboxFor`, the runner's rule). No sandbox
  // is made before the sweep of what a dead process left is done.
  let sandboxFor: SandboxFor | undefined;
  // A custom step's code runs there too (src/step-runner.ts): the registry
  // holds a stand-in for each, built from its definition, read in a sandbox.
  let sandboxedCustomSteps: SandboxedSteps | undefined;
  /** Its own homes, removed at `close` (`ownHomes`). */
  let dropHomes: (() => Promise<number>) | undefined;
  if (programsIn === "docker") {
    const { createLauncher } = await import("./agent-launcher/launcher.js");
    // The custom steps folder a sandbox mounts is the one the registry loads.
    const settings = { ...launcherSettings(dataDir), stepsDir: resolve(await workspace.materializeCustomSteps()), ...(opts.ownHomes ? { homes: dataDir } : {}) };
    await mkdir(settings.stepsDir, { recursive: true }); // Docker mounts only what exists
    const launcher = createLauncher(settings);
    const swept = launcher.sweep().then(
      (runs) => void (runs.length && console.log(`[sandbox] removed the sandboxes of ${runs.length} run(s) a dead process left`)),
      (err: unknown) => console.error("[sandbox] the sweep of what a dead process left failed:", err),
    );
    sandboxFor = sandboxRule(launcher, settings, { ready: swept });
    if (opts.ownHomes) dropHomes = () => launcher.removeHomes();
    sandboxedCustomSteps = sandboxedSteps({ sandboxFor, cacheDir: join(dataDir, "steps", "_definitions") });
  }
  // A run's files (docs/engine.md "Artifacts"): with the archive bucket,
  // each file a step writes goes there too, and leaves this disk an hour
  // later while its run is not running (src/artifacts-archive.ts).
  const runFiles: ArchivedArtifacts | undefined = archive
    ? archivedArtifacts({
        root: join(dataDir, "artifacts"),
        index: join(dataDir, "artifacts-index"),
        archive,
        live: (runId) => controllersByRunId.has(runId),
        ready: () => resumeSettled,
      })
    : undefined;
  const services = {
    ...(standardServices({ secretStore, actorSecretStore: actorSecrets, packageSecretStore: packageSecrets, dataDir, gitSecret, gitLocal }) as unknown as Record<
      string,
      unknown
    >),
    // Per-run artifact files, rooted in the local data dir. A consumer bag
    // can override with its own ArtifactsCapability (spread below wins).
    artifacts: runFiles ?? fileArtifactsCapability(join(dataDir, "artifacts")),
    // A link that opens one run file for a while (src/file-links.ts): what a
    // step hands a person's page to show it by, a worker's own page photo.
    fileLinks: fileLinks(),
    // A person's one write to the deployment's secrets, from an app: fill
    // a blank, never overwrite (`secret/add`, plans/member-rights.md) —
    // or an actor's own blank, what `ssh/keygen` keeps a person's key in.
    // Only when strut owns the store.
    ...(secretsInjected ? {} : { secretBlanks: secretBlanks(secretStore, bootEnv, actorSecrets) }),
    sessions,
    inbox,
    // The job record's writer (standardServices gives a bare one) plus the
    // INDEX that reads it back (plans/job-index.md): the run store for
    // each run's status, the session store for the job's threads, the
    // workspace for what is sealed. What `GET /jobs[/:id]` and the
    // `job/*` steps read through.
    // And `followUp` (plans/job-follow-ups.md), which a package's step
    // holds to its own run (src/packages/fence.ts).
    jobs: {
      ...jobsCapability(dataDir, jobIndex, {
        // A hold's update names the run that took or let go of it: the
        // job's top-level run in flight (its turn), when there is one.
        runOf: (job) => [...controllers.values()].find((c) => c.job?.id === job && !c.parent)?.runId,
      }),
      followUp: (a) => followUps.ask(a),
    } satisfies JobsCapability,
    // What `job/pr-checks` runs: `check` alone, which names no person.
    prChecks: { check: (o?: { url?: string }) => prChecks.check(o) },
    peers: peersCap,
    // Proposals (plans/proposals.md): the record a gated tool call writes
    // and the proposal/* steps read; a job's host hears each as a
    // `job.update` through the jobs capability's notify (read lazily: the
    // bag is being built).
    // The registered MCP servers (src/mcp-registry.ts), which an agent's
    // `agentTools: [mcp/<server>/*]` reaches.
    mcpRegistry,
    // strut's tools for one turn of an outside coding agent (acp/prompt).
    turnDoors: turnDoors.capability,
    proposals: ownProposals,
    // Names, read alone (`people/names`); a visitor's bag carries their own.
    people: peopleReader(people),
    // The apps' own databases (`sqlite/*`): `ctx.app`'s, or the app a call
    // with none names.
    appDb: sharedData ? databasesBeside(appDb, sharedData) : appDb,
    ...(sharedData ? { sharedData } : {}),
    // A person's linked accounts and a challenge that links one
    // (`account/*`, plans/people-and-hosts.md §2.1): strut's own app's page
    // alone. A challenge names strut's address, so the app door hands each
    // request one bound to where it reached strut (`requestServices`); this
    // one has only `STRUT_PUBLIC_URL`.
    accounts: accountsCapability(people, opts.publicUrl ? { base: opts.publicUrl.replace(/\/+$/, ""), host: hostOfRequest({ url: opts.publicUrl }) } : undefined, { jamieConnect }),
    // Posts in linked places (`place/*`, plans/place-posts.md): the places
    // here, and a post handed to its place's host on the hook it named
    // (`PUT /hosts/me`), as the run's person. `place/post` runs only as a
    // step of a workflow.
    places: placesCapability(people),
    // An app's paired devices (`device/*`, src/devices.ts): an admin's own
    // page call alone. A removed device's sockets close in the app's
    // channels, which join the bag further down.
    devices: pairedDevices.capability(() => (services as Record<string, unknown>)["channels"] as Channels | undefined),
    // The graph backend the server wired, for the graph/* steps (graphCtx
    // prefers it over opening one from env). Borrowed: a step's `close()`
    // must not close the connection the workspace and claims read through.
    // On a host that set `graphReaders`, a view that holds each `graph/*`
    // step to its caller's list (src/graph/scope.ts).
    // It carries the box's private domains, which each door holds its own
    // caller to (`graphFor`).
    ...(graph ? { graph: graphView({ ...graph, close: async () => undefined }, opts.graphReaders, undefined, privates) } : {}),
    // The pages strut ships, from their files: what a read of a Concept by
    // name answers where no graph holds the page (graph/graph-get), so an
    // agent whose instructions are one (`Job`, `Orchestrator`) has them on
    // a server with no graph too.
    conceptFiles: conceptFiles(conceptSets),
    ...(graphChanges ? { graphChanges } : {}),
    // The box's git hosts and their forge steps (src/git-hosts.ts), as the
    // last package write left them.
    gitHosts: { hosts: () => boxHosts } satisfies GitHostsCapability,
    // Who answers the `human` step (src/human-provider.ts): the package
    // that says it does, never for a run that spends no credit bought here
    // — a stranger's public run, one a peer launched with no person's
    // credential, the runs either started. Those ask no person.
    humanAsks: {
      provider: () => humanProvider,
      refusal: (control) =>
        runLineage(control).some((c) => noRemoteSpend.has(c))
          ? "a run anyone may start, a run another strut launched without a person's credential, or a run either started cannot ask a person"
          : undefined,
    } satisfies HumanAsks,
    // Work a person starts (src/human-provider.ts): the package that answers
    // `human` starts, for the person who takes it up, a run of a workflow
    // whose first step asks them for it, as the workflow's owner. On this
    // server's own bag, so a journey's copy (which runs the server's
    // registry) starts it on the copy; the fence hands a package its bound
    // `humanStart` and takes this off its bag.
    humanStarts: {
      async start(pkg, caller, q) {
        if (humanProvider?.package !== pkg) throw new Error(`human_start_fenced: ${pkg} does not answer the human step here, so it starts no work for a person`);
        if (!caller.actor) throw new Error("human_start_fenced: work is started for the person who takes it up, and this call has none");
        const flow = await workspace.getWorkflow(q.workflow).catch(() => null);
        if (!flow || flow.sealed) throw new Error(`unknown_workflow: no workflow ${q.workflow} here`);
        const path = firstAsk(flow, q.task);
        if (!path) throw new Error(`not_started_by_a_person: ${q.workflow} does not begin by asking for ${q.task} with every other step after it`);
        const ready = await launchable(q.workflow);
        if ("problem" in ready) throw new Error(`start_refused: ${ready.problem}`);
        // As its owner, who pays for what it does, never the person who started it.
        const owner = await standingPayer(q.workflow);
        const launched = await runsCap.launch({ workflow: q.workflow, ...(q.key ? { key: q.key } : {}) }, owner ? { actor: owner, principal: owner } : {});
        return { workflow: q.workflow, runId: launched.runId, path, ...(launched.existing ? { existing: true as const } : {}) };
      },
    } satisfies HumanStarts,
    ...(localAgents ? { localAgents } : {}),
    ...(solo ? { solo } : {}),
    // Files on a node: strut's own folder here; a package's step gets its
    // package's through its fence, and each run's writes name it (runner.ts).
    nodeFiles: nodeFilesCapability(nodeFiles),
    // The Concept branches a run may be on (the runner checks its launch's).
    ...(branchesCap ? { branches: branchesCap } : {}),
    // Which Concept pages come from git, and their proposals (item e).
    ...(conceptSources ? { conceptSources } : {}),
    // The history `history/read` reads and a run's graph view tells
    // (src/history.ts): its reads and its touches, never `hold` or `close`.
    ...(history
      ? {
          history: {
            dir: history.dir,
            waiting: history.waiting,
            touch: history.touch,
            skipped: history.skipped,
            settle: history.settle,
            sync: history.sync,
            git: history.git,
          } satisfies HistoryCapability,
        }
      : {}),
    proposalChanges,
    ...(stt ? { stt } : {}),
    // The LLM auth seam, for the model-building call sites (llm.ts).
    ...(opts.llmAuth ? { llmAuth: opts.llmAuth } : {}),
    ...(opts.settings ? { settings: opts.settings } : {}),
    ...(sandboxFor ? { sandboxFor } : {}),
    ...((opts.services ?? {}) as Record<string, unknown>),
  } as TServices;
  // A name no step reads (env.ts `hiddenFromSteps`: the wallet's LIGHTNING_*
  // credentials, STRUT_SECRET_KEY) answers nothing through a host's own
  // `secrets` either.
  // Strut's own is built hiding them (capabilities.ts `secretsCapability`).
  if (secretsInjected) {
    const bag = services as Record<string, unknown>;
    bag["secrets"] = hideSecrets(bag["secrets"] as SecretsCapability, gitSecret, gitLocal);
  }
  // Paid runs: the wallet and the rate (plans/paid-runs.md §9,
  // src/payments/wallet.ts). The wallet's credentials live in an encrypted
  // file of their own, payments.json, beside the deployment's secrets — never
  // in secrets.json, which every step reads. `ctx.services.lightning` (the
  // receive side, nothing that pays) is on the bag only while a wallet is
  // set; a host's own wins. A bad LIGHTNING_* or STRUT_RATE_URL fails the
  // boot, like STRUT_PEERS.
  const hostLightning = (opts.services as Record<string, unknown> | undefined)?.["lightning"];
  const payments = await createPayments({
    store: secretStore instanceof FileSecretStore ? new FileSecretStore(dataDir, PAYMENTS_FILE) : new MemorySecretStore(),
    http: (services as unknown as StrutCapabilities).http,
    env: bootEnv(),
    ...(opts.payments?.rate ? { rateSource: opts.payments.rate } : {}),
    ...(opts.payments?.payer ? { payer: opts.payments.payer } : {}),
    ...(hostLightning && typeof hostLightning === "object" ? { injected: hostLightning as LightningCapability } : {}),
    onChange: (lightning) => {
      const bag = services as Record<string, unknown>;
      if (lightning) bag["lightning"] = lightning;
      else delete bag["lightning"];
    },
  });
  // The paid-runs ledger (plans/paid-runs.md §5): opened on first use, so a
  // strut that sells and gives nothing never makes `payments/ledger.db`;
  // memory where the run store is, since its charges are those runs'.
  let ledgerOpen: Promise<LedgerStore> | undefined;
  const ledger = (): Promise<LedgerStore> => {
    ledgerOpen ??= store instanceof MemoryRunStore ? Promise.resolve(new MemoryLedgerStore()) : openLedger({ dataDir });
    ledgerOpen.catch(() => {
      ledgerOpen = undefined;
    });
    return ledgerOpen;
  };
  // Earnings (plans/paid-runs.md §8) and a worker's balance
  // (plans/human-steps.md §8.1): a READ opens the ledger only where one
  // already is, so looking at an empty Earnings tab, or a worker with
  // nothing earned asking `<package>/me`, never makes the file.
  const ledgerIfAny = async (): Promise<LedgerStore | null> =>
    ledgerOpen || store instanceof MemoryRunStore || existsSync(ledgerPath(dataDir)) ? ledger() : null;
  /** A CUSTOMER (plans/task-owners.md): a member whose account an admin
   *  opened, under their own id. */
  const isCustomer = async (actor: string): Promise<boolean> => !!(await (await ledgerIfAny())?.account(actor));
  /** A workflow launched for a person's work with nobody at the keyboard
   *  (`humanStarts`): there, on, and with someone to bill — or why not. */
  const launchable = async (workflow: string): Promise<{ flow: Flow } | { problem: string }> => {
    const flow = await workspace.getWorkflow(workflow).catch(() => null);
    if (!flow) return { problem: `no workflow ${workflow} here` };
    const disabled = await workflowDisabled(workspace, workflow);
    if (disabled) return { problem: disabled };
    if (principalRequired() && !(await standingPayer(workflow))) {
      return { problem: `workflow "${workflow}" has no owner and its active version no publisher, so its runs would have nobody to bill; claim the workflow first` };
    }
    return { flow };
  };
  /** A public run really ended: charged, then let go (src/public-runs.ts). */
  const endPublicRun = async (workflow: string, runId: string): Promise<void> => {
    await publicRuns.ended(workflow, runId);
  };
  /** A worker step's own bag on an app door: the caller's own door to the
   *  ledger (`payouts`, src/payments/payouts.ts) — their balance, and a
   *  withdrawal to the Sphinx address their session carries — bound to them
   *  by the door, never named by the page; and that address itself, when the
   *  session carries one. What a package's worker steps read
   *  (`ctx.services.payouts`). */
  const workerServicesOf = (actor: string | undefined, address: string | undefined) =>
    actor ? { workerServices: { payouts: payouts.of(actor, address), ...(address ? { [WORKER_ADDRESS]: address } : {}) } } : {};
  /** The Sphinx address a visitor's session carries: kept by `POST
   *  /visitors/session` in the session's signed claims when it is the
   *  signing key's own. With none, a withdrawal answers `no_address`. */
  const sessionAddress = (session: { sphinxAddress?: string } | undefined): string | undefined => session?.sphinxAddress;
  // Public runs (plans/paid-runs.md §3, §6, §7; src/public-runs.ts): the
  // caps a launch is admitted against, what a run in flight counts for, and
  // its charge when it ends. What is not yet charged is on file beside the
  // ledger, so a restart charges it; memory where the run store is.
  const publicRunsMax = opts.publicRuns?.maxInFlight ?? publicRunsMaxFromEnv(bootEnv()["STRUT_PUBLIC_RUNS_MAX"]);
  if (!Number.isInteger(publicRunsMax) || publicRunsMax < 1) throw new Error(`publicRuns.maxInFlight must be a whole number of runs, 1 or more — got ${publicRunsMax}`);
  const publicRuns = createPublicRuns({
    ledger,
    store,
    ...(store instanceof MemoryRunStore ? {} : { file: publicRunsPath(dataDir) }),
    maxInFlight: publicRunsMax,
    // A priced run whose entry was lost is charged at its item's price now.
    price: async (subject) => {
      const item = (await publicSurface.get()).runnable.find((r) => runnableSubject(r) === subject);
      return item ? priceOf(item) : undefined;
    },
  });
  await publicRuns.load();
  // Credit (plans/paid-runs.md §4, src/public-credit.ts): a priced item's
  // L402 token — its check, its first use against the wallet, the 402 that
  // sells it, its balance, `claim`. `L402_ROOT` lives in payments.json.
  const credit = createCredit({
    ledger,
    settings: payments.settings,
    rate: payments.rate,
    lightning: () => payments.lightning(),
  });
  // LOAD TESTS (plans/scale-tests.md item 4, src/tests.ts): a test's people
  // are never paid — each door below asks before the payer — and what they
  // did is cleared when the test is deleted (`DELETE /tests/:id`).
  const tests = createTests(store instanceof MemoryRunStore ? undefined : testsPath(dataDir), opts.payments?.now ? { now: opts.payments.now } : {});
  const testPerson = (actor: string) => tests.isTestPerson(actor);
  /** THE TEST PASS (item 5): does this request carry a live test's token
   *  from the test's own address? Then the per-address budgets skip it.
   *  Read live on every request: at `until` or DELETE they hold again. */
  const testPass = (c: Context) => tests.passes(c.req.header(TEST_HEADER), visitorAddress(c));
  /** Is this request nobody using an app (src/apps/monitor.ts `use`)? A load
   *  test's, by its token or its person, or strut's own browser looking at
   *  the app (app/look, a journey), which asks in process. */
  const nobodysUse = (c: Context, actor: string | undefined) => inProcessOf(c) !== undefined || testPass(c) || tests.isTestPerson(actor);
  // What a test person's calls create in the graph is noted as it is written
  // (src/graph/written.ts), so DELETE /tests/:id erases it on Neo4j too.
  const stopWatching = graph
    ? [graph.nodes.created.on((w) => tests.wrote(w.by, w)), graph.edges.created.on((w) => tests.wrote(w.by, w))]
    : [];
  // Withdraw (§8, src/payments/withdrawals.ts): pays through the payer —
  // `payments.payer()`, never on the services bag — and keeps a payment the
  // wallet answered `pending` on file beside the ledger until it settles
  // (one `withdrawal` entry) or fails.
  // Ruling 7 (plans/human-steps.md §8.2): a send that is not a worker's is
  // refused when it would leave the wallet short of what workers are owed —
  // read where a ledger is, by the payouts' clock.
  const withdrawals = createWithdrawals({
    payer: () => payments.payer(),
    ledger,
    ...(store instanceof MemoryRunStore ? {} : { file: join(dataDir, WITHDRAWALS_FILE) }),
    usdPerBtc: async () => (await payments.rate.read()).usdPerBtc,
    owedToWorkers: async () => (await (await ledgerIfAny())?.owedToWorkers({ now: (opts.payments?.now ?? Date.now)() }))?.owedMsat ?? 0,
    balance: () => walletBalanceMsat(payments.lightning(), 5_000),
    sweep: () => payouts.sweep(),
    // A line from Support to the worker (plans/people-and-hosts.md §4), on
    // its own: the payout is booked whatever becomes of it. And the
    // packages' `on: { event: payout.paid }` entries (src/packages/on.ts).
    paid: (p) => {
      void supportPayoutLine(p);
      onPayoutPaid?.(p);
    },
    testPerson,
  });
  // A worker's withdrawal (plans/human-steps.md §8.2, src/payments/payouts.ts):
  // the payer's THIRD door — a keysend to the Sphinx address the worker's
  // sign-in gave, with nobody's yes per payment, inside the payout settings
  // (off until an admin turns them on), the wallet's balance and the ledger's
  // reserve. Held for the staff's `/tasks/payouts` routes and `POST
  // /visitors/withdraw`; a bag carries only one person's own door to it
  // (`payouts.of`, `workerServicesOf`).
  const payouts = createPayouts({
    ledger,
    ledgerIfAny,
    withdrawals,
    payer: () => payments.payer(),
    lightning: () => payments.lightning(),
    rate: () => payments.rate.read(),
    ...(opts.payments?.now ? { now: opts.payments.now } : {}),
    testPerson,
    addressLinked: async (actor, pubkey) => (await people.linkOf({ kind: "sphinx", key: pubkey }))?.actor === actor,
  });
  // Add sats (§8, §9; src/payments/deposits.ts): an invoice INTO the wallet,
  // made by its receive side, for an admin to pay from their own, so this
  // strut has sats to buy credit with before it sold anything. Kept on file
  // beside the ledger until it settles (one row in `deposits`) or expires.
  const deposits = createDeposits({
    lightning: () => payments.lightning(),
    ledger,
    ...(store instanceof MemoryRunStore ? {} : { file: join(dataDir, DEPOSITS_FILE) }),
  });
  // A strut that BUYS (plans/paid-runs.md §10, src/remote.ts): the credit
  // this strut holds at other struts' public doors, in an encrypted file of
  // its own (`entitlements.json`) no step reads; `ctx.services.remote`
  // presents it for the remote/* steps, and pays — through the withdrawals
  // service, as a purchase — only for an ACCEPTED remote/buy-credit
  // proposal (the record on disk is the proof, as for package/install).
  // A stranger's URL goes through the guarded http.
  const remoteLocal = opts.remote?.local ?? bootEnv()["STRUT_REMOTE_LOCAL"] === "1";
  const remote = createRemote({
    store: secretStore instanceof FileSecretStore ? new FileSecretStore(dataDir, ENTITLEMENTS_FILE) : new MemorySecretStore(),
    http: opts.remote?.http ?? strangerHttp({ timeoutMs: REMOTE_CALL_TIMEOUT_MS, allowLocal: remoteLocal }),
    allowLocal: remoteLocal,
    withdraw: (o) => withdrawals.withdraw(o),
    canPay: () => payments.canPay(),
    proposal: (id) => readProposal(proposalsRoot(dataDir), id),
    rate: () => payments.rate.read(),
    // A person's name here, sent with their sign-in at a seller (for showing).
    nameOf: async (person) => (await people.names([person]))[person]?.name,
    testPerson,
    spendRefusal: (control) =>
      runLineage(control).some((c) => noRemoteSpend.has(c))
        ? "spend_refused: a stranger's public run, a run another strut launched without a person's credential, or a run either started never spends the credit this strut server bought (plans/paid-runs.md decision 16)"
        : undefined,
    // Where a purchase's payment stands at the payer: `gone` when nothing
    // with its hash is out or in the books (it failed, or never left).
    sendState: async (hash) => {
      try {
        const a = await withdrawals.read(hash);
        return a.state === "settled" ? "settled" : a.state === "failed" ? "gone" : "pending";
      } catch (err) {
        if (err instanceof WithdrawError && err.code === "not_pending") return "gone";
        return "pending";
      }
    },
  });
  if (!(services as Record<string, unknown>)["remote"]) (services as Record<string, unknown>)["remote"] = Object.freeze(remote.capability);
  // The browser the browser/* steps drive (src/browser/service.ts), unless
  // the host brought its own — whose teardown is then the host's too.
  // Building it touches nothing: the first step that opens a page connects.
  // Each run's contexts close when the run ends; a bad BROWSER_* value is a
  // warning here and an error in those steps, never a failed boot.
  // The events sink (src/events-sink.ts; STRUT_EVENTS_SINK): every run's
  // events, the envelope only, batched to one URL the deployment names —
  // hung on the bag as `onRunEvent`, the twin of `onRunEnd` the runner
  // calls at every emit, after a host's own. A bad URL fails the boot, like
  // STRUT_PEERS; nothing in a run waits on a delivery.
  let ownSink: EventsSink | undefined;
  if (opts.eventsSink) {
    const url = parseSinkUrl(opts.eventsSink.url);
    const sink = createEventsSink({ url });
    const bag = services as Record<string, unknown>;
    const prior = (bag["onRunEvent"] as ((workflow: string, event: RunEvent) => unknown) | undefined)?.bind(bag);
    bag["onRunEvent"] = async (workflow: string, event: RunEvent) => {
      try {
        await prior?.(workflow, event);
      } finally {
        sink.push(workflow, event);
      }
    };
    ownSink = sink;
    console.log(`[events-sink] posting every run's events to ${callbackOrigin(url)}`);
  }

  // Parked runs (src/park.ts): `ctx.park` asks the bag whether a source
  // here wakes the target; each run's end tells the bookkeeping whether it
  // parked (kept, and its sources asked at once) or really ended.
  {
    const bag = services as Record<string, unknown>;
    if (!bag["parking"]) bag["parking"] = Object.freeze({ accepts: (on: string) => parking.accepts(on), wake: (workflow: string, runId: string) => parking.wake(workflow, runId) } satisfies ParkingCapability);
    const prior = (bag["onRunEnd"] as ((id: string, info?: RunEndInfo) => unknown) | undefined)?.bind(bag);
    bag["onRunEnd"] = async (runId: string, info?: RunEndInfo) => {
      try {
        await prior?.(runId, info);
      } finally {
        if (info?.workflow) {
          // A run cancelled with its open branches parked (the cancel came
          // after their last checkpoint) tells their sources, as a cancel of
          // a waiting run does.
          await (info.parked
            ? parking.parked(info.workflow, runId, info.waitingOn ?? [])
            : info.status === "cancelled" && info.waitingOn?.length
              ? parking.cancelled(info.workflow, runId, info.waitingOn)
              : parking.ended(info.workflow, runId)
          ).catch((err) => console.error(`[parking] ${info.workflow}/${runId}:`, err));
        }
      }
    };
  }

  // A job's checklist settles when the run that sent it ends (not a park):
  // no card shows a step still under way after its turn answered.
  {
    const bag = services as Record<string, unknown>;
    const prior = (bag["onRunEnd"] as ((id: string, info?: RunEndInfo) => unknown) | undefined)?.bind(bag);
    bag["onRunEnd"] = async (runId: string, info?: RunEndInfo) => {
      try {
        await prior?.(runId, info);
      } finally {
        if (info?.status && !info.parked) settleJobChecklist(runId, info.status);
      }
    };
  }

  let ownBrowser: { close(): Promise<void> } | undefined;
  if (!(services as Record<string, unknown>)["browser"]) {
    try {
      // BROWSER_MCP_URL: a Browser MCP server (browser/mcp.ts); else strut's Playwright service. And for
      // a run's page, the Browser MCP server registered as `browser` (PUT /mcp-servers/browser) in its
      // place: asked at the run's first page, so registering one needs no restart.
      const bag = services as Record<string, unknown>;
      const browser = new RunBrowser(
        browserFromEnv(),
        registeredBrowserIn(mcpRegistry, () => bag["secrets"] as SecretsCapability | undefined),
      );
      const prior = (bag["onRunEnd"] as ((id: string, info?: RunEndInfo) => unknown) | undefined)?.bind(bag);
      bag["browser"] = browser;
      bag["onRunEnd"] = async (runId: string, info?: RunEndInfo) => {
        try {
          await prior?.(runId, info);
        } finally {
          await browser.dispose(runId);
        }
      };
      ownBrowser = browser;
    } catch (err) {
      console.warn("[browser] no browser service:", err instanceof Error ? err.message : err);
    }
  }
  const artifacts = (services as Record<string, unknown>)["artifacts"] as
    | ArtifactsCapability
    | undefined;
  // The secrets boundary (store → env) that the chat's model resolution and
  // the /llm/models availability check read provider keys through.
  const secretsCap = (services as Record<string, unknown>)["secrets"] as
    | SecretsCapability
    | undefined;

  // ── Actors and the principal rule (plans/mothership-cost-control.md §2) ──
  //
  // The host says who a request is from; strut never reads a header it did
  // not ask for. A run's spend lands on the actor who launched it, else on
  // the workflow's owner (an automation has no actor, so the owner pays).
  // A request strut made to itself (auth.ts `inProcessRequest`, app/look's
  // page) names its actor and is `full`, before any host hook is asked.
  const hostActor = opts.resolveActor ?? actorFromHeader;
  /** A host key's request, as the gate read it: the host, the account its
   *  `x-strut-account` named, and who that account is (`people.actorOf`). */
  interface HostCall {
    host: string;
    account?: Account;
    person?: AccountActor;
    /** A paired device's (src/devices.ts): the one app it may call. */
    app?: string;
  }
  const hostCalls = new WeakMap<Request, HostCall>();
  // A HOST key's request (auth.ts `hostOf`, plans/jamie-in-tribes.md §5.1)
  // acts as the person its `x-strut-account` names — resolved once, in the
  // gate (`hostCalls`) — and only when that account is linked: an unlinked
  // key's own actor runs nothing here (plans/people-and-hosts.md §2).
  const resolveActor = (c: Context) => {
    const own = inProcessOf(c);
    if (own) return own.actor;
    // A workflow key's request is nobody's (src/workflow-keys.ts).
    if (keyedCalls.has(c.req.raw)) return undefined;
    const call = hostCalls.get(c.req.raw);
    if (call) return call.person?.linked ? call.person.actor : undefined;
    return hostActor(c);
  };
  // And what it may do: a `peer` (another strut) reads, launches, and
  // controls the runs a peer launched (plans/federation.md §3); a
  // `peer:person` (a person's credential through one) the same, and more
  // (auth.ts `Scope`).
  const hostScope = opts.resolveScope ?? scopeFromKey;
  // A member's session is strut's own credential, whatever a host's hook
  // maps (plans/member-rights.md): one that carries nothing else is
  // `member`, before the hook is asked.
  const memberOnly = (c: Context) => !carriesApiKey(c) && !carriesPeerKey(c) && !personOf(c) && !hostOf(c) && memberOf(c) !== undefined;
  // And a VISITOR's (plans/app-repos.md §5.1): strut's own credential too,
  // whatever a host maps — a visitor is never a member, nor the key's equal.
  const visitorOnly = (c: Context) => !carriesApiKey(c) && !carriesPeerKey(c) && !personOf(c) && !hostOf(c) && !memberOf(c) && visitorOf(c) !== undefined;
  // And a HOST key (plans/jamie-in-tribes.md §5.1): strut's own, `host`,
  // whatever a host's hook maps — and never the deployment key's equal.
  const resolveScope = (c: Context) => {
    const own = inProcessOf(c);
    if (own) return own.scope ?? ("full" as const);
    // And a WORKFLOW key (src/workflow-keys.ts), as the gate read it.
    if (keyedCalls.has(c.req.raw)) return "workflow" as const;
    // A paired device's token is a host's call too (host `device`).
    return hostOf(c) || pairedOf(c)
      ? ("host" as const)
      : memberOnly(c)
        ? ("member" as const)
        : visitorOnly(c)
          ? ("visitor" as const)
          : hostScope(c);
  };
  const scopeOf = async (c: Context): Promise<Scope> => (await resolveScope(c)) ?? "full";
  const isPeer = async (c: Context) => isPeerScope(await scopeOf(c));
  const principalFor = async (workflow: string, actor?: string): Promise<string | undefined> => {
    if (actor) return actor;
    return (await workspace.getWorkflowMetadata(workflow).catch(() => null))?.owner;
  };
  /** Who a run with no actor is billed to: the workflow's owner, else the
   *  actor who published its active version (a standing type's runs). */
  const standingPayer = async (workflow: string): Promise<string | undefined> => {
    const meta = await workspace.getWorkflowMetadata(workflow).catch(() => null);
    return meta?.owner ?? meta?.versions[meta.active]?.actor;
  };
  /** A workflow with no owner is adopted by the first actor who publishes it. */
  const adoptWorkflow = async (name: string, actor: string | undefined) => {
    if (!actor) return;
    const meta = await workspace.getWorkflowMetadata(name).catch(() => null);
    if (meta && !meta.owner) await workspace.setWorkflowOwner(name, actor);
  };
  /** `{ actor, principal }` for a launch with no workflow to own it (a single
   *  step): the actor pays for their own call. */
  const actorStamp = async (c: Context) => {
    const actor = await resolveActor(c);
    return actor ? { actor, principal: actor } : {};
  };
  const serveUi = opts.serveUi ?? true;
  const enableChat = opts.enableChat ?? true;
  const enableMcp = opts.enableMcp ?? enableChat;
  // Boot-time auto-resume (RUN_CONTROL_SPEC §5.3), the setting: on by default
  // whenever the store in question outlives the process — the run store for
  // runs, the chat store for the builder's chats — off with
  // `STRUT_AUTO_RESUME=0` or `autoResume: false`. The scans are scheduled at
  // the end of construction; the chat flag also decides whether a read that
  // finds a chat cut off by a restart wakes it or only marks it.
  const autoResumeOpts: AutoResumeOptions = typeof opts.autoResume === "object" ? opts.autoResume : {};
  const resumeMaxLogBytes =
    opts.resumeMaxLogBytes ?? positiveBytes(bootEnv()["STRUT_RESUME_MAX_LOG_BYTES"], DEFAULT_RESUME_MAX_LOG_BYTES);
  const autoResumeOn = (persistent: boolean) =>
    opts.autoResume === undefined ? persistent && bootEnv()["STRUT_AUTO_RESUME"] !== "0" : opts.autoResume !== false;
  /** Set inside the chat block; a no-op without chat. */
  let autoResumeStaleChats: (o?: AutoResumeOptions) => Promise<ChatResumeOutcome[]> = async () => [];
  const chatStore: ChatStore =
    opts.chatStore ?? (fileBacked ? new FileChatStore(dataDir) : new MemoryChatStore());
  const autoResumeRuns = autoResumeOn(!(store instanceof MemoryRunStore));
  /** When this process started — what the NEXT boot's scan reads back as
   *  the previous start (`boot.json`, §5.3). */
  const bootedAt = Date.now();
  /** The process before this one stopped cleanly (`stopped.json`, taken
   *  now): the boot scan marks what it resumes `planned`. */
  const afterCleanStop = takeCleanStop(dataDir);
  const autoResumeChats = enableChat && autoResumeOn(!(chatStore instanceof MemoryChatStore));
  const chatMaxSteps =
    opts.chatMaxSteps ?? Number(bootEnv()["STRUT_CHAT_MAX_STEPS"] ?? 100);
  const chatModel =
    opts.chatModel ?? bootEnv()["STRUT_CHAT_MODEL"] ?? "claude-sonnet-5-5";
  const chatRunWaitMs =
    opts.chatRunWaitMs ?? Number(bootEnv()["STRUT_CHAT_RUN_WAIT_MS"] ?? 60_000);
  const chatMaxAutoTurns =
    opts.chatMaxAutoTurns ?? Number(bootEnv()["STRUT_CHAT_MAX_AUTO_TURNS"] ?? 10);
  const webDist =
    opts.webDist ??
    bootEnv()["STRUT_WEB_DIST"] ??
    resolve(dirname(fileURLToPath(import.meta.url)), "../web/dist");
  const registryWasInjected = opts.registry !== undefined && !opts.ownSteps;

  // Mutable closure state — `app` handlers read through these.
  let registry: StepRegistry = opts.registry ?? {};
  // Apps (plans/apps.md §1.3, §8): the one implementation the `/apps`
  // routes and the `app/*` steps share, over the workspace's pointers and
  // the version directories under dataDir. A host's own `apps` on the bag
  // wins, as every other capability's does. The monitor counts every call a
  // page makes (`step_run`), for `GET /apps/:name/usage`, the UI's warning
  // dot and `app/get`'s `usage` — kept in each app's `.usage/` under dataDir,
  // so a restart loses only the last few seconds.
  // A worker's step (`task/*`, plans/human-steps.md §5.2) is counted per
  // viewer by the volume rules: a worker app's calls grow with its workers.
  const callCounts = createAppMonitor({ root: appsRoot(dataDir), perViewer: (type) => registry[type]?.worker === true, personTag: appUserTag });
  // A call that worked is also a use of the app's version, which may say an
  // error of its is over (src/graph/errors.ts): told once an hour a version,
  // since a page may poll every 2 s. Never a call that is nobody's use.
  const appMonitor: AppMonitor = {
    ...callCounts,
    record(call) {
      callCounts.record(call);
      if (call.use === false || (call.viewer && testPerson(call.viewer))) return;
      const [key, now] = [`${call.app}@${call.version}`, Date.now()];
      if (!errorGraph || call.status !== "ok" || `step:${call.type}` === CRASH_KEY || now - (appUsedAt.get(key) ?? 0) < 60 * 60_000) return;
      appUsedAt.set(key, now);
      void noteUse(errorGraph, { name: call.app, version: call.version }, Math.floor(now / 1000), errorJob).catch(errorNotKept(`app ${key}: its use was not kept`));
    },
  };
  /** A single-step run was kept: its checks are due, and a page's crash
   *  report is an error of its app. */
  const stepKept = (key: string, runId: string): void => {
    verifier?.schedule(key, runId);
    if (!errorGraph || key !== CRASH_KEY) return;
    // The next use of any version is told at once: people may go back to the one before.
    appUsedAt.clear();
    void noteCrash(errorGraph, store, runId, errorJob, testPerson).catch(errorNotKept(`crash ${runId} was not kept as an error`));
  };
  // A person's grants of sealed workflows to an app — the assistant for an
  // app's own chat (src/apps/grants.ts): read by the publish and by the run
  // doors below (`openFlow`), on every backend under dataDir.
  const appGrants = fileAppGrants(dataDir);
  // The apps that got a new name here (src/apps/moves.ts).
  const appMoved = appMoves(store instanceof MemoryRunStore ? undefined : dataDir);
  /** An app's journeys being recorded as its claims (plans/journey-claims.md),
   *  detached: at boot and after each publish. `close` waits for them, so no
   *  claim is still being written once it returns. */
  const journeysRecording = new Set<Promise<unknown>>();
  const recordingJourneys = (p: Promise<unknown> | undefined): void => {
    if (!p) return;
    const tracked: Promise<unknown> = p.finally(() => journeysRecording.delete(tracked));
    journeysRecording.add(tracked);
  };
  /** The live pages an imported app left behind, built again in the
   *  background, one pass after another (`apps.rebuildStale`): all of them at
   *  boot, then the ones importing an app just published. `close()` ends it. */
  let pagesRebuilt: Promise<void> = Promise.resolve();
  let pagesRebuildStop = false;
  const rebuildStalePages = (importing?: string): void => {
    pagesRebuilt = pagesRebuilt
      .then(() => apps.rebuildStale({ ...(importing ? { importing } : {}), stopped: () => pagesRebuildStop }))
      .then(
        (r) => {
          if (r.rebuilt.length) console.log(`[apps] built again, an app they import moved: ${r.rebuilt.join(", ")}`);
          for (const f of r.failed) console.warn(`[apps] an app it imports moved, and it keeps its old build: ${f}`);
        },
        (err) => console.warn(`[apps] could not rebuild stale pages:`, err instanceof Error ? err.message : err),
      );
  };
  const apps: AppsCapability =
    ((services as Record<string, unknown>)["apps"] as AppsCapability | undefined) ??
    createApps({
      workspace,
      getRegistry: () => registry,
      ...(opts.kit ? { kit: opts.kit } : {}),
      // An app's client-side errors are kept runs (plans/apps.md §8): read
      // off the run store, newest first, when `app/get` asks.
      errors: (name, max) => appErrors(store, name, max),
      monitor: appMonitor,
      // A person's grants of sealed workflows (src/apps/grants.ts).
      grants: appGrants,
      // The viewers' state (src/apps/state.ts), dropped with the app.
      dataDir,
      moves: appMoved,
      // Its migrations, applied at publish and tried at build (src/apps/data.ts).
      appDb,
      // A package's Workers app takes strut/workers' tables first (below).
      beforeMigrate: (name, manifest, o) => takeWorkersPlace(name, manifest, o),
      // Its journeys are its claims (plans/journey-claims.md): recorded from
      // the version now live. Not awaited; a failure is a warning.
      afterPublish: (name) => {
        const journeys = (services as Record<string, unknown>)["journeys"] as JourneysCapability | undefined;
        recordingJourneys(
          journeys?.record?.([name]).then(
            (out) => out.forEach((o) => o.error && console.warn(`[claims] ${name}'s journeys: ${o.error}`)),
            (err) => console.warn(`[claims] ${name}'s journeys were not recorded as its claims:`, err),
          ),
        );
        rebuildStalePages(name);
      },
      manifests: appVersions,
      // Whether an app's package is opened here as a repository: what
      // `origin` says of it (the repos are built further down).
      repoOf: (pkg) => repos.get(pkg),
      // Whether a subscription keeps its package up to date, and from where:
      // one read serves a listing's apps, which ask at once.
      followedOf: (pkg) => (followedRead ??= followedPackages().finally(() => (followedRead = undefined))).then((m) => m.get(pkg)),
      // Each new version's one-line summary, by a small model (src/apps/summary.ts).
      summarize: llmSummarizer({ ...(secretsCap ? { secrets: secretsCap } : {}), ...(opts.llmAuth ? { llmAuth: opts.llmAuth } : {}) }),
      // An app's declared graph types are registered here, on Neo4j.
      ...(graph ? { graph } : {}),
      // The kinds of work it declares (`tasks:`): checked at build, and
      // handed at publish to the package it names (`worker:`), by that
      // package's `declare` step, run as strut's own call as its `settled`
      // is (src/human-provider.ts).
      taskTypes: {
        check: async (manifest) => packageTaskProblems(manifest, humanProvider),
        declare: (app, manifest) =>
          declareToPackage(
            async (type, pkg, input) => {
              const r = await runSingleStep(type, registry, services, { config: { ...input }, literalConfig: true, package: pkg });
              if (r.status !== "success") throw new Error(r.error?.message ?? `${type}: ${r.status}`);
              return r.output;
            },
            humanProvider,
            app,
            manifest,
          ),
      },
    });
  (services as Record<string, unknown>)["apps"] = apps;
  // A LINKED BOX's work pages (plans/peer-work-pages.md): a public view entry
  // naming a peer is served as a copy of the version that peer has live,
  // published here; its worker steps are this box's, and the other calls its
  // page makes go to that peer, with the BOX's token for it (never a
  // person's own): their box sees this box's account.
  const peerPages = createPeerPages({
    file: join(dataDir, "peer-pages.json"),
    fetch: (peer, path, init) => peersCap.fetch(peer, path, init),
    apps,
    worker: () => humanProvider?.package,
  });
  // What the package that answers `human` reads of one peer's pages here
  // (each one's last failed copy, so the customer whose page it is is told),
  // and its door to put a page of theirs in the public view when their app
  // declares its work. On the server's bag; the fence hands that package
  // `peerPages`, bound to it, and takes this off every package's bag
  // (src/packages/fence.ts).
  const humanOnly = (pkg: string, what: string) => {
    if (humanProvider?.package !== pkg) throw new Error(`peer_pages_fenced: ${pkg} does not answer the human step here, so it ${what}`);
  };
  (services as Record<string, unknown>)["peerPagesDoor"] = {
    async list(pkg, peer) {
      humanOnly(pkg, "reads no linked box's pages");
      return peerPages.list(peer);
    },
    async show(pkg, peer, app) {
      humanOnly(pkg, "puts no linked box's page in the public view");
      if (!(await peersCap.list()).some((p) => p.id === peer)) throw new Error(`peer_unknown: this box has no link to "${peer}", so it serves no page of theirs`);
      const name = `${peer}/${app}`;
      const view = await publicSurface.get();
      const listed = view.apps.find((a) => a.name === name);
      if (listed?.peer === peer) return { name, added: false };
      // A name that is an app of ours is ours: a page of theirs never takes
      // it, as a copy never replaces it.
      const here = await apps.manifestOf(name).catch(() => null);
      if (listed || (here && !(await peerPages.of(name, here.version)))) throw new Error(`peer_page_taken: "${name}" is an app of this box, so ${peer}'s ${app} is not served under that name`);
      const out = await savePublicView({ ...view, apps: [...view.apps, { name, peer }] }, {});
      if (out.status !== 200) throw new Error(out.body.error ?? `the public view was not saved (${out.status})`);
      return { name, added: true };
    },
  } satisfies PeerPagesDoor;
  // Journeys (plans/app-journeys.md, src/journeys/): `app/journey` plays an
  // app's journeys on a throwaway copy of this server, in its browser. On a
  // graph they are the app's claims (plans/journey-claims.md): the claims
  // layer is built below and handed over through `journeyClaims`.
  let journeyClaims: JourneyClaimsDeps | null = null;
  (services as Record<string, unknown>)["journeys"] ??= createJourneys({
    claims: () => journeyClaims,
    source: {
      workspace,
      apps,
      registry: () => registry,
      request: (path, init = {}) => sendInProcess(new Request(`http://localhost${path}`, init)),
      ...(opts.kit ? { kit: opts.kit } : {}),
      webDist,
      // The packages a journey's copy installs (src/journeys/copy.ts): each
      // release from this server's package cache, as it was installed here.
      packages: async () => sourcePackages((await listInstalledPackages({ workspace, cache: packageStore, ...(graph ? { graph } : {}) })).filter(holdsItsOwn), (digest) => packageStore.dirOf(digest)),
      // A package's `provides.journey.read`, as strut's own call, as its `declare` is.
      runPackageStep: async (type, pkg, config) => {
        const r = await runSingleStep(type, registry, services, { config, literalConfig: true, package: pkg });
        if (r.status !== "success") throw new Error(r.error?.message ?? `${type}: ${r.status}`);
        return r.output;
      },
    },
    browser: () => playwrightOf((services as Record<string, unknown>)["browser"]),
    dataDir,
    modelAccess: { ...(secretsCap ? { secrets: secretsCap } : {}), ...(opts.llmAuth ? { llmAuth: opts.llmAuth } : {}) },
  });
  // Scale runs (plans/scale-tests.md item 6, src/scale/): `app/scale` loads
  // a box reached through a peer link, its phones in this server's browser,
  // and `app/scale-wall` reads a run's wall. Only where scale runs are on.
  if (scaleRuns) {
    (services as Record<string, unknown>)["scale"] ??= createScale({
      browser: () => playwrightOf((services as Record<string, unknown>)["browser"]),
      dataDir,
    });
  }
  /** A package's Workers app, published by its install
   *  (src/apps/workers-app.ts): with no database of its own yet, it takes
   *  strut/workers' database and viewers' state before its migrations run,
   *  and strut/workers goes. On a box with none of strut/workers', it takes
   *  them from the box's Workers app of now — another package's — when it
   *  comes before that one by name, so it is the Workers app from this
   *  publish on (`takesOverFrom`). That app stays installed, with no
   *  database: an uninstall is a person's act. */
  const takeWorkersPlace = async (name: string, manifest: AppManifest, o: AppPublishOptions): Promise<void> => {
    if (!takesWorkersPlace(name, manifest, o.upstream)) return;
    const moveFrom = async (from: string) => [...((await appDb.move(from, name)) ? ["its database"] : []), ...((await moveAppState(dataDir, from, name)) ? ["its viewers' state"] : [])];
    let moved = await moveFrom(WORKERS_APP);
    if (moved.length) console.log(`[workers] ${name} takes the place of ${WORKERS_APP}: ${moved.join(" and ")} moved`);
    const before = moved.length ? null : takesOverFrom(name, await workersApp());
    if (before && (moved = await moveFrom(before)).length) console.log(`[workers] ${name} takes the place of ${before} as this server's Workers app: ${moved.join(" and ")} moved; uninstall ${before}'s package once nothing else needs it`);
    if (await workspace.getApp(WORKERS_APP).catch(() => null)) {
      await apps.delete(WORKERS_APP);
      console.log(`[workers] ${WORKERS_APP} deleted: ${name} is this server's Workers app`);
    }
  };
  let stepSources: StepSources = {};
  // `type@vN` pins load through the workspace's version archive (src/step-ref.ts).
  const loadStepVersion = (name: string, version: string) => workspace.materializeStepVersion(name, version);
  // The host's section of the builder's prompt; by default, on a graph, the
  // `Workflow Builder` page read through the registry in force at the time.
  const chatSystem: StrutOptions["chatSystem"] =
    opts.chatSystem ?? (graph ? () => builderSystem({ graph, registry, services }) : undefined);

  // What the AI may publish, when the host says (src/reach.ts).
  const reach = opts.builder ? opts.builder.reach : undefined;
  // The pay door (src/payments/package-pay.ts): what people earn, booked by
  // a package that holds `requires.pay`, on THIS server's ledger. And the
  // invite door (src/payments/package-invites.ts): a package's own invites,
  // over the invites the staff's routes keep (made with the task routes
  // below), their links on where the last request reached this server. Both
  // on this server's own bag, never the registry's: a journey's copy runs
  // the server's registry, and books and invites on the copy. The fence
  // binds each to a package that holds its grant, and takes both off every
  // package step's bag (`holdStep` off every other custom step's).
  Object.assign(services as Record<string, unknown>, {
    payDoor: payDoor({ ledger, ledgerIfAny, ...(opts.payments?.now ? { now: opts.payments.now } : {}) }),
    invitesDoor: invitesDoor({
      invites: () => inviteService,
      base: () => lastBase ?? (opts.publicUrl ? opts.publicUrl.replace(/\/+$/, "") : undefined),
      customer: isCustomer,
      // Strut's own invites count as the package's that answers `human` here.
      humanProvider: () => humanProvider?.package,
    }),
  } satisfies Pick<StrutCapabilities, "payDoor" | "invitesDoor">);
  /** The workspace's registry: core, lib and its custom steps, a step a
   *  package installed behind that package's fence (src/packages/fence.ts). */
  /** The graph types each installed release declares (a release from before
   *  they were recorded: read off its directory in the package cache). */
  const graphTypesOf = graphTypesResolver(packageCache(dataDir));
  const workspaceRegistry = async () =>
    buildRegistry(await workspace.materializeCustomSteps(), {
      loadVersion: loadStepVersion,
      fences: await workspaceFences(workspace, graphTypesOf),
      ...(sandboxedCustomSteps ? { sandboxed: sandboxedCustomSteps } : {}),
    });
  /** The steps the registry in force was built from (`stepsStamp`). */
  let builtFrom: string | undefined;
  /** The registry with every write so far in it. Building one reads and
   *  hashes every step's file, so the one in force stays while no step has
   *  changed: a boot, an install and each builder tool ask many times. One
   *  at a time: a build must not read a step's file another is writing. */
  let rebuilding: Promise<void> = Promise.resolve();
  function rebuildRegistry(): Promise<void> {
    if (registryWasInjected) return Promise.resolve(); // consumer owns the registry
    const next = rebuilding.then(buildIfChanged);
    rebuilding = next.catch(() => {});
    return next;
  }
  async function buildIfChanged(): Promise<void> {
    // Read before the build: a step published during it is a new stamp next time.
    const stamp = await workspace.stepsStamp?.();
    if (stamp !== undefined && stamp === builtFrom) return;
    const bundle = await workspaceRegistry();
    builtFrom = bundle.unanswered ? undefined : stamp;
    // `ownSteps`: the workspace's steps over the ones it was handed.
    registry = opts.ownSteps && opts.registry ? { ...opts.registry, ...bundle.registry } : bundle.registry;
    stepSources = bundle.sources;
  }

  timing.part("open");
  if (!registryWasInjected) {
    await rebuildRegistry();
  } else {
    // A strut handed its registry still knows which of its steps are strut's own.
    stepSources = await strutSources(registry);
  }
  timing.part("steps");
  // A graph workspace's node for each built-in step type, before the seeded
  // workflows below, so their steps link to their types (`STEP_TYPE`).
  if (baseWorkspace instanceof GraphWorkspaceStore) {
    await baseWorkspace
      .seedBuiltinSteps(registry, stepSources)
      .catch((err) => console.warn(`[steps] could not seed built-in step types:`, err instanceof Error ? err.message : err));
  }
  // Once per workspace, before boot seeders publish anything new: mark every
  // workflow and version created before builder-model tracking as `"unknown"`.
  if (baseWorkspace.backfillWorkflowBuilderModels) {
    await baseWorkspace
      .backfillWorkflowBuilderModels()
      .then((r) => {
        if (r.status === "done" && (r.workflows || r.versions)) {
          console.log(`[workspace] workflow builder models backfilled as unknown: ${r.workflows} workflow(s), ${r.versions} version(s)`);
        }
      })
      .catch((err) => console.warn(`[workspace] could not backfill workflow builder models:`, err instanceof Error ? err.message : err));
  }

  timing.part("built-in step nodes");
  // The workflows strut ships: `job` (plans/jobs.md §5; src/job-seed.ts),
  // `orchestrator` (src/orchestrator-seed.ts) and `builder`
  // (src/builder-seed.ts; plans/builder-job.md).
  // Content-hash seeded, so a boot is a no-op unless the template or the
  // host's delta changed; before the claims reconcile below, which records
  // a seeded workflow's `claims:` block. A workspace that will not take it
  // is a warning, never a failed boot.
  //
  // `job` takes the installed packages' grants too (plans/followed-repos.md
  // §3; src/job-seed.ts `packageJobGrants`), so it is seeded again after
  // every package write — inside `oneAtATime` (below), which every install,
  // update, uninstall, subscription sync and repo Open, Pull or Commit goes
  // through, so two re-seeds never race on the publish. A re-seed that
  // finds the packages granting what they granted last publishes nothing:
  // a workspace edit of `job` lasts until what packages grant changes, or
  // the next boot.
  const packageStore = packageCache(dataDir);
  let jobGrants: string | undefined;
  const seedJob = async (): Promise<void> => {
    if (opts.job === false) return;
    try {
      // Strut's steps a package names, held to what a package may grant
      // against the registry in force (src/job-seed.ts).
      const grants = await packageJobGrants({ workspace, cache: packageStore, ...(graph ? { graph } : {}) }, (t) => strutGrantProblem(t, registry, stepSources));
      const key = JSON.stringify(grants);
      if (key === jobGrants) return;
      const { version, changed } = await seedJobWorkflow(workspace, { ...withJobGrants(opts.job, grants), ...memory });
      jobGrants = key;
      const n = grants.tools.length;
      if (changed) console.log(`[job] seeded workflow: job @ ${version}${n ? ` (${n} tool${n === 1 ? "" : "s"} from packages)` : ""}`);
    } catch (err) {
      console.warn(`[job] could not seed the job workflow:`, err instanceof Error ? err.message : err);
    }
  };
  await seedJob();
  // The box's git hosts: strut's own, and what each installed package
  // that still holds its own provides (as `job`'s grants are read).
  const syncGitHosts = async (): Promise<void> => {
    try {
      const packages = (await listInstalledPackages({ workspace, cache: packageStore, ...(graph ? { graph } : {}) })).filter(holdsItsOwn);
      boxHosts = boxGitHosts(packages);
      boxGitSecret = gitSecretOf(boxHosts);
      humanProvider = boxHumanProvider(packages);
      packageWorkerSteps = new Set(packages.flatMap((p) => p.provides?.worker ?? []));
      privateDomains = new Map([...packages].sort((a, b) => b.package.localeCompare(a.package)).flatMap((p) => (p.privateDomains ?? []).map((d) => [d, p.package] as const)));
    } catch (err) {
      console.warn(`[git] could not read the installed packages' git hosts:`, err instanceof Error ? err.message : err);
    }
  };
  await syncGitHosts();
  if (opts.orchestrator !== false) {
    try {
      const { version, changed } = await seedOrchestratorWorkflow(workspace, { ...opts.orchestrator, ...memory });
      if (changed) console.log(`[orchestrator] seeded workflow: orchestrator @ ${version}`);
    } catch (err) {
      console.warn(`[orchestrator] could not seed the orchestrator workflow:`, err instanceof Error ? err.message : err);
    }
  }
  if (opts.builder !== false) {
    try {
      const { version, changed } = await seedBuilderWorkflow(workspace, opts.builder);
      if (changed) console.log(`[builder] seeded workflow: builder @ ${version}`);
    } catch (err) {
      console.warn(`[builder] could not seed the builder workflow:`, err instanceof Error ? err.message : err);
    }
  }

  timing.part("workflows");
  // `strut/views` (src/apps/views-seed.ts): strut's components as an app
  // other apps import. By tree hash; skipped without a built kit.
  if (opts.views !== false) {
    try {
      const r = await seedViewsApp({ workspace, ...(opts.kit ? { kit: opts.kit } : {}) });
      if (r?.changed) console.log(`[views] seeded app: strut/views @ ${r.version}`);
    } catch (err) {
      console.warn(`[views] could not seed strut/views:`, err instanceof Error ? err.message : err);
    }
  }
  // `strut/jamie` (src/apps/jamie-seed.ts): the person's assistant as a
  // first-party app. After strut/views, whose components it imports. The
  // app it was before it was Jamie goes. Neither it nor strut/knowledge on a
  // served box: it has no members to use them (plans/app-repos.md §4.1).
  if (opts.jamie !== false && !serveRef) {
    try {
      const r = await seedJamieApp({ workspace, ...(opts.kit ? { kit: opts.kit } : {}) });
      if (r?.changed) console.log(`[jamie] seeded app: strut/jamie @ ${r.version}`);
    } catch (err) {
      console.warn(`[jamie] could not seed strut/jamie:`, err instanceof Error ? err.message : err);
    }
  }
  // `strut/knowledge` (src/apps/knowledge-seed.ts): the Concept tree as a
  // first-party app. After strut/views, whose components it imports.
  if (opts.knowledge !== false && !serveRef) {
    try {
      const r = await seedKnowledgeApp({ workspace, ...(opts.kit ? { kit: opts.kit } : {}) });
      if (r?.changed) console.log(`[knowledge] seeded app: strut/knowledge @ ${r.version}`);
    } catch (err) {
      console.warn(`[knowledge] could not seed strut/knowledge:`, err instanceof Error ? err.message : err);
    }
  }
  // `strut/earnings` (src/apps/earnings-seed.ts): the Earnings tab as an
  // admin-only first-party app, for a host that frames apps for an admin
  // and never shows strut's own UI. A served box too: its operator sells.
  if (opts.earnings !== false) {
    try {
      const r = await seedEarningsApp({ workspace, ...(opts.kit ? { kit: opts.kit } : {}) });
      if (r?.changed) console.log(`[earnings] seeded app: strut/earnings @ ${r.version}`);
    } catch (err) {
      console.warn(`[earnings] could not seed strut/earnings:`, err instanceof Error ? err.message : err);
    }
    // `strut/selling` (src/apps/selling-seed.ts): what anyone may run here and
    // for how much, its companion — the same switch turns both off.
    try {
      const r = await seedSellingApp({ workspace, ...(opts.kit ? { kit: opts.kit } : {}) });
      if (r?.changed) console.log(`[earnings] seeded app: strut/selling @ ${r.version}`);
    } catch (err) {
      console.warn(`[earnings] could not seed strut/selling:`, err instanceof Error ? err.message : err);
    }
  }
  timing.part("seeded apps");
  // `strut/workers`, strut's own Workers app until 2026-12: strut ships none
  // now (src/apps/workers-app.ts: an installed package's app is the box's).
  // One a box still has goes: its record alone (`workspace.deleteApp`, not
  // `apps.delete`, which drops its viewers' state), so its database and
  // state stay on disk for a package's Workers app to take.
  if (await workspace.getApp(WORKERS_APP).catch(() => null)) {
    await workspace.deleteApp(WORKERS_APP).then(
      () => console.log(`[workers] ${WORKERS_APP} deleted: strut no longer ships it (an installed package's app is the Workers app)`),
      (err) => console.warn(`[workers] could not remove ${WORKERS_APP}:`, err instanceof Error ? err.message : err),
    );
  }
  // `strut/tasks`, strut's own worker page until 2026-12: strut ships none
  // now (a package's worker page is the box's, and old Tasks links open it:
  // src/apps/tasks-link.ts). One a box still has goes.
  if (await workspace.getApp(TASKS_APP).catch(() => null)) {
    await apps.delete(TASKS_APP).then(
      () => console.log(`[apps] ${TASKS_APP} deleted: strut no longer ships it (a package's worker page is the box's)`),
      (err) => console.warn(`[apps] could not remove ${TASKS_APP}:`, err instanceof Error ? err.message : err),
    );
  }
  if (await workspace.getApp(RETIRED_APP).catch(() => null)) {
    await apps.delete(RETIRED_APP).catch((err) => console.warn(`[jamie] could not remove ${RETIRED_APP}:`, err instanceof Error ? err.message : err));
  }
  // Seeded apps that were renamed (src/apps/renamed.ts): an old name's
  // database and state go to the new name and the old app is deleted,
  // before the migrations below open any database; its task types and its
  // place in the public view follow once the public view is up.
  try {
    const retired = await retireRenamedApps({
      ...(store instanceof MemoryRunStore ? {} : { dataDir }),
      hasApp: async (name) => !!(await workspace.getApp(name).catch(() => null)),
      deleteApp: (name) => apps.delete(name),
    });
    for (const line of retired) console.log(`[apps] ${line}`);
  } catch (err) {
    console.warn(`[apps] a renamed app was not carried over:`, err instanceof Error ? err.message : err);
  }
  /** The apps a person token was minted for, by the names they go by now. */
  const tokenApps = (person: Parameters<typeof namedAppsOf>[0]) => namedAppsOf(person)?.map((name) => apps.nameOf(name));
  // An app whose move to a new name (src/apps/moves.ts) a restart cut short.
  for (const { name } of await workspace.listApps().catch(() => [])) {
    if (appMoved.now(name) === name) continue;
    await apps.move(name, appMoved.now(name)).catch((err) => console.warn(`[apps] ${name} did not finish moving to ${appMoved.now(name)}:`, err instanceof Error ? err.message : err));
  }
  // A seeded app's migrations (plans/people-and-hosts.md item 4): its
  // version's `db/*.sql`, applied to its database at every boot, once each,
  // since a seed is published here and never through `apps.publish`. A seed
  // that will not migrate is a warning, as one that will not seed is.
  for (const { name } of await workspace.listApps().catch(() => [])) {
    try {
      if (!(await apps.manifestOf(name))?.seeded) continue;
      const at = await apps.versionDir(name);
      const r = at ? await appDb.migrate(name, at.path) : null;
      if (r && !r.ok) console.warn(`[apps] ${name}'s migrations: ${r.errors.join("; ")}`);
      else if (r?.applied.length) console.log(`[apps] ${name}: applied ${r.applied.join(", ")}`);
    } catch (err) {
      console.warn(`[apps] could not migrate ${name}:`, err instanceof Error ? err.message : err);
    }
  }

  timing.part("app migrations");
  // Apps' history (src/apps/objects.ts): versions published before it get
  // their sources recorded once per file, and the directories no longer
  // kept (the active version and the newest few are) go.
  try {
    const c = await apps.compact();
    if (c.recorded || c.evicted) console.log(`[apps] recorded ${c.recorded} app version(s), removed ${c.evicted} version folder(s) no longer kept`);
    if (c.mismatched.length) console.warn(`[apps] left alone, files no longer match the version: ${c.mismatched.join(", ")}`);
  } catch (err) {
    console.warn(`[apps] could not compact app versions:`, err instanceof Error ? err.message : err);
  }

  timing.part("app versions");
  // The claims and cases those pages' files carry (plans/claim-trials.md
  // §3): recorded once the claims layer is up (`trials.seed`, below).
  const seededClaims: Array<{ name: string; claims: PageClaim[] }> = [];
  // Whether the dream is on here by default: it writes claims, so it needs that layer.
  let dreams = !!dream && !!workspace.graph && (opts.claims ?? bootEnv()["STRUT_CLAIMS"] !== "0");
  // The Concept pages strut ships (src/concepts/): the `Workflow Builder`
  // page the builder's prompt reads, the `Job` page the job agent opens
  // first, and the `Dream` pages the dream's rules are. On a graph only; a
  // page that will not seed is a warning.
  if (graph && opts.concepts !== false) {
    try {
      const seeded = await seedConcepts(graph, conceptSets);
      // A Concept somebody made here under the root's name is theirs: no tree of strut's to tend.
      dreams &&= seeded.some((p) => p.name === memoryRoot && p.action !== "skip");
      // Every page that is the seed's, a block or none: a sentence its file no longer carries is retired.
      if (opts.concepts?.claims !== false) for (const p of seeded) if (p.action !== "error" && p.action !== "skip") seededClaims.push({ name: p.name, claims: p.claims ?? [] });
    } catch (err) {
      console.warn(`[concepts] could not seed strut's Concept pages:`, err instanceof Error ? err.message : err);
    }
  }

  timing.part("concepts");
  // The browser workflows strut ships beside the browser/* steps
  // (src/browser/seed.ts): browser-capture, browser-explore, browser-watch.
  // Seeded like `job`, by content hash; one that will not take is a warning.
  if (opts.browserWorkflows !== false) {
    for (const w of await seedBrowserWorkflows(workspace)) {
      if (w.changed) console.log(`[browser] seeded workflow: ${w.name} @ ${w.version}`);
    }
  }

  // `journeys` (src/journeys/seed.ts): "run the tests", seeded the same way.
  if (opts.journeyWorkflows !== false) {
    const w = await seedJourneyWorkflows(workspace);
    if (w?.changed) console.log(`[journeys] seeded workflow: ${w.name} @ ${w.version}`);
  }

  // `scale` and its wall, `strut/scale` (src/scale/seed.ts): a scale run.
  if (scaleRuns) {
    const w = await seedScaleWorkflow(workspace);
    if (w?.changed) console.log(`[scale] seeded workflow: ${w.name} @ ${w.version}`);
    try {
      const r = await seedScaleApp({ workspace, ...(opts.kit ? { kit: opts.kit } : {}) });
      if (r?.changed) console.log(`[scale] seeded app: strut/scale @ ${r.version}`);
    } catch (err) {
      console.warn(`[scale] could not seed strut/scale:`, err instanceof Error ? err.message : err);
    }
  }

  // `private-ask` (src/privacy/seed.ts), seeded like the browser workflows.
  if (opts.privacyWorkflows !== false) {
    for (const w of await seedPrivacyWorkflows(workspace)) {
      if (w.changed) console.log(`[privacy] seeded workflow: ${w.name} @ ${w.version}`);
    }
  }

  // `image-gen` (src/media-seed.ts), seeded like the browser workflows.
  if (opts.mediaWorkflows !== false) {
    for (const w of await seedMediaWorkflows(workspace)) {
      if (w.changed) console.log(`[media] seeded workflow: ${w.name} @ ${w.version}`);
    }
  }

  // The workflow a strut that keeps a read copy of its home's memory runs.
  if (homeRole === "copy") {
    try {
      const w = await seedHomeSyncWorkflow(workspace);
      if (w.changed) console.log(`[home] seeded workflow: home-sync @ ${w.version}`);
    } catch (err) {
      console.warn(`[home] could not seed workflow "home-sync":`, err instanceof Error ? err.message : err);
    }
  }

  // The built-in automations strut ships (src/system-workflows.ts): each a
  // workflow of category "system" plus its automation, installed off, but for
  // the dream where strut seeded an organization's root (`dreams`). Before
  // the scheduler's first load, so a new one is scheduled once turned on.
  if (opts.systemWorkflows !== false) {
    for (const w of await installSystemWorkflows(workspace, { on: dreams ? ["dream"] : [], store })) {
      if (w.action !== "unchanged" || w.automation) console.log(`[system] ${w.name} @ ${w.version}: ${w.action}${w.automation ? `, automation ${w.automation} (${w.on ? "on" : "off"})` : ""}`);
    }
  }

  timing.part("workflows");
  // The claims layer (plans/claims.md) — decided HERE and nowhere else. It
  // needs the subjects' graph nodes, so a filesystem workspace never has it;
  // on a graph workspace it is on unless `claims: false` / `STRUT_CLAIMS=0`.
  // Everything downstream (authoring, the chat tools, the prompt, the HTTP
  // door, the verify pass) is handed `claimsAuthoring` and gates on that,
  // never on `workspace.graph`.
  const claimsEnabled = opts.claims ?? bootEnv()["STRUT_CLAIMS"] !== "0";
  const claimsGraph = claimsEnabled ? workspace.graph : undefined;
  // An eval's sealed claims are kept in a reserved namespace: a graph whose own namespace has that name is refused, never hidden.
  if (claimsGraph) await (await import("./graph/claims.js")).assertSealedNamespaceFree(claimsGraph);
  // Starter ClaimTemplate nodes and their versioned collector StrutWorkflows
  // (src/claim-templates-seed.ts, plans/claim-templates.md Step 3a).
  if (claimsGraph && opts.claimTemplates !== false) {
    try {
      const seeded = await seedClaimTemplates(workspace, claimsGraph);
      for (const t of seeded) {
        if (t.workflowChanged || t.edgeCreated) {
          console.log(`[claim-templates] seeded ${t.id} -> ${t.workflow}${t.workflowVersion ? ` @ ${t.workflowVersion}` : ""}`);
        }
      }
    } catch (err) {
      console.warn("[claim-templates] could not seed starter ClaimTemplates:", err instanceof Error ? err.message : err);
    }
  }
  // The job index (plans/job-claims.md §1–§2): a job subject's node is
  // upserted from its record, its active version is its newest turn.
  const claimsJobs = (services as Record<string, unknown>)["jobs"] as JobsCapability | undefined;
  const claimsAuthoring = claimsGraph
    ? buildClaimsAuthoring({
        graph: claimsGraph,
        workspace,
        jobs: claimsJobs,
        // A Concept's status on a branch counts from when it was made (plans/concept-evals.md item d).
        ...(branchesCap ? { branches: branchesCap } : {}),
        getRegistry: async () => {
          await rebuildRegistry();
          return registry;
        },
      })
    : null;
  const claims = claimsAuthoring?.reader ?? null;

  // Contracts that reached the store WITHOUT passing a door — a boot seeder's
  // templates, a script, an older strut — declared as `claims:` blocks in
  // their YAML. Recorded here, once per boot, before anything runs. A
  // template this deployment cannot honor (a check naming a step it lacks)
  // is a warning, never a failed boot.
  const reconcileClaims = async (names?: readonly string[]): Promise<ClaimsReconcileOutcome[]> =>
    claimsAuthoring ? claimsAuthoring.reconcileWorkflowClaims(names) : [];
  if (claimsAuthoring) {
    try {
      for (const o of await reconcileClaims()) {
        if (o.error) console.warn(`[claims] ${o.name}: ${o.error}`);
        else if (o.added > 0) console.log(`[claims] ${o.name}: recorded ${o.added} claim(s) from its YAML`);
      }
    } catch (err) {
      console.warn(`[claims] recording this server's claims: blocks at boot failed:`, err);
    }
  }

  timing.part("claims");
  // The verify pass (plans/claims.md §4) — only where the claims layer exists.
  // Triggered where `services.onRunEnd` fires — `runWorkflow`'s `finally`,
  // once per TOP-LEVEL run — and NOT at the launch sites: a candidate that a
  // harness launches through `meta/run-workflow` is its own top-level run and
  // must be verified too. Always detached; a consumer's own onRunEnd
  // (per-run teardown) still runs first.
  let verifySettled: ((r: VerifyResult) => void) | undefined;
  // Wakes the chat that launched a run with its verdict — built with the chat
  // block (it needs the notifier); without chat, evidence is just written.
  let verifyWaker: VerifyWaker | undefined;
  const verifier = claimsGraph
    ? createVerifier({
        graph: claimsGraph,
        store,
        workspace,
        jobs: claimsJobs,
        ...(branchesCap ? { branches: branchesCap } : {}),
        services: () => services,
        getRegistry: async () => {
          await rebuildRegistry();
          return registry;
        },
        onSettled: (r) => verifySettled?.(r),
        // A work is not done while one of its runs is still in flight here (src/work.ts).
        isLive: (workflow, runId) => controllers.has(`${workflow}/${runId}`),
      })
    : null;
  // An app's journeys are its claims (plans/journey-claims.md): recorded
  // from each app's live version, here once a boot (the seeds are in) and
  // after each publish, and played as their checks by `app/verify`. Not
  // awaited: nothing at boot waits on an app's claims.
  if (claimsAuthoring && verifier) {
    journeyClaims = {
      reconcile: (apps) => claimsAuthoring.reconcileAppClaims(apps),
      // Whoever asks (`app/verify`, a journey's play) sees an eval's sealed
      // claims as GET /claims does: not at all.
      verify: async (app, o) => withoutSealed(await verifier.verifyApp(app, o)),
      ledger: (app) => verifier.appLedger(app),
      // A web play of a node a package keeps (plans/workspace-journey-claims.md):
      // its journeys recorded as its claims, then each play as their
      // evidence. Awaited by the step that played them; `close` waits too.
      recordNode: (node, o) => {
        const recording = (async () => {
          const outcome = await claimsAuthoring.reconcileNodeClaims(node, o.journeys);
          const played = await verifier.recordNodePlay(node, o.play);
          return { claims: played.claims, ...(outcome.error ? { error: outcome.error } : {}) };
        })();
        recordingJourneys(recording);
        return recording;
      },
      nodeLedger: (node) => verifier.nodeLedger(node),
    };
    const journeys = (services as Record<string, unknown>)["journeys"] as JourneysCapability | undefined;
    recordingJourneys(
      journeys?.record?.().then(
        (out) => {
          for (const o of out) {
            if (o.error) console.warn(`[claims] ${o.name}'s journeys: ${o.error}`);
            else if (o.added || o.retired) console.log(`[claims] ${o.name}: ${o.added} journey claim(s) recorded, ${o.retired ?? 0} retired`);
          }
        },
        (err) => console.warn(`[claims] recording the apps' journeys as their claims failed:`, err),
      ),
    );
  }
  // The WORK record (src/work.ts, plans/concept-evals.md): every run another
  // run caused is noted under its cause as it starts, so the verify pass
  // finds every run of a work and judges the Concepts it opened once all of
  // it is done. Only where the claims layer is: nothing else reads it.
  if (verifier) {
    const bag = services as Record<string, unknown>;
    const prior = (bag["onRunEvent"] as ((workflow: string, event: RunEvent) => unknown) | undefined)?.bind(bag);
    bag["onRunEvent"] = async (workflow: string, event: RunEvent) => {
      try {
        await prior?.(workflow, event);
      } finally {
        if (event.type === "run.start") await recordCaused(dataDir, workflow, event).catch((err) => console.error(`[work] ${workflow}/${event.runId} was not recorded under what caused it:`, err));
      }
    };
  }
  /** Runs `launchDetached` reports the end of, by `<workflow>/<runId>`:
   *  the run-end hook, which fires first, marks one due (`true`) where it
   *  would verify it, and the launcher verifies it once strut has decided
   *  whether the end wakes a conversation (src/wake.ts) — so a work is
   *  never judged before the turn that reports on its job. */
  const detachedEnds = new Map<string, boolean>();
  // The Knowledge door (src/knowledge.ts): what a workflow that tends the
  // Concept tree works through. A host's own wins.
  if (claimsGraph && claimsAuthoring && verifier && !(services as Record<string, unknown>)["knowledge"]) {
    (services as Record<string, unknown>)["knowledge"] = createKnowledge({ graph: claimsGraph, claims: claimsAuthoring, verifier, store, ...(branchesCap ? { branches: branchesCap } : {}) });
  }
  // Claims and verification on package-owned graph nodes (Contract §5):
  // backs `node/add-claim` and `node/verify`, fenced per package.
  if (claimsAuthoring && verifier && !(services as Record<string, unknown>)["nodeClaims"]) {
    const typeKeepers = async (type: string) => {
      const out: string[] = [];
      for (const p of await listInstalledPackages({ workspace, cache: packageStore, ...(graph ? { graph } : {}) }).catch(() => [])) {
        if ((await graphTypesOf({ ...(p.graphTypes ? { graphTypes: p.graphTypes } : {}), digest: p.digest ?? "" })).includes(type)) out.push(p.package);
      }
      return out;
    };
    (services as Record<string, unknown>)["nodeClaims"] = nodeClaimsCapability({ claims: claimsAuthoring, verifier, workspace, graphTypesOf, typeKeepers });
  }
  // Trials and tests (src/trials.ts, plans/claim-trials.md): a claim's
  // cases run as trials, and two wordings of a page run against the same
  // checks. What the Knowledge app's checks are read and run through.
  if (claimsGraph && claimsAuthoring && verifier && !(services as Record<string, unknown>)["trials"]) {
    const trials = createTrials({
      dataDir,
      graph: claimsGraph,
      claims: claimsAuthoring,
      verifier,
      store,
      ...(branchesCap ? { branches: branchesCap } : {}),
      ...(conceptSources ? { sources: conceptSources } : {}),
      conceptFiles: (services as { conceptFiles?: ConceptFiles }).conceptFiles,
      ...(history ? { history } : {}),
      hasWorkflow: async (name) => !!(await workspace.getWorkflow(name).catch(() => null)),
      validateParams: async (workflow, params) => {
        const flow = await workspace.getWorkflow(workflow).catch(() => null);
        if (!flow) return null;
        return grantWidenedBy(flow, params, registry);
      },
      budget: async (job) => (services as { jobs?: Pick<JobsCapability, "budget"> }).jobs?.budget?.(job),
      // What every dataset built here masks (src/datasets.ts): the store's
      // secrets, and the credentials the server booted with.
      secretValues: async () => {
        const values: string[] = [];
        for (const { name } of await secretStore.list().catch(() => [])) {
          const value = await secretStore.get(name).catch(() => undefined);
          if (value) values.push(value);
        }
        for (const [name, value] of Object.entries(bootEnv())) if (value && SECRET_NAME.test(name)) values.push(value);
        return values;
      },
      // A trial's own budget (a person's amount, `trial({ budgetUsd })`): on a job made for it.
      setBudget: async (job, usd) => void (await setJobBudget(jobRoot(dataDir, job), job, parseBudgetUsd(usd))),
      run: async (workflow, input, o) => {
        if (o.params && Object.keys(o.params).length) {
          const flow = await workspace.getWorkflow(workflow);
          const widened = grantWidenedBy(flow, o.params, registry);
          if (widened) throw new Error(`params may not widen what the workflow "${workflow}" allows — more tools, or fewer approvals: ${widened}`);
        }
        return run(workflow, input, o);
      },
      // A case with `start` runs each sample FRESH (specs/EVAL_SPEC.md §3): a
      // throwaway strut of its own with this server's steps and model access,
      // its run kept here and its checks run there.
      fresh: async ({ workflow: name, start, person, branch }, o) => {
        const { openThrowaway, runKept, FRESH_FEATURES } = await import("./throwaway.js");
        // The case's workflow and those it reaches, at the versions this
        // server runs; one this server lacks is a start package's to bring.
        const { takeLock } = await import("./apps/releases.js");
        const lock = await takeLock({ grants: { workflows: [name] } } as unknown as Parameters<typeof takeLock>[0], workspace);
        const workflows: Array<{ name: string; yaml: string }> = [];
        for (const [w, at] of Object.entries(lock.workflows)) workflows.push({ name: w, yaml: await workspace.getWorkflowSource(w, at.version) });
        // On a branch: what its runs read that main's do not, and its params
        // (src/branches.ts). The fresh strut has no branches: it holds the
        // branch's wording as its pages, and its runs take the params.
        const on = branch ? await branchesCap?.get(branch) : undefined;
        if (branch && !on) throw new Error(`no branch "${branch}" here`);
        const pages = branch ? await branchesCap!.changes(branch) : [];
        // Whom its runs are: the person the case's work is for, the
        // throwaway's admin, holding their own secrets there.
        const who = o.actor ?? "strut";
        const t = await openThrowaway(
          {
            // This server's steps but its workspace's own (custom, and its
            // packages'): the fresh strut holds only what its start brings
            // and its work writes, and a start package this server also has
            // installs there as on an empty server.
            registry: Object.fromEntries(Object.entries(registry).filter(([type]) => stepSources[type] !== "custom")),
            admin: who,
            // A graph of its own, whatever this server's backend: a package
            // that keeps graph types installs, and its starting data goes in.
            graph: true,
            ...(opts.kit ? { kit: opts.kit } : {}),
            webDist,
            label: "fresh sample",
            on: FRESH_FEATURES,
            models: { ...(secretsCap ? { secrets: secretsCap } : {}), ...(opts.llmAuth ? { llmAuth: opts.llmAuth } : {}) },
            ...(pages.length ? { pages } : {}),
            // Its work may write a step, and its start packages bring theirs.
            ownSteps: true,
            ...(start.web?.length ? { web: start.web } : {}),
            ...(start.secrets ? { secrets: start.secrets } : {}),
            ...(person?.secrets ? { ownSecrets: person.secrets } : {}),
            // The person says yes to every card unless the case says otherwise.
            ...((person?.approves ?? true) !== false ? { approves: (person?.approves ?? true) as true | string[] } : {}),
          },
          { workflows, packages: start.packages.map((ref) => ({ ref })), ...(start.graph ? { graph: start.graph } : {}) },
        );
        return {
          run: async (workflow, input, { branch: onBranch, ...ro }) => {
            if (onBranch && onBranch !== branch) throw new Error(`this fresh strut holds the branch "${branch ?? "main"}", not "${onBranch}"`);
            if (ro.params && Object.keys(ro.params).length) {
              const widened = grantWidenedBy(await t.strut.workspace.getWorkflow(workflow), ro.params, registry);
              if (widened) throw new Error(`params may not widen what the workflow "${workflow}" allows — more tools, or fewer approvals: ${widened}`);
            }
            const jobs = (services as { jobs?: Pick<JobsCapability, "recordCost"> }).jobs;
            const paramOverrides = overridesOn(on?.params, (ro as { paramOverrides?: BranchParams }).paramOverrides);
            return runKept(
              t,
              { store, dataDir, workspace, ...(jobs?.recordCost ? { spent: (job, runId, usd) => jobs.recordCost!(job, runId, usd) } : {}) },
              workflow,
              input,
              // As the person: their secrets, and theirs whatever it calls.
              { ...ro, actor: ro.actor ?? who, principal: who, ...(paramOverrides ? { paramOverrides } : {}) },
              branch ? { branch } : {},
            );
          },
          services: t.strut.services,
          close: t.close,
        };
      },
      // A case's person (specs/EVAL_SPEC.md §3): the sealed `stand-in` system
      // workflow, run here on main for every sample, whatever its branch.
      person: async ({ knows, thread }, o) => {
        const r = await run("stand-in", { knows, thread }, { ...(o.actor ? { actor: o.actor } : {}), ...(o.budgetJob ? { budgetJob: o.budgetJob } : {}) });
        if (r.status !== "success") throw new Error(`the stand-in for the case's person failed: ${r.error?.message ?? `it ended ${r.status}`}`);
        const say = (r.output as { say?: unknown } | null | undefined)?.say;
        return typeof say === "string" && say.trim() ? say.trim() : null;
      },
      // A job's case runs as a job of its own, closed as `DELETE /jobs/:id` closes one once it is judged.
      jobs: {
        workflows: JOB_WORKFLOWS,
        close: async (id) => {
          const shell = ((services as Record<string, unknown>)["shell"] as ShellCapability | undefined) ?? shellCapability();
          await deleteJob(shell, jobRoot(dataDir, id), id, releaseWith(registry, services));
        },
      },
      ...((services as Record<string, unknown>)["artifacts"]
        ? { artifacts: (services as Record<string, unknown>)["artifacts"] as { dir(runId: string): Promise<string>; list(runId: string): Promise<string[]> } }
        : {}),
    });
    (services as Record<string, unknown>)["trials"] = trials;
    (services as Record<string, unknown>)["candidateTrialDeps"] = {
      strut: { workspace, getRegistry: () => registry, run, services, store },
      reader: claimsAuthoring.reader,
      verifier,
      store,
      causeBackend: claimsGraph,
    };
  timing.part("other setup");
    // The pages strut ships carry their claims and cases; a test branch a restart left goes.
    await trials.seed(seededClaims, SEED_SPEAKER).catch((err) => console.warn(`[trials] the seeded pages' claims were not recorded:`, err instanceof Error ? err.message : err));
    timing.part("page claims");
    void trials.sweep().catch(() => {});
  }
  // A job's ledger rides on the jobs capability (plans/job-claims.md §6), so
  // `GET /jobs/:id` and `job/get` carry the same `claims`.
  if (verifier && claimsJobs) {
    claimsJobs.claims = (job) => verifier.jobLedger(job);
    // A person's verify of a job's claims, as a step (`job/verify`:
    // strut's own app): what `POST /jobs/:id/verify` does.
    claimsJobs.verify = async (job, o = {}) => {
      const opts = o.claims ? { claims: o.claims } : {};
      if (o.detach) {
        if ((await verifier.jobLedger(job)) === null) return null;
        void verifier.verifyJob(job, opts).catch((err) => console.error(`[verify] job "${job}" failed:`, err));
        return { job, started: true };
      }
      const result = await verifier.verifyJob(job, opts);
      return result.skipped === "unknown-job" ? null : result;
    };
  }
  //
  // The same hook PROJECTS the run into the graph (graph/projector.ts: its
  // `StrutRun`, agent sessions, tool calls and the nodes they touched) —
  // every top-level run, wherever the workspace is graph-backed, claims or
  // not. Detached too: a graph that is slow or down never holds a teardown.
  const runGraph = workspace.graph;
  if (runGraph) {
    const bag = services as Record<string, unknown>;
    const prior = (bag["onRunEnd"] as ((id: string, info?: RunEndInfo) => unknown) | undefined)?.bind(bag);
    bag["onRunEnd"] = async (runId: string, info?: RunEndInfo) => {
      try {
        await prior?.(runId, info);
      } finally {
        // Check runs are never projected or verified (the recursion guard);
        // a single-step run is verified by `runStep`, once it reaches the
        // real store.
        // A parked run is not over: it is projected and verified at its real
        // end (src/park.ts).
        if (info?.workflow && !info.parked && info.origin !== "verify" && info.workflow !== RUN_STEP_FLOW) {
          const key = info.workflow;
          // With the job index, so a run launched under a job refreshes
          // its `StrutJob` (plans/job-index.md §6).
          const jobs = (services as Record<string, unknown>)["jobs"] as JobsCapability | undefined;
          // …and with the conversation index, so a turn of a conversation
          // refreshes its `StrutChat` (plans/jamie-app.md §2). Its end was
          // recorded from the run's terminal event, before this.
          const convs = (services as Record<string, unknown>)["conversations"] as Partial<ConversationReader> | undefined;
          // …and with people's names, for the `Person` who launched it.
          void projectRunOnce(runGraph, store, key, runId, jobs, typeof convs?.record === "function" ? (convs as ConversationReader) : undefined, ownProposals, people).catch((err) =>
            console.error(`[projector] run ${key}/${runId} was not projected:`, err),
          );
          if (detachedEnds.has(`${key}/${runId}`)) detachedEnds.set(`${key}/${runId}`, true);
          else verifier?.schedule(key, runId);
        }
      }
    };
  }

  // Auto-provide the AUTHORING capability (the workspace's author/test/inspect
  // operations as one service) unless the consumer injected their own — same
  // spirit as http/secrets/artifacts above, added here because it closes over
  // the registry state initialized just before. This is what the meta/* lib
  // steps reach via ctx.services.authoring, letting an in-workflow agent
  // (agentTools: ["meta/*"]) author and evaluate candidate workflows
  // (EVOLVE_SPEC §5). Everything it publishes is stamped publisher "ai"; it
  // publishes over, runs and inspects anything but what is sealed
  // (src/sealed.ts: a grading harness, a grader step).
  if (reach) {
    // Frozen, and a copy: a step holds the bag, and must not widen it.
    const policy: ReachPolicy = Object.freeze({
      reach: Object.freeze({
        tools: Object.freeze([...(reach.tools ?? [])]) as string[],
        builtins: Object.freeze([...(reach.builtins ?? [])]) as string[],
        secrets: Object.freeze([...(reach.secrets ?? [])]) as string[],
      }),
      aiWorkflow: async (name: string, which?: { version?: string; hash?: string }) => {
        const meta = await workspace.getWorkflowMetadata(name);
        return meta ? aiWroteVersion(meta, which) : false;
      },
    });
    Object.defineProperty(services, "reach", { value: policy, enumerable: true, writable: false, configurable: false });
  }
  if (!(services as Record<string, unknown>)["authoring"]) {
    (services as Record<string, unknown>)["authoring"] = buildAuthoringCapability({
      workspace,
      dataDir,
      store,
      services,
      trackRun,
      claims: claimsAuthoring,
      verifier,
      publishingEnabled: !registryWasInjected,
      origins: async () => (packageOrigins ? packageOrigins() : () => undefined),
      getRegistry: async () => {
        await rebuildRegistry();
        return registry;
      },
      ...(secretsInjected ? {} : { secrets: secretStore }),
      ...(reach ? { reach } : {}),
      // Defined further down; called only once a run is going.
      resumeRun: (name, runId, body) => resumeRun(name, runId, body),
      controlRun: (name, runId, action, force) => controlLiveRun(name, runId, action, false, force),
    });
  }

  const app = new Hono();
  // Every request in the pulse (src/pulse.ts): in flight, its status class
  // and its time — first, so the time is the whole of strut's.
  app.use("*", async (c, next) => {
    const end = pulse.httpStarted();
    try {
      await next();
    } finally {
      end(c.res.status);
    }
  });
  // `?key=` (below), a channel socket's `?ticket=` and a device's `?token=` never reach the log.
  app.use(logger((line, ...rest) => console.log(line.replace(/([?&](?:key|ticket|token)=)[^&\s]*/g, "$1…"), ...rest)));
  // gzip/br for a client that accepts it. A chat transcript is megabytes of
  // JSON, and nothing in front of strut compresses: over a 400 KB/s link
  // 2.8 MB took 7 s raw (swarm38, 2026-09-30). SSE is skipped by content
  // type, so the streams flush event by event as before.
  app.use(compress());
  /** Where the last request reached this server (`baseOfRequest`): the base
   *  of a link made outside a request, an accepted `app/make-public`'s. */
  let lastBase: string | undefined;
  app.use("*", async (c, next) => {
    // A request strut made to itself (an admin door's, app/look's) is
    // `http://strut.invalid`, not where anyone reaches this server.
    if (!inProcessOf(c)) lastBase = baseOfRequest(c);
    await next();
  });
  /** When an app door's request reached this server, before the gate: a
   *  call's `doorMs` in the monitor's log (src/apps/monitor.ts) is the time
   *  from here to its step — what strut spent before the step began. */
  const arrivedAt = new WeakMap<Request, number>();
  for (const path of ["/mcp", "/public/mcp"]) {
    app.use(path, async (c, next) => {
      arrivedAt.set(c.req.raw, Date.now());
      await next();
    });
  }

  // ── Auth ─────────────────────────────────────────────────────────────────
  //
  // With `STRUT_API_KEY` set, NOTHING is served without it — reads included
  // (a run's events, a transcript, an artifact are the deployment's data).
  // This one gate is in front of every route, those a host mounts on `app`
  // later too. Two things pass: `/health`, which tells a probe `{ ok: true }`
  // and nothing else, and the UI's own files — they hold no data, and a
  // person has to load the page to give it the key. A third opens with a
  // FILE TOKEN in place of the key (`carriesFileToken`, auth.ts): a read of
  // one run's artifacts or one job's files, with the token their listing
  // minted for that scope — what the UI's links carry, since a browser
  // cannot set a header on them and the key must never sit in a URL a
  // served page can read.
  //
  // Past the credential, the SCOPE (plans/federation.md §3): a `peer` —
  // another strut, holding `STRUT_PEER_KEY` or a person token (scope
  // `peer:person`) or whatever the host's `resolveScope` maps (mcp's
  // `lab:peer` JWT) — may read every route (a token Peel holds for a link
  // reads the list below alone, `LINK_READS`), launch a run, and cancel /
  // pause / resume one; the control routes then refuse it a run no peer
  // launched. Anything else is 403, a route a host
  // mounts later included. Launch is not narrowed by workflow: a workflow
  // whose agent has `bash` reaches whatever the server can (decided
  // 2026-10-09, plan as written).
  //
  // A fourth: the login itself. `POST /auth/session` trades the key for a
  // session cookie (auth.ts "Sessions") — the browser's credential from
  // then on, the key's equal to this gate (`carriesApiKey`) under the CSRF
  // rules `sessionOf` keeps — and `DELETE /auth/session` ends one; neither
  // needs a credential to be called. The login also takes a host's
  // sign-in ticket in place of the key; minting one (`POST /auth/ticket`)
  // is behind the key like any other route.
  //
  // A fifth: a CATALOG token (`catalogTokenOf`, auth.ts), a subscriber's
  // read of the catalog this strut published and of the archives it names
  // (plans/marketplace.md §12.1) — and, marked `?public=1`, a read of the
  // PUBLIC catalog and the archives it names with no credential at all
  // (`publicPackageRead`, auth.ts; §13 "One publisher, two keys"): the
  // routes serve nothing but what the public card lists, whatever the
  // gate's mode. With the INDEX role on, `GET /index/catalog`,
  // `/index/packages…` and `/index/concepts…` are open the same way — the
  // phone book and the search over public catalogs, public by construction
  // (§7) — and so is ONE POST,
  // `/index/mcp`: the same three reads as MCP tools for an agent with no
  // credential (src/packages/index-tools.ts); nothing on them installs or
  // writes. `GET /llms.txt` is open whatever the role (llmstxt.org): the
  // index's store as a markdown page, else the public view's — what anyone
  // may run here and its price (plans/paid-runs.md §10) — and a 404 when
  // nothing is public. And a peer may POST one more route,
  // `/packages/subscriptions/sync`: it carries nothing, and makes this strut
  // read its own subscriptions' catalogs — what the publisher pings.
  //
  // One POST more for a PERSON's token (`peer:person`, never a plain peer):
  // `/mcp`, where it gets an app's `step_run` and nothing else — how a
  // person's own strut hosts an app that lives here (plans/apps.md §7.4).
  // `step_run` holds every call to the app's grants and runs as the viewer,
  // and a plain peer's actor is a header any strut sets. On a home box
  // (`homeSync: "box"`), home sync's `/home/pull` and `/home/push` too.
  // And `/voice/calls` and `/voice/calls/ticket`, a call set up or joined
  // as that person (src/voice.ts).
  //
  // A sixth: a CHANNEL TICKET (`channelTicketOf`, auth.ts) opens the one
  // read it was minted for, `GET /channels` — a browser host's upgrade of
  // an app's channel socket (plans/app-channels.md §2), which carries no
  // other credential: Hive's page has none. A DEVICE TOKEN
  // (`deviceTokenOf`, auth.ts) likewise opens `GET /channels/device` alone:
  // a device's socket in the one channel it names (§6).
  //
  // And a MEMBER's session (plans/member-rights.md; auth.ts "Sessions"):
  // a person a host signed in as `member` uses apps and nothing else. It
  // passes exactly the routes strut's page calls to show an app alone
  // (`?app=<name>&solo=1`), `MEMBER_ROUTES`, and every other route is 403 —
  // reads included, and a route a host mounts later. On `/mcp` it gets an
  // app's `step_run` alone, as itself, the way a person token does.
  const UI_FILE = /^\/($|index\.html$|favicon\.ico$|assets\/)/;
  const PROPOSAL_DECIDE = /^\/proposals\/[^/]+\/decide$/;
  const CHANNEL_TICKET_POST = /^\/apps\/[^/]+\/channel-ticket$/;
  const CONVERSATION_POSTS = new Set(["/conversations/update", "/conversations/fork"]);
  const PEER_POST = /^\/workflows\/[^/]+\/(?:[^/]+\/run|run|runs\/[^/]+\/(?:cancel|pause|resume))$/;
  /** What a member's session may call: the page of one app, its calls, its
   *  channels, and a file or a job's hold address it hands the side panel.
   *  `GET /brand` is the style the app is shown in; `GET /rate` what a
   *  stranger's invoice is priced at in dollars (specs/API.md §17.9); `GET` and `DELETE /mcp` answer 405 (the
   *  page's MCP client asks for a stream once). */
  const MEMBER_ROUTES: Array<[method: string, path: RegExp]> = [
    ["GET", /^\/auth\/session$/],
    ["GET", /^\/apps$/],
    ["GET", /^\/apps\/[^/]+\/versions$/],
    ["GET", /^\/apps\/[^/]+\/[^/]+\/files(?:\/.+)?$/],
    ["GET", /^\/brand$/],
    ["GET", /^\/rate$/],
    ["POST", /^\/mcp$/],
    ["GET", /^\/mcp$/],
    ["DELETE", /^\/mcp$/],
    ["POST", CHANNEL_TICKET_POST],
    ["GET", /^\/artifacts\/[^/]+(?:\/.+)?$/],
    ["GET", /^\/jobs\/[^/]+\/files(?:\/.+)?$/],
    ["GET", /^\/jobs\/[^/]+\/urls$/],
    ["GET", /^\/jobs\/[^/]+\/artifact-edits$/],
    ["POST", /^\/jobs\/[^/]+\/artifact-edits$/],
    ["GET", /^\/link-preview$/],
  ];
  const memberMay = (method: string, path: string) =>
    MEMBER_ROUTES.some(([m, re]) => (m === method || (m === "GET" && method === "HEAD")) && re.test(path));
  /** What a person token minted for the apps alone may call (`POST
   *  /peers/tokens { apps: true }`): a member's routes, less a run's or a
   *  job's files by their id. Another box's account reads one of those with
   *  the file token its listing minted (`?t=`, open to whoever holds it),
   *  never by naming a run. */
  const appsTokenMay = (method: string, path: string) => memberMay(method, path) && !/^\/(?:artifacts|jobs)\//.test(path);
  /** What a token on a LINK reads beside a member's routes (docs/security.md
   *  "Peel links to a box"): what Peel, and a strut of the person's own that
   *  holds the token for this one, call here. An admin's link reads the
   *  same. A read that is not listed is refused, one a host mounts later
   *  included. Each answers for the token's own person, or says what this
   *  server runs, which is nobody's; `linkRefusal` holds runs and jobs to
   *  the person's own. */
  const LINK_READS: RegExp[] = [
    /^\/(?:people\/places|proposals(?:\/[^/]+)?|conversations(?:\/item)?|inbox(?:\/changes)?|rooms|channels|voice\/calls|tests)$/,
    /^\/workflows(?:\/[^/]+(?:\/(?!(?:versions|keys|export)$)[^/]+)?)?$/,
    /^\/steps(?:\/.+\/(?:schema|source))?$/,
    /^\/(?:apps\/[^/]+\/usage|graph\/get|publisher|packages\/(?:catalog|releases)|packages\/[^/]+\/[^/]+\/archive)$/,
    // Its route keeps this to the apps and files of a peer (`READ_THROUGH`).
    /^\/peers\/[^/]+\/.+$/,
  ];
  const LINK_RUN = /^\/workflows\/([^/]+)\/runs\/([^/]+)(?:\/.+)?$/;
  const LINK_JOB = /^\/jobs\/([^/]+)(?:\/updates)?$/;
  /** Is the person in this job (its record's `actors`)? */
  const inJob = async (job: string, actor: string): Promise<boolean> => {
    const rec = idProblem(job) ? null : await readJobRecord(jobRoot(dataDir, job)).catch(() => null);
    return !!rec && (rec.actors ?? [rec.createdBy]).includes(actor);
  };
  /** Is this run one the person may read on a link: what strut's own page
   *  shows them (`ownRun`: theirs, or a turn of a conversation they may
   *  read), or a run of a job they are in? */
  const linkRun = async (workflow: string, runId: string, actor: string): Promise<boolean> => {
    if (await ownRun(workflow, runId, { actor, app: { name: JAMIE_APP, version: "", firstParty: true } })) return true;
    const job = (await store.getRunStart(workflow, runId).catch(() => null))?.job;
    return !!job && (await inJob(job, actor));
  };
  /** Why a link's token may not make this read, or null. Another person's
   *  run or job is not there, as one that does not exist is not. */
  const linkRefusal = async (c: Context, actor: string): Promise<Response | null> => {
    const path = c.req.path;
    if (memberMay("GET", path) || LINK_READS.some((re) => re.test(path)) || (path === "/jobs" && c.req.query("mine") === "1")) return null;
    const segments = (path.match(LINK_RUN) ?? path.match(LINK_JOB))?.slice(1);
    if (!segments) {
      return c.json({ error: "forbidden: a Peel link reads the apps here, what this server runs, and its person's own runs, jobs (GET /jobs?mine=1), conversations and proposals — nothing else" }, 403);
    }
    let named: string[];
    try {
      named = segments.map(decodeURIComponent);
    } catch {
      return c.json({ error: "malformed path" }, 400);
    }
    const [first, runId] = named as [string, string?];
    if (runId === undefined) return (await inJob(first, actor)) ? null : c.json({ error: `No job "${first}"` }, 404);
    return (await linkRun(first, runId, actor)) ? null : c.json({ error: `Run "${runId}" not found for workflow "${first}"` }, 404);
  };
  /** The app a route under `/apps/<name>/…` names, its segment decoded
   *  (`stakwork%2Fstakwork%2Fcustomer`); `""` for one that does not decode,
   *  which names no app a token was minted for; undefined for any other
   *  route, `GET /apps` among them. */
  const appNamedBy = (path: string): string | undefined => {
    const segment = path.match(/^\/apps\/([^/]+)\//)?.[1];
    if (segment === undefined) return undefined;
    try {
      return decodeURIComponent(segment);
    } catch {
      return "";
    }
  };
  /** What a VISITOR's session may call past what is open to anyone (the
   *  public apps' pages and files, `POST /public/mcp`, `/visitors/*`): who
   *  it is, and its app's channel ticket — which names it, for a public
   *  app at the version the public view serves (plans/app-repos.md §5.1). */
  const VISITOR_ROUTES: Array<[method: string, path: RegExp]> = [
    ["GET", /^\/auth\/session$/],
    ["POST", CHANNEL_TICKET_POST],
  ];
  const visitorMay = (method: string, path: string) =>
    VISITOR_ROUTES.some(([m, re]) => (m === method || (m === "GET" && method === "HEAD")) && re.test(path));
  /** What a HOST key may call (plans/jamie-in-tribes.md §5.1): a turn of
   *  one of its own conversations, as the person it names, read back; the
   *  proposals made there, read (by id, listed, followed on the feed:
   *  `visibleTo` keeps them to its own) and decided as that person; who and
   *  where it is, and its places (§5.4); and the tools an app's `hosts:`
   *  lets it call, on `POST /mcp` (plans/people-and-hosts.md §3). No other
   *  read, no publishing, no secret, no other session. */
  const HOST_ROUTES: Array<[method: string, path: RegExp]> = [
    ["POST", /^\/workflows\/[^/]+\/run$/],
    ["GET", /^\/conversations\/item$/],
    ["GET", /^\/proposals(?:\/[^/]+)?$/],
    ["POST", PROPOSAL_DECIDE],
    ["PUT", /^\/hosts\/me$/],
    ["GET", /^\/hosts\/places$/],
    ["DELETE", /^\/hosts\/places\/[^/]+$/],
    ["POST", /^\/mcp$/],
  ];
  /** A person's own place, which their token removes (§5.4). */
  const PERSON_PLACE = /^\/people\/places\/[^/]+\/[^/]+$/;
  const TEST_ONE = /^\/tests\/[^/]+$/;
  const hostMay = (method: string, path: string) => HOST_ROUTES.some(([m, re]) => m === method && re.test(path));
  /** What a WORKFLOW key may call (src/workflow-keys.ts): a launch of its
   *  own workflow, and a run of it read back (the route keeps that to the
   *  runs the key started). The workflow is the path's segment, decoded as
   *  `appNamedBy` decodes an app's. */
  const KEYED_ROUTES: Array<[method: string, path: RegExp]> = [
    ["POST", /^\/workflows\/([^/]+)\/run$/],
    ["GET", /^\/workflows\/([^/]+)\/runs\/[^/]+$/],
  ];
  const keyedMay = (method: string, path: string, workflow: string) =>
    KEYED_ROUTES.some(([m, re]) => {
      const segment = m === method ? re.exec(path)?.[1] : undefined;
      if (segment === undefined) return false;
      try {
        return decodeURIComponent(segment) === workflow;
      } catch {
        return false;
      }
    });
  /** The sign-in routes: open to anyone, since signing in is how a visitor
   *  gets a credential (src/visitors.ts). */
  const VISITOR_OPEN_READ = /^\/visitors(?:\/challenge|\/lnurl|\/upgrade-to-peel)?$/;
  const VISITOR_SESSION_PATH = "/visitors/session";
  /** A worker with no Sphinx address withdraws (plans/browser-workers.md):
   *  open as the sign-in is, since the visitor's session and their key's
   *  signature are what it checks. */
  const VISITOR_WITHDRAW_PATH = "/visitors/withdraw";
  /** Self-serve web-to-Peel upgrade: visitor-authenticated and browser-key signed. */
  const VISITOR_UPGRADE_PATH = "/visitors/upgrade-to-peel";
  /** Peel's link (plans/people-and-hosts.md §2.1): open to anyone, since a
   *  link challenge and the key's signature over it are the credential. */
  const PEEL_POSTS = new Set(["/people/link", "/people/token"]);
  /** A device's pairing (src/devices.ts): open to anyone, since the code an
   *  admin types and the poll handle strut signed are the credential. */
  const PAIR_POSTS = new Set(["/devices/pair", "/devices/pair/token"]);
  const PEEL_CHALLENGE_PATH = "/people/challenge";
  /** The requests of a token Peel holds on a link made as an admin's
   *  (`AccountLink.role`), marked in the gate as it reads the link. */
  const linkedAdmins = new WeakSet<Request>();
  app.use("*", async (c, next) => {
    const path = c.req.path;
    const read = c.req.method === "GET" || c.req.method === "HEAD";
    // `/public/*` (src/public-routes.ts): what a person made public, served
    // from the surface alone, so open to anyone — reads and a browser's
    // preflight for them.
    const open = read
      ? path === "/health" || path === "/llms.txt" || (serveUi && UI_FILE.test(path)) || (!!serveRef && path === SERVE_IMAGE_PATH) || carriesFileToken(c) || !!catalogTokenOf(c) || publicPackageRead(c) || (!!indexConfig && INDEX_READ.test(path)) || PUBLIC_PATH.test(path) || !!channelTicketOf(c) || !!deviceTokenOf(c) || VISITOR_OPEN_READ.test(path) || path === PEEL_CHALLENGE_PATH
      : (path === "/auth/session" && (c.req.method === "POST" || c.req.method === "DELETE")) || (path === VISITOR_SESSION_PATH && (c.req.method === "POST" || c.req.method === "DELETE")) || (path === VISITOR_WITHDRAW_PATH && c.req.method === "POST") || (path === VISITOR_UPGRADE_PATH && (c.req.method === "POST" || c.req.method === "DELETE")) || (!!indexConfig && (((path === INDEX_MCP || INDEX_POSTS.has(path)) && c.req.method === "POST") || indexKeptSend(c.req.method, path))) || (c.req.method === "OPTIONS" && (PUBLIC_PATH.test(path) || VISITOR_OPEN_READ.test(path) || path === VISITOR_SESSION_PATH || path === VISITOR_WITHDRAW_PATH || path === VISITOR_UPGRADE_PATH)) || (c.req.method === "POST" && (PUBLIC_POST.test(path) || PEEL_POSTS.has(path) || PAIR_POSTS.has(path))) || (!!serveRef && c.req.method === "POST" && path === "/serve/sync");
    // A load test's person whose test was deleted (src/tests.ts): a session
    // they started before it was cleared opens nothing; signing in again
    // starts a new one.
    if (path !== VISITOR_SESSION_PATH && tests.anyCleared()) {
      const visitor = visitorOf(c);
      if (visitor && tests.clearedSession(visitor.actor, visitor.exp, VISITOR_SESSION_DAYS * 86_400_000)) {
        return c.json({ error: "unauthorized: this session's load test was deleted — sign in again" }, 401);
      }
    }
    if (open) return next();
    // An outside agent's turn (src/turn-doors.ts): its token opens its own
    // door while the turn lasts, and nothing else.
    if (turnDoors.doorOf(path, c.req.header("authorization"))) return next();
    // A person token Peel holds for a link (plans/people-and-hosts.md §2.1)
    // names the account it stands on: it holds while that account is still
    // linked to its actor, and not a request longer.
    // The link's role rides along: an admin's link makes the request an
    // admin's for the proposals only an admin accepts.
    const person = personOf(c);
    if (person?.account) {
      const account = parseAccount(person.account);
      const link = account ? await people.linkOf(account) : undefined;
      if (link?.actor !== person.actor) {
        return c.json({ error: `unauthorized: ${person.account} is no longer linked to ${person.actor} here — link Peel again` }, 401);
      }
      if (link.role === "admin") linkedAdmins.add(c.req.raw);
    }
    // A person token minted for the apps alone (`POST /peers/tokens { apps:
    // true }`): the apps, as a member's session opens them (`appsTokenMay`),
    // and nothing else. Past this it is a person token like any other, so
    // its `/mcp` is an app's `step_run` alone, as the person it names.
    if (person?.apps && !appsTokenMay(c.req.method, path)) {
      return c.json({ error: "forbidden: this person token opens the apps here and nothing else" }, 403);
    }
    // Minted for apps by name (`{ apps: [...] }`): of the apps, those
    // alone — every route that names one (its versions, its files and
    // document, its channel ticket); `GET /apps` lists them alone and the
    // app door takes their identities alone (`namedAppsOf`).
    const named = tokenApps(person);
    if (named) {
      const app = appNamedBy(path);
      if (app !== undefined && !named.includes(apps.nameOf(app))) {
        return c.json({ error: `forbidden: this person token opens ${named.join(", ")} here and nothing else` }, 403);
      }
    }
    // A token on a link reads what Peel reads and its person's own, an
    // admin's link the same (`LINK_READS`); what it may POST is below, as
    // for any person token.
    if (person?.account && read) {
      const refused = await linkRefusal(c, person.actor);
      if (refused) return refused;
    }
    // A PAIRED DEVICE (src/devices.ts, auth.ts "Paired devices"): its token
    // holds while the device is still paired with the app it names, not a
    // request longer, and opens `POST /mcp` alone — a host's call, host
    // `device`, as the device, to that app's `hosts.device` steps.
    const paired = pairedOf(c);
    if (paired) {
      const link = await people.linkOf(deviceAccount(paired.device));
      if (!link || link.actor !== deviceActor(paired.device) || link.host !== paired.app) {
        return c.json({ error: `unauthorized: this device is no longer paired with ${paired.app} here — pair it again` }, 401);
      }
      if (c.req.method !== "POST" || path !== "/mcp") {
        return c.json({ error: "forbidden: a paired device calls the steps its app lets devices call (POST /mcp) and nothing else" }, 403);
      }
      hostCalls.set(c.req.raw, { host: DEVICE_HOST, account: deviceAccount(paired.device), person: { actor: link.actor, linked: true }, app: paired.app });
      return next();
    }
    // A WORKFLOW key (src/workflow-keys.ts): its workflow's launch and the
    // runs it started, read back, and nothing else, reads included. Bearer
    // only: a key a server holds never rides in a URL.
    const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    const keyed = bearer ? await keys.check(bearer) : undefined;
    if (keyed) {
      if (!keyedMay(c.req.method, path, keyed.workflow)) {
        return c.json({ error: `forbidden: a workflow key starts "${keyed.workflow}" and reads the runs it started — nothing else` }, 403);
      }
      keyedCalls.set(c.req.raw, keyed);
      return next();
    }
    // A HOST key (plans/jamie-in-tribes.md §5.1): `HOST_ROUTES` alone, as the
    // person its `x-strut-account` names. Read here once: `resolveActor`
    // answers that person when the account is linked, and nobody else.
    const host = hostOf(c);
    if (host) {
      if (!hostMay(c.req.method, path)) {
        return c.json({ error: "forbidden: a host key launches turns of its own conversations as the person it names, reads them and their proposals, decides those proposals, says who it is and reads its places, and calls the tools an app lets it call (POST /mcp) — nothing else" }, 403);
      }
      const raw = c.req.header(ACCOUNT_HEADER);
      const account = raw === undefined ? undefined : parseAccount(raw);
      if (raw !== undefined && account?.kind !== host.name) {
        return c.json({ error: `${ACCOUNT_HEADER} must be "${host.name}:<key>": an account of the kind this host vouches for` }, 400);
      }
      const person = account ? await people.actorOf(account) : undefined;
      hostCalls.set(c.req.raw, { host: host.name, ...(account ? { account } : {}), ...(person ? { person } : {}) });
      // What the speaker goes by there, as they wrote it
      // (plans/people-and-hosts.md §1): kept as `self`, on the account when
      // it is linked, else as its key's own actor's name.
      const named = c.req.header(ACCOUNT_NAME_HEADER);
      if (named !== undefined) {
        if (!account) return c.json({ error: `${ACCOUNT_NAME_HEADER} is the name of the account ${ACCOUNT_HEADER} names: send both` }, 400);
        let name: string;
        try {
          name = decodeURIComponent(named);
        } catch {
          return c.json({ error: `${ACCOUNT_NAME_HEADER} must be percent-encoded UTF-8` }, 400);
        }
        await people.setAccountName(account, name).catch((err) => console.error(`[people] ${accountText(account)}'s name was not kept:`, err));
      }
      return next();
    }
    // The page of an app look (auth.ts `lookRequest`): an app and its calls,
    // an admin's too, and no other route.
    if (inProcessOf(c)?.look) {
      if (memberMay(c.req.method, path)) return next();
      return c.json({ error: "forbidden: a look opens the apps here and nothing else" }, 403);
    }
    if (memberOnly(c) || inProcessOf(c)?.scope === "member") {
      if (memberMay(c.req.method, path)) return next();
      return c.json({ error: "forbidden: a member's session opens the apps here and nothing else; ask an admin for the rest" }, 403);
    }
    if (visitorOnly(c)) {
      if (visitorMay(c.req.method, path)) return next();
      return c.json({ error: "forbidden: a visitor's session opens this server's public apps and nothing else" }, 403);
    }
    if (!carriesApiKey(c) && !carriesPeerKey(c) && !personOf(c)) return unauthorized(c);
    if (!read) {
      const scope = await scopeOf(c);
      const post = c.req.method === "POST";
      const personPost = scope === "peer:person" && (path === "/mcp" || path === "/packages/releases" || VOICE_POSTS.has(path) || (homeRole === "box" && HOME_POSTS.has(path)) || PROPOSAL_DECIDE.test(path) || CONVERSATION_POSTS.has(path) || path === "/people/places" || CHANNEL_TICKET_POST.test(path) || path === "/tests");
      const personPut = scope === "peer:person" && c.req.method === "PUT" && path === "/people/photo";
      const personDelete = scope === "peer:person" && c.req.method === "DELETE" && (PERSON_PLACE.test(path) || TEST_ONE.test(path));
      if (isPeerScope(scope) && !personPut && !personDelete && !(post && (PEER_POST.test(path) || path === "/packages/subscriptions/sync" || personPost))) {
        return c.json({ error: "forbidden: a peer may read, launch a run, control a run a peer launched, and ask this strut server to sync its subscriptions; a person's token may also call an app's step_run on /mcp, mint an app's channel ticket, start or join a voice call, decide the proposals it made, change or fork its conversations, link or remove its places, update its synced profile photo (PUT /people/photo), and push a package release (POST /packages/releases) where the box takes its members' pushes, and an admin's link starts and deletes a load test (/tests)" }, 403);
      }
    }
    return next();
  });

  // ── Sessions (auth.ts "Sessions") ──────────────────────────────────────

  // The login. A matching key buys an HttpOnly cookie for `STRUT_SESSION_HOURS`
  // naming who signed in; the page never sees the key again. A wrong key
  // is a 401 after a pause — the one route that takes guesses. With no
  // key configured there is nothing to sign in to.
  app.post("/auth/session", async (c) => {
    if (!bootEnv()["STRUT_API_KEY"]) return c.json({ error: "STRUT_API_KEY is not set: nothing to sign in to" }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { key?: unknown; actor?: unknown; ticket?: unknown; embed_origin?: unknown };
    // A host's sign-in ticket (auth.ts "Sign-in tickets"): the same cookie,
    // naming the ticket's actor — never a field beside it. No pause: a
    // ticket is signed, so there is nothing to guess. `embed_origin`: the
    // host origin the ticket arrived beside, which the session keeps as the
    // host that frames it (auth.ts "The host that frames it").
    if (body.ticket !== undefined) {
      const redeemed = typeof body.ticket === "string" ? redeemSignInTicket(body.ticket.trim(), undefined, undefined, body.embed_origin) : undefined;
      if (!redeemed) return c.json({ error: "unauthorized: this sign-in ticket has expired, was already used, or is not this strut's" }, 401);
      // A visitor's (plans/app-repos.md §5.3, `ticket`): its own cookie, and
      // the token, which a page framed by another site keeps and sends as a
      // bearer (ruled 4).
      if (redeemed.session.role === "visitor") {
        if (redeemed.session.actor) await joinTest(c, redeemed.session.actor);
        c.header("set-cookie", visitorSessionCookie(redeemed.token, redeemed.session.exp, isSecureRequest(c)));
        return c.json({ ...redeemed.session, token: redeemed.token });
      }
      c.header("set-cookie", sessionCookie(redeemed.token, redeemed.session.exp, isSecureRequest(c)));
      return c.json(redeemed.session);
    }
    const key = typeof body.key === "string" ? body.key : "";
    const actor = typeof body.actor === "string" ? body.actor.trim() : "";
    if (body.actor !== undefined && (typeof body.actor !== "string" || actor.length > 120 || /[\r\n]/.test(actor))) {
      return c.json({ error: "actor must be a short string" }, 400);
    }
    const issued = key ? issueSession(key, actor || undefined) : undefined;
    if (!issued) {
      await new Promise((r) => setTimeout(r, 500));
      return c.json({ error: "unauthorized: that is not STRUT_API_KEY" }, 401);
    }
    c.header("set-cookie", sessionCookie(issued.token, issued.session.exp, isSecureRequest(c)));
    return c.json(issued.session);
  });

  // The session this request spends, for the UI to show who is signed in
  // and as what (`role`: a host's ticket's; none for the key login); 404
  // for a request the key or nothing authenticated. A token on a link has
  // none, and is told what this page is to it: a member's.
  app.get("/auth/session", (c) => {
    const person = personOf(c);
    const session = person?.account ? { actor: person.actor, role: "member", exp: person.exp } : (sessionOf(c) ?? visitorOf(c));
    return session ? c.json(session) : c.json({ error: "no session" }, 404);
  });

  // Sign out: the cookie is cleared. The token itself stays valid until
  // its expiry — it is stateless — but no browser holds it any more.
  app.delete("/auth/session", (c) => {
    c.header("set-cookie", sessionCookie(undefined, 0, isSecureRequest(c)));
    return c.body(null, 204);
  });

  // A SIGN-IN TICKET (auth.ts "Sign-in tickets"): a host's server, holding
  // the key, signs one person into the UI it frames as `?ticket=` — good
  // once, for a minute. A `full` caller mints it (the gate keeps a peer, a
  // person token and a member off every POST but theirs); the actor and
  // the role are the host's to name, as with `x-strut-actor` beside the
  // key. No role is a member's (plans/member-rights.md): a host that does
  // not say signs nobody in with the console. A `name` is the person's as
  // the host knows them, kept as a host's (plans/people-and-hosts.md §1).
  app.post("/auth/ticket", async (c) => {
    if (!bootEnv()["STRUT_API_KEY"]) return c.json({ error: "STRUT_API_KEY is not set: nothing to sign in to" }, 400);
    const body = await c.req.json<{ actor?: unknown; role?: unknown; name?: unknown }>().catch(() => ({}) as { actor?: unknown; role?: unknown; name?: unknown });
    const actor = typeof body.actor === "string" ? body.actor.trim() : "";
    if (!actor || actor.length > 120 || /[\r\n]/.test(actor)) {
      return c.json({ error: "actor is required: a short string, the person the ticket signs in" }, 400);
    }
    const role = body.role ?? "member";
    if (!isRole(role)) return c.json({ error: 'role must be "admin", "member" or "visitor": an admin runs this strut server, a member uses its apps, a visitor uses its public apps as itself' }, 400);
    if (body.name != null && typeof body.name !== "string") return c.json({ error: "name must be a string: the person's name, one line, at most 80 characters" }, 400);
    const minted = signInTicket(actor, role)!;
    if (typeof body.name === "string") await people.setName(actor, body.name, "host").catch((err) => console.error(`[people] ${actor}'s name was not kept:`, err));
    c.header("cache-control", "no-store");
    return c.json({ ticket: minted.ticket, expiresAt: minted.exp });
  });

  // ── People (plans/people-and-hosts.md §1; src/people.ts) ───────────────
  // The names of a list of people, for strut's own UI to show in place of
  // their actors: each actor asked, with `name` when one is kept. An
  // admin's read (full scope); an app's page asks `people/names`.
  app.get("/people", async (c) => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: people's names are an admin's read (an app's page asks people/names)" }, 403);
    const actors = c.req.queries("actor") ?? [];
    if (actors.length > PEOPLE_READ_MAX) return c.json({ error: `at most ${PEOPLE_READ_MAX} actors at a time (?actor=…&actor=…), not ${actors.length}` }, 400);
    if (actors.some((a) => !a || a.length > 512)) return c.json({ error: "each actor is 1 to 512 characters" }, 400);
    return c.json({ people: await people.names(actors) });
  });

  // A person's linked accounts (plans/people-and-hosts.md §2.1), for a host
  // that links Peel in its own settings (Stadeum's Your settings): list,
  // a challenge for Peel to sign, and unlink, over the capability Jamie's
  // Connect reaches through `account/*`. For the request's actor:
  // `x-strut-actor` beside the key, or an admin's own session. Full scope
  // alone, as `GET /people`. No `:actor` segment: it would collide with
  // `/people/places/:host/:key`.
  /** The `accounts` capability for this request: a challenge names strut's
   *  address as the request reached it (`STRUT_PUBLIC_URL`, else its origin),
   *  for Peel to post to. The app door's bag carries the same. */
  const requestAccounts = (c: Context) => accountsCapability(people, { base: baseOfRequest(c), host: boxHost(c) }, { jamieConnect });
  /** The person a `/people/accounts` route answers for, or the refusal. */
  const accountsActor = async (c: Context): Promise<string | Response> => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: a person's linked accounts are a host's call with the key, or an admin's own" }, 403);
    return (await resolveActor(c)) ?? c.json({ error: "no actor: name the person with x-strut-actor beside the key" }, 400);
  };
  app.get("/people/accounts", async (c) => {
    const actor = await accountsActor(c);
    if (actor instanceof Response) return actor;
    return c.json({ links: await requestAccounts(c).links(actor) });
  });
  app.get("/people/accounts/lookup", async (c) => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: account lookup is a host's read with the key, or an admin's own" }, 403);
    const raw = c.req.query("account");
    const account = parseAccount(raw);
    if (!account) return c.json({ error: `"${raw ?? ""}" is not an account: <kind>:<key>, such as sphinx:<66 hex>` }, 400);
    const link = await people.linkOf(account);
    if (!link) return c.json({ linked: false });
    return c.json({
      linked: true,
      actor: link.actor,
      ...(link.role ? { role: link.role } : {}),
      ...(link.name ? { name: link.name } : {}),
      ...(link.address ? { address: link.address } : {}),
      ...(link.photoUrl ? { photoUrl: link.photoUrl } : {}),
      at: link.at,
    });
  });
  app.post("/people/accounts", async (c) => {
    const actor = await accountsActor(c);
    if (actor instanceof Response) return actor;
    const raw = (await c.req.json().catch(() => null)) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return c.json({ error: "the body is JSON: { account, role?, name?, address? }" }, 400);
    }
    const body = raw as Record<string, unknown>;
    const account = parseAccount(body["account"]);
    if (!account) return c.json({ error: `"${typeof body["account"] === "string" ? body["account"] : ""}" is not an account: <kind>:<key>, such as sphinx:<66 hex>` }, 400);
    const role = body["role"] ?? "member";
    if (role !== "admin" && role !== "member") {
      return c.json({ error: 'role must be "admin" or "member": an admin runs this strut server, a member uses its apps' }, 400);
    }
    if (body["name"] != null && typeof body["name"] !== "string") {
      return c.json({ error: "name must be a string: the account's own name, as its holder wrote it" }, 400);
    }
    if (body["address"] != null && !accountAddress(account, body["address"])) {
      return c.json(
        {
          error:
            account.kind === "sphinx"
              ? "address must be where this account is reached: <its key>_<the LSP's key>_<scid>"
              : "address must be 1 to 300 printable characters with no space",
        },
        400,
      );
    }
    const was = await people.linkOf(account);
    if (was && was.actor !== actor) {
      return c.json({ error: `linked_elsewhere: ${accountText(account)} is linked to another person here — they remove it from their settings first (Jamie's Connect on a strut with no host settings)` }, 409);
    }
    const link = await people.link(account, actor, {
      name: body["name"] !== undefined ? body["name"] : was?.name,
      address: body["address"] !== undefined ? body["address"] : was?.address,
      ...(was?.photoUrl ? { photoUrl: was.photoUrl } : {}),
      ...(was?.host ? { host: was.host } : {}),
      ...(role === "admin" ? { role: "admin" } : {}),
    });
    return c.json({ link });
  });
  app.post("/people/accounts/challenge", async (c) => {
    const actor = await accountsActor(c);
    if (actor instanceof Response) return actor;
    // The role is the host's to name, as on a sign-in ticket: none is a
    // member's. The link Peel makes with the challenge keeps it.
    const body = (await c.req.json().catch(() => null)) as { role?: unknown } | null;
    const role = body?.role ?? "member";
    if (role !== "admin" && role !== "member") return c.json({ error: 'role must be "admin" or "member": an admin runs this strut server, a member uses its apps' }, 400);
    try {
      const offer = await requestAccounts(c).challenge(actor, { admin: role === "admin" });
      c.header("cache-control", "no-store");
      return c.json(offer);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("no_secret:")) return c.json({ error: err.message }, 503);
      throw err;
    }
  });
  app.delete("/people/accounts/:account", async (c) => {
    const actor = await accountsActor(c);
    if (actor instanceof Response) return actor;
    const account = c.req.param("account");
    if (!parseAccount(account)) return c.json({ error: `"${account}" is not an account: <kind>:<key>, such as sphinx:<66 hex>` }, 400);
    return c.json({ removed: await requestAccounts(c).unlink(actor, account) });
  });

  // ── Hosts: places (plans/jamie-in-tribes.md §5.4; src/people.ts) ───────
  // A person links an account through Peel (`POST /people/link`, below with
  // the visitors' sign-in), and a place with the token Peel then holds
  // (`/people/places`, below). A host says who and where it is, reads its
  // places, and drops one it no longer answers in. A host key's routes alone.
  const hostRoute = (c: Context): string | Response =>
    hostCalls.get(c.req.raw)?.host ?? c.json({ error: "forbidden: a host's route — it takes a host key (STRUT_HOST_KEYS)" }, 403);
  /** The key a host names, bare or as `<kind>:<key>` of its own kind. */
  const hostKeyOf = (host: string, raw: unknown) =>
    accountKey(host, typeof raw === "string" && raw.startsWith(`${host}:`) ? raw.slice(host.length + 1) : raw);

  // Who the host is on its medium (handed to Peel, which approves its join
  // of a private tribe), and the hook a change to its places is nudged on.
  // The daemon sends it at every start. It is answered strut's public
  // address (`base`, the `url` a link challenge hands Peel) to link back
  // to: never the request's origin, since a host reaches strut on the
  // box network (plans/tribe-cards-from-a-box.md §1).
  app.put("/hosts/me", async (c) => {
    const host = hostRoute(c);
    if (host instanceof Response) return host;
    const body = (await c.req.json().catch(() => null)) as { account?: unknown; hook?: unknown } | null;
    const key = hostKeyOf(host, body?.account);
    if (!key) return c.json({ error: `account is this host's own ${host} account: <key> or ${host}:<key>` }, 400);
    let hook: string;
    try {
      hook = parseCallback({ url: body?.hook }).url;
    } catch {
      hook = "";
    }
    if (!hook || hook.length > 2_000) return c.json({ error: "hook is an http(s) URL, at most 2,000 characters: where strut tells this host its places changed" }, 400);
    const self = await people.setHost(host, { kind: host, key }, hook);
    return c.json({ name: self.name, account: self.account, at: self.at, ...(opts.publicUrl ? { base: opts.publicUrl.replace(/\/+$/, "") } : {}) });
  });

  // Its places, every linker's: the host joins each and leaves the rest.
  app.get("/hosts/places", async (c) => {
    const host = hostRoute(c);
    if (host instanceof Response) return host;
    return c.json({ places: await people.hostPlaces(host) });
  });

  // A place it no longer answers in: removed from the tribe, or a link it
  // couldn't join.
  app.delete("/hosts/places/:key", async (c) => {
    const host = hostRoute(c);
    if (host instanceof Response) return host;
    return c.json({ removed: await people.unlinkPlace(host, c.req.param("key")) });
  });
  // ── Workflows ────────────────────────────────────────────────────────────

  app.get("/workflows", async (c) => {
    // The workspace lists what it stores; the run store decorates with each
    // workflow's newest run time. Composed here so neither layer reads the
    // other's records. `?q=` filters like the sidebar: every word must hit
    // the name, the category or the description; name hits rank first.
    const workflows = searchWorkflows(await workspace.listWorkflows(), c.req.query("q") ?? "");
    const decorated = await Promise.all(
      workflows.map(async (w) => {
        const lastRunAt = await store.lastRunAt(w.name);
        return lastRunAt != null ? { ...w, lastRunAt } : w;
      }),
    );
    return c.json(decorated);
  });

  // A publish over HTTP carries its contract as the YAML's `claims:` block
  // (or `claims` beside `steps`) — a PERSON's publish, stamped like the
  // Claims panel's edits. What the block NAMES is validated before the
  // publish where a claims layer exists, so a broken contract blocks it the
  // way a YAML error does; its shape is the workspace's own check. A block
  // that does not even parse is left to the publish, whose refusal carries
  // the workspace's fuller message.
  const httpContract = async (body: { yaml?: string; claims?: ClaimsBlock }): Promise<{ contract?: ClaimsBlock; error?: string }> => {
    if (!claimsAuthoring) return {};
    let contract: ClaimsBlock | undefined;
    try {
      contract = body.yaml ? claimsBlockOf(body.yaml) : readClaimsBlock({ claims: body.claims });
    } catch {
      return {};
    }
    if (!contract) return {};
    const invalid = await claimsAuthoring.validateClaimsArg(contract, PERSON);
    return invalid ? { error: `Nothing was published — fix the claims first. ${invalid.error}` } : { contract };
  };

  /** A version published over HTTP is `api`, or `ui` when the web UI says so
   *  — the only source a request may name (`seed` etc. are other doors'). */
  const httpPublishOptions = (source: string | undefined, actor: string | undefined): PublishOptions => ({
    source: source === "ui" ? "ui" : "api",
    ...(actor ? { actor } : {}),
  });

  app.post("/workflows", async (c) => {
    const body = await c.req.json<{
      name: string;
      steps?: any[];
      input?: InputBlock;
      params?: Record<string, unknown>;
      claims?: ClaimsBlock;
      sealed?: boolean;
      peer?: boolean | PeerOpen;
      yaml?: string;
      description?: string;
      category?: string;
      source?: string;
    }>();

    if (!body.name) return c.json({ error: "name is required" }, 400);
    const { contract, error: contractError } = await httpContract(body);
    if (contractError) return c.json({ error: contractError }, 400);

    const actor = await resolveActor(c);
    const opts = httpPublishOptions(body.source, actor);
    let result;
    try {
      if (body.yaml) {
        result = await workspace.createWorkflow(body.name, body.yaml, body.description, body.category, undefined, opts);
      } else if (body.steps) {
        result = await workspace.createWorkflow(
          body.name,
          {
            steps: body.steps,
            ...(body.input != null ? { input: body.input } : {}),
            ...(body.params != null ? { params: body.params } : {}),
            ...(body.claims != null ? { claims: body.claims } : {}),
            ...(body.sealed != null ? { sealed: body.sealed } : {}),
            ...(body.peer != null ? { peer: body.peer } : {}),
          },
          body.description,
          body.category,
          undefined,
          opts,
        );
      } else {
        return c.json({ error: "either steps or yaml is required" }, 400);
      }
    } catch (err) {
      // What the workspace refuses (an unquoted template, a bad `input:`
      // block) is the author's to fix — hand the message back, not a 500.
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    await adoptWorkflow(result.name, actor);
    await rebuildRegistry();
    const applied = contract ? await claimsAuthoring!.applyClaimsArg({ kind: "workflow", name: result.name }, contract, PERSON) : undefined;

    return c.json(
      {
        ok: true,
        workflow: result.name,
        version: result.version,
        active: result.version,
        renamed: result.name !== body.name,
        requested: body.name,
        ...(applied ? { claims: applied } : {}),
      },
      201,
    );
  });

  // Export a workflow and, recursively, every workflow its subflow steps
  // name, as one bundle (src/workflow-bundle.ts).
  app.get("/workflows/:name/export", async (c) => {
    try {
      return c.json(await exportBundle(workspace, c.req.param("name")));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // Import a bundle: `mode` "skip" (default) leaves a name already here
  // alone; "version" publishes it as the next version. One result per workflow.
  app.post("/workflows/import", async (c) => {
    const body = await c.req.json<{ bundle?: unknown; mode?: string }>();
    let bundle;
    try {
      bundle = parseBundle(body.bundle);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const actor = await resolveActor(c);
    const opts = httpPublishOptions("ui", actor);
    const results = await importBundle(
      {
        getWorkflowMetadata: (n) => workspace.getWorkflowMetadata(n),
        getWorkflowSource: (n, v) => workspace.getWorkflowSource(n, v),
        publishWorkflow: (n, v, y, d, cat) => workspace.publishWorkflow(n, v, y, d, cat, undefined, opts),
      },
      bundle,
      body.mode === "version" ? "version" : "skip",
    );
    for (const r of results) if (r.status === "created") await adoptWorkflow(r.name, actor);
    await rebuildRegistry();
    return c.json({ results });
  });

  app.get("/workflows/:name", async (c) => {
    const name = c.req.param("name");
    const meta = await workspace.getWorkflowMetadata(name);
    if (!meta) return c.json({ error: `Workflow "${name}" not found` }, 404);
    return c.json(meta);
  });

  // Every run executing in THIS process, across workflows — the sidebar's
  // running dot. Read off the controllers map, so it is cheap to poll; a run
  // cut off by a crash has no controller and is not listed.
  app.get("/runs/active", (c) =>
    c.json([...controllers.values()].map((r) => ({
      workflow: r.workflow,
      runId: r.runId,
      state: r.state,
      ...(r.parent ? { parentRunId: r.parent.runId } : {}),
      ...liveJob(r),
    }))),
  );

  /** `value` from the run as `by` reads it: every secret its steps made
   *  (`StepDef.secretOutput`) blanked, unless `by` launched the run
   *  (src/run-secrets.ts `launchedBy`). `events`: the log, when the caller read it. */
  const asReadBy = async <T>(workflow: string, runId: string, by: { actor?: string; app?: { name: string } } | undefined, value: T, events?: RunEvent[]): Promise<T> => {
    const log = events ?? (await store.getRunEvents(workflow, runId).catch(() => [] as RunEvent[]));
    const secrets = runSecrets(log, registry);
    return secrets.size && !launchedBy(log, by, apps.nameOf) ? blankSecrets(value, secrets) : value;
  };
  /** Who reads a run over HTTP, for its secrets: undefined for the
   *  deployment key's equal, who reads them all; else the request's actor,
   *  who reads them in a run they launched (`asReadBy`). */
  const httpReader = async (c: Context): Promise<{ actor?: string } | undefined> => {
    if ((await scopeOf(c)) === "full") return undefined;
    const actor = await resolveActor(c);
    return actor ? { actor } : {};
  };

  // A page of the workflow's runs, newest first: `?limit=` (50, at most 500)
  // after `?before=<runId>`, the last row of the page before (`runsPage`).
  // A workflow on a swarm has thousands of runs, and each row is a summary
  // read from its own file, so only the page's are read — and those passed
  // over: a trial's runs are left out but for `?trials=1` (`leftOutTrial`),
  // read past until the page is full, so a short page still means no more.
  app.get("/workflows/:name/runs", async (c) => {
    const name = c.req.param("name");
    const q = { limit: c.req.query("limit"), before: c.req.query("before") };
    const all = await store.listRuns(name);
    const trials = c.req.query("trials") === "1";
    const summaries = new Map<string, RunSummary | null>();
    const summaryOf = async (runId: string) => {
      if (!summaries.has(runId)) summaries.set(runId, await store.getRunSummary(name, runId));
      return summaries.get(runId)!;
    };
    const isWork = async (runId: string) => {
      const live = controllers.get(`${name}/${runId}`);
      const summary = live ? null : await summaryOf(runId);
      return !leftOutTrial(live ? { trial: live.trial } : (summary ?? (await store.getRunStart(name, runId).catch(() => null))), { person: true }, trials);
    };
    // A link's token lists its person's own, of the newest `RUN_LIST_MAX_LIMIT` runs.
    const linked = personOf(c);
    const page = linked?.account
      ? await runsPageWhere(all, q, async (runId) => (await isWork(runId)) && (await linkRun(name, runId, linked.actor)), RUN_LIST_MAX_LIMIT)
      : trials
        ? runsPage(all, q)
        : await runsPageWhere(all, q, isWork);
    const reader = await httpReader(c);
    const runs = await Promise.all(page.map(async (runId) => {
      const summary = await summaryOf(runId);
      if (!summary) return { runId, workflow: name, status: liveStatus(name, runId), ...liveJob(controllers.get(`${name}/${runId}`)) };
      return reader ? asReadBy(name, runId, reader, summary) : summary;
    }));
    return c.json(runs);
  });

  app.get("/workflows/:name/runs/:runId", async (c) => {
    const { name, runId } = c.req.param();
    // A workflow key reads the runs it started (src/workflow-keys.ts), and
    // for any other run hears what it would hear for no run at all.
    const keyed = keyedCalls.get(c.req.raw);
    if (keyed && (await store.getRunStart(name, runId).catch(() => null))?.workflowKey !== keyed.id) {
      return c.json({ error: `Run "${runId}" not found for workflow "${name}"` }, 404);
    }
    const reader = await httpReader(c);
    const summary = await store.getRunSummary(name, runId);
    if (summary) return c.json(reader ? await asReadBy(name, runId, reader, summary) : summary);
    // No run.json — in-flight, or orphaned before finalize (crash/restart).
    // The event log is durable per-step, so serve a summary reconstructed
    // from it (`partial: true` is the discriminator) instead of a 404: a
    // 17-hour run that dies mid-generation must not cost its whole report.
    const events = await store.getRunEvents(name, runId);
    const partial = summarizeFromEvents(name, runId, events, liveStatus(name, runId));
    if (!partial) {
      return c.json({ error: `Run "${runId}" not found for workflow "${name}"` }, 404);
    }
    return c.json(reader ? await asReadBy(name, runId, reader, partial, events) : partial);
  });

  /** An event as the run read endpoints serve it: an agent session (can be
   *  megabytes) becomes a `transcript` link to fetch, never inline. */
  const withTranscriptLink = (workflow: string, e: RunEvent) => {
    if (!e.messages) return e;
    const { messages: _, ...rest } = e;
    return { ...rest, transcript: transcriptUrl(workflow, e.runId, e.path) };
  };

  app.get("/workflows/:name/runs/:runId/events", async (c) => {
    const { name, runId } = c.req.param();
    // An archived log is restored by this read; a bucket that cannot give
    // it back is said so, never served as an empty run.
    const events = await store.getRunEvents(name, runId).catch((err) => {
      if (err instanceof RunArchiveError) return err;
      throw err;
    });
    if (events instanceof RunArchiveError) return c.json({ error: events.message }, 503);
    if (!events.length && !archive) {
      // A log an archive holds, on a strut that has none now (its bucket
      // was unset, or its data moved here): say so, not "no events".
      const held = (await store.getRunSummary(name, runId))?.parts?.log?.archive;
      if (held) return c.json({ error: `The log of run ${runId} of "${name}" is in a run archive (${held.key}), and this strut has no archive configured (STRUT_ARCHIVE_S3_BUCKET)` }, 503);
    }
    const served = events.map((e) => withTranscriptLink(name, e));
    const reader = await httpReader(c);
    return c.json(reader ? await asReadBy(name, runId, reader, served, events) : served);
  });

  // A run's declared deliverables (plans/jobs.md §3), resolved as the run
  // callback resolves them — for a host that missed the callback.
  app.get("/workflows/:name/runs/:runId/artifacts", async (c) => {
    const { name, runId } = c.req.param();
    const summary = await store.getRunSummary(name, runId);
    if (!summary) return c.json({ error: `Run "${runId}" of "${name}" has no summary yet` }, 404);
    const refs = (await artifactRefs(runId, summary.output, summary.job)) ?? [];
    return c.json({ workflow: name, runId, ...(summary.job ? { job: summary.job } : {}), artifacts: refs });
  });

  // What one run proposed (plans/proposals.md §6) — the `run.end` field's
  // twin, for a host that missed the callback. Read from the records, so a
  // run still going lists what it has proposed so far.
  app.get("/workflows/:name/runs/:runId/proposals", async (c) => {
    const { name, runId } = c.req.param();
    const scope = await scopeOf(c);
    const actor = await resolveActor(c);
    const proposals = (await listProposals(proposalsRoot(dataDir), { runId, viewer: { scope, ...(actor ? { actor } : {}) } })).filter((p) => p.by.workflow === name).map(briefOf);
    return c.json({ workflow: name, runId, proposals });
  });

  /** One agent session by step path — what the transcript route serves and
   *  `run/transcript` (the runs capability below) returns — or why not. */
  const readTranscript = async (
    workflow: string,
    runId: string,
    path: string,
    full: boolean,
    runs: Pick<RunStore, "getRunEvents"> = store,
  ): Promise<{ messages: unknown[]; full?: true } | { error: string }> => {
    const events = await runs.getRunEvents(workflow, runId);
    const end = events.filter((e) => e.type === "step.end" && e.path === path && e.messages).pop();
    if (!end) return { error: `No transcript at "${path}" in run "${runId}"` };
    const at = (end.output as { session?: { id?: unknown; offset?: unknown } } | null | undefined)?.session;
    if (!full || typeof at?.id !== "string" || typeof at.offset !== "number") return { messages: end.messages! };
    const thread = sessionsInjected ? null : await sessionStore.load(at.id).catch(() => null);
    if (!thread) return { error: `Session "${at.id}" is gone` };
    const [system, ...turn] = end.messages!;
    return { messages: [system, ...thread.messages.slice(0, at.offset), ...turn], full: true };
  };

  // One agent session from a run, by step path (`wf/review`, a sub-agent's
  // `wf/review/003-agent`): the `messages` of that path's last `step.end`,
  // as a bare JSON array. What the run callback's `transcripts` point at, so
  // a host copies each transcript byte-for-byte without parsing `/events`.
  //
  // A session turn (plans/agent-sessions.md) recorded its system prompt and
  // THAT TURN; `?full=1` serves the thread up to and including it, read from
  // the session store.
  app.get("/workflows/:name/runs/:runId/transcripts/:path{.+}", async (c) => {
    const { name, runId, path } = c.req.param();
    const t = await readTranscript(name, runId, path, c.req.query("full") === "1");
    if ("error" in t) return c.json({ error: t.error }, 404);
    const reader = await httpReader(c);
    return c.json(reader ? await asReadBy(name, runId, reader, t.messages) : t.messages);
  });

  // Reattach to a run (live or completed) — SSE tail of its event log.
  // Replays history from the start of the file, then follows appends until
  // the terminal event, then sends a final `done` carrying the RunResult.
  // One path serves in-flight and finished runs (see `RunStore.tailEvents`).
  //
  // `?skip=N` leaves out the first N events: the client read them from
  // `GET …/events` (one compressed response) and only wants what follows.
  // SSE is never compressed and each event is its own frame, so replaying
  // a big log through the tail is slow (swarm38, 2026-10-03); the UI reads
  // the log first and tails from its end.
  app.get("/workflows/:name/runs/:runId/stream", async (c) => {
    const { name, runId } = c.req.param();
    const skip = Number(c.req.query("skip") ?? 0);
    if (!Number.isInteger(skip) || skip < 0) {
      return c.json({ error: "skip must be a non-negative integer" }, 400);
    }
    // Anyone but the deployment key's equal and the run's launcher reads its
    // secrets blanked (`asReadBy`), the ones made before `skip` too. Who
    // launched it is known from `run.start`, once the log has it.
    const reader = await httpReader(c);
    const before = reader ? await store.getRunEvents(name, runId).catch(() => [] as RunEvent[]) : [];
    const secrets = secretsReader(registry);
    for (const e of before) secrets.see(e);
    let launcher = !reader || launchedBy(before, reader, apps.nameOf);
    const blank = <T>(v: T): T => (launcher ? v : blankSecrets(v, secrets.secrets));
    return streamSSE(c, async (stream) => {
      const ac = new AbortController();
      stream.onAbort(() => ac.abort());
      for await (const event of store.tailEvents(name, runId, {
        signal: ac.signal,
        skip,
        // A resumed run appends past its old terminal event — keep following
        // while a live controller exists (§5.2 tail terminality).
        stillLive: () => controllers.has(`${name}/${runId}`),
        // A log with no terminal event and no controller is a STALE run
        // (cut off by a crash, not resumed): close with `done { status:
        // "stale" }` instead of following it forever — a peer's
        // `strut/run-workflow` waits on this tail (plans/federation.md
        // §2.2). A run not yet launched is never this: `trackRun` registers
        // the controller before the 202 that names the run.
        live: () => controllers.has(`${name}/${runId}`),
      })) {
        if (reader && event.type === "run.start") launcher = launchedBy([event], reader, apps.nameOf);
        secrets.see(event);
        await stream.writeSSE({ data: JSON.stringify(blank(withTranscriptLink(name, event))) });
      }
      if (ac.signal.aborted) return;
      const summary = await store.getRunSummary(name, runId);
      const result = summary
        ? { runId, status: summary.status, output: summary.output, error: summary.error }
        : { runId, status: liveStatus(name, runId) };
      await stream.writeSSE({ event: "done", data: JSON.stringify(blank(result)) });
    });
  });

  // ── Run control (RUN_CONTROL_SPEC §3–§5) ────────────────────────────────
  //
  // Cancel / pause / resume act on the LIVE controller (whole subtree via the
  // effective-state walk); resume additionally covers DURABLE resume (§5):
  // with no live controller, it replays the journal of a "stale" (crashed),
  // `error`, or `cancelled` run — or, with `from`, re-runs a completed run
  // from a chosen step.

  /** The stored workflow version whose content hash is `hash`, or null.
   *  Lets a durable resume run against the exact DAG a run executed when
   *  the active version has since moved on (§5 validity guard). */
  const findWorkflowVersionByHash = async (name: string, hash: string): Promise<string | null> => {
    const meta = await workspace.getWorkflowMetadata(name);
    if (!meta) return null;
    // Prefer the active version when it matches; then newest first so a
    // republished identical version wins over an older twin.
    const labels = Object.keys(meta.versions).sort((a, b) => b.localeCompare(a));
    for (const v of [meta.active, ...labels]) {
      if ((await workspace.getWorkflowHash(name, v)) === hash) return v;
    }
    return null;
  };

  type PreparedResume = {
    ok: true;
    name: string;
    runId: string;
    flow: Flow;
    version?: string;
    /** Top-level steps that re-run because the resume moved the run onto
     *  another version and they changed (`changedSteps`). */
    changed?: string[];
    journal: Record<string, unknown>;
    runStart: NonNullable<ReturnType<typeof readRunStart>>;
    events: RunEvent[];
    /** The callback the launch recorded (`RunStore.setRunCallback`). */
    callback?: { url: string };
    /** The caller's MCP servers the launch recorded (`RunStore.setRunMcp`). */
    mcp?: McpServer[];
  };
  type ResumeRefusal = { ok: false; status: 400 | 404 | 409 | 413; error: string };

  /** The refusal for a run log past `resumeMaxLogBytes`, or null — asked
   *  BEFORE the log is read, since reading it is what the cap prevents. */
  const logTooBig = async (name: string, runId: string): Promise<string | null> => {
    const size = await store.logSize(name, runId);
    if (size <= resumeMaxLogBytes) return null;
    return (
      `run log is ${fmtBytes(size)}, over the ${fmtBytes(resumeMaxLogBytes)} resume cap ` +
      `(STRUT_RESUME_MAX_LOG_BYTES) — not loaded`
    );
  };

  /** Everything a durable resume (§5) needs, or a refusal with the HTTP
   *  status it maps to. Shared by the resume endpoint and boot-time
   *  auto-resume (§5.3). Heals a torn log, recovers the run's input/params
   *  from `run.start`, resolves the DAG the run actually executed, and
   *  builds (optionally `from`-invalidated) the journal. */
  const prepareDurableResume = async (
    name: string,
    runId: string,
    body: { from?: string; force?: boolean; version?: string },
  ): Promise<PreparedResume | ResumeRefusal> => {
    // Crash hardening (§5.1): a kill mid-append leaves a torn final line.
    // Heal it BEFORE reading, or the resumed run's first append would be
    // glued onto the fragment and the whole log would turn unreadable.
    if (await store.repairLog?.(name, runId)) {
      console.warn(`[run ${runId}] repaired a torn event log before resume`);
    }
    const big = await logTooBig(name, runId);
    if (big) return { ok: false, status: 413, error: big };
    const events = await store.getRunEvents(name, runId);
    const runStart = readRunStart(events);
    if (!runStart) {
      return { ok: false, status: 409, error: "Run log has no run.start event — cannot resume" };
    }

    let flow: Flow;
    let version: string | undefined;
    try {
      flow = await workspace.getWorkflow(name);
    } catch (err) {
      return { ok: false, status: 404, error: err instanceof Error ? err.message : String(err) };
    }
    // A disabled workflow refuses a resume like any launch; boot's auto-resume
    // reports it skipped, and a person resumes it once it is enabled again.
    const disabled = await workflowDisabled(workspace, name);
    if (disabled) return { ok: false, status: 409, error: disabled };

    let changed: string[] | undefined;
    let journal = buildJournal(events);
    if (body.version !== undefined) {
      // §5.4: onto ANOTHER version — "active" or a label — so a fix to the
      // workflow reaches a run that failed. The two versions are compared
      // step by step: what changed re-runs with everything downstream of
      // it, the rest replays.
      const meta = await workspace.getWorkflowMetadata(name);
      const label = body.version === "active" ? meta?.active : body.version;
      if (!label || !meta?.versions[label]) {
        return { ok: false, status: 404, error: `Workflow "${name}" has no version "${body.version}"` };
      }
      const target = await workspace.getWorkflowVersion(name, label);
      const targetHash = await workspace.getWorkflowHash(name, label);
      const ran = runStart.workflowHash ? await findWorkflowVersionByHash(name, runStart.workflowHash) : null;
      if (ran && targetHash !== runStart.workflowHash) {
        changed = changedSteps(await workspace.getWorkflowVersion(name, ran), target);
        journal = invalidateSteps(journal, changed, target).journal;
      } else if (!ran && targetHash !== runStart.workflowHash && !body.force) {
        return {
          ok: false,
          status: 409,
          error:
            `The version this run executed is no longer on record, so which of its steps changed in ${label} ` +
            `cannot be told — pass { force: true } to replay its journal into ${label} as it is, or { from } to ` +
            `re-run from a step.`,
        };
      }
      flow = target;
      version = label;
    }
    // Validity guard (§5): replaying outputs into a DIFFERENT DAG is
    // undefined. When the active version's hash differs from the one
    // the run executed, resume against that version if it is still on
    // record (a run of a pinned or since-superseded version must not
    // dead-end on "content changed"); refuse only when no stored version
    // matches, unless forced. A resume that names a `version` (above)
    // decided already.
    const currentHash = body.version !== undefined ? undefined : await workspace.getWorkflowHash(name);
    if (runStart.workflowHash && currentHash && runStart.workflowHash !== currentHash) {
      const pinned = await findWorkflowVersionByHash(name, runStart.workflowHash);
      if (pinned) {
        flow = await workspace.getWorkflowVersion(name, pinned);
        version = pinned;
      } else if (!body.force) {
        return {
          ok: false,
          status: 409,
          error:
            `Workflow content changed since this run started (recorded ${runStart.workflowHash}, ` +
            `active ${currentHash}) and no stored version matches — replaying its journal into a ` +
            `different DAG is refused. Pass { force: true } to override.`,
        };
      }
    }
    if (!runStart.workflowHash) {
      console.warn(
        `[run ${runId}] no workflow hash recorded at run.start (pre-run-control log) — resuming without the DAG guard`,
      );
    }

    if (body.from) {
      try {
        const inv = await invalidateFrom(journal, body.from, flow, workspace);
        journal = inv.journal;
        for (const w of inv.warnings) console.warn(`[run ${runId}] resume from=${body.from}: ${w}`);
      } catch (err) {
        return { ok: false, status: 400, error: err instanceof Error ? err.message : String(err) };
      }
    }
    // The resumed run posts `run.end` the way the launch would have: the
    // URL is the store's, beside the log, never in it.
    const url = await store.getRunCallback(name, runId);
    const mcp = await store.getRunMcp(name, runId);
    return {
      ok: true,
      name,
      runId,
      flow,
      version,
      ...(changed ? { changed } : {}),
      journal,
      runStart,
      events,
      ...(url ? { callback: { url } } : {}),
      ...(mcp?.length ? { mcp } : {}),
    };
  };

  /** Relaunch a prepared durable resume under its ORIGINAL runId (§5). */
  const launchDurableResume = (p: PreparedResume, how: { woken?: boolean; planned?: boolean } = {}) => {
    launchDetached(
      p.flow,
      {
        input: p.runStart.input,
        runId: p.runId,
        params: p.runStart.params,
        paramOverrides: p.runStart.paramOverrides,
        ...(p.runStart.job ? { job: p.runStart.job } : {}),
        // A run stays on its Concept branch (src/branches.ts).
        ...(p.runStart.branch ? { branch: p.runStart.branch } : {}),
        ...(p.runStart.conversation ? { conversation: p.runStart.conversation } : {}),
        ...(p.runStart.wakeAsked ? { wake: true } : {}),
      },
      {
        journal: p.journal,
        resume: true,
        ...(how.woken ? { woken: true } : {}),
        ...(how.planned ? { planned: true } : {}),
        ...(p.version ? { version: p.version } : {}),
        ...(p.changed ? { resumeChanged: p.changed } : {}),
        ...(p.runStart.automation ? { origin: "schedule" as const, automation: p.runStart.automation } : {}),
        // A run `on:` started stays held to its chain (src/packages/on.ts).
        ...(p.runStart.onWrite ? { onWrite: p.runStart.onWrite } : {}),
        ...(p.runStart.origin === "peer" ? { origin: "peer" as const } : {}),
        ...(p.runStart.origin === "peer" && p.runStart.peerPerson ? { peerPerson: true } : {}),
        // A host's turn stays the host's: never an admin's, its sessions under it.
        ...(p.runStart.origin === "host" && p.runStart.host ? { origin: "host" as const, host: p.runStart.host } : {}),
        ...(p.runStart.continues ? { continues: p.runStart.continues } : {}),
        // An app's run stays the app's: its sessions under the app's
        // namespace (runner.ts `bindApp`), never the ids its page passed —
        // a run a page's call started from inside it too (`RunCaller`),
        // which records the app with no origin of its own.
        ...(p.runStart.origin === "app" && p.runStart.app ? { origin: "app" as const } : {}),
        ...(p.runStart.app ? { app: p.runStart.app } : {}),
        // A public run stays one: its sessions under `public/<runId>/`, its
        // cap, its charge when it ends (plans/paid-runs.md §6).
        ...(p.runStart.origin === "public" ? { origin: "public" as const } : {}),
        ...(p.runStart.maxCostUsd !== undefined ? { maxCostUsd: p.runStart.maxCostUsd } : {}),
        ...(p.runStart.origin === "public" && p.runStart.credit ? { credit: p.runStart.credit } : {}),
        ...(p.runStart.origin === "public" && p.runStart.visitor ? { visitor: p.runStart.visitor } : {}),
        ...(p.runStart.origin === "public" && p.runStart.via ? { via: p.runStart.via } : {}),
        ...(p.runStart.startedBy ? { startedBy: p.runStart.startedBy } : {}),
        ...(p.runStart.wake ? { wake: p.runStart.wake } : {}),
        // A prepared turn stays one: still no model (plans/package-seams.md §7).
        ...(p.runStart.prepared ? { prepared: p.runStart.prepared } : {}),
        // A trial stays one (src/trials.ts): resumed, it still holds what it starts.
        ...(p.runStart.trial ? { trial: p.runStart.trial } : {}),
        // And spends the budget it spent (src/jobs.ts `budgetUsd`).
        ...(p.runStart.budgetJob ? { budgetJob: p.runStart.budgetJob } : {}),
        // Billed to whoever the original launch was billed to — never
        // re-derived, the owner may have changed since (§2).
        ...(p.runStart.actor ? { actor: p.runStart.actor } : {}),
        ...(p.runStart.unknownActor ? { unknownActor: true as const } : {}),
        ...(p.runStart.principal ? { principal: p.runStart.principal } : {}),
        ...(p.callback ? { callback: p.callback } : {}),
        ...(p.mcp ? { mcp: p.mcp } : {}),
        ...(p.runStart.attachments?.length ? { savedAttachments: p.runStart.attachments } : {}),
      },
    );
  };

  const isTerminalEvent = (e: RunEvent) =>
    e.type === "run.end" || e.type === "run.error" || e.type === "run.cancelled";

  /** Write the summary a dead run never got to write: its log already ends
   *  in a terminal event (crash between the event append and `finalize`),
   *  or it was cancelling when the process died (finalize as cancelled,
   *  appending the `run.cancelled` the boundary would have emitted). The
   *  dead process never posted its `run.end` either: the host hears it now.
   *  Returns the callback URL it posts to, if any. */
  const finalizeDeadRun = async (
    name: string,
    runId: string,
    events: RunEvent[],
    status: "success" | "error" | "cancelled",
  ): Promise<string | null> => {
    const last = events[events.length - 1]!;
    const start = events.find((e) => e.type === "run.start");
    if (status === "cancelled" && last.type !== "run.cancelled") {
      await store.append(name, runId, { ts: new Date().toISOString(), runId, path: name, type: "run.cancelled" });
    }
    const summary = summaryFromLog(name, runId, events, status);
    const { output, error, durationMs } = summary;
    await store.finalize(name, runId, summary);
    const url = await store.getRunCallback(name, runId);
    // A job turn's end the dead process never woke on wakes now; a wake
    // turn's is the boot reconcile's (src/wake.ts).
    const res: RunResult = { runId, status, ...(output !== undefined ? { output } : {}), ...(error ? { error } : {}) };
    const session = (start?.input as Record<string, unknown> | undefined)?.["session"];
    const wake = start?.wake ?? (await wakeOnEnd(name, res, {
      ...(start?.job ? { job: start.job } : {}),
      ...(start?.startedBy ? { startedBy: start.startedBy } : {}),
      ...(start?.conversation ? { conversation: start.conversation } : {}),
      ...(start?.wakeAsked ? { asked: true } : {}),
      ...(start?.actor ? { actor: start.actor } : {}),
      ...(start && !knowsActor(start) ? { unknownActor: true as const } : {}),
      ...(start?.principal ? { principal: start.principal } : {}),
      ...(typeof session === "string" ? { session } : {}),
      ...(start?.branch ? { branch: start.branch } : {}),
      ...(start?.trial ? { trial: true } : {}),
      ...(start?.onWrite ? { onWrite: start.onWrite } : {}),
    }));
    if (url) postRunCallback(url, name, res, Date.now() - durationMs, start?.job, start?.startedBy, wake);
    if (start?.origin === "public") await endPublicRun(name, runId);
    return url;
  };

  /** Boot-time auto-resume (RUN_CONTROL_SPEC §5.3). Every run that died
   *  with a process has a log and no summary. Root runs only (children are
   *  relaunched by their parent's re-executed step), newest first: with
   *  `since` — the boot scan passes when the previous process started —
   *  EVERY root run the last death cut off; without it, the newest root run
   *  of each workflow only. For each:
   *    - log already terminal → just write the missing summary;
   *    - last control marker `run.cancelling` → finalize as cancelled;
   *    - last control marker `run.paused` → leave parked (a human chose that);
   *    - older than `maxAgeMs`, or resumed ≥ `maxResumes` times → skip, loudly;
   *    - otherwise → durable resume, same path as the endpoint.
   *  A run whose last event is before `since` was cut off by an earlier
   *  death, which the boot after it already looked at: left alone. */
  const autoResumeStaleRuns = async (o: AutoResumeOptions = {}): Promise<AutoResumeOutcome[]> => {
    const maxAgeMs = o.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
    const maxResumes = o.maxResumes ?? 5;
    const since = o.since;
    const out: AutoResumeOutcome[] = [];
    const report = (workflow: string, runId: string, action: AutoResumeOutcome["action"], reason: string) => {
      out.push({ workflow, runId, action, reason });
      console.warn(`[auto-resume] ${workflow}/${runId}: ${action} — ${reason}`);
    };

    /** One run: `nested` when it is not a root run (the scan looks past it
     *  either way), else `seen`. */
    const consider = async (name: string, runId: string): Promise<"nested" | "seen"> => {
      if (controllers.has(`${name}/${runId}`)) return "seen"; // live in this process
      // Nothing written since the previous boot: an earlier death's, as the
      // `since` check below would find — known without reading the summary
      // or the log, so a boot touches only the runs the last process did.
      // The slack covers a filesystem that keeps mtimes to the second.
      if (since !== undefined) {
        const at = await store.logWrittenAt(name, runId);
        if (at !== null && at < since - LOG_MTIME_SLACK_MS) return "seen";
      }
      if (await store.getRunSummary(name, runId)) return "seen"; // finished → nothing was cut off
      await store.repairLog?.(name, runId);
      // Asked before the read: a log the process cannot hold is what
      // crashed it, and loading it again at every boot would again.
      const big = await logTooBig(name, runId);
      if (big) {
        report(name, runId, "skipped", big);
        return "seen";
      }
      const events = await store.getRunEvents(name, runId);
      const runStart = readRunStart(events);
      if (!runStart) return "seen"; // unreadable / empty — a human's call
      if (runStart.parentRunId) return "nested"; // its parent relaunches it

      const last = events[events.length - 1]!;
      if (since !== undefined && !(Date.parse(last.ts) >= since)) return "seen"; // an earlier death's
      if (isTerminalEvent(last)) {
        const status = last.type === "run.end" ? "success" : last.type === "run.error" ? "error" : "cancelled";
        const url = await finalizeDeadRun(name, runId, events, status);
        report(name, runId, "finalized", `log already ended in ${last.type}; wrote the missing summary${url ? `; run.end goes to ${callbackOrigin(url)}` : ""}`);
        return "seen";
      }
      const marker = [...events].reverse().find(
        (e) => e.type === "run.paused" || e.type === "run.resumed" || e.type === "run.cancelling",
      );
      if (marker?.type === "run.cancelling") {
        const url = await finalizeDeadRun(name, runId, events, "cancelled");
        report(name, runId, "finalized", `was cancelling when the process died; finalized as cancelled${url ? `; run.end goes to ${callbackOrigin(url)}` : ""}`);
        return "seen";
      }
      if (marker?.type === "run.paused") {
        report(name, runId, "skipped", "was paused when the process died — resume it by hand");
        return "seen";
      }
      const ageMs = Date.now() - Date.parse(last.ts);
      if (!(ageMs <= maxAgeMs)) {
        report(name, runId, "skipped", `last event ${Math.round(ageMs / 3_600_000)}h ago exceeds the ${Math.round(maxAgeMs / 3_600_000)}h age cap`);
        return "seen";
      }
      // Durable resumes after a crash only: an unpause of a live run
      // (`live`) is no restart, nor is the wake of a parked one (`woken`,
      // src/park.ts), nor a resume after a clean stop (`planned`): a run
      // that lives through many updates and backups is not crash-looping.
      const resumes = events.filter((e) => e.type === "run.resumed" && !e.live && !e.woken && !e.planned).length;
      if (resumes >= maxResumes) {
        report(name, runId, "skipped", `already resumed ${resumes} times (cap ${maxResumes}) — a step may be crashing the server; resume by hand`);
        return "seen";
      }
      const prepared = await prepareDurableResume(name, runId, {});
      if (!prepared.ok) {
        report(name, runId, "skipped", prepared.error);
        return "seen";
      }
      if (controllers.has(`${name}/${runId}`)) return "seen";
      launchDurableResume(prepared, o.planned ? { planned: true } : {});
      report(
        name,
        runId,
        "resumed",
        `replaying ${Object.keys(prepared.journal).length} journaled step(s)${prepared.version ? ` against version ${prepared.version}` : ""}${prepared.callback ? `; run.end goes to ${callbackOrigin(prepared.callback.url)}` : ""}${o.planned ? "; after a clean stop, not counted as a crash" : ""}`,
      );
      return "seen";
    };

    let workflows: Array<{ name: string }>;
    try {
      workflows = await workspace.listWorkflows();
    } catch (err) {
      console.error(`[auto-resume] could not list workflows:`, err);
      return out;
    }

    for (const { name } of workflows) {
      let runIds: string[];
      try {
        runIds = await store.listRuns(name); // newest first
      } catch {
        continue;
      }
      for (const runId of runIds) {
        let seen: "nested" | "seen";
        try {
          seen = await consider(name, runId);
        } catch (err) {
          // One run that cannot be read or relaunched never stops the others.
          console.error(`[auto-resume] ${name}/${runId}:`, err);
          seen = "seen";
        }
        if (seen === "seen" && since === undefined) break;
      }
    }
    return out;
  };

  /** Resolve a control request target: its live controller (if any) and
   *  whether the run exists at all. */
  const findRun = async (name: string, runId: string) => {
    const key = `${name}/${runId}`;
    const events = await store.getRunEvents(name, runId);
    // A run whose log already ends in a terminal event is only tearing down
    // (`onRunEnd`) until its controller is released. Wait for that, briefly,
    // so a finished run never reads as live — a control request in that
    // window would otherwise "resume in memory" a run that has ended and
    // append a stray marker to its log.
    const last = events[events.length - 1];
    if (last && isTerminalEvent(last)) {
      const deadline = Date.now() + 2000;
      while (controllers.has(key) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    }
    const controller = controllers.get(key) ?? null;
    const summary = await store.getRunSummary(name, runId);
    const byPeer =
      (controller != null && peerLaunched.has(controller)) ||
      events.find((e) => e.type === "run.start")?.origin === "peer";
    return { controller, summary, exists: controller != null || events.length > 0, byPeer };
  };
  /** A peer controls only the runs a peer launched (plans/federation.md §3). */
  const NOT_A_PEER_RUN = "forbidden: a peer may only control a run a peer launched";

  /** Cancel / pause / resume a run that is LIVE in this process — the shared
   *  core of the HTTP control endpoints and the chat builder's cancel_run /
   *  pause_run / resume_run tools. `status` is the HTTP code the endpoint
   *  answers with; the chat tool just relays ok/error. */
  const controlLiveRun = async (
    name: string,
    runId: string,
    action: "cancel" | "pause" | "resume",
    peer = false,
    force = false,
  ): Promise<
    | { ok: true; runId: string; state: string; quiesced?: boolean; status: 202 }
    | { ok: false; error: string; status: 403 | 404 | 409 }
  > => {
    const { controller, summary, exists, byPeer } = await findRun(name, runId);
    if (!exists) return { ok: false, error: `Run "${runId}" not found`, status: 404 };
    if (peer && !byPeer) return { ok: false, error: NOT_A_PEER_RUN, status: 403 };
    // A PARKED run is cancelled where it waits (src/park.ts): finalized as
    // cancelled, and each source told so it closes what it opened.
    if (!controller && action === "cancel" && summary?.status === "waiting") {
      const out = await cancelWaitingRun(name, runId);
      if (out === "cancelled") return { ok: true, runId, state: "cancelled", status: 202 };
      if (out === "live") return controlLiveRun(name, runId, action, peer, force);
    }
    if (!controller) {
      return {
        ok: false,
        error:
          summary?.status === "waiting"
            ? `Run is waiting (parked on ${(summary.waitingOn ?? []).join(", ") || "something"}) — nothing to ${action}; cancel it, or resume it to wake it now`
            : summary
              ? `Run already terminal (${summary.status})`
              : `Run is not live (stale) — nothing to ${action}`,
        status: 409,
      };
    }
    if (action === "cancel") {
      // `force` also abandons a step body that never returns (run-control.ts).
      if (force) controller.force();
      else controller.cancel();
      // Marker: if the process dies before the run reaches its boundary and
      // finalizes as `run.cancelled`, boot-time auto-resume must know this
      // run was being cancelled, not cut off (§5.3).
      await appendControlEvent(name, runId, "run.cancelling");
      // Wake any live conversation watcher (`conversation/get { wait }`) so the
      // UI sees `status: "cancelling"` immediately.
      for (const [id, runs] of liveSessions) {
        if (runs.has(runId)) await conversations.touch(id).catch(() => {});
      }
      return { ok: true, runId, state: controller.state, status: 202 };
    }
    if (action === "pause") {
      controller.pause();
      await appendControlEvent(name, runId, "run.paused");
      return { ok: true, runId, state: controller.state, quiesced: controller.quiesced(), status: 202 };
    }
    controller.resume();
    await appendControlEvent(name, runId, "run.resumed");
    return { ok: true, runId, state: controller.state, status: 202 };
  };
  /** Cancel a PARKED run (src/park.ts) under the run's lock, which its wake
   *  takes too: its end written as any dead run's is (`finalizeDeadRun`:
   *  `run.cancelled`, the summary, its `run.end`), each source told, and
   *  the run's end hooks run — the projection and the verify pass a park
   *  put off. `live` when a wake resumed it first; `gone` when it no longer
   *  waits. */
  const cancelWaitingRun = (name: string, runId: string): Promise<"cancelled" | "live" | "gone"> =>
    withLock(`park:${name}/${runId}`, async () => {
      if (controllers.has(`${name}/${runId}`)) return "live";
      const summary = await store.getRunSummary(name, runId);
      if (summary?.status !== "waiting") return "gone";
      const events = await store.getRunEvents(name, runId);
      await finalizeDeadRun(name, runId, events, "cancelled");
      await parking.cancelled(name, runId, summary.waitingOn ?? []);
      const origin = events.find((e) => e.type === "run.start")?.origin;
      try {
        await (services as { onRunEnd?: (id: string, info: RunEndInfo) => unknown }).onRunEnd?.(runId, { workflow: name, status: "cancelled", ...(origin ? { origin } : {}) });
      } catch (err) {
        console.error(`[parking] the end hooks of cancelled run ${name}/${runId} failed:`, err);
      }
      return "cancelled";
    });
  /** The chat-tool view of controlLiveRun: same result minus the HTTP code. */
  const controlRunForChat = async (name: string, runId: string, action: "cancel" | "pause" | "resume", force = false) => {
    const { status: _status, ...rest } = await controlLiveRun(name, runId, action, false, force);
    return rest;
  };

  app.post("/workflows/:name/runs/:runId/cancel", async (c) => {
    const { name, runId } = c.req.param();
    const opts = await c.req.json<{ force?: boolean }>().catch(() => ({}) as { force?: boolean });
    const { status, ...body } = await controlLiveRun(name, runId, "cancel", await isPeer(c), opts.force === true);
    return c.json(body, status);
  });

  app.post("/workflows/:name/runs/:runId/pause", async (c) => {
    const { name, runId } = c.req.param();
    const { status, ...body } = await controlLiveRun(name, runId, "pause", await isPeer(c));
    return c.json(body, status);
  });

  type ResumeBody = { from?: string; force?: boolean; version?: string };
  type ResumeOutcome =
    | { ok: true; runId: string; resumed: "in-memory"; state: string; status: 202 }
    | { ok: true; runId: string; resumed: "journal"; replaying: number; version?: string; changed?: string[]; status: 202 }
    | { ok: false; error: string; status: 400 | 403 | 404 | 409 | 413 | 503 };

  /** Resume a run — the shared core of `POST …/resume`, the builder chat's
   *  `resume_run` and `meta/resume-run`. A LIVE run is unpaused (§4); a dead
   *  one (stale, error, cancelled — or a success, with `from`) is durably
   *  resumed under its own id (§5): its journal replays and the rest runs,
   *  on the version it executed or, with `version`, on another one with what
   *  changed re-run (§5.4). `peer` = the caller is another strut; `admit`
   *  may refuse a prepared resume before it launches. */
  const resumeRun = async (
    name: string,
    runId: string,
    body: ResumeBody,
    opts: { peer?: boolean; admit?: (p: PreparedResume) => Promise<string | null> } = {},
  ): Promise<ResumeOutcome> => {
    if (body.version !== undefined && (typeof body.version !== "string" || !body.version)) {
      return { ok: false, error: '`version` is "active" or a version label like "v5"', status: 400 };
    }
    // A durable resume reads the whole log (findRun does too): refuse one
    // past the cap before anything reads it. A live run is in memory already.
    if (!controllers.has(`${name}/${runId}`)) {
      // A durable resume starts the run again: nothing new while draining.
      // Unpausing a live run is its own work going on, and is let through.
      const draining = drain.refusal();
      if (draining) return { ok: false, error: draining, status: 503 };
      const big = await logTooBig(name, runId);
      if (big) return { ok: false, error: big, status: 413 };
    }
    const { controller, summary, exists, byPeer } = await findRun(name, runId);
    if (exists && !byPeer && opts.peer) return { ok: false, error: NOT_A_PEER_RUN, status: 403 };

    // Live controller → in-memory resume of a paused run (§4).
    if (controller) {
      if (body.from || body.version !== undefined) {
        return {
          ok: false,
          error: "Run is live — `from` and `version` apply to durable resume of a dead run. Pause/cancel it first.",
          status: 409,
        };
      }
      controller.resume();
      await appendControlEvent(name, runId, "run.resumed");
      return { ok: true, runId, state: controller.state, resumed: "in-memory", status: 202 };
    }

    // No controller → durable resume: journal replay (§5).
    if (!exists) return { ok: false, error: `Run "${runId}" not found`, status: 404 };
    if (summary?.status === "success" && !body.from) {
      return {
        ok: false,
        error: "Run completed successfully — nothing to resume (pass `from` to force re-execution from a step)",
        status: 400,
      };
    }

    const prepared = await prepareDurableResume(name, runId, body);
    if (!prepared.ok) return prepared;
    const refused = await opts.admit?.(prepared);
    if (refused) return { ok: false, error: refused, status: 403 };

    // Re-check liveness after the awaits above: two concurrent resume
    // requests must not both launch onto the same log.
    if (controllers.has(`${name}/${runId}`)) {
      return { ok: false, error: "Resume already in flight for this run", status: 409 };
    }
    const { version, journal, changed } = prepared;
    launchDurableResume(prepared);
    return {
      ok: true,
      runId,
      resumed: "journal",
      replaying: Object.keys(journal).length,
      ...(version ? { version } : {}),
      ...(changed ? { changed } : {}),
      status: 202,
    };
  };

  app.post("/workflows/:name/runs/:runId/resume", async (c) => {
    const { name, runId } = c.req.param();
    const body = await c.req.json<ResumeBody>().catch(() => ({}) as ResumeBody);
    const scope = await scopeOf(c);
    const { status, ...out } = await resumeRun(name, runId, body, {
      peer: isPeerScope(scope),
      // A forced resume runs the ACTIVE version when none matches the run's:
      // a peer resumes only into one that is open to it. A run a person's
      // credential launched opens that person's sessions, so only the same
      // person's credential resumes it.
      admit: async (prepared) => {
        if (!isPeerScope(scope)) return null;
        if (!opensTo(prepared.flow.peer, scope)) return notForPeers(name, prepared.flow.peer);
        if (prepared.runStart.peerPerson && (scope !== "peer:person" || (await resolveActor(c)) !== prepared.runStart.actor)) {
          return "forbidden: a person's credential launched this run — only the same person's resumes it";
        }
        return null;
      },
    });
    // An error answers `{ error }` alone, as this route always has.
    return c.json(out.ok ? out : { error: out.error }, status, status === 503 ? { "retry-after": "60" } : undefined);
  });

  // Resolve this workflow's declared `promotes` against a run's OUTPUT — the
  // review surface for "promote a winner". For each spec: the resolved value
  // from the run output (`value`) and the target param's CURRENT default
  // (`current`), so the UI can diff current → value. Pure read; nothing is
  // written until the human POSTs to `/promote`.
  app.get("/workflows/:name/runs/:runId/promotions", async (c) => {
    const { name, runId } = c.req.param();
    let flow: Flow;
    try {
      flow = await workspace.getWorkflow(name);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
    const specs = flow.promotes ?? [];
    if (specs.length === 0) return c.json([]);

    const summary = await store.getRunSummary(name, runId);
    if (!summary) {
      return c.json({ error: `Run "${runId}" not found for workflow "${name}"` }, 404);
    }
    const output = summary.output;

    const promotions = [];
    for (const spec of specs) {
      const target = parsePromoteTarget(spec.to);
      if (!target) continue;
      const value = getByPath(output, spec.from);
      let current: unknown = undefined;
      try {
        current = (await workspace.getWorkflow(target.workflow)).params?.[target.param];
      } catch {
        current = undefined; // target workflow may not exist yet
      }
      promotions.push({
        from: spec.from,
        to: spec.to,
        target,
        label: spec.label ?? spec.to,
        value,
        current,
        resolved: value !== undefined,
      });
    }
    return c.json(promotions);
  });

  // Apply a single declared promotion (human-approved): resolve the run output
  // value for the spec whose `to` === body.to, write it to the target's param
  // default, publish a new version, and rebuild the registry. Returns the new
  // version + before/after.
  app.post("/workflows/:name/runs/:runId/promote", async (c) => {
    const { name, runId } = c.req.param();
    const body = await c.req.json<{ to?: string }>();
    if (!body.to) return c.json({ error: "to is required" }, 400);

    let flow: Flow;
    try {
      flow = await workspace.getWorkflow(name);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
    const spec = (flow.promotes ?? []).find((s) => s.to === body.to);
    if (!spec) {
      return c.json({ error: `No promote spec with to="${body.to}" on workflow "${name}"` }, 404);
    }
    const target = parsePromoteTarget(spec.to);
    if (!target) return c.json({ error: `Invalid promote target "${spec.to}"` }, 400);

    const summary = await store.getRunSummary(name, runId);
    if (!summary) {
      return c.json({ error: `Run "${runId}" not found for workflow "${name}"` }, 404);
    }
    const value = getByPath(summary.output, spec.from);
    if (value === undefined) {
      return c.json({ error: `Promote value at "${spec.from}" is undefined in this run's output` }, 422);
    }

    let result;
    try {
      result = await workspace.setParam(target.workflow, target.param, value, await resolveActor(c));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    await rebuildRegistry();
    return c.json({
      ok: true,
      workflow: target.workflow,
      param: target.param,
      version: result.version,
      before: result.before,
      after: result.after,
    });
  });

  // WORKFLOW KEYS (src/workflow-keys.ts): a key that starts this one
  // workflow and reads back the runs it started, for a program that does
  // nothing else here (the Sphinx mixer, sending a push). The deployment
  // key's equal mints, lists and revokes them. The key is in the mint's
  // answer once; the box keeps a hash of it. Before `/workflows/:name/:version`.
  const adminsKeys = async (c: Context) => ((await scopeOf(c)) === "full" ? undefined : c.json({ error: "forbidden: an admin mints, lists and revokes workflow keys" }, 403));
  app.post("/workflows/:name/keys", async (c) => {
    const refused = await adminsKeys(c);
    if (refused) return refused;
    const name = c.req.param("name");
    if (!(await workspace.getWorkflowMetadata(name).catch(() => null))) return c.json({ error: `Workflow "${name}" not found` }, 404);
    return c.json(await keys.mint(name), 201);
  });
  app.get("/workflows/:name/keys", async (c) => {
    const refused = await adminsKeys(c);
    return refused ?? c.json(await keys.list(c.req.param("name")));
  });
  app.delete("/workflows/:name/keys/:id", async (c) => {
    const refused = await adminsKeys(c);
    if (refused) return refused;
    const { name, id } = c.req.param();
    return (await keys.revoke(name, id)) ? c.body(null, 204) : c.json({ error: `Workflow "${name}" has no key "${id}"` }, 404);
  });

  // Every version, newest first, with how often each one ran — the Versions
  // tab. A run is attributed by the content hash it recorded (summary, else
  // `run.start` for runs that predate the summary stamp); identical content
  // published twice goes to the newest twin that existed when the run started.
  // Counted over the newest `RUN_LIST_SCAN_MAX` runs, no further (`scanned`;
  // `more`: older runs were not read): a busy workflow holds 100k runs.
  app.get("/workflows/:name/versions", async (c) => {
    const name = c.req.param("name");
    const meta = await workspace.getWorkflowMetadata(name);
    if (!meta) return c.json({ error: `Workflow "${name}" not found` }, 404);
    const versions = Object.entries(meta.versions)
      .map(([version, info]) => ({
        version,
        createdAt: info.createdAt,
        description: info.description,
        ...workflowProvenance(info),
      }))
      // Newest first; two published in one millisecond, the later label first.
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || versionLabelOrder(b.version, a.version));
    const hashes = new Map<string, string | null>();
    await Promise.all(versions.map(async (v) => hashes.set(v.version, await workspace.getWorkflowHash(name, v.version))));
    const stats = new Map<string, { runs: number; success: number; error: number; lastRunAt?: string }>();
    let unattributed = 0;
    // Each run is read and counted as it comes, 32 at a time. A summary
    // without the hash reads only the log's first line (`getRunStart`).
    const count = async (runId: string) => {
      const summary = await store.getRunSummary(name, runId);
      if (!summary) return; // in flight — counted once it finishes
      const hash =
        summary.workflowHash ?? ((await localStore.getRunStart(name, runId)) as { workflowHash?: string } | null)?.workflowHash;
      const twins = hash ? versions.filter((v) => hashes.get(v.version) === hash) : [];
      const v = twins.find((t) => t.createdAt <= summary.startedAt) ?? twins[twins.length - 1];
      if (!v) { unattributed++; return; }
      const s = stats.get(v.version) ?? { runs: 0, success: 0, error: 0 };
      s.runs++;
      if (summary.status === "success") s.success++;
      if (summary.status === "error") s.error++;
      if (!s.lastRunAt || summary.startedAt > s.lastRunAt) s.lastRunAt = summary.startedAt;
      stats.set(v.version, s);
    };
    const all = await store.listRuns(name);
    const runIds = all.slice(0, RUN_LIST_SCAN_MAX);
    for (let i = 0; i < runIds.length; i += 32) await Promise.all(runIds.slice(i, i + 32).map(count));
    return c.json({
      active: meta.active,
      versions: versions.map((v) => ({ ...v, ...(stats.get(v.version) ?? { runs: 0, success: 0, error: 0 }) })),
      unattributed,
      scanned: runIds.length,
      ...(all.length > runIds.length ? { more: true } : {}),
    });
  });

  app.get("/workflows/:name/flow", async (c) => {
    const name = c.req.param("name");
    // ?version= pins a historical version (the UI's version picker);
    // omitted = the active version, as before.
    const version = c.req.query("version");
    try {
      const flow = version
        ? await workspace.getWorkflowVersion(name, version)
        : await workspace.getWorkflow(name);
      return c.json({
        name: flow.name,
        steps: flow.steps,
        ...(flow.inputBlock != null ? { input: flow.inputBlock } : {}),
        ...(flow.params != null ? { params: flow.params } : {}),
        ...(flow.promotes != null ? { promotes: flow.promotes } : {}),
        ...(flow.sealed ? { sealed: true } : {}),
        ...(flow.peer ? { peer: flow.peer } : {}),
        // The workflow's own `retain:` and the fleet default, both as text (`1h`, `runs:20`).
        ...(flow.retain ? { retain: formatRetention(flow.retain) } : {}),
        ...(fleetRetention
          ? { fleetRetention: formatRetention(fleetRetention.retention), fleetRetentionEnv: fleetRetention.env }
          : archive
            ? { fleetRetention: formatRetention(ARCHIVE_LOCAL_WINDOW), fleetRetentionEnv: "archived first" }
            : {}),
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // The Claims panel's HTTP door (plans/claims.md §2 "UI", §4.2). Before
  // the `/:version` catch-all below: it serves `/workflows/:name/evidence`
  // and `/workflows/:name/samples`.
  claimsRoutes(app, {
    claims: claimsAuthoring,
    verifier,
    trials: ((services as Record<string, unknown>)["trials"] as TrialsCapability | undefined) ?? null,
    isAdmin: async (c) => carriesApiKey(c) && (await scopeOf(c)) === "full",
  });

  app.get("/workflows/:name/:version", async (c) => {
    const { name, version } = c.req.param();
    try {
      const src = await workspace.getWorkflowSource(name, version);
      return c.text(src, 200, { "Content-Type": "text/yaml" });
    } catch {
      return c.json(
        { error: `Version "${version}" of workflow "${name}" not found` },
        404,
      );
    }
  });

  app.post("/workflows/:name", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json<{
      version: string;
      steps?: any[];
      input?: InputBlock;
      params?: Record<string, unknown>;
      claims?: ClaimsBlock;
      sealed?: boolean;
      peer?: boolean | PeerOpen;
      yaml?: string;
      description?: string;
      source?: string;
    }>();

    if (!body.version) return c.json({ error: "version is required" }, 400);
    const { contract, error: contractError } = await httpContract(body);
    if (contractError) return c.json({ error: contractError }, 400);

    const actor = await resolveActor(c);
    const opts = httpPublishOptions(body.source, actor);
    try {
      if (body.yaml) {
        await workspace.publishWorkflow(name, body.version, body.yaml, body.description, undefined, undefined, opts);
      } else if (body.steps) {
        await workspace.publishWorkflow(
          name,
          body.version,
          {
            steps: body.steps,
            ...(body.input != null ? { input: body.input } : {}),
            ...(body.params != null ? { params: body.params } : {}),
            ...(body.claims != null ? { claims: body.claims } : {}),
            ...(body.sealed != null ? { sealed: body.sealed } : {}),
            ...(body.peer != null ? { peer: body.peer } : {}),
          },
          body.description,
          undefined,
          undefined,
          opts,
        );
      } else {
        return c.json({ error: "either steps or yaml is required" }, 400);
      }
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    await adoptWorkflow(name, actor);
    await rebuildRegistry();
    const applied = contract ? await claimsAuthoring!.applyClaimsArg({ kind: "workflow", name }, contract, PERSON) : undefined;

    return c.json({ ok: true, workflow: name, version: body.version, active: body.version, ...(applied ? { claims: applied } : {}) }, 201);
  });

  // Set or clear a workflow's grouping category. Metadata-only — no new
  // version is published (unlike POST /workflows/:name).
  app.put("/workflows/:name/category", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json<{ category?: string | null }>();
    try {
      await workspace.setWorkflowCategory(name, body.category ?? null);
      return c.json({ ok: true, workflow: name, category: body.category ?? null });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // Transfer a workflow to another actor (plans/mothership-cost-control.md §2).
  // The owner pays for the workflow's automations.
  app.put("/workflows/:name/owner", async (c) => {
    const name = c.req.param("name")!;
    const body = await c.req.json<{ owner?: string | null }>();
    const owner = (typeof body.owner === "string" ? body.owner.trim() : "") || null;
    try {
      await workspace.setWorkflowOwner(name, owner);
      return c.json({ ok: true, workflow: name, owner });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // Set or clear a workflow's per-run LLM spend cap (§3). Metadata-only like
  // the category; only the Mothership module enforces it.
  app.put("/workflows/:name/run-cap", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json<{ maxRunCostUsd?: number | null }>();
    const cap = body.maxRunCostUsd ?? null;
    if (cap !== null && !(typeof cap === "number" && Number.isFinite(cap) && cap > 0)) {
      return c.json({ error: "maxRunCostUsd must be a positive number, or null to clear" }, 400);
    }
    try {
      await workspace.setWorkflowRunCap(name, cap);
      return c.json({ ok: true, workflow: name, maxRunCostUsd: cap });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // Disable or re-enable a workflow: a disabled one refuses every new run
  // (`workflowDisabled`, src/workspace.ts) and holds its schedules.
  // Metadata-only like the category — no version.
  app.put("/workflows/:name/disabled", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json<{ disabled?: boolean }>().catch(() => ({}) as { disabled?: boolean });
    if (typeof body.disabled !== "boolean") return c.json({ error: "disabled must be a boolean" }, 400);
    try {
      await workspace.setWorkflowDisabled(name, body.disabled);
      return c.json({ ok: true, workflow: name, disabled: body.disabled });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.put("/workflows/:name/active", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json<{ version: string }>();
    if (!body.version) return c.json({ error: "version is required" }, 400);
    try {
      await workspace.setActiveVersion(name, body.version);
      return c.json({ ok: true, workflow: name, active: body.version });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // ── Artifacts ────────────────────────────────────────────────────────────
  // Files a run wrote via `ctx.services.artifacts` (keyed by runId alone —
  // artifacts are run-scoped, not workflow-scoped). Read-only: steps are the
  // only writers — so a file's content is untrusted, and it is served
  // sandboxed (`artifactHeaders`). The listing mints the run's file token
  // (`fileToken`, auth.ts; absent with no secret to sign it): what a link to
  // any of these files carries as `?t=` instead of the key. A `?t=` strut
  // cannot vouch for is refused here even when the gate is open — a host
  // gate in front of this strut (mcp's `/lab`) hands token-bearing file
  // reads through on that promise.

  const badToken = (c: Context) =>
    carriesBadFileToken(c) ? c.json({ error: "unauthorized: that file token does not open this path" }, 401) : undefined;
  /** What of a file read `fileResponse` answers by. */
  const fileRequest = (c: Context): FileRequest => ({ method: c.req.method, range: c.req.header("range"), ifRange: c.req.header("if-range") });

  app.get("/artifacts/:runId", async (c) => {
    if (!artifacts) return c.json({ error: "artifacts capability not available" }, 501);
    const refused = badToken(c);
    if (refused) return refused;
    const runId = c.req.param("runId");
    try {
      const token = fileToken({ kind: "run", id: runId });
      return c.json({ runId, files: await artifacts.list(runId), ...(token ? { token } : {}) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/artifacts/:runId/:path{.+}", async (c) => {
    if (!artifacts) return c.json({ error: "artifacts capability not available" }, 501);
    const refused = badToken(c);
    if (refused) return refused;
    const runId = c.req.param("runId");
    const relPath = c.req.param("path");
    try {
      const headers = artifactHeaders(relPath, carriesFileToken(c));
      // On this disk: streamed, whatever its size (src/file-response.ts).
      // Anything else is `read`'s to answer: it knows a file that left for
      // the bucket, and says what a path that names no file is.
      const sent = artifacts.path && (await fileResponse(fileRequest(c), await artifacts.path(runId, relPath), headers).catch(() => undefined));
      if (sent) return sent;
      const bytes = await artifacts.read(runId, relPath);
      return c.body(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, 200, headers);
    } catch (err: any) {
      // A directory is not a file: the listing above is what names what is
      // in it, and the job route answers the same way.
      if (err?.code === "ENOENT" || err?.code === "EISDIR") {
        return c.json({ error: `artifact not found: ${relPath}` }, 404);
      }
      // In the bucket, which did not give it back.
      if (err instanceof RunArchiveError) return c.json({ error: err.message }, 503);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // ── The public view (plans/public-surface.md) ────────────────────────────
  // What a PERSON put in the server's public view, read by anyone under
  // `/public/*` (src/public-routes.ts), from the record alone whatever the
  // gate's mode. The record's door is `/public-view` — behind the gate like
  // every route (a peer's write is a 403), and no step or builder tool
  // writes it. Never a "publish": nothing is copied or versioned.
  // The public view reads this disk only: an anonymous caller walking a
  // public workflow's run ids must not be able to restore its whole archive.
  /** This server's name (the brand's `name`, src/brand.ts), read per use: an
   *  app document carries it (`<meta name="strut-name">`) and the invite page
   *  says it. A brand file that does not read is no name. */
  const serverName = async (): Promise<string | undefined> => (await readBrand(dataDir).catch(() => undefined))?.name;
  const publicSurface = createPublicSurface({
    dataDir,
    store: localStore,
    ...(graph ? { graph: { reader: graph.reader, schemas: graph.schemas } } : {}),
  });
  // The renamed apps' place in the public view (src/apps/renamed-boot.ts).
  try {
    const carried = await carryRenamedRecords({ publicView: publicSurface });
    for (const line of carried) console.log(`[apps] ${line}`);
  } catch (err) {
    console.warn(`[apps] a renamed app's place in the public view was not carried over:`, err instanceof Error ? err.message : err);
  }
  // The old Tasks page is no app now (src/apps/tasks-link.ts): out of the
  // public view, so a link to it opens the box's worker page in its place.
  try {
    const view = await publicSurface.get();
    if (view.apps.some((a) => a.name === TASKS_APP)) {
      await publicSurface.set({ ...view, apps: view.apps.filter((a) => a.name !== TASKS_APP) });
      console.log(`[apps] ${TASKS_APP} left the public view: its links open the box's worker page`);
    }
  } catch (err) {
    console.warn(`[apps] ${TASKS_APP} could not be taken out of the public view:`, err instanceof Error ? err.message : err);
  }
  {
    // Keep the public view's visible-refs index current as steps end.
    const bag = services as Record<string, unknown>;
    const prior = (bag["onRunEvent"] as ((workflow: string, event: RunEvent) => unknown) | undefined)?.bind(bag);
    bag["onRunEvent"] = async (workflow: string, event: RunEvent) => {
      try {
        await prior?.(workflow, event);
      } finally {
        publicSurface.noteEvent(workflow, event);
      }
    };
  }
  /** A page's `config.workflow` as the app's package means it (package
   *  first, as `run/*` resolve it through `ctx.resolveWorkflow`): what the
   *  public view's names are compared with. */
  const workflowInApp = (app: string, name: string) =>
    nameInPackageAsync(packagePrefixOf(app), name, async (candidate) => !!(await workspace.getWorkflowMetadata(candidate).catch(() => null)));
  const inAppPackage = async (app: string, config: Record<string, unknown>): Promise<Record<string, unknown>> =>
    typeof config["workflow"] === "string" && config["workflow"] ? { ...config, workflow: await workflowInApp(app, config["workflow"]) } : config;
  /** A public app as a visitor's host reads it: the version people open
   *  (the held release's once the public view holds it). */
  const publicAppInfo = async (name: string) => {
    // Never `apps.get`: anyone loads this, and that one hashes the app's
    // files and reads its errors and its use.
    const dir = await apps.versionDir(name).catch(() => null);
    const manifest = dir && (await apps.manifestOf(name, dir.version).catch(() => null))?.manifest;
    if (!manifest) return null;
    const build = await readBuildInfo(dir.path);
    return {
      name,
      version: dir.version,
      title: manifest.title,
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(manifest.icon ? { icon: manifest.icon } : {}),
      ...(manifest.permissions?.length ? { permissions: manifest.permissions } : {}),
      ...(manifest.csp?.resourceDomains?.length ? { resourceDomains: manifest.csp.resourceDomains } : {}),
      // The wallet it asks for, as its build recorded it: a visitor's page
      // in a native host's web view is offered the person's wallet on it
      // (plans/app-payments.md §11 R8).
      ...(build?.wallet ? { wallet: build.wallet } : {}),
      ...(build?.account ? { account: build.account } : {}),
    };
  };
  /** What the `runnable` checks ask of the server (src/public-runnable.ts). */
  const runnableDeps: RunnableDeps = {
    workspace,
    registry: () => registry,
    stepSources: () => stepSources,
    wallet: () => payments.lightning() !== null,
    ...(opts.publicRuns?.principal ? { principal: opts.publicRuns.principal } : {}),
  };
  // Anyone's call of a runnable STEP (plans/paid-runs.md §6, work item 6;
  // src/public-tools.ts): its config checked, a priced one's reserve set
  // aside, the step run once against an allowlist — the visitor's bag, with
  // the whole graph read-only (the `jobs` list's, on a host that set
  // `graphReaders`) and an http that reaches no private address — never
  // kept as a run, and charged by the rule.
  const toolHttp = guardedHttp();
  // Made at each call: without the private domains as they are now.
  const toolGraph = () => (graph ? graphFor(graphView(graph, opts.graphReaders, "jobs", privates), undefined) : null);
  const publicTools = createPublicTools({
    ledger,
    surface: publicSurface,
    registry: () => registry,
    services: () => {
      const bag = services as Record<string, unknown>;
      return publicToolServices(bag, {
        graph: toolGraph(),
        http: toolHttp,
        // The runs as a visitor reads them, held to the public view; no
        // launcher, so a tool launches nothing.
        ...(bag["runs"] ? { runs: visitorRuns(bag["runs"] as Parameters<typeof visitorRuns>[0], { surface: () => publicSurface.get() }) } : {}),
      });
    },
    credit,
    draining: () => drain.refusal(),
    ...(opts.publicRuns?.principal ? { principal: opts.publicRuns.principal } : {}),
  });
  /** The page old Tasks links open: the worker page of the package that
   *  answers `human` (src/apps/tasks-link.ts). */
  const tasksPage = async (publicApps?: readonly string[]): Promise<string | null> =>
    boxWorkerPage({
      provider: humanProvider?.package,
      publicApps: publicApps ?? (await publicSurface.get()).apps.map((a) => a.name),
      manifestOf: (name) => apps.manifestOf(name),
    });
  // The invites service (made below), for a short link's redirect.
  let inviteService: ReturnType<typeof createInvites> | undefined;
  let peelUpgrade: ReturnType<typeof createPeelUpgrade> | undefined;
  const publicDoors = publicRoutes(app, {
    ...(opts.publicRequestsPerMinute !== undefined ? { ratePerMinute: opts.publicRequestsPerMinute } : {}),
    inviteLink: async (short, base) => inviteService?.resolveShort(short, base),
    surface: publicSurface,
    baseOf: (c) => baseOfRequest(c),
    visitorAddress,
    passes: testPass,
    workspace,
    store: localStore,
    runnable: async () => {
      let descriptions: Map<string, string | undefined> | undefined;
      return listRunnable(await publicSurface.get(), {
        ...runnableDeps,
        workflowDescription: async (name) => (descriptions ??= new Map((await workspace.listWorkflows()).map((w) => [w.name, w.description]))).get(name),
        ledger,
      });
    },
    // What this server has been paid for credit, shown once something here is priced.
    sales: async () => ((await publicSurface.get()).runnable.some(isPriced) ? salesOf(await ledger()) : undefined),
    registry: () => registry,
    stepSources: () => stepSources,
    ...(artifacts ? { artifacts } : {}),
    fileHeaders: (path) => artifactHeaders(path),
    documentHeaders: (path) => artifactHeaders(path, true),
    // An old Tasks link opens the box's worker page.
    standIn: async (name) => (name === TASKS_APP ? tasksPage() : null),
    copyPeerPage: (name, peer) => peerPages.ensure(name, peer),
    serverName,
    brandStyles: async (appName?: string) => brandStylesFor(await readBrand(dataDir), appName),
    liveStatus,
    opened: (name, c) => {
      if (!nobodysUse(c, visitorOf(c)?.actor)) appMonitor.opened({ app: name, from: "visitor" });
    },
    apps: {
      nameOf: (name) => apps.nameOf(name),
      info: publicAppInfo,
      async document(name) {
        const dir = await apps.versionDir(name);
        if (!dir) return null;
        const bytes = await readAppFile(dir.path, DOCUMENT_FILE);
        if (!bytes) return null;
        // What its page may start (plans/paid-runs.md §10): the workflows
        // it grants that anyone may run, under the names it grants them by
        // (a package's own bare), with what a visitor reads of its runs.
        const grants = (await apps.manifestOf(name, dir.version).catch(() => null))?.manifest.grants.workflows ?? [];
        const surface = await publicSurface.get();
        const runnable: Array<{ name: string; results: "output" | "run" }> = [];
        for (const g of grants) {
          const full = await workflowInApp(name, g);
          const item = surface.runnable.find((r) => r.kind === "workflow" && r.name === full);
          if (item) runnable.push({ name: g, results: item.results === "run" ? "run" : "output" });
        }
        return { version: dir.version, html: withPublicIdentity(Buffer.from(bytes).toString("utf8"), publicAppIdentity(name, dir.version), runnable, await serverName()) };
      },
    },
    // Anyone's launch (plans/paid-runs.md §3, §6): the workflow as published
    // — no params, no settings, no job — with no actor, billed to the host's
    // public principal else its owner, under `public/<runId>/` (runner.ts
    // `bindPublic`), its cap on the launch.
    credit,
    tools: publicTools,
    launches: {
      runs: publicRuns,
      draining: () => drain.refusal(),
      disabled: async (name) => (await workflowDisabled(workspace, name)) ?? undefined,
      workflowCap: async (name) => {
        const meta = await workspace.getWorkflowMetadata(name).catch(() => null);
        try {
          return resolveRunCap(workflowRunCap(meta));
        } catch {
          return workflowRunCap(meta);
        }
      },
      launch: (flow, input, o) => {
        launchDetached(flow, { input, runId: o.runId }, {
          origin: "public",
          ...(opts.publicRuns?.principal ? { principal: opts.publicRuns.principal } : {}),
          ...(o.maxCostUsd !== undefined ? { maxCostUsd: o.maxCostUsd } : {}),
          ...(o.credit ? { credit: o.credit } : {}),
          ...(o.visitor ? { visitor: o.visitor } : {}),
          ...(o.via ? { via: o.via } : {}),
          // A signed-in visitor is who the run is for, never who pays
          // (launchDetached keeps a public run's principal off its actor).
          ...(o.actor ? { actor: o.actor } : {}),
          ...(o.attachments?.length ? { attachments: o.attachments } : {}),
        });
      },
      cancel: async (name, runId) => {
        const { status, ...body } = await controlLiveRun(name, runId, "cancel");
        return { status: status === 403 ? 404 : status, body };
      },
    },
  });
  /** What the record names that this server does not hold — reported to
   *  the person, never refused: an item may come later, and one that is
   *  gone is skipped by every read. */
  const publicViewMissing = async (s: PublicSurface) => {
    const workflows = new Set((await workspace.listWorkflows()).map((w) => w.name));
    const appNames = new Set((await apps.list().catch(() => [])).map((a) => a.name));
    const tree = s.concepts.length ? await publicSurface.conceptTree().catch(() => undefined) : undefined;
    const named = (kind: "workflow" | "step", listed: string[]) => [...new Set([...listed, ...s.runnable.filter((r) => r.kind === kind).map((r) => r.name)])];
    return {
      workflows: named("workflow", s.workflows.map((w) => w.name)).filter((n) => !workflows.has(n)),
      steps: named("step", s.steps).filter((t) => !registry[t]),
      concepts: tree ? tree.missing : s.concepts.length && !graph ? s.concepts : [],
      apps: s.apps.map((a) => a.name).filter((n) => !appNames.has(n)),
    };
  };
  app.get("/public-view", async (c) => {
    const s = await publicSurface.get();
    return c.json({ surface: s, missing: await publicViewMissing(s) });
  });
  /** `PUT /public-view`'s save, the ONE function the route and
   *  `app/make-public`'s door (src/public-view.ts) write the record through,
   *  so the two cannot drift: its checks, the record, the hold. `holdAt`
   *  (the door's) holds an app at that version before anything is written,
   *  and a hold that fails refuses the whole save. */
  const savePublicView: PublicViewSave = async (body, o) => {
    // A served box's public view is its package's (plans/app-repos.md §2.1):
    // written from `serve.yaml` at every deploy, never by hand.
    if (serveRef) {
      return { status: 409, body: { error: `serve_owned: this strut server serves ${serveRef.ref}, whose ${SERVE_FILE} writes the public view at every deploy — change ${SERVE_FILE} in the package and deploy it` } };
    }
    const problem = surfaceProblem(body);
    if (problem) return { status: 400, body: { error: problem } };
    // What anyone may run is checked whole at every save (plans/paid-runs.md
    // §2): each refusal names its item, and nothing is written.
    const normalized = normalizeSurface(body);
    const problems = await runnableProblems(normalized, runnableDeps);
    if (problems.length) return { status: 400, body: { error: problems.join("; "), problems } };
    const by = o.actor ? { by: o.actor } : {};
    const held: Array<{ app: string; version?: string; release?: string; error?: string }> = [];
    // The door's hold, at the version the admin accepted: before the record
    // says the app is public, so a failure writes nothing.
    for (const [name, version] of Object.entries(o.holdAt ?? {})) {
      try {
        const rel = await apps.releases(name);
        if (rel && rel.live !== "latest" && rel.releases.find((r) => r.id === rel.live)?.version === version) continue;
        const release = await apps.promote(name, version, by);
        held.push({ app: name, version, release: release.id });
      } catch (err) {
        return { status: 409, body: { error: `hold_failed: ${name} cannot be held at ${version}: ${err instanceof Error ? err.message : String(err)}` } };
      }
    }
    // The first priced item mints the credit tokens' root (§4.2), before the
    // record says anything is for sale.
    if (normalized.runnable.some(isPriced)) await payments.settings.ensureL402Root();
    const before = new Set((await publicSurface.get()).apps.map((a) => a.name));
    const next = await publicSurface.set(normalized);
    // An app added to the public view is HELD at the version it shows
    // (plans/public-surface.md §2, as pinning holds, plans/app-releases.md):
    // a builder's later publish is a draft until a person moves the release.
    for (const a of next.apps) {
      // A linked box's page follows what that box has live (src/apps/peer-pages.ts).
      if (before.has(a.name) || o.holdAt?.[a.name] || a.peer) continue;
      try {
        // A seeded app follows strut's releases: nothing to hold.
        const rec = await workspace.getApp(a.name).catch(() => null);
        if (rec?.versions[rec.active]?.source === "seed") continue;
        const rel = await apps.releases(a.name);
        if (!rel || rel.live !== "latest") continue;
        const dir = await apps.versionDir(a.name);
        if (!dir) continue;
        const release = await apps.promote(a.name, dir.version, by);
        held.push({ app: a.name, version: dir.version, release: release.id });
      } catch (err) {
        held.push({ app: a.name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    viewChanged();
    return { status: 200, body: { surface: next, missing: await publicViewMissing(next), ...(held.length ? { held } : {}) } };
  };
  app.put("/public-view", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const actor = await resolveActor(c);
    const out = await savePublicView(body, actor ? { actor } : {});
    return c.json(out.body, out.status as 200 | 400 | 409);
  });
  // What the dialog's third box ("anyone can run it") shows for a workflow
  // or a step (plans/paid-runs.md §2): what its closure can do, what its
  // runs here cost over the last 30 days (run summaries, never the ledger),
  // and the facts the save checks — an `input:` block, an owner or the
  // host's principal, a wallet — so the dialog says what is missing first.
  app.get("/public-view/runnable", async (c) => {
    const wf = c.req.query("workflow");
    const step = c.req.query("step");
    if (!wf === !step) return c.json({ error: "name a workflow (?workflow=) or a step (?step=)" }, 400);
    const item = wf ? { kind: "workflow" as const, name: wf } : { kind: "step" as const, name: step! };
    const can = await runnableCan(item, runnableDeps);
    if (!can) return c.json({ error: `no ${item.kind} "${item.name}" on this strut server` }, 404);
    const flow = wf ? await workspace.getWorkflow(wf).catch(() => null) : null;
    const owner = wf ? (await workspace.getWorkflowMetadata(wf))?.owner : undefined;
    return c.json({
      ...item,
      can,
      costs: await recentCosts(store, wf ?? `step:${step}`),
      ...(wf ? { input: flow?.inputBlock != null } : {}),
      ...(owner ? { owner } : {}),
      ...(opts.publicRuns?.principal ? { principal: opts.publicRuns.principal } : {}),
      wallet: runnableDeps.wallet(),
      gateway: !!opts.llmAuth,
    });
  });
  // What adding an app or a workflow brings along, for the dialog to
  // pre-check (src/public-view.ts): every line with what it exposes. The
  // same reads `app/make-public`'s card lists.
  const publicViewDeps: PublicViewDeps = {
    workspace,
    registry: () => registry,
    stepSources: () => stepSources,
    app: async (name, version) => {
      const view = await apps.get(name, version).catch(() => null);
      return view ? { version: view.version, title: view.manifest.title, ...(view.versions[view.version]?.summary ? { summary: view.versions[view.version]!.summary! } : {}), ...(view.manifest.account?.style === "none" ? { noAccount: true as const } : {}), ...(view.manifest.data?.visitors ? { tables: { unowned: unowned(view.build?.sql?.statements ?? []).map(oneLine) } } : {}), grants: { workflows: view.manifest.grants.workflows, steps: view.manifest.grants.steps } } : null;
    },
    walk: (roots) => publicSurface.walk(roots),
  };
  app.get("/public-view/needs", async (c) => {
    const appName = c.req.query("app");
    const version = c.req.query("version");
    const wf = c.req.query("workflow");
    const out = await publicViewNeeds(publicViewDeps, { ...(appName ? { app: appName } : {}), ...(appName && version ? { version } : {}), ...(wf ? { workflow: wf } : {}) });
    return "error" in out ? c.json(out, 404) : c.json(out);
  });
  // `app/make-public`'s door on the shared bag (src/public-view.ts;
  // plans/public-surface.md §2 "The door", ruled 2026-11-13): the card's
  // reads, and an add that opens only for an ACCEPTED proposal of that step
  // on disk (an admin's) for the app and version — the record is the proof,
  // as for package/install — written through the route's
  // own save. A host's own `publicView` wins.
  if (!(services as Record<string, unknown>)["publicView"]) {
    (services as Record<string, unknown>)["publicView"] = Object.freeze(
      createPublicViewDoor({
        needs: async (name, version) => publicViewNeeds(publicViewDeps, { app: name, ...(version ? { version } : {}) }),
        view: () => publicSurface.get(),
        app: async (name, version) => {
          const rec = await workspace.getApp(name).catch(() => null);
          if (!rec) return null;
          return { version: rec.version, held: !!rec.live, seeded: rec.versions[version ?? rec.version]?.source === "seed", ...(rec.versions[version ?? rec.version]?.summary ? { summary: rec.versions[version ?? rec.version]!.summary! } : {}) };
        },
        served: () => serveRef?.ref,
        proposal: (id) => readProposal(proposalsRoot(dataDir), id),
        save: savePublicView,
        base: () => lastBase,
        standIn: async (name) => (name === TASKS_APP ? tasksPage() : null),
      }),
    );
  }

  // ── Apps (plans/apps.md §7.2) ────────────────────────────────────────────
  // A workspace app's pointers and its version directories. The files are
  // served exactly as a run's artifacts are: the listing mints the app's
  // FILE TOKEN (`app:<name>@<vN>`, auth.ts), a file under it opens with
  // `?t=`, and `dist/index.html` — the document — is served with the token
  // written into its `<meta name="strut-app-token">` and `CSP: sandbox
  // allow-scripts`, so the page's calls carry its identity and the key is
  // never in a URL it can read. Read with the key instead it carries no meta
  // and runs no script. A name may hold `/` (`acme/hvac/invoices`): encoded
  // in the URL, decoded by the router. `POST /apps` is a PERSON's door: its
  // grants are unrestricted (§9); build errors are a 400.

  const appRoute = (c: Context): { name: string } | Response => {
    const name = c.req.param("name") ?? "";
    try {
      validateAppName(name);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    // By a name it had before it was published to a team, too.
    return { name: apps.nameOf(name) };
  };

  // An ADMIN-ONLY app (`admin: true` in its manifest, specs/API.md §14.4)
  // is an admin's: left out of the list, and its version's files refused,
  // for anyone short of full scope — a member's session, a person token, a
  // peer. Read by its file token, the document still opens: only a listing
  // a full-scope caller made mints one.
  app.get("/apps", async (c) => {
    const scope = await scopeOf(c);
    const full = scope === "full";
    // The box's Workers app says so (`workers: true`): an admin's, so
    // marked for full scope alone (src/apps/workers-app.ts).
    const box = await workersApp().catch(() => null);
    const listed = (await apps.list()).map((a) => (full && a.name === box ? { ...a, workers: true as const } : a));
    // A person token minted for apps by name lists those alone.
    const named = tokenApps(personOf(c));
    // No Cache-Control: the UI reads the list again right after a publish,
    // set-live or pin, and a cached copy would hide the change.
    const shown = full ? listed : listed.filter((a) => !a.admin && (!named || named.includes(a.name)));
    // Who used an app is its own people's to read, not another strut's.
    return c.json({ apps: scope === "peer" ? shown.map(({ usageWeek: _week, ...a }) => a) : shown });
  });
  const adminAppRefusal = async (c: Context, name: string, version?: string): Promise<Response | null> => {
    if (version && isPreviewLabel(version)) return null;
    if ((await scopeOf(c)) === "full") return null;
    const rec = await workspace.getApp(name, version).catch(() => null);
    return rec?.manifest.admin ? c.json({ error: `App "${name}" is an admin's: the deployment key or an admin's session` }, 403) : null;
  };
  /** Is who asks for a look an admin of this server, for sure? The key's own
   *  holder, an admin's session or an admin's link. The key naming someone
   *  (`x-strut-actor`) says who, never their role. */
  const adminLooks = async (c: Context): Promise<boolean> =>
    linkedAdmins.has(c.req.raw) || ((await scopeOf(c)) === "full" && !c.req.header("x-strut-actor"));

  app.get("/apps/:name", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const version = c.req.query("version") || undefined;
    const admin = await adminAppRefusal(c, at.name, version);
    if (admin) return admin;
    // Another strut names its actor in a header, so it reads as nobody.
    const scope = await scopeOf(c);
    const actor = scope === "peer" ? undefined : await resolveActor(c);
    const view = await apps.get(at.name, version, { admin: scope === "full", ...(actor ? { actor } : {}) });
    if (!view) return c.json({ error: version ? `App "${at.name}" has no version ${version}` : `App "${at.name}" not found` }, 404);
    if (scope === "peer") delete view.usageWeek;
    return c.json(view);
  });

  // What the app's pages cost the server (src/apps/monitor.ts): calls,
  // failures and data per minute for the last hour and by step type for the
  // last day, and the warnings — kept in the app's `.usage/`, so across restarts.
  app.get("/apps/:name/usage", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    // An admin's app (strut/earnings, the Workers app): its calls are an admin's too.
    const admin = await adminAppRefusal(c, at.name);
    if (admin) return admin;
    if (!(await workspace.getApp(at.name))) return c.json({ error: `App "${at.name}" not found` }, 404);
    const report = appMonitor.report(at.name);
    // A warning's `example` is the config of somebody's call: not a link's to read.
    return c.json(personOf(c)?.account ? { ...report, warnings: report.warnings.map(({ example: _example, ...w }) => w) } : report);
  });

  app.get("/apps/:name/versions", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const admin = await adminAppRefusal(c, at.name);
    if (admin) return admin;
    const rec = await workspace.getApp(at.name);
    if (!rec) return c.json({ error: `App "${at.name}" not found` }, 404);
    // `live`, `releases` (with their locks) and `behind`: plans/app-releases.md §1.2.
    const releases = await apps.releases(at.name);
    return c.json({
      name: at.name,
      active: rec.active,
      versions: rec.versions,
      ...(rec.publisher ? { publisher: rec.publisher } : {}),
      ...(rec.owner ? { owner: rec.owner } : {}),
      ...(rec.pinned ? { pinned: true } : {}),
      ...(releases ?? { live: "latest", releases: [], behind: [] }),
    });
  });

  /** The version's directory, or the 404 / 400 that says why not. */
  const appVersionRoute = async (c: Context): Promise<{ name: string; version: string; path: string; hash: string } | Response> => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const version = c.req.param("version") ?? "";
    // A preview (`apps.preview`, app/look { path }) is hosted where a version is.
    if (!/^v\d+$/.test(version) && !isPreviewLabel(version)) return c.json({ error: `"${version}" is not a version label (v1, v2, …)` }, 404);
    const dir = await apps.versionDir(at.name, version);
    if (!dir) return c.json({ error: `App "${at.name}" has no version ${version}` }, 404);
    return { name: at.name, version, path: dir.path, hash: dir.hash };
  };

  app.get("/apps/:name/:version/files", async (c) => {
    const refused = badToken(c);
    if (refused) return refused;
    const at = await appVersionRoute(c);
    if (at instanceof Response) return at;
    if (!carriesFileToken(c)) {
      const admin = await adminAppRefusal(c, at.name, at.version);
      if (admin) return admin;
    }
    const token = fileToken({ kind: "app", id: `${at.name}@${at.version}` });
    return c.json({ app: at.name, version: at.version, hash: at.hash, files: await listAppFiles(at.path), ...(token ? { token } : {}) });
  });

  app.get("/apps/:name/:version/files/:path{.+}", async (c) => {
    const refused = badToken(c);
    if (refused) return refused;
    const at = await appVersionRoute(c);
    if (at instanceof Response) return at;
    if (!carriesFileToken(c)) {
      const admin = await adminAppRefusal(c, at.name, at.version);
      if (admin) return admin;
    }
    const relPath = c.req.param("path");
    let bytes: Uint8Array | null;
    try {
      bytes = await readAppFile(at.path, relPath);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    if (!bytes) return c.json({ error: `no file "${relPath}" in ${at.name}@${at.version}` }, 404);
    const tokenRead = carriesFileToken(c);
    if (relPath === DOCUMENT_FILE) {
      // The page itself is asked for: an OPEN (src/apps/monitor.ts). Not a
      // preview's, nor another strut's, which reads a page to copy it too
      // (src/apps/peer-pages.ts); its people count by what they do.
      const scope = await scopeOf(c);
      const by = (await resolveActor(c)) ?? undefined;
      if (!isPreviewLabel(at.version) && !isPeerScope(scope) && scope !== "visitor" && !nobodysUse(c, by)) {
        appMonitor.opened({ app: at.name, from: "member", ...(by ? { viewer: by } : {}) });
      }
      // The document: the app's IDENTITY goes in as it is served (§7.2;
      // `appIdentity`, auth.ts — the scope and its token, what `step_run`
      // reads the app off): under the token it was read with; on a strut
      // with no secret to sign one (nothing minted, the gate open) the
      // scope alone, so a dev strut's apps still call; read with the key
      // instead, nothing.
      const html = Buffer.from(bytes).toString("utf8");
      const signs = fileToken({ kind: "app", id: `${at.name}@${at.version}` }) !== undefined;
      const identity = tokenRead || !signs ? appIdentity(at.name, at.version) : undefined;
      const name = await serverName();
      // Its pictures by link (src/file-links.ts), from this server.
      const served = withFileLinks(identity ? withToken(html, identity, name) : withoutTokenMeta(html, name), baseOfRequest(c));
      // The same bytes every time a version is served (the identity is a
      // signature of it, not a nonce), so a host keeps them and asks again
      // with If-None-Match: a rebuild, a rotated key or another version
      // changes the tag.
      const etag = `"${createHash("sha256").update(served).digest("hex").slice(0, 32)}"`;
      const headers = { ...artifactHeaders(relPath, tokenRead), etag, "cache-control": "private, no-cache" };
      if (etagMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
      return c.body(served, 200, headers);
    }
    return c.body(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, 200, artifactHeaders(relPath, tokenRead));
  });

  // Publish from a files map: `{ name, files: { "app.yaml": "…", "src/App.tsx": "…", "public/logo.png": { base64 } }, publisher?, upstream? }`.
  // Written to a scratch directory, built, recorded, copied into place.
  app.post("/apps", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      name?: unknown;
      files?: unknown;
      publisher?: unknown;
      upstream?: unknown;
      reactivateKnown?: unknown;
    };
    if (typeof body.name !== "string" || !body.name) return c.json({ error: "name is required" }, 400);
    if (!body.files || typeof body.files !== "object" || Array.isArray(body.files) || !Object.keys(body.files).length) {
      return c.json({ error: "files is required: a path → content map (text, or { base64 } for a binary file), app.yaml among them" }, 400);
    }
    try {
      validateAppName(body.name);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const reserved = reservedAppName(body.name);
    if (reserved) return c.json({ error: reserved }, 400);
    const scratch = await mkdtemp(join(tmpdir(), "strut-app-publish-"));
    let result: AppPublishResult;
    try {
      await writeAppFiles(scratch, body.files as Record<string, string | { base64: string }>);
      const actor = await resolveActor(c);
      result = await apps.publish(scratch, body.name, {
        surface: "person",
        source: "api",
        ...(typeof body.publisher === "string" ? { publisher: body.publisher } : {}),
        ...(actor ? { actor } : {}),
        ...(body.upstream === null || (body.upstream && typeof body.upstream === "object") ? { upstream: body.upstream as Upstream | null } : {}),
        ...(typeof body.reactivateKnown === "boolean" ? { reactivateKnown: body.reactivateKnown } : {}),
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    if (!result.ok) return c.json({ error: "the app did not build", errors: result.errors, warnings: result.warnings }, 400);
    return c.json(result, 201);
  });

  // What people open (plans/app-releases.md §1.2): `{ version: "vN" }`
  // PROMOTES — a new release with a lock on the workflows and steps the
  // version reaches, made live, the app held; `{ release: "rN" }` makes an
  // earlier release live again; `{ version: "latest" }` follows the newest
  // publish. A person's door.
  app.put("/apps/:name/active", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const body = (await c.req.json().catch(() => ({}))) as { version?: unknown; release?: unknown };
    const version = typeof body.version === "string" && body.version ? body.version : undefined;
    const release = typeof body.release === "string" && body.release ? body.release : undefined;
    if (!version === !release) return c.json({ error: 'one of version ("vN", or "latest" to follow the newest publish) or release ("rN") is required' }, 400);
    let made: AppRelease | undefined;
    try {
      if (release) await apps.setLive(at.name, release);
      else if (version === "latest") await apps.setLive(at.name, null);
      else {
        const actor = await resolveActor(c);
        made = await apps.promote(at.name, version!, actor ? { by: actor } : {});
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, /not found/.test(message) ? 404 : 409);
    }
    const rec = await workspace.getApp(at.name);
    return c.json({ ok: true, name: at.name, active: rec?.active, live: rec?.live ?? "latest", ...(made ? { release: made } : {}) });
  });

  // Pin the app as a TAB, or unpin it: `{ pinned: boolean }` — the record's
  // flag a host reads off `GET /apps` (hive's sidebar for the workspace this
  // strut is the swarm of). A person's door, like `/active`; `app/pin` is
  // the builder's.
  app.put("/apps/:name/pin", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const body = (await c.req.json().catch(() => ({}))) as { pinned?: unknown };
    if (typeof body.pinned !== "boolean") return c.json({ error: "pinned is required: true or false" }, 400);
    let made: AppRelease | undefined;
    try {
      const actor = await resolveActor(c);
      made = (await apps.pin(at.name, body.pinned, actor ? { by: actor } : {})).release;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, /not found/.test(message) ? 404 : 409);
    }
    // Pinning holds an app that followed latest (plans/app-releases.md): `release` is the one made.
    const live = (await workspace.getApp(at.name))?.live ?? "latest";
    return c.json({ ok: true, name: at.name, pinned: body.pinned, live, ...(made ? { release: made } : {}) });
  });

  // An app's SCREENSHOTS, a person's door (src/apps/screenshots.ts; the
  // Versions flyout's Screenshots section): the list a version's app.yaml
  // names, and a new list saved as a new version — a draft when the app is
  // held. `take` looks at a version as a person opening it sees it
  // (`app/look`) and hands back the PNG, which a save then includes.
  // The app's own SQLite (plans/apps.md §4.4): the file as it is now, a
  // copy taken in one go (VACUUM INTO). Every row of every table, so an
  // admin's read (full scope), as GET /people is.
  app.get("/apps/:name/data", async (c) => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: an app's database is an admin's read (the deployment key or an admin's session)" }, 403);
    const at = appRoute(c);
    if (at instanceof Response) return at;
    if (!(await workspace.getApp(at.name).catch(() => null))) return c.json({ error: `App "${at.name}" not found` }, 404);
    const kept = await sharedData?.home({ name: at.name });
    if (kept) return c.json({ error: `App "${at.name}" keeps its data on ${kept}: download it there` }, 409);
    const copy = await appDb.copy(at.name);
    if (!copy) return c.json({ error: `App "${at.name}" has no database yet: its migrations (db/*.sql) make one at publish` }, 404);
    return new Response(Readable.toWeb(copy.stream) as ReadableStream, {
      headers: {
        "content-type": "application/vnd.sqlite3",
        "content-length": String(copy.bytes),
        "content-disposition": `attachment; filename="${at.name.replace(/\//g, "-")}.db"`,
        "cache-control": "no-store",
      },
    });
  });

  app.get("/apps/:name/screenshots", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const found = await apps.manifestOf(at.name, c.req.query("version") || undefined);
    if (!found) return c.json({ error: `App "${at.name}" not found` }, 404);
    return c.json({ name: at.name, version: found.version, screenshots: found.manifest.screenshots ?? [] });
  });

  app.put("/apps/:name/screenshots", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const reserved = reservedAppName(at.name);
    if (reserved) return c.json({ error: reserved }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { version?: unknown; screenshots?: unknown };
    const problem = screenshotsProblem(body.screenshots);
    if (problem) return c.json({ error: problem }, 400);
    const base = typeof body.version === "string" && body.version ? body.version : undefined;
    if (!(await workspace.getApp(at.name))) return c.json({ error: `App "${at.name}" not found` }, 404);
    const scratch = await mkdtemp(join(tmpdir(), "strut-app-screenshots-"));
    let result: AppPublishResult;
    try {
      const dir = join(scratch, "app");
      await apps.checkout(at.name, dir, base);
      await applyScreenshots(dir, body.screenshots as ScreenshotEntry[]);
      const actor = await resolveActor(c);
      result = await apps.publish(dir, at.name, { surface: "person", source: "api", ...(actor ? { actor } : {}) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, /not found|has no version/.test(message) ? 404 : 400);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    if (!result.ok) return c.json({ error: `the app did not build with these screenshots: ${result.errors.join("; ")}`, errors: result.errors, warnings: result.warnings }, 400);
    return c.json(result);
  });

  app.post("/apps/:name/screenshots/take", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const body = (await c.req.json().catch(() => ({}))) as { version?: unknown; viewport?: unknown; input?: unknown; fullPage?: unknown };
    const config: Record<string, unknown> = { name: at.name };
    if (typeof body.version === "string" && body.version) config.version = body.version;
    if (body.viewport && typeof body.viewport === "object") config.viewport = body.viewport;
    if (body.input && typeof body.input === "object") config.input = body.input;
    if (body.fullPage === true) config.fullPage = true;
    // The look asks whether its person is an admin; no run says, so this request does.
    const admin = await adminLooks(c);
    const asked = { ...(services as Record<string, unknown>), proposals: { ...(services as { proposals?: ProposalsCapability }).proposals, personIsAdmin: async () => admin } };
    const looked = await runSingleStep("app/look", registry, asked, { config, ...(await actorStamp(c)) });
    if (looked.status !== "success") return c.json({ error: looked.error?.message ?? "the look did not finish" }, 400);
    const out = looked.output as { dir: string; path: string; width: number; height: number; rendered: boolean; hostError?: string; stopped?: { message: string } };
    const shot = join(out.dir, out.path);
    try {
      const why = shotProblem(out);
      if (why) return c.json({ error: `No screenshot: ${why}` }, 422);
      const bytes = await readFile(shot);
      return c.json({ type: "image/png", data: bytes.toString("base64"), bytes: bytes.length, width: out.width, height: out.height });
    } finally {
      // The look's own run: nothing keeps it, so its shot goes too.
      if (looked.runId && out.dir.endsWith(looked.runId)) await rm(out.dir, { recursive: true, force: true });
      else await rm(shot, { force: true });
    }
  });

  // A person's grants of SEALED workflows to an app (src/apps/grants.ts):
  // the assistant (`orchestrator`) for an app with a chat of its own — and,
  // `kind: automations`, the workflows whose schedules its pages manage. The
  // builder's door is `app/grant`, run on an accepted proposal; this is a
  // person's own, like `/pin`. By the app's name: it need not be published
  // yet. `DELETE …?workflow=[&kind=automations]` takes one back.
  app.get("/apps/:name/grants", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    return c.json({ name: at.name, grants: await apps.grantsOf(at.name) });
  });
  app.post("/apps/:name/grants", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const body = (await c.req.json().catch(() => ({}))) as { workflow?: unknown; kind?: unknown };
    if (typeof body.workflow !== "string" || !body.workflow) return c.json({ error: "workflow is required: the sealed workflow the app's pages may run (with kind: automations, the workflow or glob whose schedules they may manage)" }, 400);
    if (body.kind !== undefined && body.kind !== "workflows" && body.kind !== "automations") return c.json({ error: "kind is workflows (the default) or automations" }, 400);
    try {
      const actor = await resolveActor(c);
      const kind = body.kind === "automations" ? { kind: "automations" as const } : {};
      return c.json({ ok: true, name: at.name, grant: await apps.grant(at.name, body.workflow, { ...(actor ? { by: actor } : {}), ...kind }) }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, /^no workflow/.test(message) ? 404 : 400);
    }
  });
  app.delete("/apps/:name/grants", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const workflow = c.req.query("workflow") ?? "";
    if (!workflow) return c.json({ error: "workflow=<name> is required" }, 400);
    const kind = c.req.query("kind") === "automations" ? "automations" : undefined;
    if (!(await apps.revoke(at.name, workflow, kind))) return c.json({ error: `${at.name} holds no ${kind ? "automations " : ""}grant of "${workflow}"` }, 404);
    return c.json({ ok: true, name: at.name, workflow, ...(kind ? { kind } : {}) });
  });

  // A CHANNEL TICKET (plans/app-channels.md §2; auth.ts): what a browser
  // host opens the app's channel socket with, `GET /channels?ticket=…`. The
  // host names the app and version it is showing; the viewer is the
  // request's actor (Hive: the member, as `x-strut-actor` with the swarm
  // key; Peel: a `peer:person` token). A server-level `peer` key is refused.
  /** The app a ticket or a socket may name: a version (or a preview) this strut holds. */
  const channelAppOf = async (name: string, version: string): Promise<ChannelApp | undefined> => {
    if (!/^v\d+$/.test(version) && !isPreviewLabel(version)) return undefined;
    return (await apps.versionDir(name, version)) ? { name, version } : undefined;
  };
  app.post("/apps/:name/channel-ticket", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const body = (await c.req.json().catch(() => ({}))) as { version?: unknown; peer?: unknown };
    const version = typeof body.version === "string" ? body.version : "";
    if (!version) return c.json({ error: "version is required: the version the host is showing (v1, v2, … or a preview's label)" }, 400);
    // A PEER's app (plans/app-channels.md §4): its channels are the peer's,
    // and this strut relays the socket there — the peer says whether it
    // holds the version when the relay connects.
    const peer = typeof body.peer === "string" && body.peer ? body.peer : undefined;
    if (body.peer !== undefined && !peer) return c.json({ error: "peer: a peer id" }, 400);
    // A signed-in VISITOR (plans/app-repos.md §5.1): a public app at the
    // version the public view serves, here, named as the visitor itself.
    const visitor = visitorOnly(c) ? visitorOf(c) : undefined;
    if (visitor) {
      const live = (await apps.versionDir(at.name).catch(() => null))?.version;
      if (peer || !(await publicSurface.get()).apps.some((a) => a.name === at.name) || live !== version) {
        return c.json({ error: `forbidden: a visitor's channels are a public app's, at the version the public view serves` }, 403);
      }
      return c.json(channelTicket({ actor: visitor.actor!, app: at.name, version }));
    }
    const actor = await resolveActor(c);
    if (peer) {
      // As this actor reaches it: their own token, else the box's.
      if (!(await peerRecords.reach(peer, actor))) return c.json({ error: `no peer "${peer}" on file` }, 404);
      if (!/^v\d+$/.test(version) && !isPreviewLabel(version)) return c.json({ error: `"${version}" is not a version label` }, 404);
    } else {
      const admin = await adminAppRefusal(c, at.name, version);
      if (admin) return admin;
      if (!(await channelAppOf(at.name, version))) return c.json({ error: `App "${at.name}" has no version ${version}` }, 404);
    }
    return c.json(channelTicket({ ...(actor ? { actor } : {}), app: at.name, version, ...(peer ? { peer } : {}) }));
  });

  // ── Visitors (plans/app-repos.md §5; src/visitors.ts) ──────────────────
  //
  // A visitor of a public app signs strut's CHALLENGE with a key and is then
  // that key's actor here. `GET /visitors` says how (the public view's
  // `visitors`: on a served box, serve.yaml's `signIn`, `visitorKey`) and who
  // this request is; `GET /visitors/challenge` mints a challenge for this
  // host; `POST /visitors/session` checks the signature with the method's
  // verifier and answers the visitor's cookie and `{ actor, token, exp }`
  // (the token for a page framed by another site, ruled 4), keeping a
  // `name` the body carries as the visitor's own (plans/people-and-hosts.md
  // §1: Peel's `sign_in` answers `alias`, which strut's UI sends); `DELETE` signs
  // out. LNURL-auth's wallet calls back on `GET /visitors/lnurl`. All open to
  // anyone: signing in is how a visitor gets a credential.
  const lnurlLogins = createLnurlLogins();
  // A live load test's people are held to no day (plans/scale-tests.md
  // item 5); at its `until` or DELETE the caps hold again.
  const visitorBudget = createVisitorBudget(Date.now, (actor) => tests.inLiveTest(actor));
  /** The methods offered here, and whose key signs. */
  const visitorConfig = async (): Promise<{ methods: string[]; visitorKey: VisitorKeyMode }> => {
    const surface = await publicSurface.get();
    const visitorKey: VisitorKeyMode = surface.visitors?.visitorKey === "domain" ? "domain" : "root";
    return { methods: offeredMethods(signInOf(surface), visitorKey), visitorKey };
  };
  const requestHost = (c: Context) => hostOfRequest({ forwardedHost: c.req.header("x-forwarded-host"), host: c.req.header("host"), url: c.req.url });
  /** Sign `actor` in: the visitor's cookie, and the token beside it. A
   *  `name` the visitor gave is kept as their own (plans/people-and-hosts.md
   *  §1); one that cannot be kept never fails the sign-in. */
  const signVisitorIn = async (c: Context, actor: string, sphinxAddress?: string, name?: unknown) => {
    await joinTest(c, actor);
    const started = startVisitorSession(actor, sphinxAddress)!;
    if (typeof name === "string") await people.setName(actor, name, "self").catch((err) => console.error(`[people] ${actor}'s name was not kept:`, err));
    c.header("set-cookie", visitorSessionCookie(started.token, started.session.exp, isSecureRequest(c)));
    c.header("cache-control", "no-store");
    return c.json({ actor, token: started.token, exp: started.session.exp });
  };
  const noSecret = (c: Context) => c.json({ error: "sign-in needs STRUT_API_KEY or STRUT_SECRET_KEY: a visitor's session is signed with it" }, 503);
  async function visitorCors(c: Context, next: () => Promise<void>) {
    if (c.req.method === "OPTIONS") {
      return c.body(null, 204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, DELETE",
        // `authorization`: the visitor's token (GET /visitors), or a NIP-98 event.
        "access-control-allow-headers": `content-type, authorization, x-strut-ui, ${TEST_HEADER}`,
        "access-control-max-age": "600",
      });
    }
    c.header("access-control-allow-origin", "*");
    await next();
  }

  // A host page on ANOTHER origin signs a visitor in here: another strut's
  // UI hosting this server's public app (specs/API.md §17.9). It reads with
  // no credential of its own — the visitor's token as a bearer — so `*`
  // holds, and the cookie a cross-site answer sets is never stored.
  // One registration: Hono's `/visitors/*` matches `/visitors` too.
  app.use("/visitors/*", visitorCors);

  app.get("/visitors", async (c) => {
    const session = visitorOf(c);
    return c.json({ ...(await visitorConfig()), ...(session ? { actor: session.actor, exp: session.exp } : {}) });
  });

  /** The `/public` budget per address (1200 a minute): the sign-in routes
   *  are open to anyone, and an LNURL login keeps state. A load test's
   *  token from its address skips it. */
  const overVisitorBudget = (c: Context) => {
    const over = publicDoors.overBudget(visitorAddress(c), testPass(c));
    return over ? c.json({ error: "too many requests from this address: try again in a minute", budget: over.budget }, 429, { "retry-after": "60" }) : null;
  };

  app.get("/visitors/challenge", async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    const { methods, visitorKey } = await visitorConfig();
    if (!methods.length) return c.json({ error: "no sign-in on this strut server: its public view names no method (serve.yaml's signIn)" }, 404);
    const minted = visitorChallenge(requestHost(c), visitorKey);
    if (!minted) return noSecret(c);
    c.header("cache-control", "no-store");
    return c.json({ challenge: minted.challenge, exp: minted.exp, methods, visitorKey });
  });

  app.post(VISITOR_SESSION_PATH, async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    const raw = await c.req.text();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw || "{}") as Record<string, unknown>;
    } catch {
      return c.json({ error: "the body is JSON: { challenge, method, … }" }, 400);
    }
    const challenge = typeof body["challenge"] === "string" ? body["challenge"] : "";
    const method = body["method"];
    const refuse = (error: string) => c.json({ error: `unauthorized: ${error}` }, 401);
    const claims = readVisitorChallenge(challenge);
    if (!isVisitorMethod(method) || method === "ticket") {
      return c.json({ error: "method is key, lnurl, nostr or sphinx (a host's ticket is traded at POST /auth/session { ticket })" }, 400);
    }
    // An LNURL login already registered: the page asks whether its wallet
    // has signed (the challenge is spent and may have expired since).
    const host = requestHost(c);
    if (method === "lnurl" && typeof body["k1"] === "string") {
      const got = lnurlLogins.take(body["k1"], challenge, host);
      if ("error" in got) return refuse(got.error);
      if ("pending" in got) return c.json({ pending: true, exp: got.exp }, 202);
      return signVisitorIn(c, got.actor, undefined, body["name"]);
    }
    const inviteCode = typeof body["inviteCode"] === "string" && body["inviteCode"] ? body["inviteCode"] : undefined;
    if (inviteCode !== undefined && method !== "key") {
      return c.json({ error: "inviteCode is only accepted with method: key" }, 400);
    }
    const upgradeTokenRaw = typeof body["upgradeToken"] === "string" && body["upgradeToken"] ? body["upgradeToken"] : undefined;
    if (upgradeTokenRaw !== undefined && method !== "sphinx") {
      return c.json({ error: "upgradeToken is only accepted with method: sphinx" }, 400);
    }
    if (!claims) return refuse("this challenge has expired or is not this server's — ask GET /visitors/challenge for another");
    if (claims.host !== host) return refuse(`this challenge was for ${claims.host}`);
    if (!(method === "key" && inviteCode) && !offeredMethods(signInOf(await publicSurface.get()), claims.visitorKey).includes(method)) {
      return refuse(`"${method}" is not a sign-in this server offers${claims.visitorKey === "domain" && METHOD_INFO[method].rootOnly ? " where its app asks for a key per domain" : ""}`);
    }
    let actor: string | null = null;
    let sphinxAddress: string | undefined;
    let sphinxKeyHex: string | undefined;
    if (method === "key") {
      const key = fromHex(body["key"]);
      const sig = fromHex(body["sig"]);
      if (!key || !sig) return c.json({ error: "key and sig are hex: the public key (SEC1) and the signature (r ‖ s)" }, 400);
      actor = await VERIFIERS["ecdsa-p256"]!(new TextEncoder().encode(challenge), key, sig);
      if (!actor) return refuse("the signature does not hold for this challenge and key");
    } else if (method === "sphinx") {
      // The person's Sphinx key (their wallet's: specs/WALLET.md §1.2
      // `sign_in`), a Lightning signed message over the challenge.
      const key = fromHex(body["key"]);
      const sig = fromHex(body["sig"]);
      if (!key || !sig) return c.json({ error: "key and sig are hex: the compressed secp256k1 key (33 bytes) and the Lightning signed message (65 bytes)" }, 400);
      actor = await VERIFIERS["ln-message"]!(new TextEncoder().encode(challenge), key, sig);
      if (!actor) return refuse("the signature does not hold for this challenge and key");
      sphinxKeyHex = Buffer.from(key).toString("hex").toLowerCase();
      // The account's own address, for a payout (plans/human-steps.md §8.2):
      // kept in the session only when its pubkey is the key that signed;
      // else dropped, and the sign-in holds (an older Peel sends none).
      sphinxAddress = keptSphinxAddress(method, key, body["address"]);
    } else if (method === "nostr") {
      const signer = await nostrSigner(c.req.header("authorization"), { url: `${publicUrlOf(c)}${new URL(c.req.url).pathname}`, method: "POST", body: raw }, Date.now(), (u) => {
        try {
          const url = new URL(u);
          return hostOfRequest({ host: url.host, url: u }) === host && url.pathname.endsWith(VISITOR_SESSION_PATH);
        } catch {
          return false;
        }
      });
      if ("error" in signer) return refuse(signer.error);
      actor = await VERIFIERS.bip340!(signer.id, signer.key, signer.sig);
      if (!actor) return refuse("nostr: the event's signature does not hold");
    }
    // Spent once its signature holds, so a challenge someone only saw
    // cannot be burned.
    if (!redeemVisitorChallenge(challenge)) return refuse("this challenge was already used");
    if (inviteCode) {
      // A no-Peel invite's link is its person's key: this browser signs in as them, whichever browser it is.
      const claimed = await inviteService?.claimKey(inviteCode, actor!);
      if (!claimed?.ok) return refuse(claimed?.reason ?? "this invite link is no longer valid");
      actor = claimed.person;
    }
    if (method === "sphinx" && sphinxKeyHex) {
      if (upgradeTokenRaw) {
        try {
          const linked = await peelUpgrade!.linkSession({
            upgradeToken: upgradeTokenRaw,
            sphinxKey: sphinxKeyHex,
            ...(sphinxAddress ? { sphinxAddress } : {}),
            ...(typeof body["name"] === "string" ? { name: body["name"] } : {}),
          });
          actor = linked.actor;
        } catch (err) {
          if (err instanceof PeelUpgradeError) {
            return c.json({ error: err.message, code: err.code, ...err.detail }, err.status);
          }
          throw err;
        }
      } else {
        // Resolve a linked sphinx:<pubkey> back to the worker's canonical actor (e.g. p256:<hex>).
        const link = await people.linkOf({ kind: "sphinx", key: sphinxKeyHex });
        if (link) actor = link.actor;
      }
    }
    if (method === "lnurl") {
      const { k1, exp } = lnurlLogins.register(challenge, host);
      return c.json({ pending: true, k1, exp, ...lnurlLogin(publicUrlOf(c), k1) }, 202);
    }
    return signVisitorIn(c, actor!, sphinxAddress, body["name"]);
  });

  app.delete(VISITOR_SESSION_PATH, (c) => {
    c.header("set-cookie", visitorSessionCookie(undefined, 0, isSecureRequest(c)));
    return c.body(null, 204);
  });

  // A WORKER WITH NO SPHINX ADDRESS WITHDRAWS (plans/browser-workers.md,
  // ruled 2026-12-03). A sign-in with the browser's own key carries no
  // address, so its HOST PAGE asks the worker where the money goes — an
  // invoice, or a Lightning address and an amount — and posts it here, signed
  // by that key over a fresh challenge (`payoutMessage`). Never the app's
  // page: its frame reaches only the app door, where a package's withdraw
  // step takes an amount and nothing else. The
  // session says who; the signature says the holder of their key asked for
  // this destination, so a stolen token moves no money. A no-Peel invite's
  // link is its person's key: a browser that signed in by it signs for them
  // too, until the invite is revoked (`inviteService.holdsKey`). Then the
  // payer's third door (`payouts.pay`): checked, reserved, sent.
  const payoutHttp: HttpCapability = opts.payments?.http ?? strangerHttp({ timeoutMs: LIGHTNING_ADDRESS_TIMEOUT_MS });
  app.post(VISITOR_WITHDRAW_PATH, async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    c.header("cache-control", "no-store");
    const session = visitorOf(c);
    if (!session?.actor) return c.json({ error: "unauthorized: sign in first (POST /visitors/session)" }, 401);
    const actor = session.actor;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await c.req.text()) || "{}") as Record<string, unknown>;
    } catch {
      return c.json({ error: "the body is JSON: { challenge, key, sig, invoice }, or { challenge, key, sig, address, msat }" }, 400);
    }
    const refuse = (error: string) => c.json({ error: `unauthorized: ${error}` }, 401);
    const refused = (err: PayoutError) => c.json({ error: err.message, code: err.code, ...err.detail }, err.code === "bad_request" || err.code === "bad_invoice" ? 400 : err.code === "test_person" ? 403 : 409);
    // A load test's person is never paid: refused before a stranger's
    // Lightning address is even asked for an invoice.
    if (testPerson(actor)) return refused(new PayoutError("test_person", TEST_PERSON_REFUSAL));
    const challenge = typeof body["challenge"] === "string" ? body["challenge"] : "";
    const key = fromHex(body["key"]);
    const sig = fromHex(body["sig"]);
    if (!key || !sig) return c.json({ error: "key and sig are hex: this browser's public key (SEC1) and its signature (r ‖ s)" }, 400);
    const invoice = typeof body["invoice"] === "string" && body["invoice"].trim() ? body["invoice"] : undefined;
    const address = invoice === undefined && typeof body["address"] === "string" ? body["address"] : undefined;
    const msat = body["msat"];
    if (invoice === undefined && address === undefined) return c.json({ error: "bad_request: send an invoice, or a Lightning address (name@wallet.com) and msat", code: "bad_request" }, 400);
    if (address !== undefined && !parseLightningAddress(address)) return c.json({ error: "bad_address: that is not a Lightning address: one looks like name@wallet.com", code: "bad_address" }, 400);
    if (address !== undefined && (typeof msat !== "number" || !Number.isSafeInteger(msat) || msat <= 0)) {
      return c.json({ error: "bad_request: msat, what you receive, is a whole number of msat above 0", code: "bad_request" }, 400);
    }
    if (!browserKeyOf(actor)) return refused(new PayoutError("no_address", "only a sign-in with this browser's own key withdraws here: sign in with Peel (your Sphinx account) to withdraw"));
    const claims = readVisitorChallenge(challenge);
    if (!claims) return refuse("this challenge has expired or is not this server's — ask GET /visitors/challenge for another");
    if (claims.host !== requestHost(c)) return refuse(`this challenge was for ${claims.host}`);
    // Signed over exactly what the page sent: the destination is the key
    // holder's, whoever carries the session.
    const message = payoutMessage(challenge, invoice !== undefined ? { invoice } : { address: address!, msat: msat as number });
    const signer = await VERIFIERS["ecdsa-p256"]!(new TextEncoder().encode(message), key, sig);
    // Their own key, or a browser that signed in by their no-Peel invite's link (src/payments/invites.ts).
    if (!signer || (signer !== actor && !(await inviteService?.holdsKey(actor, signer)))) {
      return refuse("the signature is not your sign-in key's over this challenge and destination");
    }
    if (!redeemVisitorChallenge(challenge)) return refuse("this challenge was already used");
    try {
      let to: PayoutTo;
      if (invoice !== undefined) to = { invoice };
      else {
        // Before a stranger's server is asked: withdrawing is open to this
        // worker, and the amount is one they may ask now.
        const { payout } = await payouts.of(actor).view();
        if (!payout.on) return refused(new PayoutError(payout.why === "off" ? "payouts_off" : "no_pay_credential", payout.why === "off" ? "withdrawing is turned off on this server" : "this server cannot pay out now"));
        if ((msat as number) < payout.minMsat) return refused(new PayoutError("below_minimum", `the least one withdrawal may ask is ${payout.minMsat / 1000} sats`, { maxMsat: payout.maxMsat }));
        if ((msat as number) > payout.maxMsat) {
          return refused(payout.out ? new PayoutError("payout_out", "your last withdrawal is still on its way: one at a time", { out: payout.out }) : new PayoutError("over_balance", `that is more than you may withdraw now (at most ${payout.maxMsat / 1000} sats)`, { maxMsat: payout.maxMsat }));
        }
        const got = await invoiceFromLightningAddress(payoutHttp, address!, msat as number);
        to = { invoice: got.invoice, to: got.address };
      }
      return c.json(await payouts.pay(actor, to));
    } catch (err) {
      if (err instanceof PayoutError) return refused(err);
      if (err instanceof LightningAddressError) return c.json({ error: `bad_address: ${err.message}`, code: "bad_address" }, 400);
      throw err;
    }
  });

  // Self-serve web-to-Peel upgrade (src/payments/peel-upgrade.ts):
  // GET reports availability, minimum balance, link status, and any active invite;
  // POST (P-256 signed) reserves the worker's balance and mints a Sphinx invite;
  // DELETE (P-256 signed) cancels an unredeemed invite and refunds the reserve.
  const upgradeRefused = (c: Context, err: PeelUpgradeError) =>
    c.json({ error: err.message, code: err.code, ...err.detail }, err.status);

  app.get(VISITOR_UPGRADE_PATH, async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    c.header("cache-control", "no-store");
    const session = visitorOf(c);
    if (!session?.actor) return c.json({ error: "unauthorized: sign in first (POST /visitors/session)" }, 401);
    try {
      return c.json(await peelUpgrade!.status(session.actor, { base: publicUrlOf(c) }));
    } catch (err) {
      if (err instanceof PeelUpgradeError) return upgradeRefused(c, err);
      throw err;
    }
  });

  app.post(VISITOR_UPGRADE_PATH, async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    c.header("cache-control", "no-store");
    const session = visitorOf(c);
    if (!session?.actor) return c.json({ error: "unauthorized: sign in first (POST /visitors/session)" }, 401);
    const actor = session.actor;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await c.req.text()) || "{}") as Record<string, unknown>;
    } catch {
      return c.json({ error: "the body is JSON: { challenge, key, sig, app, msat }" }, 400);
    }
    const refuse = (error: string) => c.json({ error: `unauthorized: ${error}` }, 401);
    const challenge = typeof body["challenge"] === "string" ? body["challenge"] : "";
    const key = fromHex(body["key"]);
    const sig = fromHex(body["sig"]);
    if (!key || !sig) return c.json({ error: "key and sig are hex: this browser's public key (SEC1) and its signature (r ‖ s)" }, 400);
    const appName = typeof body["app"] === "string" ? body["app"].trim() : "";
    const msat = body["msat"];
    if (!appName) return c.json({ error: "bad_request: app is required", code: "bad_request" }, 400);
    if (typeof msat !== "number" || !Number.isSafeInteger(msat) || msat <= 0 || msat % 1000 !== 0) {
      return c.json({ error: "bad_request: msat must be a positive whole number of sats (multiple of 1000)", code: "bad_request" }, 400);
    }
    if (!browserKeyOf(actor)) {
      return c.json({ error: "not_browser_key: only a browser-key account can upgrade to Peel", code: "not_browser_key" }, 409);
    }
    const claims = readVisitorChallenge(challenge);
    if (!claims) return refuse("this challenge has expired or is not this server's — ask GET /visitors/challenge for another");
    if (claims.host !== requestHost(c)) return refuse(`this challenge was for ${claims.host}`);
    const message = peelUpgradeMessage(challenge, appName, msat);
    const signer = await VERIFIERS["ecdsa-p256"]!(new TextEncoder().encode(message), key, sig);
    if (!signer || (signer !== actor && !(await inviteService?.holdsKey(actor, signer)))) {
      return refuse("the signature is not your sign-in key's over this challenge, app and amount");
    }
    if (!redeemVisitorChallenge(challenge)) return refuse("this challenge was already used");
    try {
      return c.json(await peelUpgrade!.create(actor, { app: appName, msat, base: publicUrlOf(c) }));
    } catch (err) {
      if (err instanceof PeelUpgradeError) return upgradeRefused(c, err);
      throw err;
    }
  });

  app.delete(VISITOR_UPGRADE_PATH, async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    c.header("cache-control", "no-store");
    const session = visitorOf(c);
    if (!session?.actor) return c.json({ error: "unauthorized: sign in first (POST /visitors/session)" }, 401);
    const actor = session.actor;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await c.req.text()) || "{}") as Record<string, unknown>;
    } catch {
      return c.json({ error: "the body is JSON: { challenge, key, sig, code }" }, 400);
    }
    const refuse = (error: string) => c.json({ error: `unauthorized: ${error}` }, 401);
    const challenge = typeof body["challenge"] === "string" ? body["challenge"] : "";
    const key = fromHex(body["key"]);
    const sig = fromHex(body["sig"]);
    if (!key || !sig) return c.json({ error: "key and sig are hex: this browser's public key (SEC1) and its signature (r ‖ s)" }, 400);
    const code = typeof body["code"] === "string" ? body["code"].trim() : "";
    if (!code) return c.json({ error: "bad_request: code is required", code: "bad_request" }, 400);
    if (!browserKeyOf(actor)) {
      return c.json({ error: "not_browser_key: only a browser-key account can cancel a Peel upgrade", code: "not_browser_key" }, 409);
    }
    const claims = readVisitorChallenge(challenge);
    if (!claims) return refuse("this challenge has expired or is not this server's — ask GET /visitors/challenge for another");
    if (claims.host !== requestHost(c)) return refuse(`this challenge was for ${claims.host}`);
    const message = peelUpgradeCancelMessage(challenge, code);
    const signer = await VERIFIERS["ecdsa-p256"]!(new TextEncoder().encode(message), key, sig);
    if (!signer || (signer !== actor && !(await inviteService?.holdsKey(actor, signer)))) {
      return refuse("the signature is not your sign-in key's over this challenge and invite code");
    }
    if (!redeemVisitorChallenge(challenge)) return refuse("this challenge was already used");
    try {
      return c.json(await peelUpgrade!.cancel(actor, { code }));
    } catch (err) {
      if (err instanceof PeelUpgradeError) return upgradeRefused(c, err);
      throw err;
    }
  });

  // LNURL-auth's callback (LUD-04): the WALLET, on a phone, signs `k1` with
  // its linking key for this domain. Its answer is the spec's.
  app.get("/visitors/lnurl", async (c) => {
    c.header("access-control-allow-origin", "*");
    const over = publicDoors.overBudget(visitorAddress(c), testPass(c));
    if (over) return c.json({ status: "ERROR", reason: "too many requests from this address", budget: over.budget }, 429);
    const k1 = c.req.query("k1") ?? "";
    const sig = fromHex(c.req.query("sig"));
    const key = fromHex(c.req.query("key"));
    if (c.req.query("tag") !== "login" || !/^[0-9a-f]{64}$/.test(k1)) return c.json({ status: "ERROR", reason: "not an LNURL-auth login of this server" }, 400);
    if (!sig || !key) return c.json({ status: "ERROR", reason: "sig and key are required (LUD-04)" }, 400);
    const got = await lnurlLogins.sign(k1, sig, key);
    return "error" in got ? c.json({ status: "ERROR", reason: got.error }) : c.json({ status: "OK" });
  });

  // ── Load tests (plans/scale-tests.md item 4, src/tests.ts) ─────────────
  //
  // An ADMIN starts one — the key, an admin's session, or an admin's own
  // peer link (`linkedAdmins`) — and is told its token once. A sign-up
  // carrying it (`x-strut-test`) makes a person this box has never seen one
  // of its people (`joinTest`, from `signVisitorIn` and a visitor's ticket).
  // DELETE clears what they did (src/test-cleanup.ts) and answers what was
  // cleared and which packages kept their data. While it is live, its token
  // from its address skips the per-address budgets (`testPass`, item 5).
  const testAdmin = async (c: Context) => linkedAdmins.has(c.req.raw) || (await scopeOf(c)) === "full";
  const testAdminRefused = (c: Context) => c.json({ error: "forbidden: a load test is an admin's (the key, an admin's session, or an admin's own link)" }, 403);
  app.post("/tests", async (c) => {
    if (!(await testAdmin(c))) return testAdminRefused(c);
    const body = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "the body is { minutes, address? }" }, 400);
    const minutes = body["minutes"];
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0 || minutes > TEST_MINUTES_MAX) {
      return c.json({ error: `minutes is how long the test lasts: above 0, at most ${TEST_MINUTES_MAX}` }, 400);
    }
    const address = body["address"];
    if (address !== undefined && (typeof address !== "string" || !address.trim() || address.length > 100)) return c.json({ error: "address is the address the test's requests come from" }, 400);
    const by = (await resolveActor(c)) ?? personOf(c)?.actor ?? "key";
    // No address: the one this POST came from, read as the budgets read a
    // visitor's, so the pass holds for requests from where the admin is.
    const { test, token } = await tests.create({ by, minutes, address: typeof address === "string" ? plainAddress(address) : visitorAddress(c) });
    c.header("cache-control", "no-store");
    return c.json({ ...test, token }, 201);
  });
  app.get("/tests", async (c) => {
    if (!(await testAdmin(c))) return testAdminRefused(c);
    return c.json({ tests: await tests.list() });
  });
  /** Has this box ever seen `actor`: a sign-in, a name or a link
   *  (people.db), or earnings on the books? Only someone it has not may
   *  become a test person. Indexed lookups alone, never the graph: a
   *  sign-up under load must not scan (a test token only signs up fresh
   *  keys). */
  const knownPerson = async (actor: string): Promise<boolean> =>
    (await people.knows(actor)) || ((await (await ledgerIfAny())?.payeeEarned(actor)) ?? 0) > 0;
  /** A sign-up carrying a test's token (`x-strut-test`): a person this box
   *  never saw joins the test. Never fails the sign-in. Then they are seen. */
  const joinTest = async (c: Context, actor: string): Promise<void> => {
    const token = c.req.header(TEST_HEADER)?.trim();
    try {
      if (token) {
        const got = await tests.signUp(token, actor, knownPerson);
        if ("test" in got) console.log(`[tests] ${actor} joined test ${got.test.id}`);
      }
      await people.saw(actor);
    } catch (err) {
      console.error(`[tests] the sign-up of ${actor} was not checked against a test:`, err);
    }
  };
  /** Every store strut keeps by person (docs/security.md "Load tests"),
   *  each cleared of a deleted test's people; and each package's own. */
  const testCleanup: CleanupDeps = {
    stores: {
      runs: runsOf({
        store,
        dataDir,
        keys: async () => [...new Set([...(await workspace.listWorkflows()).map((w) => w.name), RUN_STEP_FLOW, ...Object.keys(registry).map((t) => stepRunKey(t))])],
        live: (workflow, runId) => controllers.get(`${workflow}/${runId}`),
        unpark: (workflow, runId) => waitingRuns.remove(workflow, runId),
      }),
      sessions: async (who) => {
        const set = new Set(who);
        let n = 0;
        for (const s of await sessionStore.list()) {
          if (!sessionOfPeople(s, set)) continue;
          await sessionStore.delete(s.id);
          n++;
        }
        return n;
      },
      ...(graph ? { graph: graphOf(graph, { erased: (ref) => nodeFiles.remove(ref), recorded: (who) => tests.wroteBy(who) }) } : {}),
      ledger: async (who) => (await (await ledgerIfAny())?.forgetWorkers(who)) ?? 0,
      appState: appStateOf({ dataDir, apps: async () => (await apps.list()).map((a) => a.name) }),
      appCalls: async (who) => appMonitor.forgetViewers(who),
      visitorLimits: async (who) => visitorBudget.forget(who),
      people: (who) => people.forget(who),
    },
    packages: async () =>
      (await listInstalledPackages({ workspace, cache: packageStore, ...(graph ? { graph } : {}) })).filter(holdsItsOwn).map((p) => ({ package: p.package, ...(p.provides?.cleanup ? { cleanup: p.provides.cleanup } : {}) })),
    runPackageStep: async (type, pkg, config) => {
      const r = await runSingleStep(type, registry, services, { config, literalConfig: true, package: pkg });
      if (r.status !== "success") throw new Error(r.error?.message ?? `${type}: ${r.status}`);
      return r.output;
    },
  };
  app.delete("/tests/:id", async (c) => {
    if (!(await testAdmin(c))) return testAdminRefused(c);
    const test = await tests.get(c.req.param("id"));
    if (!test) return c.json({ error: `no test ${c.req.param("id")} here` }, 404);
    const cleared = await clearTestPeople(test.people, testCleanup);
    // Something not cleared: the test stays, so the same DELETE runs again.
    // Runs still finishing (cancelled now) are a 409: try again once they ended.
    if (cleared.failed) {
      const running = cleared.failed.every((f) => f.running);
      return c.json(
        { id: test.id, people: test.people.length, ...cleared, error: running ? "the test's people still have runs finishing (cancelled now): send the DELETE again once they end" : "some of the test's people were not cleared: send the DELETE again" },
        running ? 409 : 502,
      );
    }
    await tests.remove(test.id, VISITOR_SESSION_DAYS * 86_400_000);
    return c.json({ id: test.id, people: test.people.length, ...cleared });
  });

  // ── Peel links to this strut (plans/people-and-hosts.md §2.1) ──────────
  //
  // A person signed in here opens Connect in the Jamie app, which shows a
  // LINK CHALLENGE naming them (`account/link`, auth.ts "Link challenges").
  // Peel signs it with its Sphinx key as a Lightning signed message, as its
  // visitor `sign_in` does, and posts it: `POST /people/link` links
  // `sphinx:<key>` to the challenge's person and answers a person token that
  // names the account, for seven days. Peel renews it by signing again:
  // `GET /people/challenge`, then `POST /people/token`. The key is the
  // lasting credential; removing the link (`account/unlink`) ends the token
  // at once (the gate checks it on every request). All three are open, as
  // the visitors' sign-in is: the challenge and the signature are the
  // credential. Budgeted per address as those are, bodies capped.
  /** The host name a challenge is bound to: the one in strut's address as
   *  this request reached it (`STRUT_PUBLIC_URL`, else the request's). */
  const boxHost = (c: Context) => hostOfRequest({ url: baseOfRequest(c) });
  const peelBody = bodyLimit({ maxSize: PEEL_BODY_MAX_BYTES, onError: (c) => c.json({ error: `the body is at most ${PEEL_BODY_MAX_BYTES} bytes` }, 413) });
  /** The signed challenge a body carries: its claims, spent, and the key
   *  that signed it — or the refusal. */
  const peelSigned = async (c: Context, body: Record<string, unknown>): Promise<{ claims: LinkChallenge; account: Account } | Response> => {
    const host = boxHost(c);
    const refuse = (error: string, reason: string, id?: string, extra = "") => {
      console.warn(`[people/link] 401 reason=${reason} host=${host}${extra}${id ? ` ${reason === "bad_key_signature" ? "key" : "nonce"}=${id}` : ""}`);
      return c.json({ error: `unauthorized: ${error}` }, 401);
    };
    const claims = readLinkChallenge(body["challenge"]);
    const nonce = claims?.nonce.slice(0, 8);
    if (!claims) {
      const reason = typeof body["challenge"] !== "string" || !body["challenge"] ? "missing_challenge" : (linkChallengeFault(body["challenge"]) ?? "invalid");
      return refuse("this challenge has expired or is not this server's — ask for another", reason);
    }
    if (claims.host !== host) return refuse(`this challenge was for ${claims.host}`, "wrong_host", nonce, ` challenge_host=${claims.host}`);
    const key = fromHex(body["key"]);
    const sig = fromHex(body["sig"]);
    const hexKey = accountKey("sphinx", typeof body["key"] === "string" ? body["key"] : "");
    if (!key || !sig || !hexKey) return c.json({ error: "key and sig are hex: the compressed secp256k1 key (33 bytes) and the Lightning signed message (65 bytes)" }, 400);
    if (!(await VERIFIERS["ln-message"]!(new TextEncoder().encode(body["challenge"] as string), key, sig))) return refuse("the signature does not hold for this challenge and key", "bad_key_signature", hexKey.slice(0, 8));
    // Spent once its signature holds, so a challenge someone only saw
    // cannot be burned.
    if (!redeemLinkChallenge(body["challenge"])) return refuse("this challenge was already used", "already_used", nonce);
    return { claims, account: { kind: "sphinx", key: hexKey } };
  };
  /** Peel's token for `actor` on `account`, and who that is. */
  const peelToken = async (c: Context, actor: string, account: Account) => {
    const minted = personToken(actor, LINKED_TOKEN_DAYS * 86_400_000, { account: accountText(account) });
    if (!minted) return noSecret(c);
    const name = await people.nameOf(actor);
    c.header("cache-control", "no-store");
    return c.json({ actor, ...(name ? { name } : {}), token: minted.token, exp: minted.exp });
  };
  const readPeelBody = async (c: Context): Promise<Record<string, unknown> | Response> => {
    const body = (await c.req.json().catch(() => null)) as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : c.json({ error: "the body is JSON: { challenge, key, sig, … }" }, 400);
  };

  app.post("/people/link", peelBody, async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    const body = await readPeelBody(c);
    if (body instanceof Response) return body;
    if (body["name"] != null && typeof body["name"] !== "string") return c.json({ error: "name must be a string: the account's own name, as its holder wrote it" }, 400);
    const key = accountKey("sphinx", body["key"]);
    if (body["address"] != null && (!key || !accountAddress({ kind: "sphinx", key }, body["address"]))) {
      return c.json({ error: "address must be where this account is reached: <its key>_<the LSP's key>_<scid>" }, 400);
    }
    const photoUrl = body["photoUrl"] != null ? cleanPhotoUrl(body["photoUrl"]) : undefined;
    if (body["photoUrl"] != null && !photoUrl) {
      return c.json({ error: `photoUrl must be an allowed https:// URL of at most ${PHOTO_URL_MAX} characters` }, 400);
    }
    const signed = await peelSigned(c, body);
    if (signed instanceof Response) return signed;
    const { claims, account } = signed;
    if (!claims.actor) {
      console.warn(`[people/link] 401 reason=links_nobody host=${boxHost(c)} nonce=${claims.nonce.slice(0, 8)}`);
      return c.json({ error: "unauthorized: this challenge links nobody — it renews a token (POST /people/token); a link starts from your settings (Jamie's Connect on a strut with no host settings)" }, 401);
    }
    const was = await people.linkOf(account);
    if (was && was.actor !== claims.actor) {
      console.log(`[people/link] 409 reason=linked_elsewhere host=${boxHost(c)} key=${account.key.slice(0, 8)}`);
      return c.json({ error: `linked_elsewhere: ${accountText(account)} is linked to another person here — they remove it from their settings first (Jamie's Connect on a strut with no host settings)` }, 409);
    }
    await people.link(account, claims.actor, { name: body["name"], address: body["address"], ...(photoUrl ? { photoUrl } : {}), ...(claims.role ? { role: claims.role } : {}) });
    return peelToken(c, claims.actor, account);
  });

  app.put("/people/photo", peelBody, async (c) => {
    const person = personOf(c);
    const account = person?.account ? parseAccount(person.account) : undefined;
    if (!person || !account) {
      return c.json({ error: "forbidden: a profile photo is updated with the token Peel holds for this box, which names your account — link Peel from your settings (Jamie's Connect on a strut with no host settings)" }, 403);
    }
    const raw = (await c.req.json().catch(() => null)) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("photoUrl" in raw)) {
      return c.json({ error: 'the body is JSON: { "photoUrl": "https://…" | null }' }, 400);
    }
    const value = (raw as Record<string, unknown>)["photoUrl"];
    let photoUrl: string | null;
    if (value === null || value === "") {
      photoUrl = null;
    } else {
      const cleaned = cleanPhotoUrl(value);
      if (!cleaned) {
        return c.json({ error: `photoUrl must be an allowed https:// URL of at most ${PHOTO_URL_MAX} characters, or null` }, 400);
      }
      photoUrl = cleaned;
    }
    const updated = await people.setAccountPhoto(account, person.actor, photoUrl);
    if (!updated) {
      return c.json({ error: `not_linked: ${person.account} is no longer linked to ${person.actor} here — link Peel again` }, 403);
    }
    return c.json({ ok: true, photoUrl });
  });

  app.get(PEEL_CHALLENGE_PATH, (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    const minted = linkChallenge({ host: boxHost(c) }, RENEW_CHALLENGE_MS);
    if (!minted) return noSecret(c);
    c.header("cache-control", "no-store");
    return c.json(minted);
  });

  app.post("/people/token", peelBody, async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    const body = await readPeelBody(c);
    if (body instanceof Response) return body;
    const signed = await peelSigned(c, body);
    if (signed instanceof Response) return signed;
    const link = await people.linkOf(signed.account);
    if (!link) return c.json({ error: `not_linked: ${accountText(signed.account)} is not linked to a person here — link Peel from your settings (Jamie's Connect on a strut with no host settings)` }, 403);
    return peelToken(c, link.actor, signed.account);
  });

  // ── A device pairs with an app (src/devices.ts) ────────────────────────
  //
  // A robot asks for a code and shows it on its own screen; an admin types
  // it into the app (`device/pair`); the robot's poll then answers its paired
  // token, once. Both open, budgeted per address as Peel's routes are: the
  // code nobody but the admin types and the poll handle strut signed are
  // the credential. One address has a few codes waiting at most, so no one
  // client holds every code.
  app.post("/devices/pair", peelBody, (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    const started = pairedDevices.start(visitorAddress(c));
    if (started === "busy") return c.json({ error: "too many codes are waiting from this address: type one of them, or try again in a few minutes" }, 429, { "retry-after": "60" });
    if (started === "full") return c.json({ error: "too many devices are waiting to pair here: try again in a few minutes" }, 503, { "retry-after": "60" });
    c.header("cache-control", "no-store");
    return c.json(started);
  });

  app.post("/devices/pair/token", peelBody, async (c) => {
    const over = overVisitorBudget(c);
    if (over) return over;
    const body = (await c.req.json().catch(() => null)) as { poll?: unknown } | null;
    const answer = await pairedDevices.poll(body?.poll);
    c.header("cache-control", "no-store");
    if (!answer) return c.json({ error: "unauthorized: this poll is not this server's, has expired or was answered already — ask for a new code (POST /devices/pair)" }, 401);
    if ("pending" in answer) return c.json(answer, 202);
    if ("gone" in answer) return c.json({ error: "gone: no code waits for this device any more — ask for a new one (POST /devices/pair)" }, 404);
    return c.json(answer);
  });

  // ── A person's places (plans/jamie-in-tribes.md §4, §5.4) ──────────────
  // With the token Peel holds for this box, which names the person's
  // account: the hosts ready to take a place and the person's own places;
  // link one (the linker is that account, and another person's place is a
  // 409); remove one's own. Each change nudges the host (`onPlaces`).
  const placeLinker = (c: Context): { actor: string; account: Account } | Response => {
    const person = personOf(c);
    const account = person?.account ? parseAccount(person.account) : undefined;
    if (!person || !account) return c.json({ error: "forbidden: a place is linked with the token Peel holds for this box, which names your account — link Peel from your settings (Jamie's Connect on a strut with no host settings)" }, 403);
    return { actor: person.actor, account };
  };
  /** A host that may take a place: a key here, and it said who it is. */
  const readyHost = async (name: string) => (hostKeys().has(name) ? await people.hostOf(name) : undefined);

  app.get("/people/places", async (c) => {
    const linker = placeLinker(c);
    if (linker instanceof Response) return linker;
    const self = await readyHost(linker.account.kind);
    return c.json({ hosts: self ? [{ host: self.name, account: self.account }] : [], places: await people.placesOf(linker.actor) });
  });

  app.post("/people/places", async (c) => {
    const linker = placeLinker(c);
    if (linker instanceof Response) return linker;
    const input = placeInput(await c.req.json().catch(() => null));
    if (typeof input === "string") return c.json({ error: input }, 400);
    if (input.host !== linker.account.kind) return c.json({ error: `a ${input.host} place is linked by a ${input.host} account, and this token's is ${linker.account.kind}` }, 400);
    const self = await readyHost(input.host);
    if (!self) return c.json({ error: `no_host: no ${input.host} host is ready here — it needs a key (STRUT_HOST_KEYS) and to have said who it is (PUT /hosts/me)` }, 404);
    const linked = await people.linkPlace(input, linker.account, linker.actor);
    if ("taken" in linked) return c.json({ error: `place_linked: ${input.host}:${input.key} is linked by another person here — they remove it first` }, 409);
    return c.json({ place: linked.place, account: self.account });
  });

  app.delete("/people/places/:host/:key", async (c) => {
    const linker = placeLinker(c);
    if (linker instanceof Response) return linker;
    return c.json({ removed: await people.unlinkPlace(c.req.param("host"), c.req.param("key"), linker.actor) });
  });

  app.delete("/apps/:name", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const removed = await apps.delete(at.name);
    if (!removed) return c.json({ error: `App "${at.name}" not found` }, 404);
    return c.json({ ok: true, name: at.name });
  });

  // ── Packages (plans/marketplace.md §5, §13) ─────────────────────────────
  // A package's bytes BY DIGEST: the archive another strut fetches
  // (`fetchArchive`, src/packages/archive.ts) — any package this strut's
  // cache holds (`<dataDir>/packages/`), built here or resolved here, so a
  // strut that installed one can serve it as a mirror. The digest names
  // every byte, so the answer never changes: an ETag of the digest, kept a
  // year. Behind the gate like every route; a package a catalog publishes
  // is opened to anyone with the catalog (§13), a sold one by its token (§6).
  app.get("/packages/:publisher/:name/archive", async (c) => {
    const pkg = `${c.req.param("publisher")}/${c.req.param("name")}`;
    const digest = c.req.query("digest") ?? "";
    if (!PACKAGE_DIGEST.test(digest)) return c.json({ error: "digest=sha256:<64 hex> is required" }, 400);
    // `format=tar`: the PLAIN TAR (§13, ruled 2026-11-11), the same bytes on
    // every strut that holds the package and what its torrent hashes; with no
    // format, the .tar.gz a strut from before it reads.
    const format = c.req.query("format");
    if (format !== undefined && format !== "tar" && format !== "zip") return c.json({ error: "format is tar or zip, or left out for the .tar.gz" }, 400);
    // A PUBLIC read (§13): `?public=1` opens a digest the public catalog
    // lists, with no credential — and nothing else, whatever the gate's
    // mode, since a host's gate hands such a read through (mcp's labAuth).
    if (publicPackageRead(c)) {
      const pub = await catalogDeps.publicCatalogs.current();
      if (!pub?.card.packages[pkg]?.releases.some((r) => r.digest === digest)) return c.json({ error: `no public release of ${pkg} at ${digest} here` }, 404);
    }
    // A subscriber's read (§12.1): a catalog token opens the digests this
    // strut's catalog names, no other package the cache holds.
    else if (c.req.query("t") !== undefined) {
      const token = catalogTokenOf(c);
      const current = token ? await catalogDeps.catalogs.current() : undefined;
      if (!token || token.key !== current?.card.key) return c.json({ error: "unauthorized: not a catalog token this strut server minted" }, 401);
      if (!current.card.packages[pkg]?.releases.some((r) => r.digest === digest)) return c.json({ error: `no release of ${pkg} at ${digest} in this strut server's catalog` }, 404);
    }
    const info = await packageStore.get(digest);
    if (!info || info.manifest.package !== pkg) return c.json({ error: `no package ${pkg} at ${digest} here` }, 404);
    const plain = format === "tar";
    const zip = format === "zip";
    const etag = plain ? `"${digest}.tar"` : zip ? `"${digest}.zip"` : `"${digest}"`;
    const headers = {
      "content-type": plain ? "application/x-tar" : zip ? "application/zip" : "application/gzip",
      "content-disposition": `attachment; filename="${pkg.replace("/", "-")}-${digest.slice(7, 19)}${plain ? ".tar" : zip ? ".zip" : ".tar.gz"}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=31536000, immutable",
      etag,
    };
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, headers);
    const bytes = plain ? await packTar(info.dir, info.files) : zip ? await packZip(info.dir, info.files) : await packArchive(info.dir, info.files);
    return c.body(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, 200, headers);
  });
  // What a package in the cache holds, by each item's name INSIDE it — a
  // workflow's, step's or app's path, a Concept's page name, helpers left
  // out (plans/packages-ux.md §3): the package page ticks what a published
  // package's newest release held. Reads only.
  app.get("/packages/:publisher/:name/items", async (c) => {
    const pkg = `${c.req.param("publisher")}/${c.req.param("name")}`;
    const digest = c.req.query("digest") ?? "";
    if (!PACKAGE_DIGEST.test(digest)) return c.json({ error: "digest=sha256:<64 hex> is required" }, 400);
    const info = await packageStore.get(digest);
    if (!info || info.manifest.package !== pkg) return c.json({ error: `no package ${pkg} at ${digest} here` }, 404);
    const items: Array<{ kind: string; name: string; alone?: true }> = info.items
      .filter((i) => !i.helper)
      .map((i) => ({ kind: i.kind, name: i.kind === "concept" || i.kind === "type" ? i.name : i.name.slice(pkg.length + 1) }));
    // A page the release carried ALONE (`conceptsAlone`): it has pages under
    // it here and the release holds none of them — so the package page starts
    // it alone again, and its pages here never go along by accident.
    const shipped = new Set(items.filter((i) => i.kind === "concept").map((i) => i.name));
    const schema = graph && shipped.size ? await graph.schemas.schema("Concept") : null;
    if (graph && schema) {
      for (const item of items.filter((i) => i.kind === "concept")) {
        const node = await findConcept(graph, schema, item.name);
        if (!node || node.deleted) continue;
        const under = await graph.tx(async (tx) => {
          const edges = (await graph.edgeEngine.liveEdgesOf(tx, node.ref_id, "PARENT_OF", true))?.edges ?? [];
          return (await Promise.all(edges.map((e) => graph.nodeEngine.readRaw(tx, e.other)))).map((r) => r?.props["name"]);
        });
        if (under.length && !under.some((n) => typeof n === "string" && shipped.has(n))) item.alone = true;
      }
    }
    return c.json({ package: pkg, version: info.manifest.version, digest, items });
  });

  // A package's own images (src/packages/images.ts): whether each answers,
  // and its MCP server registered once it does.
  const packageImages = watchImages({ registry: mcpRegistry, secrets: () => secretsCap });
  /** Every installed package's images taken up at boot (below). */
  let imagesBooted: Promise<void> = Promise.resolve();

  // What is INSTALLED — a fold over the workspace's version stamps and the
  // graph's Concept stamps, never a store (src/packages/installed.ts) — and
  // the two writes (src/packages/install.ts, §3). Installing is a person's
  // act, putting someone's code in this process: behind the key at full
  // scope (the gate 403s a peer's write) and never a meta/* twin. One write
  // at a time: an install checks every name before its first write.
  const packageDeps: PackageDeps = {
    workspace,
    cache: packageStore,
    ...(graph ? { graph } : {}),
    claims: claimsAuthoring,
    ...(verifier ? { verifyPublish: (subject) => verifier.verifyPublish(subject) } : {}),
    // A package's pages' claims and cases, by the package (src/trials.ts), where the claims layer is on.
    pageClaims: async (pages, speaker) => {
      const trials = (services as Record<string, unknown>)["trials"] as TrialsCapability | undefined;
      return trials ? trials.seed(pages, speaker) : pages.some((p) => p.claims.length) ? [`the claims of ${speaker}'s pages were not recorded: this server keeps no claims (they need a graph)`] : [];
    },
    // Its claim sets (a task set's claims about another's workflow, and their cases), the same way.
    claimSets: async (sets, speaker) => {
      const trials = (services as Record<string, unknown>)["trials"] as TrialsCapability | undefined;
      return trials ? trials.claimSets(sets, speaker) : sets.length ? [`the claim sets of ${speaker} were not recorded: this server keeps no claims (they need a graph)`] : [];
    },
    ...(secretsCap ? { secrets: secretsCap } : {}),
    gitSecret,
    gitLocal,
    path: bootEnv()["PATH"] ?? "",
    imagesMissing: (images) => packageImages.missing(images),
    apps,
    dataDir,
    ...((services as Record<string, unknown>)["shell"] ? { shell: (services as Record<string, unknown>)["shell"] as ShellCapability } : {}),
    getRegistry: async () => {
      await rebuildRegistry();
      return registry;
    },
    stepSources: () => stepSources,
    ...(opts.registryHoldsPackages ? { registryHoldsPackages: true } : {}),
  };
  // Every install as it goes, whichever door (src/packages/progress.ts) —
  // and, once one writes a package a followed index lists, that index told
  // (src/packages/install-pings.ts; never for a repo opened here, which is
  // its author's working copy). `STRUT_INDEX_PINGS=0` turns it off.
  let installPings: ReturnType<typeof createInstallPings> | undefined;
  const installs = createInstallTracker({ onDone: (result, door) => (door === "repo" ? undefined : installPings?.after(result)) });
  let packageWrites: Promise<unknown> = Promise.resolve();
  // Each write seeds `job` again after it, in its turn (`seedJob`, above),
  // and makes the packages' schedules what they now ship (`syncSchedules`,
  // below, where the automations are made), and their `on:` (`syncOn`).
  const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => {
    const queued = performance.now();
    const next = packageWrites.then(async () => {
      // How long it waited behind the package writes before it (src/pulse.ts).
      waited("package-writes", performance.now() - queued);
      try {
        return await fn();
      } finally {
        await seedJob();
        await syncGitHosts();
        await syncSchedules();
        await syncOn();
      }
    });
    packageWrites = next.catch(() => undefined);
    return next;
  };
  // The writes, in process (`strut.packages`) and behind the routes below.
  const busyWorkflow = (workflow: string) => [...controllers.keys()].some((k) => k.startsWith(`${workflow}/`));
  const forgetWorkflow = (workflow: string) => automations.forget(workflow);
  // The indexes this strut FOLLOWS (src/packages/indexes.ts): a bare name
  // installs through their signed cards, and `/packages/search` reads them
  // and the peers. On file at boot from STRUT_PACKAGE_INDEXES (else the
  // built-in defaults) and `opts.packageIndexes`, each replacing its id; a
  // bad env value fails the boot.
  const indexes = createIndexes({ file: join(packageStore.root, INDEXES_FILE), cache: packageStore, peers: peersCap });
  for (const sub of [...parseIndexesEnv(bootEnv()["STRUT_PACKAGE_INDEXES"]), ...(opts.packageIndexes ?? [])]) {
    const problem = indexSubscriptionProblem(sub);
    if (problem) throw new Error(`packageIndexes: ${problem}`);
    await indexes.set(sub);
  }
  if (bootEnv()["STRUT_INDEX_PINGS"] !== "0") {
    const boxIdFile = join(packageStore.root, BOX_ID_FILE);
    installPings = createInstallPings({
      indexes,
      boxId: () => boxIdOf(boxIdFile),
      // A subscription installs as `subscription:<id>` (a bundle's part as
      // `<bundle>/<part>`): the branch or catalog it follows is the source.
      sourceOf: async (ref, pkg) => {
        if (!ref.startsWith("subscription:")) return ref;
        const id = ref.slice("subscription:".length);
        const sub = await subscriptions.get(id.split("/")[0]!);
        const one = sub?.id === id ? sub : sub?.parts?.find((p) => p.id === id);
        return one?.ref ?? (one?.key ? `pk:${one.key}/${pkg}` : undefined);
      },
    });
  }
  // The package/* steps' door (src/steps/lib/package/): the store's reads —
  // search, a package's page, the Concept tree — and package/install's,
  // below, once the in-process door exists.
  const packagesBag = ((services as Record<string, unknown>)["packages"] ??= {
    search: (q, o) => indexes.search(q, o),
    get: (n, o) => indexes.get(n, o),
    concepts: (q, o) => indexes.concepts(q, o),
    concept: (n, o) => indexes.concept(n, o),
  } satisfies PackagesCapability) as Record<string, unknown>;
  /** Each package's images (`requires.images`, src/packages/images.ts): an
   *  MCP server that answers is registered now, the rest once they do; the
   *  install's warnings say what was registered. */
  const withItsImages = async (res: InstallResult): Promise<InstallResult> => {
    for (const p of res.packages) {
      const images = await imagesOf(packageStore, p.digest);
      const registered = await packageImages.adopt(p.package, images).catch(() => [] as string[]);
      for (const name of registered) {
        res.warnings.push(name === BROWSER_MCP_SERVER ? "Browser steps here now use the package's browser." : `The package's MCP server is registered as ${name}.`);
      }
    }
    return res;
  };
  /** A bare name (`acme/linear`) → `pk:` through the first card that lists
   *  its publisher, the row's catalog URLs tried in order; any other ref as
   *  it came. */
  const installByName = async (ref: string, opts: Parameters<Strut["packages"]["install"]>[1] = {}): Promise<InstallResult> => {
    const { index: which, ...rest } = opts;
    const run = (r: string, o: typeof rest & { named?: string }) =>
      oneAtATime(() =>
        recorded(
          () => installPackage(packageDeps, r, { ...o, busy: busyWorkflow, forget: forgetWorkflow }),
          (res) => ({ cause: res ? `install ${res.package}@${res.digest}` : `install ${r}`, ...(o.actor ? { actor: o.actor } : {}) }),
        ),
      ).then(withItsImages);
    if (!PACKAGE_NAME.test(ref)) return run(ref, rest);
    if (rest.url) throw new Error(`package_source_invalid: ${ref} is a name, looked up in an index; a url goes with a pk: ref`);
    const named = await indexes.resolveName(ref, which ? { index: which } : {});
    // A package the index lists from git installs from its repository.
    if (named.ref.startsWith("git+")) return run(named.ref, { ...rest, named: ref });
    let last: unknown;
    for (const url of named.urls) {
      try {
        return await run(named.ref, { ...rest, url });
      } catch (err) {
        last = err;
        // Only a host that did not answer moves on to the row's next URL.
        if (!(err instanceof Error && err.message.startsWith("package_fetch_failed:"))) throw err;
      }
    }
    throw last;
  };
  /** An install under a record of how it goes: its id now, its result
   *  when it ends. The caller's own `progress` is told as well. */
  const startInstall = (ref: string, opts: Parameters<Strut["packages"]["install"]>[1] = {}) =>
    installs.start({ ref, door: opts.door ?? "install", ...(opts.actor ? { actor: opts.actor } : {}) }, (progress) =>
      installByName(ref, {
        ...opts,
        progress: (p) => {
          progress(p);
          opts.progress?.(p);
        },
      }),
    );
  const packages: Strut["packages"] = {
    booted: Promise.resolve([]),
    installs,
    repos: undefined as unknown as Repos, // set below, once the repos exist
    install: (ref, opts = {}) => {
      if (registryWasInjected) return Promise.reject(new Error("package_unsupported: installing is disabled when the registry is provided at construction time"));
      return startInstall(ref, opts).done;
    },
    uninstall: (pkg, opts = {}) =>
      oneAtATime(() =>
        recorded(
          async () => {
            // An open repo's package goes with its repo: close it first.
            if (await packages.repos.isOpen(pkg)) throw repoOwned(pkg);
            const door = opts.door ?? ((await subscriptions.left(pkg)) ? "distro" : undefined);
            const out = await uninstallPackage(packageDeps, pkg, { ...opts, ...(door ? { door } : {}), busy: busyWorkflow, forget: forgetWorkflow });
            await rebuildRegistry();
            // What its images registered goes with it.
            await packageImages.release(pkg).catch(() => {});
            return out;
          },
          () => ({ cause: `uninstall ${pkg}` }),
        ),
      ),
  };
  // `package/install`'s door (src/steps/lib/package/install.ts; plans/
  // marketplace.md §8, ruled 2026-10-29: an agent ASKS, a person accepts):
  // the install runs only as the apply of an ACCEPTED proposal of that step
  // for this very ref. The record on disk is the proof — an `accepted`
  // `package/install` proposal whose input names `ref` — so no step, authored
  // or installed, reaches this with a forged `ctx.proposal`; `applied` and
  // `failed` records do not open it again (a failed apply is accepted again
  // by the person, which puts it back to `accepted`).
  packagesBag["install"] ??= async (ref: string, opts: { proposal: string; index?: string; digest?: string; url?: string } & PublishedBy) => {
    const rec = typeof opts?.proposal === "string" ? await readProposal(proposalsDir, opts.proposal) : null;
    const asked = (rec?.input ?? {}) as { package?: unknown; digest?: unknown };
    if (!rec || rec.step !== "package/install" || rec.status !== "accepted" || asked.package !== ref || (asked.digest !== undefined && asked.digest !== opts.digest)) {
      throw new Error(
        `package_install_needs_person: installing ${ref} runs only as the apply of a proposal a person accepted for it` +
          (rec ? ` (proposal ${rec.id} is ${rec.status}, for ${rec.step}${asked.package ? ` ${String(asked.package)}` : ""})` : ""),
      );
    }
    const { proposal: _id, ...rest } = opts;
    return packages.install(ref, rest);
  };
  /** A refusal's code (`package_conflict: …`) → its status. */
  const packageError = (c: Context, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
    const status = ["package_conflict", "package_update_not_built", "package_busy", "package_distro_owned", "package_repo_owned"].includes(code) || code.startsWith("catalog_")
      ? 409
      : ["package_index_unreachable", "package_repo_unreachable", "package_repo_denied"].includes(code)
        ? 502
      : ["package_not_installed", "package_not_published", "package_not_listed", "package_index_unknown", "package_repo_not_found", "package_ref_not_found"].includes(code)
        ? 404
        : code === "bad_package" || code.startsWith("package_")
          ? 400
          : 500;
    return c.json({ error: message }, status);
  };
  // Each package with what it requires that this server lacks: the secrets
  // the deployment has no value for, read as the gate reads them (its store,
  // then the environment), and the binaries not on PATH — what a host shows
  // an admin a package still needs (stadeum plans/software.md).
  // `?light=1` leaves out the slow per-package status (`missing`, a team's
  // `changes`) so the list answers fast; a host that wants it asks again
  // without the flag. Without the flag nothing changes.
  app.get("/packages", async (c) => {
    const light = c.req.query("light") === "1";
    const secrets = packageDeps.secrets;
    const get = secrets && ((name: string) => secrets.get(name));
    const listed = await listInstalledPackages(packageDeps);
    const installed = light ? listed : await withMissing(listed, { get, own: packageSecrets.get, cache: packageDeps.cache, path: packageDeps.path, imagesMissing: packageDeps.imagesMissing });
    // A team's package (one followed from a peer's `main`, or kept here and
    // run from this box's own latest) with what is edited, new, set aside
    // and locked here (src/packages/pushes.ts); and every package's home.
    const packagesOut: InstalledPackage[] = [];
    // Only a subscription's package needs the subscriptions read.
    const subs = installed.some((p) => p.source?.ref.startsWith("subscription:")) ? await subscriptions.list(listed) : [];
    for (const p of installed) {
      const team = p.source?.ref.startsWith("subscription:") ? await subscriptions.team(p.package) : undefined;
      const home = homeOf(p, subs);
      packagesOut.push({
        ...p,
        ...(home ? { home } : {}),
        ...(team?.peer ? { team: { peer: team.peer, subscription: team.id } } : {}),
        ...(team && !light ? { changes: (await pushSender.changes(p.package)).items } : {}),
      });
    }
    return c.json({ packages: packagesOut });
  });
  app.post("/packages/install", async (c) => {
    if (registryWasInjected && !opts.registryHoldsPackages) return c.json({ error: "Installing is disabled when the registry is provided at construction time" }, 409);
    type Body = { ref?: unknown; digest?: unknown; url?: unknown; tokenSecret?: unknown; index?: unknown; wait?: unknown };
    const body = await c.req.json<Body>().catch(() => ({}) as Body);
    if (body.tokenSecret !== undefined) return c.json({ error: TOKEN_SECRET_GONE }, 400);
    if (typeof body.ref !== "string" || !body.ref) return c.json({ error: "ref is required: file:/path/to/package, pk:<key>/<publisher>/<name> with url, git+https://host/org/repo@<branch|tag|commit>[#<folder>], or a name (publisher/name) looked up in the indexes this strut server follows" }, 400);
    if (body.index !== undefined && typeof body.index !== "string") return c.json({ error: "index is the id of an index this strut server follows (GET /packages/indexes)" }, 400);
    if (body.digest !== undefined && (typeof body.digest !== "string" || !PACKAGE_DIGEST.test(body.digest))) {
      return c.json({ error: "digest is sha256:<64 hex>" }, 400);
    }
    if (body.url !== undefined && (typeof body.url !== "string" || !/^https?:\/\/\S+$/.test(body.url))) {
      return c.json({ error: "url is where the publisher's catalog is served: an http(s) URL (a strut server's …/packages/catalog?public=1)" }, 400);
    }
    if (body.wait !== undefined && typeof body.wait !== "boolean") return c.json({ error: "wait is a boolean: false answers at once with the install's id, to follow at GET /packages/installs/:id" }, 400);
    const actor = await resolveActor(c);
    const started = startInstall(body.ref, {
      ...(body.digest ? { digest: body.digest as string } : {}),
      ...(body.url ? { url: body.url as string } : {}),
      ...(body.index ? { index: body.index as string } : {}),
      ...(actor ? { actor } : {}),
    });
    if (body.wait === false) {
      // How it ends is on its record; nobody awaits it here.
      started.done.catch(() => undefined);
      return c.json({ install: installs.get(started.id) }, 202);
    }
    try {
      return c.json(await started.done, 201);
    } catch (err) {
      return packageError(c, err);
    }
  });
  // Installs as they go (src/packages/progress.ts): any door's, newest
  // first, and those that ended in the last hour; one by its id.
  app.get("/packages/installs", (c) => c.json({ installs: installs.list() }));
  app.get("/packages/installs/:id", (c) => {
    const state = installs.get(c.req.param("id"));
    return state ? c.json(state) : c.json({ error: `no install ${c.req.param("id")} here: an install's record is kept for an hour after it ends, and a restart forgets it` }, 404);
  });
  // A package BUILT from this workspace (src/packages/build.ts, §2): what the
  // named workflows and apps can execute, the named steps, apps and Concepts,
  // written into the cache — so the archive route above serves it and an install takes it
  // from `file:<dir>`. A person's act like install, one write at a time.
  /** A build request's body, checked, or the reason it is not one. */
  const buildRequestOf = (body: Record<string, unknown>): BuildRequest | string => {
    const str = (k: string) => body[k] === undefined || typeof body[k] === "string";
    const list = (k: string) => body[k] === undefined || (Array.isArray(body[k]) && (body[k] as unknown[]).every((v) => typeof v === "string"));
    if (typeof body["package"] !== "string" || typeof body["version"] !== "string" || !str("description") || !str("license")) {
      return "package and version are required strings (publisher/name, 1.4.0); description and license are strings";
    }
    if (!["workflows", "steps", "concepts", "conceptsAlone", "apps", "types"].every(list)) return "workflows, steps, concepts, conceptsAlone, apps and types are lists of names";
    const requires = body["requires"] as { packages?: unknown } | undefined;
    const pinsOk = (p: unknown) => Array.isArray(p) && p.every((r) => r && typeof r === "object" && typeof (r as { package?: unknown }).package === "string" && typeof (r as { digest?: unknown }).digest === "string");
    if (requires !== undefined && (!requires || typeof requires !== "object" || (requires.packages !== undefined && !pinsOk(requires.packages)))) {
      return "requires is { packages: [{ package, digest }] }: packages built on this strut server, by the digest their build returned";
    }
    const serveFields = body["serve"];
    if (serveFields !== undefined && (!serveFields || typeof serveFields !== "object" || Array.isArray(serveFields))) return "serve is serve.yaml's fields: { app, title?, description?, image?, reads?, runnable?, concepts? }";
    return body as unknown as BuildRequest;
  };
  const builtBody = (built: Awaited<ReturnType<typeof buildPackage>>) => ({
    package: built.package,
    version: built.version,
    digest: built.digest,
    files: built.files,
    requires: built.manifest.requires ?? {},
    warnings: built.warnings,
    leftToInstaller: built.leftToInstaller,
    suggested: built.suggested,
  });
  /** A build reads the runs too, for what the workflows wrote and read (`suggested`). */
  const buildDeps = { ...packageDeps, runs: localStore };
  app.post("/packages/build", async (c) => {
    const { dryRun, ...body } = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    if (dryRun !== undefined && typeof dryRun !== "boolean") return c.json({ error: "dryRun is true or false" }, 400);
    const req = buildRequestOf(body);
    if (typeof req === "string") return c.json({ error: req }, 400);
    try {
      if (dryRun) return c.json(builtBody(await oneAtATime(() => buildPackage(buildDeps, req, { dryRun: true }))), 200);
      return c.json(builtBody(await oneAtATime(() => buildPackage(buildDeps, req))), 201);
    } catch (err) {
      return packageError(c, err);
    }
  });

  // EXPORT: the same build, kept in the cache and handed over as the
  // package's ZIP, which IMPORT below takes back. A big app's build outlasts
  // what a browser, a proxy or a socket holds one request open for, so it
  // runs DETACHED: the POST answers 202 `{ id }` at once, `GET
  // /packages/export/:id` says how it is going, and the file is the archive
  // route's `?digest=…&format=zip` once it is done. No catalog, publisher
  // key or channel. `version` defaults to a label of the day. Records are
  // kept in memory, as an install's are: a restart forgets them.
  const exports = new Map<string, { id: string; status: "running" | "done" | "failed"; package?: string; version?: string; digest?: string; warnings?: number; error?: string; startedAt: number; finishedAt?: number }>();
  const EXPORTS_KEPT = 20;
  app.post("/packages/export", async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    const req = buildRequestOf({ version: `export-${new Date().toISOString().slice(0, 10)}`, ...body });
    if (typeof req === "string") return c.json({ error: req }, 400);
    const id = `exp_${randomBytes(8).toString("hex")}`;
    const rec: NonNullable<ReturnType<typeof exports.get>> = { id, status: "running", package: req.package, version: req.version, startedAt: Date.now() };
    exports.set(id, rec);
    for (const old of [...exports.values()].filter((r) => r.finishedAt !== undefined).sort((a, b) => b.finishedAt! - a.finishedAt!).slice(EXPORTS_KEPT)) exports.delete(old.id);
    void oneAtATime(() => buildPackage(buildDeps, req)).then(
      (built) => Object.assign(rec, { status: "done", digest: built.digest, warnings: built.warnings.length, finishedAt: Date.now() }),
      (err: unknown) => Object.assign(rec, { status: "failed", error: err instanceof Error ? err.message : String(err), finishedAt: Date.now() }),
    );
    return c.json({ export: rec }, 202);
  });
  app.get("/packages/export/:id", (c) => {
    const rec = exports.get(c.req.param("id"));
    return rec ? c.json({ export: rec }) : c.json({ error: `no export ${c.req.param("id")} here: a record is kept for the last ${EXPORTS_KEPT}, and a restart forgets them` }, 404);
  });
  // IMPORT: the body is an exported zip. By default a PREVIEW — the zip read
  // as a package (the format's own checks refuse what no strut could install)
  // and what it holds said back, nothing installed. With `?install=true`, the
  // same file installed through the ordinary person's door (`file:` of the
  // cached package: all-or-nothing, secrets reported, never refused).
  app.post("/packages/import", async (c) => {
    if (registryWasInjected) return c.json({ error: "Installing is disabled when the registry is provided at construction time" }, 409);
    const install = c.req.query("install");
    if (install !== undefined && install !== "true" && install !== "false") return c.json({ error: "install is true or false" }, 400);
    const zip = Buffer.from(await c.req.arrayBuffer());
    if (!zip.length) return c.json({ error: "the body is the exported .zip" }, 400);
    const scratch = await mkdtemp(join(tmpdir(), "strut-import-"));
    try {
      await unpackZip(zip, scratch);
      const info = await packageStore.putDir(scratch);
      const pkg = info.manifest.package;
      if (install === "true") {
        // Detached like `POST /packages/install { wait: false }`: follow it at
        // `GET /packages/installs/:id`.
        const actor = await resolveActor(c);
        const started = startInstall(`file:${info.dir}`, { digest: info.digest, ...(actor ? { actor } : {}) });
        started.done.catch(() => undefined);
        return c.json({ install: installs.get(started.id) }, 202);
      }
      return c.json({
        package: pkg,
        version: info.manifest.version,
        digest: info.digest,
        description: info.manifest.description ?? null,
        items: info.items.filter((i) => !i.helper).map((i) => ({ kind: i.kind, name: i.kind === "concept" || i.kind === "type" ? i.name : i.name.slice(pkg.length + 1) })),
        requires: info.manifest.requires ?? {},
      });
    } catch (err) {
      return packageError(c, err);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  // ── Repos (plans/app-repos.md §3; src/packages/repos.ts) ────────────────
  // A package this strut works ON as a git checkout: Open repo installs a
  // branch through the `repo` door and keeps a working copy; Commit writes
  // the workspace's edits into it and pushes (a branch and a PR, or the
  // branch it follows); Pull commits the edits locally, lets git merge, and
  // applies the result. Git merges; strut writes files and applies trees. A
  // person's act like install — behind the key, one write at a time — or an
  // accepted `package/commit` proposal (the door below).
  const repoInstall = (ref: string, o: { digest: string; commit: string; adoptLocal?: boolean; takeOver?: boolean } & PublishedBy) =>
    installs.start({ ref, door: "repo", ...(o.actor ? { actor: o.actor } : {}) }, (progress) =>
      recorded(
        () =>
          installPackage(packageDeps, ref, {
            digest: o.digest,
            commit: o.commit,
            door: "repo",
            busy: busyWorkflow,
            forget: forgetWorkflow,
            progress,
            ...publishedBy(o),
            ...(o.adoptLocal ? { adoptLocal: true } : {}),
            ...(o.takeOver ? { takeOver: true } : {}),
          }),
        (res) => ({ cause: res ? `repo ${res.package}@${o.commit.slice(0, 12)}` : `repo ${ref}`, ...(o.actor ? { actor: o.actor } : {}) }),
      ).then(withItsImages),
    ).done;
  const repos = createRepos({
    dataDir,
    cache: packageStore,
    files: packageDeps,
    ...((services as Record<string, unknown>)["shell"] ? { shell: (services as Record<string, unknown>)["shell"] as ShellCapability } : {}),
    ...((services as unknown as StrutCapabilities).http ? { http: (services as unknown as StrutCapabilities).http } : {}),
    ...(secretsCap ? { secrets: secretsCap } : {}),
    gitSecret,
    gitLocal,
    install: repoInstall,
    build: async (req) => {
      const built = await buildPackage(buildDeps, req);
      const cached = await packageStore.get(built.digest);
      if (!cached) throw new Error(`package_cache_corrupt: the build of ${built.package} is not in the cache`);
      return cached;
    },
    retire: async (item) => {
      if (item.kind === "workflow") {
        if (busyWorkflow(item.name)) throw new Error(`package_busy: ${item.name} has a run in flight — cancel it first`);
        await forgetWorkflow(item.name);
        await workspace.deleteWorkflow(item.name);
      } else if (item.kind === "step") {
        await workspace.deleteStep(item.name);
        await rebuildRegistry();
      } else if (item.kind === "app") await apps.delete(item.name);
      else throw new Error(`a ${item.kind} is not retired here`);
    },
  });
  packages.repos = repos;
  reposForSources = repos;
  /** The packages a subscription installed here (the distro door), each
   *  with the `git+` ref it follows — a bundle part's own; none for a
   *  catalog's. A change to one is a code change in that repository, never
   *  an edit here (the `Packages` page). */
  let followedRead: Promise<Map<string, { ref?: string }>> | undefined;
  const followedPackages = async (installed?: InstalledPackage[]): Promise<Map<string, { ref?: string }>> => {
    const distro = (installed ?? (await listInstalledPackages(packageDeps))).filter((p) => p.door === "distro");
    if (!distro.length) return new Map();
    const refs = new Map<string, string>();
    // A bundle lists every part's packages under its own ref too: its parts come after, and win.
    for (const s of await subscriptions.list().catch(() => [])) {
      for (const x of [s, ...(s.parts ?? [])]) if (x.ref?.startsWith("git+")) for (const p of x.packages) refs.set(p.package, x.ref);
    }
    return new Map(distro.map((p) => [p.package, refs.has(p.package) ? { ref: refs.get(p.package)! } : {}]));
  };
  packageOrigins = async () => {
    const installed = await listInstalledPackages(packageDeps);
    return originResolver(installed.map((p) => p.package), await repos.records().catch(() => []), strutRepository(), await followedPackages(installed));
  };
  // An OPEN repo's prefix takes new names (src/workspace.ts `OpenPackages`):
  // the author adds a workflow, step or app to the package from any door,
  // and the next Commit writes it. Every other installed package keeps the
  // name rule — but a TEAM's package (one followed from a peer's `main`,
  // plans/private-registry.md §3): its members add to it, and a push
  // carries what they made.
  baseWorkspace.setOpenPackages?.(async (prefix) => (await repos.isOpen(prefix)) || !!(await subscriptions.team(prefix)));
  /** A repo refusal's code → its status, else as a package refusal. */
  const repoError = (c: Context, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
    const status = ({ package_repo_not_open: 404, package_repo_open: 409, package_repo_merging: 409, package_repo_not_empty: 409, package_repo_unrelated: 409, package_cache_missing: 409, push_rejected: 409, no_push_permission: 403, package_repo_unreachable: 502 } as Record<string, 403 | 404 | 409 | 502>)[code];
    return status ? c.json({ error: message }, status) : packageError(c, err);
  };
  const repoOf = (c: Context) => `${c.req.param("publisher")}/${c.req.param("name")}`;
  const str = (v: unknown) => v === undefined || typeof v === "string";
  app.get("/packages/repos", async (c) => c.json({ repos: await repos.list() }));
  app.post("/packages/repos", async (c) => {
    if (registryWasInjected) return c.json({ error: "Opening a repo is disabled when the registry is provided at construction time" }, 409);
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    if (body["tokenSecret"] !== undefined) return c.json({ error: TOKEN_SECRET_GONE }, 400);
    if (typeof body["url"] !== "string" || !body["url"] || !str(body["ref"]) || !str(body["path"])) {
      return c.json({ error: "url is the repository (https://github.com/acme/moonlander); ref (a branch) and path (the folder holding strut.yaml) are strings" }, 400);
    }
    const actor = await resolveActor(c);
    try {
      const opened = await oneAtATime(() =>
        repos.open({
          url: body["url"] as string,
          ...(body["ref"] ? { ref: body["ref"] as string } : {}),
          ...(body["path"] ? { path: body["path"] as string } : {}),
          ...(actor ? { actor } : {}),
        }),
      );
      return c.json(opened, 201);
    } catch (err) {
      return repoError(c, err);
    }
  });
  // The forks of a repository this person can push to (github.com, their
  // own token): what an install offers beside the package, for a person who
  // means to change it. Open takes a fork's `url` (and `path`) as it is.
  app.get("/packages/repos/forks", async (c) => {
    const url = c.req.query("url");
    if (!url) return c.json({ error: "url is the repository (https://github.com/acme/moonlander), or the git+ ref a package is installed from" }, 400);
    const actor = await resolveActor(c);
    try {
      return c.json({ forks: await repos.forks(url, actor ? { actor } : {}) });
    } catch (err) {
      return repoError(c, err);
    }
  });
  app.post("/packages/repos/create", async (c) => {
    if (registryWasInjected) return c.json({ error: "Creating a repo is disabled when the registry is provided at construction time" }, 409);
    const { url, branch, path, tokenSecret, ...rest } = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    if (tokenSecret !== undefined) return c.json({ error: TOKEN_SECRET_GONE }, 400);
    if (typeof url !== "string" || !url || !str(branch) || !str(path)) {
      return c.json({ error: "url is the EMPTY repository to push to; branch (default main) and path (a folder to put the package in) are strings" }, 400);
    }
    const req = buildRequestOf(rest);
    if (typeof req === "string") return c.json({ error: req }, 400);
    const actor = await resolveActor(c);
    try {
      const created = await oneAtATime(() =>
        repos.create({
          ...req,
          url,
          ...(branch ? { branch: branch as string } : {}),
          ...(path ? { path: path as string } : {}),
          ...(actor ? { actor } : {}),
        }),
      );
      return c.json(created, 201);
    } catch (err) {
      return repoError(c, err);
    }
  });
  // MOVE TO A REPO (src/packages/repos.ts `adopt`): a package installed
  // here, its edits kept as the repo's pending edits — opened in place over
  // its install. Also `package/move-to-repo`'s apply, below.
  app.post("/packages/repos/adopt", async (c) => {
    if (registryWasInjected) return c.json({ error: "Moving a package to a repo is disabled when the registry is provided at construction time" }, 409);
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    if (typeof body["package"] !== "string" || typeof body["url"] !== "string" || !body["url"] || !str(body["ref"]) || !str(body["path"])) {
      return c.json({ error: "package is the installed package (publisher/name); url the repository to move it to — its own, a fork of it, or an empty one; ref (a branch) and path (the folder holding strut.yaml) are strings" }, 400);
    }
    const actor = await resolveActor(c);
    try {
      const moved = await oneAtATime(() =>
        repos.adopt({
          package: body["package"] as string,
          url: body["url"] as string,
          ...(body["ref"] ? { ref: body["ref"] as string } : {}),
          ...(body["path"] ? { path: body["path"] as string } : {}),
          ...(actor ? { actor } : {}),
        }),
      );
      return c.json(moved, 201);
    } catch (err) {
      return repoError(c, err);
    }
  });
  app.get("/packages/repos/:publisher/:name", async (c) => {
    const repo = await repos.get(repoOf(c));
    return repo ? c.json(repo) : c.json({ error: `${repoOf(c)} is not opened here as a repo` }, 404);
  });
  app.get("/packages/repos/:publisher/:name/diff", async (c) => {
    try {
      return c.json(await oneAtATime(() => repos.diff(repoOf(c))));
    } catch (err) {
      return repoError(c, err);
    }
  });
  app.post("/packages/repos/:publisher/:name/commit", async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    if (typeof body["message"] !== "string" || !(body["message"] as string).trim() || !str(body["branch"]) || (body["pr"] !== undefined && typeof body["pr"] !== "boolean")) {
      return c.json({ error: "message is the commit message; branch (where to push — the followed branch pushes straight to it) is a string, pr a boolean" }, 400);
    }
    const actor = await resolveActor(c);
    try {
      const done = await oneAtATime(() =>
        repos.commit(repoOf(c), {
          message: body["message"] as string,
          ...(body["branch"] ? { branch: body["branch"] as string } : {}),
          ...(body["pr"] !== undefined ? { pr: body["pr"] as boolean } : {}),
          ...(actor ? { actor } : {}),
        }),
      );
      return c.json(done, done.committed ? 201 : 200);
    } catch (err) {
      return repoError(c, err);
    }
  });
  app.post("/packages/repos/:publisher/:name/pull", async (c) => {
    const actor = await resolveActor(c);
    try {
      const pulled = await oneAtATime(() => repos.pull(repoOf(c), actor ? { actor } : {}));
      if (pulled.conflict) {
        return c.json(
          {
            error: `package_repo_conflict: git could not merge ${pulled.conflict.join(", ")} — resolve the conflict in the working copy and Pull again; nothing was installed`,
            ...pulled,
          },
          409,
        );
      }
      return c.json(pulled);
    } catch (err) {
      return repoError(c, err);
    }
  });
  app.post("/packages/repos/:publisher/:name/retire", async (c) => {
    const body = await c.req.json<{ items?: unknown }>().catch(() => ({}) as { items?: unknown });
    const items = body.items;
    if (!Array.isArray(items) || !items.every((i) => i && typeof i === "object" && typeof (i as RepoItem).name === "string" && ["workflow", "step", "app"].includes((i as RepoItem).kind))) {
      return c.json({ error: "items is a list of { kind: workflow | step | app, name }: the bare originals Create repo named" }, 400);
    }
    try {
      return c.json(await oneAtATime(() => repos.retire(repoOf(c), items as RepoItem[])));
    } catch (err) {
      return repoError(c, err);
    }
  });
  app.delete("/packages/repos/:publisher/:name", async (c) => {
    const closed = await oneAtATime(() => repos.close(repoOf(c)));
    return closed ? c.json({ ok: true }) : c.json({ error: `${repoOf(c)} is not opened here as a repo` }, 404);
  });
  // `package/commit`'s door (src/steps/lib/package/commit.ts): a commit and
  // push only as the apply of an ACCEPTED proposal of that step for this
  // very package, message, branch and pull request — the record on disk is
  // the proof, as for package/install.
  packagesBag["repo"] ??= async (pkg: string) => {
    const r = await repos.get(pkg);
    return r
      ? { url: r.url, branch: r.branch, ...(r.path ? { path: r.path } : {}), commit: r.commit, ...(r.forkOf ? { forkOf: r.forkOf } : {}), forked: [...r.added, ...r.forked, ...r.deleted], ...(r.message ? { message: r.message } : {}) }
      : undefined;
  };
  // A package installed here and not opened as a repo: what package/commit,
  // package/commit-message and package/move-to-repo say of it.
  packagesBag["installed"] ??= async (pkg: string) => {
    const installed = await listInstalledPackages(packageDeps);
    const p = installed.find((x) => x.package === pkg);
    if (!p) return undefined;
    const message = await repos.pendingMessage(pkg);
    const follows = p.door === "distro" ? (await followedPackages(installed)).get(pkg)?.ref : undefined;
    const team = p.door === "distro" ? await subscriptions.team(pkg) : undefined;
    return {
      ...(p.door ? { door: p.door } : {}),
      ...(p.version ? { version: p.version } : {}),
      ...(p.source ? { source: p.source.ref } : {}),
      ...(follows ? { follows } : {}),
      ...(team?.peer ? { team: team.peer } : {}),
      ...(team?.here ? { here: true as const } : {}),
      edited: p.items.filter((i) => i.modified).map((i) => ({ kind: i.kind, name: i.name })),
      ...(message ? { message } : {}),
    };
  };
  // `package/recent`'s read (Recent Work's `Recent Packages`): the fold, each
  // package with its repo when it is opened here, and the `git+` ref it
  // follows when a subscription keeps it up to date.
  packagesBag["list"] ??= async () => {
    const opened = new Map((await repos.records().catch(() => [])).map((r) => [r.package, r.url]));
    const installed = await listInstalledPackages(packageDeps);
    const followed = await followedPackages(installed);
    const rows = [];
    for (const p of installed) {
      // A team's package: the peer it is pushed to, and the edits here a teammate's change replaced.
      const team = p.door === "distro" ? await subscriptions.team(p.package) : undefined;
      const aside = team ? (await pushSender.changes(p.package)).items.filter((i) => i.change === "set-aside") : [];
      rows.push({
        package: p.package,
        ...(p.version ? { version: p.version } : {}),
        ...(p.door ? { door: p.door } : {}),
        ...(p.source ? { source: p.source.ref } : {}),
        ...(followed.get(p.package)?.ref ? { follows: followed.get(p.package)!.ref } : {}),
        ...(team?.peer ? { team: team.peer } : {}),
        ...(team?.here ? { here: true as const } : {}),
        edited: p.items.filter((i) => i.modified).map((i) => ({ kind: i.kind, name: i.name })),
        ...(aside.length ? { setAside: aside.map((i) => ({ kind: i.kind, name: i.name })) } : {}),
        ...(opened.get(p.package) ? { repo: opened.get(p.package) } : {}),
      });
    }
    return rows;
  };
  // graph/create-schema's card: the packages whose release carries a type.
  // A repo's record is read too: a package of graph types alone leaves no
  // workflow, step, app or page for the installed fold to find it by.
  packagesBag["typePackages"] ??= async (type: string) => {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(type)) return [];
    const digests = new Map<string, string>();
    for (const r of await repos.records().catch(() => [])) digests.set(r.package, r.digest);
    for (const p of await listInstalledPackages(packageDeps).catch(() => [])) if (p.digest && !digests.has(p.package)) digests.set(p.package, p.digest);
    return [...digests].filter(([, digest]) => existsSync(join(packageStore.dirOf(digest), "graph", `${type}.yaml`))).map(([pkg]) => pkg).sort();
  };
  // `package/commit-message`'s door: a note on the repo's record (or, for a
  // package not opened, beside it until it is moved to one) that the
  // person's Commit starts from — nothing leaves the server, so no ask.
  packagesBag["saveMessage"] ??= async (pkg: string, message: string) => {
    // Kept here, or the team's: the message waits for the Commit… that
    // releases it here or sends it to the server it is followed from.
    const kept = !(await repos.get(pkg)) && (!!(await pushSender.homePlan(pkg)) || !!(await subscriptions.team(pkg))?.peer);
    return oneAtATime(() => repos.setMessage(pkg, message, { kept }));
  };
  // `package/move-to-repo`'s door: a move only as the apply of an ACCEPTED
  // proposal of that step for this very package and repository.
  packagesBag["moveToRepo"] ??= async (pkg: string, o: { proposal: string; url: string; ref?: string; path?: string } & PublishedBy) => {
    const rec = typeof o?.proposal === "string" ? await readProposal(proposalsDir, o.proposal) : null;
    const asked = (rec?.input ?? {}) as { package?: unknown; url?: unknown; ref?: unknown; path?: unknown };
    if (!rec || rec.step !== "package/move-to-repo" || rec.status !== "accepted" || asked.package !== pkg || asked.url !== o.url || asked.ref !== o.ref || asked.path !== o.path) {
      throw new Error(
        `package_move_needs_person: moving ${pkg} to a repo runs only as the apply of a proposal a person accepted for it` +
          (rec ? ` (proposal ${rec.id} is ${rec.status}, for ${rec.step}${asked.package ? ` ${String(asked.package)}` : ""})` : ""),
      );
    }
    if (registryWasInjected) throw new Error("package_unsupported: moving a package to a repo is disabled when the registry is provided at construction time");
    return oneAtATime(() => repos.adopt({ package: pkg, url: o.url, ...(o.ref ? { ref: o.ref } : {}), ...(o.path ? { path: o.path } : {}), ...publishedBy(o) }));
  };
  // `package/create-repo`'s door: a build and first push only as the apply of
  // an ACCEPTED proposal of that step with this very request.
  packagesBag["createRepo"] ??= async (pkg: string, o: { proposal: string; request: Record<string, unknown> } & PublishedBy) => {
    const rec = typeof o?.proposal === "string" ? await readProposal(proposalsDir, o.proposal) : null;
    const asked = (rec?.input ?? {}) as Record<string, unknown>;
    if (!rec || rec.step !== "package/create-repo" || rec.status !== "accepted" || asked["package"] !== pkg || JSON.stringify(asked) !== JSON.stringify(o.request)) {
      throw new Error(
        `package_create_needs_person: creating a repo for ${pkg} runs only as the apply of a proposal a person accepted for it` +
          (rec ? ` (proposal ${rec.id} is ${rec.status}, for ${rec.step}${asked["package"] ? ` ${String(asked["package"])}` : ""})` : ""),
      );
    }
    if (registryWasInjected) throw new Error("package_unsupported: creating a repo is disabled when the registry is provided at construction time");
    const { url, branch, path, ...rest } = o.request as { url: string; branch?: string; path?: string };
    const req = buildRequestOf(rest);
    if (typeof req === "string") throw new Error(`package_build_refused: ${req}`);
    return oneAtATime(() => repos.create({ ...req, url, ...(branch ? { branch } : {}), ...(path ? { path } : {}), ...publishedBy(o) }));
  };
  packagesBag["commit"] ??= async (pkg: string, o: { proposal: string; message: string; branch?: string; pr?: boolean } & PublishedBy) => {
    const rec = typeof o?.proposal === "string" ? await readProposal(proposalsDir, o.proposal) : null;
    const asked = (rec?.input ?? {}) as { package?: unknown; message?: unknown; branch?: unknown; pr?: unknown };
    if (!rec || rec.step !== "package/commit" || rec.status !== "accepted" || asked.package !== pkg || asked.message !== o.message || asked.branch !== o.branch || asked.pr !== o.pr) {
      throw new Error(
        `package_commit_needs_person: committing ${pkg} runs only as the apply of a proposal a person accepted for it` +
          (rec ? ` (proposal ${rec.id} is ${rec.status}, for ${rec.step}${asked.package ? ` ${String(asked.package)}` : ""})` : ""),
      );
    }
    if (registryWasInjected) throw new Error("package_unsupported: committing is disabled when the registry is provided at construction time");
    const opened = await repos.get(pkg);
    // Kept here (package-homes §2.2): a release onto this box's own latest.
    // Whose yes it was decides what the box's "Members can push" does with
    // it: an admin's goes on; anyone else's is refused while it is off and
    // waits for an admin's review on Review first.
    if (!opened && (await pushSender.homePlan(pkg))) {
      const member = rec.decision?.admin !== true;
      const mode = (await publisher.get())?.membersPush ?? "off";
      if (member && mode === "off") {
        throw new PushRefusal("release_push_off", 'this strut server takes no changes from its members: an admin commits it, or turns "Members can push packages" on (PUT /publisher { membersPush })', undefined, 403);
      }
      const out = await pushSender.send({ package: pkg, message: o.message, waiting: member && mode === "review", ...(o.actor ? { actor: o.actor } : {}) });
      // Committed: the saved message was for these edits.
      await oneAtATime(() => repos.setMessage(pkg, "", { kept: true })).catch(() => undefined);
      return out;
    }
    // The team's (package-homes §2.5, Decided 22): sent to the server it is
    // followed from, as package/push sends it; that server's "Members can
    // push" decides there. A yes that was the person's own goes out over
    // their own link alone: the box's token is an admin's (`approver`).
    const team = opened ? undefined : (await subscriptions.team(pkg))?.peer;
    if (team) {
      if (rec.approver !== "admin" && !(o.actor && (await peerRecords.hasPerson(team, o.actor)))) {
        throw new Error(`package_commit_needs_person: ${pkg} goes to ${team} over the person's own link, and ${o.actor ?? "the person"} has none to it now: an admin commits it`);
      }
      // What the card said it replaces is what the person accepted (`PUSH_REPLACES`).
      const replace = rec.card?.fields.find((f) => f.label === PUSH_REPLACES)?.value.split(", ");
      const out = await pushSender.send({ peer: team, package: pkg, message: o.message, ...(replace ? { replace } : {}), ...(o.actor ? { actor: o.actor } : {}) });
      await oneAtATime(() => repos.setMessage(pkg, "", { kept: true })).catch(() => undefined);
      return { ...out, to: team };
    }
    // A repository's commit may push with the deployment's token: only an
    // admin's yes opens it, as the record says (`approver`, kept per call).
    if (rec.approver !== "admin") throw new Error(`package_commit_needs_person: committing ${pkg} to its repository runs only as the apply of a proposal an admin accepted (proposal ${rec.id} is not an admin's)`);
    // No branch named: straight to the followed one, as the card said
    // (`commitBranch`) — the HTTP door's own default stays a new branch.
    const branch = opened ? commitBranch(o, opened) : o.branch;
    return oneAtATime(() =>
      repos.commit(pkg, { message: o.message, ...(branch ? { branch } : {}), ...(o.pr !== undefined ? { pr: o.pr } : {}), ...publishedBy(o) }),
    );
  };

  // ── The publisher (plans/marketplace.md §13, §12.1) ─────────────────────
  // This strut's Ed25519 key, in a file of its own beside peers.json, and
  // the catalog it seals with it: what it PUBLISHED, where `GET /packages`
  // folds what it installed. The byte host is this strut: the catalog is
  // `GET /packages/catalog`, each release's archive the route above. Reads
  // are open to any credential (a subscriber's); the writes are a person's.
  const publisherSecrets = secretStore instanceof FileSecretStore ? new FileSecretStore(dataDir, PUBLISHER_FILE) : new MemorySecretStore();
  const publisher = publisherStore(publisherSecrets, {
    unsafe: () =>
      publisherSecrets instanceof FileSecretStore && !bootEnv()["STRUT_SECRET_KEY"]
        ? `STRUT_SECRET_KEY is not set, so ${PUBLISHER_FILE} would be stored under the dev default key — obfuscated, not encrypted. Set it and restart before publishing`
        : undefined,
  });
  const catalogDeps = { publisher, catalogs: catalogStore(dataDir), publicCatalogs: publicCatalogStore(dataDir) };
  // This strut's asks to be LISTED on the indexes it follows
  // (plans/index-listing.md §1; src/packages/publisher-listings.ts).
  const listings = createPublisherListings({ file: join(packageStore.root, LISTINGS_FILE), indexes, publisher });
  /** A publisher refusal's code → its status, else as a package refusal. */
  const catalogError = (c: Context, err: unknown) => {
    const code = /^([a-z_]+):/.exec(err instanceof Error ? err.message : String(err))?.[1] ?? "";
    const status = ({ publisher_unsafe_key: 409, publisher_name: 400, catalog_no_release: 404, catalog_channel: 400, catalog_channel_public: 409, catalog_private_requirement: 409, catalog_name_not_held: 409, publisher_not_public: 409 } as Record<string, 400 | 404 | 409>)[code];
    return status ? c.json({ error: (err as Error).message }, status) : packageError(c, err);
  };
  app.get("/publisher", async (c) => {
    const info = await publisher.get();
    // Who asks, here: what a push of theirs does depends on it (src/packages/publish-app.ts).
    const you = (await testAdmin(c)) ? "admin" : "member";
    return info ? c.json({ ...info, you }) : c.json({ error: "this strut server has no publisher key yet: POST /publisher, or publish a package", you }, 404);
  });
  app.post("/publisher", async (c) => {
    try {
      const { info, minted } = await publisher.ensure();
      return c.json(info, minted ? 201 : 200);
    } catch (err) {
      return catalogError(c, err);
    }
  });
  // The publisher's NAME (plans/packages-ux.md §2): the first segment of
  // every package built here, set once — the UI composes package names
  // from it, and a publish under another prefix is refused below.
  // And what a member's push does here (plans/private-registry.md §2.1):
  // `off` (the default), `review` or `on`.
  app.put("/publisher", async (c) => {
    const body = await c.req.json<{ name?: unknown; membersPush?: unknown }>().catch(() => ({}) as { name?: unknown; membersPush?: unknown });
    if (body.name === undefined && body.membersPush === undefined) return c.json({ error: "name or membersPush is required" }, 400);
    if (body.name !== undefined && (typeof body.name !== "string" || !PUBLISHER_NAME.test(body.name))) {
      return c.json({ error: "name is the publisher's prefix segment, lowercase [a-z][a-z0-9-]* (`stakwork` in `stakwork/tools`)" }, 400);
    }
    if (body.membersPush !== undefined && !MEMBERS_PUSH.includes(body.membersPush as MembersPush)) {
      return c.json({ error: `membersPush is what a member's push does here: ${MEMBERS_PUSH.join(", ")}` }, 400);
    }
    try {
      let info = body.name !== undefined ? await publisher.setName(body.name as string) : undefined;
      if (body.membersPush !== undefined) info = await publisher.setMembersPush(body.membersPush as MembersPush);
      return c.json(info);
    } catch (err) {
      return catalogError(c, err);
    }
  });
  // A subscriber's READ TOKEN (auth.ts, "Catalog read tokens"): what a
  // fleet's operator hands each strut that follows this one's catalog, with
  // the key. The key is minted first when there is none.
  app.post("/publisher/tokens", async (c) => {
    const body = await c.req.json<{ subscriber?: unknown; days?: unknown }>().catch(() => ({}) as { subscriber?: unknown; days?: unknown });
    if (typeof body.subscriber !== "string" || !body.subscriber.trim() || body.subscriber.length > 200) {
      return c.json({ error: "subscriber is who the token is for: the strut server's name in the fleet (its slug)" }, 400);
    }
    if (body.days !== undefined && !(typeof body.days === "number" && body.days > 0 && body.days <= 366)) return c.json({ error: "days is a number of days, at most 366" }, 400);
    try {
      const { info } = await publisher.ensure();
      const minted = catalogToken(info.key, body.subscriber.trim(), ((body.days as number | undefined) ?? CATALOG_TOKEN_DAYS) * 86_400_000);
      if (!minted) return c.json({ error: "no secret to sign a token: set STRUT_API_KEY or STRUT_SECRET_KEY" }, 409);
      return c.json({ key: info.key, subscriber: body.subscriber.trim(), token: minted.token, exp: minted.exp }, 201);
    } catch (err) {
      return catalogError(c, err);
    }
  });
  // Ask an index this strut follows to LIST its name (plans/index-listing.md
  // §1): a request sealed by the PUBLIC key, sent to the index strut beside
  // the followed card. Each followed index is a line: listed (read off its
  // signed card), what was asked last, and the answer. A person's act.
  app.get("/publisher/listings", async (c) => c.json({ listings: await listings.list() }));
  const listingOutcome = (c: Context, out: Awaited<ReturnType<typeof listings.ask>>) => {
    if (out.status >= 200 && out.status < 300) return c.json({ ...out.answer, record: out.record }, out.status as 200 | 202);
    const status = out.status >= 400 && out.status < 500 ? (out.status as 400) : 502;
    return c.json({ error: (out.answer["error"] as string | undefined) ?? `the index answered ${out.status}`, record: out.record }, status);
  };
  app.post("/publisher/listings", async (c) => {
    const body = await c.req.json<{ index?: unknown; base?: unknown; description?: unknown; url?: unknown; live?: unknown; repos?: unknown }>().catch(() => ({}) as Record<string, unknown>);
    if (typeof body.index !== "string") return c.json({ error: "index is the id of an index this strut server follows (GET /packages/indexes)" }, 400);
    if (typeof body.base !== "string") return c.json({ error: "base is where this server is reached: an origin and at most one path segment (https://<swarm>:3355/lab)" }, 400);
    if ((body.description !== undefined && typeof body.description !== "string") || (body.url !== undefined && typeof body.url !== "string") || (body.live !== undefined && typeof body.live !== "boolean")) {
      return c.json({ error: "description and url are strings, live a boolean" }, 400);
    }
    try {
      if (!(await indexes.list()).some((x) => x.id === body.index)) throw new Error(`package_index_unknown: this strut server follows no index "${body.index}"`);
      const name = (await publisher.get())?.name;
      if (!name) throw new Error("publisher_no_name: set the publisher's name first — it is the name an index lists");
      // The packages kept in git (IndexRow.repos): name → git+https ref, each under the name.
      const badRepos = body.repos === undefined ? undefined : reposProblem(name, body.repos, { local: true });
      if (badRepos) throw new Error(`listing_invalid: ${badRepos}`);
      const repos = body.repos as Record<string, string> | undefined;
      const inGit = !!repos && Object.keys(repos).length > 0;
      // A server with nothing public yet lists its public VIEW (plans/public-view-listing.md
      // §1), or the packages it keeps in git: the ask mints the public key and an empty
      // public catalog, the index's proof that this base holds the key. Asked for nothing
      // an index could list, it mints nothing.
      const shown = (await catalogDeps.publicCatalogs.current())?.card.packages ?? {};
      if (body.live !== true && !inGit && !Object.keys(shown).some((p) => p.startsWith(`${name}/`))) {
        throw new Error(`listing_nothing_public: this strut server has made no package under ${name}/ public — make one public, name the packages it keeps in git (repos), or ask for its public view (live: true)`);
      }
      const badBase = baseProblem(body.base, { allowHttp: true });
      if (badBase) throw new Error(`listing_invalid: ${badBase}`);
      if (body.live === true || inGit) await oneAtATime(() => ensurePublicCatalog(catalogDeps));
      return listingOutcome(c, await listings.ask(body.index, { base: body.base, ...(body.description !== undefined ? { description: body.description as string } : {}), ...(body.url !== undefined ? { url: body.url as string } : {}), ...(body.live !== undefined ? { live: body.live as boolean } : {}), ...(repos !== undefined ? { repos } : {}) }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
      const status = ({ publisher_not_public: 409, publisher_no_name: 409, publisher_unsafe_key: 409, listing_nothing_public: 409, listing_invalid: 400, listing_no_route: 409, package_index_unknown: 404 } as Record<string, 400 | 404 | 409>)[code] ?? 500;
      return c.json({ error: message }, status);
    }
  });
  app.delete("/publisher/listings/:index", async (c) => {
    try {
      return listingOutcome(c, await listings.withdraw(c.req.param("index")));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
      return c.json({ error: message }, ({ publisher_not_public: 409, publisher_no_name: 409, listing_no_route: 409, package_index_unknown: 404 } as Record<string, 404 | 409>)[code] ?? 500);
    }
  });
  // Build a package and publish it: its release added to the catalog, and
  // `channel` moved to it when named. One write at a time with the rest.
  app.post("/packages/publish", async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    const { channel, public: pub, ...rest } = body;
    if (channel !== undefined && typeof channel !== "string") return c.json({ error: "channel is a channel's name (stable, canary)" }, 400);
    if (pub !== undefined && (typeof pub !== "boolean" || !channel)) return c.json({ error: "public is true to make the channel public (it needs a channel), or false" }, 400);
    const req = buildRequestOf(rest);
    if (typeof req === "string") return c.json({ error: req }, 400);
    try {
      const { built, catalog, publicBefore } = await oneAtATime(async () => {
        await publisher.ensure(); // refused before a build when the key cannot be kept safely
        // Any name is kept here (package-homes Decided 36); the store alone
        // binds a name to this publisher (publisher.ts `commit`).
        const built = await buildPackage(buildDeps, req);
        const publicBefore = (await catalogDeps.publicCatalogs.current())?.digest;
        // The release names its plain tar's sha256 and infohash (§13).
        const torrent = packageTorrent(built.digest, await packTar(built.dir, built.files));
        const tar = { sha256: torrent.sha256, infohash: torrent.infohash };
        const catalog = await publishRelease(catalogDeps, { manifest: built.manifest, digest: built.digest, tar, ...(channel ? { channel } : {}), ...(pub !== undefined ? { public: pub as boolean } : {}) });
        return { built, catalog, publicBefore };
      });
      pingSubscribers(catalog.card.key);
      void pingPublic(publicBefore);
      if (channel === PUSH_CHANNEL) followHere(built.manifest.package);
      return c.json({ ...builtBody(built), ...(channel ? { channel } : {}), catalog: { key: catalog.card.key, seq: catalog.card.seq, digest: catalog.digest } }, 201);
    } catch (err) {
      return catalogError(c, err);
    }
  });
  // The catalog as served — its RFC 8785 bytes, which a reader checks
  // against the key it subscribed to — the current one, or one by digest.
  // `?public=1` is the PUBLIC catalog, sealed by the public key, open to
  // anyone (§13 "One publisher, two keys").
  app.get("/packages/catalog", async (c) => {
    const digest = c.req.query("digest");
    if (digest !== undefined && !PACKAGE_DIGEST.test(digest)) return c.json({ error: "digest is sha256:<64 hex>" }, 400);
    const store = publicPackageRead(c) ? catalogDeps.publicCatalogs : catalogDeps.catalogs;
    const file = digest ? await store.get(digest) : await store.current();
    // A `?t=` strut cannot vouch for is refused whatever the gate's mode,
    // as for a file token: a host's gate hands a token-bearing read through.
    const token = c.req.query("t") !== undefined ? catalogTokenOf(c) : undefined;
    if (!publicPackageRead(c) && c.req.query("t") !== undefined && (!token || token.key !== (await publisher.get())?.key)) {
      return c.json({ error: "unauthorized: not a catalog token this strut server minted" }, 401);
    }
    if (!file) {
      return c.json({ error: digest ? `no ${publicPackageRead(c) ? "public " : ""}catalog at ${digest} here` : publicPackageRead(c) ? "this strut server has made nothing public yet" : "this strut server has published nothing yet" }, 404);
    }
    const etag = `"${file.digest}"`;
    const headers = {
      "content-type": "application/json",
      "x-content-type-options": "nosniff",
      // The current one changes with every publish; one by digest never does.
      "cache-control": digest ? "private, max-age=31536000, immutable" : "private, no-cache",
      etag,
    };
    if (etagMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return c.body(file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer, 200, headers);
  });
  // Point a channel at a release the catalog lists — a rollback is moving
  // it back — or take a package out of it (`digest: null`). `public: true`
  // marks the channel public first (**Make public** is this, on the
  // channel `public`): the public key is minted, and the release is listed
  // in the public catalog for anyone. A public channel never goes private.
  app.put("/packages/channels/:channel", async (c) => {
    const body = await c.req.json<{ package?: unknown; digest?: unknown; public?: unknown }>().catch(() => ({}) as { package?: unknown; digest?: unknown; public?: unknown });
    if (typeof body.package !== "string" || !(body.digest === null || (typeof body.digest === "string" && PACKAGE_DIGEST.test(body.digest)))) {
      return c.json({ error: "package is publisher/name, and digest is sha256:<64 hex> or null" }, 400);
    }
    if (body.public !== undefined && typeof body.public !== "boolean") return c.json({ error: "public is true to make the channel public, or false" }, 400);
    try {
      const { catalog, publicBefore } = await oneAtATime(async () => {
        const publicBefore = (await catalogDeps.publicCatalogs.current())?.digest;
        const catalog = await moveChannel(catalogDeps, { channel: c.req.param("channel"), package: body.package as string, digest: body.digest as string | null, ...(body.public !== undefined ? { public: body.public as boolean } : {}) });
        return { catalog, publicBefore };
      });
      pingSubscribers(catalog.card.key);
      void pingPublic(publicBefore);
      const info = await publisher.get();
      return c.json({ channel: c.req.param("channel"), package: body.package, digest: body.digest, public: info?.publicChannels.includes(c.req.param("channel")) ?? false, catalog: { key: catalog.card.key, seq: catalog.card.seq, digest: catalog.digest } });
    } catch (err) {
      return catalogError(c, err);
    }
  });
  /** The public VIEW changed (a save, a served box's deploy): every index
   *  this strut asked to list it reads it again (plans/public-view-listing.md
   *  §6). The index re-reads the live row of each row naming the key. */
  const viewChanged = () => {
    void (async () => {
      const key = (await publisher.get().catch(() => undefined))?.public;
      if (key) await listings.ping(key);
    })().catch(() => undefined);
  };
  /** The same ping with the PUBLIC key, when the public catalog changed —
   *  what an index strut among the peers follows (§7). */
  const pingPublic = async (before: string | undefined) => {
    const after = (await catalogDeps.publicCatalogs.current().catch(() => undefined))?.digest;
    if (!after || after === before) return;
    const key = (await publisher.get().catch(() => undefined))?.public;
    if (key) {
      pingSubscribers(key);
      // …and every index this strut asked to list it (plans/index-listing.md §6).
      void listings.ping(key).catch(() => undefined);
    }
  };
  /** Tell every peer on file that this strut's catalog moved, so a strut
   *  that subscribes to it reads it now instead of at its next poll
   *  (§12.1). Best effort and detached: the ping carries nothing, and a
   *  peer that subscribes to nothing of ours ignores it. */
  const pingSubscribers = (key: string) => {
    void (async () => {
      // Nobody's work: the box's links, so a record only people hold a
      // token for is not pinged.
      const peers = await peersCap.list().catch(() => []);
      await Promise.allSettled(
        peers.map(async (peer) => {
          const res = await peersCap.fetch(peer.id, "/packages/subscriptions/sync", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ key }),
            signal: AbortSignal.timeout(10_000),
          });
          await res.body?.cancel();
        }),
      );
    })();
  };

  // ── Pushes (plans/private-registry.md §2; src/packages/pushes.ts) ────────
  // A release a linked desktop sends this box: onto `main`, or held for an
  // admin's review, as the publisher's `membersPush` says for a person
  // token; full scope (an admin) always onto `main`. Reviewed here: the
  // diff, merge, decline (full scope). The record of pushes is the box's.
  const pushes = createPushes({
    file: join(packageStore.root, PUSHES_FILE),
    cache: packageStore,
    catalog: catalogDeps,
    oneAtATime,
    published: (file, publicBefore) => {
      pingSubscribers(file.card.key);
      void pingPublic(publicBefore);
    },
    ...(packageDeps.shell ? { shell: packageDeps.shell } : {}),
  });
  // The agent's doors (src/steps/lib/package/release.ts, merge.ts): each
  // opens ONLY as the apply of an ACCEPTED proposal of its step for this
  // very package or digest, checked against the record on disk, as
  // package/commit's.
  /** The accepted proposal of `step` whose input `fits`, or the refusal. */
  const acceptedFor = async (step: string, proposal: string, fits: (input: Record<string, unknown>) => boolean, what: string) => {
    const rec = typeof proposal === "string" ? await readProposal(proposalsDir, proposal) : null;
    const asked = (rec?.input ?? {}) as Record<string, unknown>;
    if (!rec || rec.step !== step || rec.status !== "accepted" || !fits(asked)) {
      throw new Error(`${step.replace("/", "_")}_needs_person: ${what} runs only as the apply of a proposal an admin accepted for it` + (rec ? ` (proposal ${rec.id} is ${rec.status}, for ${rec.step})` : ""));
    }
    return rec;
  };
  packagesBag["channels"] ??= async (pkg: string) => {
    const card = (await catalogDeps.catalogs.current())?.card;
    const entry = card?.packages[pkg];
    if (!entry) return undefined;
    const at = (channel: string) => {
      const digest = card.channels?.[channel]?.[pkg];
      const r = digest ? entry.releases.find((x) => x.digest === digest) : undefined;
      return r ? { version: r.version, digest: r.digest } : undefined;
    };
    const latest = at(PUSH_CHANNEL);
    const released = at(RELEASE_CHANNEL);
    const store = at(PUBLIC_CHANNEL);
    return {
      ...(latest ? { latest } : {}),
      ...(released ? { released } : {}),
      ...(store ? { store } : {}),
      releases: entry.releases.map((r) => ({ version: r.version, digest: r.digest, ...(r.yanked ? { yanked: r.yanked } : {}) })),
      waiting: (await pushes.list()).filter((p) => p.package === pkg && p.state === "waiting").map((p) => ({ version: p.version, digest: p.digest, ...(p.actor ? { actor: p.actor } : {}), at: p.at })),
    };
  };
  packagesBag["release"] ??= async (pkg: string, o: { proposal: string; digest?: string; actor?: string }) => {
    await acceptedFor("package/release", o?.proposal, (a) => a["package"] === pkg && a["digest"] === o.digest, `releasing ${pkg}`);
    const publicBefore = (await catalogDeps.publicCatalogs.current())?.digest;
    const out = await oneAtATime(async () => {
      const card = (await catalogDeps.catalogs.current())?.card;
      const digest = o.digest ?? card?.channels?.[PUSH_CHANNEL]?.[pkg];
      if (!digest) throw new Error(`catalog_no_release: nobody pushed ${pkg} to ${PUSH_CHANNEL} yet: nothing to release`);
      const release = card?.packages[pkg]?.releases.find((r) => r.digest === digest);
      if (release?.yanked) throw new Error(`catalog_yanked: ${pkg} ${release.version} is withdrawn here (${release.yanked}): it is not released`);
      const file = await moveChannel(catalogDeps, { channel: RELEASE_CHANNEL, package: pkg, digest });
      return { file, version: release?.version, digest };
    });
    pingSubscribers(out.file.card.key);
    void pingPublic(publicBefore);
    // A package on the store moved there with it (package-homes Decided 28).
    const store = out.file.card.channels?.[PUBLIC_CHANNEL]?.[pkg] === out.digest;
    return { package: pkg, version: out.version, digest: out.digest, channel: RELEASE_CHANNEL, ...(store ? { store: true as const } : {}) };
  };
  packagesBag["pushed"] ??= async (digest: string) => {
    const rec = (await pushes.list()).find((p) => p.digest === digest);
    if (!rec) return undefined;
    const changed = await pushes.diff(digest).then((d) => d.files.map((f) => f.path), () => []);
    return { ...rec, changed };
  };
  packagesBag["merge"] ??= async (digest: string, o: { proposal: string; actor?: string }) => {
    await acceptedFor("package/merge", o?.proposal, (a) => a["digest"] === digest, `merging the push ${digest}`);
    const out = await pushes.merge(digest, { ...(o.actor ? { actor: o.actor } : {}) });
    merged(out.record);
    return { ...out.record, catalog: out.catalog };
  };
  /** A push refusal → its status; anything else as a catalog's. */
  const pushError = (c: Context, err: unknown) => {
    if (err instanceof PushRefusal) {
      // A refusal relayed from the box keeps the box's status.
      const status = (err.status ??
        ({ release_invalid: 400, release_refused: 400, release_unknown: 404, release_missing: 409, release_behind: 409, release_present: 409, release_requirement: 409, release_not_waiting: 409, release_conflict: 409, release_unreachable: 502, lock_refused: 409, app_unknown: 404 } as Record<string, number>)[err.code] ??
        400) as 400;
      return c.json({ error: err.message, ...(err.current !== undefined ? { current: err.current } : {}) }, status);
    }
    if (err instanceof Error && err.message.startsWith("peer_unknown:")) return c.json({ error: err.message }, 404);
    return catalogError(c, err);
  };
  // A person's own link reads the pushes that person made.
  app.get("/packages/releases", async (c) => {
    const releases = await pushes.list();
    if ((await scopeOf(c)) !== "peer:person") return c.json({ releases });
    const actor = await resolveActor(c);
    return c.json({ releases: releases.filter((r) => actor !== undefined && r.actor === actor) });
  });
  app.post("/packages/releases", async (c) => {
    // An admin's goes straight in: full scope, or their own link made as an
    // admin's. Any other person token is a member's. The gate keeps every
    // other out.
    const scope = await scopeOf(c);
    const admin = await testAdmin(c);
    let waiting = false;
    if (scope === "peer:person" && !admin) {
      const mode = (await publisher.get())?.membersPush ?? "off";
      if (mode === "off") return c.json({ error: "release_push_off: this strut server takes no pushes from its members: an admin turns \"Members can push packages\" on (PUT /publisher { membersPush })" }, 403);
      waiting = mode === "review";
    } else if (!admin) return c.json({ error: "forbidden: a push is a person's, through their own link, or an admin's" }, 403);
    const base = c.req.query("base");
    // Asked to run here too (an app published here): an admin's yes, given
    // by their push or by the merge of a member's.
    const run = c.req.query("run") === "1";
    // A Commit…'s message (package-homes Decided 21), URI-encoded: a header
    // carries no line break. Kept on this box's record, never the catalog.
    let message: string | undefined;
    try {
      message = decodeURIComponent(c.req.header(RELEASE_MESSAGE_HEADER) ?? "").slice(0, 4000) || undefined;
    } catch {
      return c.json({ error: `release_invalid: ${RELEASE_MESSAGE_HEADER} is the message, URI-encoded` }, 400);
    }
    const tar = Buffer.from(await c.req.arrayBuffer());
    if (!tar.length) return c.json({ error: "release_invalid: the body is the package's plain tar (GET /packages/:publisher/:name/archive?format=tar)" }, 400);
    if (tar.length > MAX_UNPACKED_BYTES) return c.json({ error: `release_invalid: the tar is ${tar.length} bytes, more than ${MAX_UNPACKED_BYTES}` }, 413);
    try {
      const actor = await resolveActor(c);
      const out = await pushes.push(tar, { ...(base !== undefined ? { base } : {}), ...(actor ? { actor } : {}), ...(message ? { message } : {}), waiting, run });
      const r = out.record;
      const running = run && r.state === "main" ? await runHere(r.package, admin, actor) : undefined;
      if (r.state === "main" && !running) followHere(r.package);
      return c.json({ package: r.package, version: r.version, digest: r.digest, state: r.state, ...(waiting ? { waiting: true } : {}), ...(running ? { there: running } : {}), catalog: out.catalog }, waiting ? 202 : 201);
    } catch (err) {
      return pushError(c, err);
    }
  });
  app.get("/packages/releases/:digest/diff", async (c) => {
    try {
      return c.json(await pushes.diff(c.req.param("digest")));
    } catch (err) {
      return pushError(c, err);
    }
  });
  // An admin's decision: full scope alone (the gate keeps a peer's and a
  // member's off every POST but their own few).
  for (const decision of ["merge", "decline"] as const) {
    app.post(`/packages/releases/:digest/${decision}`, async (c) => {
      if ((await scopeOf(c)) !== "full") return c.json({ error: `forbidden: only an admin ${decision}s a push` }, 403);
      try {
        const actor = await resolveActor(c);
        const out = await pushes[decision](c.req.param("digest"), { ...(actor ? { actor } : {}) });
        if (out.record.state === "merged") merged(out.record);
        return c.json({ ...out.record, catalog: out.catalog });
      } catch (err) {
        return pushError(c, err);
      }
    });
  }

  // ── Subscriptions (plans/marketplace.md §12.1) ──────────────────────────
  // This strut following another's catalog by its KEY, and applying each
  // release through the distro's door (src/packages/subscriptions.ts). The
  // record is the operator's (full scope), in an encrypted file beside
  // peers.json — its read token is a credential; `GET` is the fleet's view.
  // Registered before the uninstall route, whose `/packages/:publisher/:name`
  // would take `/packages/subscriptions/<id>`.
  const subscriptionSecrets = secretStore instanceof FileSecretStore ? new FileSecretStore(dataDir, SUBSCRIPTIONS_FILE) : new MemorySecretStore();
  const subscriptions = createSubscriptions({
    secrets: subscriptionSecrets,
    dir: join(dataDir, "packages", "subscriptions"),
    cache: packageStore,
    // A `here` subscription's: this box's own catalog, as it serves it.
    here: async () => {
      const [file, info] = await Promise.all([catalogDeps.catalogs.current(), publisher.get()]);
      return file && info ? { bytes: file.bytes, key: info.key } : undefined;
    },
    install: (refs, o) => {
      if (registryWasInjected) return Promise.reject(new Error("package_unsupported: installing is disabled when the registry is provided at construction time"));
      return installs.start({ ref: refs.map((x) => x.ref).join(", "), door: o.door ?? "distro", ...(o.actor ? { actor: o.actor } : {}) }, (progress) =>
        oneAtATime(() =>
          recorded(
            () => installPackages(packageDeps, refs, { ...o, progress, busy: busyWorkflow, forget: forgetWorkflow }),
            (res) => ({ cause: res ? `install ${res.package}@${res.digest}` : `install ${refs.map((x) => x.ref).join(", ")}` }),
          ),
        ),
      ).done;
    },
    uninstall: (pkg, o) => packages.uninstall(pkg, o),
    installed: () => listInstalledPackages(packageDeps),
    // A `git+` subscription's branch, read as serve mode reads its ref.
    dataDir,
    // The gate reads what the subscription's runs would: its person's view
    // (theirs, then the deployment's, then env), or the deployment's.
    ...(secretsCap
      ? {
          secret: (name: string, actor?: string, pkg?: string) => {
            const view = actor && secretsCap.forPrincipal ? secretsCap.forPrincipal(actor) : secretsCap;
            return pkg ? secretFor(view, pkg, name) : view.get(name);
          },
        }
      : {}),
    // A person's subscription reads its branch with their own token alone,
    // the one for the branch's host.
    own: (actor: string, name: string) => actorSecrets.get(actor, name),
    gitSecret,
    gitLocal,
    ...(packageDeps.shell ? { shell: packageDeps.shell } : {}),
    // A `peer` subscription's address and token: its person's own link to
    // the peer, else the box's (plans/private-registry.md §1).
    peers: peersCap,
  });

  // ── Serve mode (src/packages/serve.ts; plans/app-repos.md §4) ──────────
  // The package this box serves: installed through the distro's door, its
  // `serve.yaml` the public view, `/` its app alone (the UI's catch-all,
  // below). Followed as a subscription is: the subscriptions' poll and the
  // publisher's ping read the ref again.
  const served: ServeService | null =
    serveRef && !registryWasInjected
      ? await createServe({
          serve: serveRef,
          dataDir,
          cache: packageStore,
          resolveName: (name) => indexes.resolveName(name),
          install: (ref, o) => packages.install(ref, { ...o, door: "distro" }),
          ...(secretsCap ? { secret: (name: string) => secretsCap.get(name) } : {}),
          gitSecret,
          gitLocal,
          ...(packageDeps.shell ? { shell: packageDeps.shell } : {}),
          apps,
          workspace,
          surfaceProblems: async (s) => {
            const problems = await runnableProblems(s, runnableDeps);
            // The first priced item mints the credit tokens' root (§4.2), as a person's save does.
            if (!problems.length && s.runnable.some(isPriced)) await payments.settings.ensureL402Root();
            return problems;
          },
          setSurface: async (s) => {
            await publicSurface.set(s);
            viewChanged();
          },
          icon: (name) => lucideIconSvg(opts.kit ?? {}, name),
        })
      : null;
  if (serveRef && registryWasInjected) console.warn(`[serve] not serving ${serveRef.ref}: installing is disabled when the registry is provided at construction time`);
  // Who is serving, and how the last deploy went: the operator's, full scope.
  app.get("/serve", async (c) => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: a served box's state is its operator's" }, 403);
    if (!served) return c.json({ error: "this strut server serves no package (STRUT_SERVE)" }, 404);
    return c.json(served.status());
  });
  // A push webhook (GitHub, GitLab, Forgejo): fetch the served ref now, at
  // most once a minute — a ping inside the minute is one fetch when it is
  // up. Open to anyone on a served box (the gate): all it can do is make
  // strut read the ref it already follows. The body is not read.
  app.post("/serve/sync", (c) => {
    if (!served) return c.json({ error: "this strut server serves no package (STRUT_SERVE)" }, 404);
    return c.json(served.ping(), 202);
  });
  // The image `serve.yaml` names, for a link's preview (og:image): open to
  // anyone, as `/` is.
  app.get(SERVE_IMAGE_PATH, async (c) => {
    const file = served?.imageFile();
    if (!file) return c.json({ error: "no image is served here" }, 404);
    try {
      return c.body(new Uint8Array(await readFile(file)), 200, { ...artifactHeaders(file), "cache-control": "public, max-age=300" });
    } catch {
      return c.json({ error: "no image is served here" }, 404);
    }
  });
  // ── The indexes this strut FOLLOWS (§7, step 7's client half) ──────────
  // `{ id, key, urls }`: the operator's (full scope; a peer reads). Search
  // reads each index strut's derived `/index/packages` and every peer's
  // `GET /packages` — a peer asking gets the indexes' answer alone, never a
  // fan-out over this strut's own peers. Before the uninstall route, whose
  // `/packages/:publisher/:name` would take `/packages/indexes/<id>`.
  app.get("/packages/indexes", async (c) => c.json({ indexes: await indexes.list() }));
  app.put("/packages/indexes/:id", async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    const sub = { ...body, id: c.req.param("id") } as IndexSubscription;
    const problem = indexSubscriptionProblem(sub);
    if (problem) return c.json({ error: `package_index_invalid: ${problem}` }, 400);
    await indexes.set(sub);
    // The first read now, so a wrong key or URL shows at once.
    await indexes.card(sub.id).catch(() => undefined);
    return c.json((await indexes.list()).find((s) => s.id === sub.id));
  });
  app.delete("/packages/indexes/:id", async (c) => {
    const removed = await indexes.remove(c.req.param("id"));
    return removed ? c.json({ ok: true, id: c.req.param("id") }) : c.json({ error: `this strut server follows no index "${c.req.param("id")}"` }, 404);
  });
  app.get("/packages/search", async (c) => {
    const limit = Number(c.req.query("limit"));
    const peers = c.req.query("peers") !== "0" && !isPeerScope(await scopeOf(c));
    // The linked struts as the person reaches them: their own link, else the box's.
    const actor = peers ? await resolveActor(c) : undefined;
    return c.json(await indexes.search(c.req.query("q") ?? "", { ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}), peers, ...(actor ? { actor } : {}) }));
  });

  app.get("/packages/subscriptions", async (c) => c.json({ subscriptions: await subscriptions.list() }));
  /** Subscription reads started detached (a new subscription's first, the
   *  home following its own latest, the poll). `close` waits for them, so
   *  none is still installing into the data dir once it returns. */
  const syncing = new Set<Promise<unknown>>();
  const detachedSync = (p: Promise<unknown>): void => {
    const tracked: Promise<unknown> = p.catch(() => undefined).finally(() => syncing.delete(tracked));
    syncing.add(tracked);
  };
  /** The home runs its own latest (package-homes §2.3): a release that
   *  went onto this box's `main` — a push it took, a push an admin merged —
   *  is taken now by the box's own subscription to that package, when it
   *  has one (its own Commit… made it, or an admin said yes), not at the
   *  next poll. Detached: the answer does not wait for the install. */
  const followHere = (pkg: string) => {
    detachedSync(
      (async () => {
        const id = await subscriptions.hereOf(pkg);
        if (id) await subscriptions.sync(id);
      })(),
    );
  };
  /** A release whose sender asked that it run here too (`?run=1`: an app
   *  published to this server, src/packages/publish-app.ts). An `admin`'s yes
   *  makes the subscription that runs it when there is none, so the one yes
   *  opens it; without one, it runs once an admin says so (package-homes
   *  Decided 17). Answers once it is in, or why it is not. */
  const runHere = async (pkg: string, admin: boolean, actor?: string): Promise<RunThere> => {
    let id = await subscriptions.hereOf(pkg);
    if (!id) {
      if (!admin) return { status: "ask" };
      id = subscriptionIdFor("here", pkg, new Set((await subscriptions.list()).map((s) => s.id)));
      await subscriptions.set({ id, here: true, package: pkg, ...(actor ? { actor } : {}) });
    }
    const out = await subscriptions.sync(id).catch((err): SyncOutcome => ({ id: id!, status: "error", error: err instanceof Error ? err.message : String(err) }));
    if (out.status === "applied" || out.status === "current") return { status: "running" };
    if (out.status === "waiting") return { status: "waiting", secrets: out.waiting?.secrets ?? [] };
    return { status: "error", error: out.error ?? `${out.held?.[0]?.package ?? pkg} is already here from somewhere else` };
  };
  /** An admin's merge of a member's push: taken up here, and run when its sender asked. */
  const merged = (r: PushRecord) => (r.run ? detachedSync(runHere(r.package, true, r.by)) : followHere(r.package));
  /** Where an installed package is kept (package-homes §1), from the door
   *  that wrote it and the subscription that holds it. */
  const homeOf = (p: InstalledPackage, subs: SubscriptionInfo[]): PackageHome | undefined => {
    const ref = p.source?.ref;
    if (!ref) return undefined;
    if (p.door === "repo") return { repository: refRepository(ref) };
    if (ref.startsWith("subscription:")) {
      const id = ref.slice("subscription:".length);
      const sub = subs.flatMap((s) => [s, ...(s.parts ?? [])]).find((s) => s.id === id);
      if (!sub) return undefined;
      if (sub.here) return { here: true };
      if (sub.peer) return { peer: sub.peer };
      if (sub.ref) return { repository: refRepository(sub.ref) };
      return { publisher: p.package.split("/")[0]!, ...(sub.url ? { url: sub.url } : {}) };
    }
    if (ref.startsWith("git+")) return { repository: refRepository(ref) };
    return { publisher: p.package.split("/")[0]! };
  };
  homeForSources = async (pkg) => {
    const p = (await listInstalledPackages(packageDeps)).find((x) => x.package === pkg);
    if (!p) return undefined;
    return homeOf(p, p.source?.ref.startsWith("subscription:") ? await subscriptions.list([p]) : []);
  };
  app.put("/packages/subscriptions/:id", async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    // Its person is whoever makes the PUT (stadeum plans/software.md §5,
    // item 15): never a name the body gives.
    if ("actor" in body) return c.json({ error: "subscription_invalid: a subscription's person is whoever makes the PUT (the request's actor), never a field of its body" }, 400);
    const actor = await resolveActor(c);
    const sub = { ...body, id: c.req.param("id"), ...(actor ? { actor } : {}) } as Subscription;
    const problem = subscriptionProblem(sub);
    if (problem) return c.json({ error: `subscription_invalid: ${problem}` }, 400);
    let info: Awaited<ReturnType<typeof subscriptions.set>>;
    try {
      // Through a peer, the key is read off it first.
      info = await subscriptions.set(sub);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
      const status = ({ subscription_invalid: 400, peer_unknown: 404, subscription_refused: 502, subscription_unreachable: 502 } as Record<string, 400 | 404 | 502>)[code] ?? 500;
      return c.json({ error: message }, status);
    }
    // The first read now; its outcome is on GET /packages/subscriptions.
    detachedSync(subscriptions.sync(sub.id));
    return c.json(info);
  });
  app.delete("/packages/subscriptions/:id", async (c) => {
    try {
      const out = await subscriptions.delete(c.req.param("id"), { uninstall: c.req.query("uninstall") === "1" });
      if (!out.removed) return c.json({ error: `no subscription "${c.req.param("id")}" here` }, 404);
      return c.json({ ok: true, ...out });
    } catch (err) {
      return packageError(c, err);
    }
  });
  // The publisher's ping (a peer may send it): read the catalogs now — of
  // the subscriptions to `key`, or all of them. Answered at once. A `git+`
  // subscription has no publisher: its host syncs it by id (below), in its
  // own window (plans/followed-repos.md §1.3).
  app.post("/packages/subscriptions/sync", async (c) => {
    const body = await c.req.json<{ key?: unknown }>().catch(() => ({}) as { key?: unknown });
    if (body.key !== undefined && typeof body.key !== "string") return c.json({ error: "key is a publisher key" }, 400);
    void subscriptions.syncAll({ ...(body.key ? { key: body.key } : {}), git: false });
    // A served ref is followed the same way (src/packages/serve.ts).
    if (served?.follows(body.key)) void served.sync();
    // The index follows the same ping: a listed publisher's public catalog moved.
    if (index) void index.crawl(body.key ? { key: body.key } : {}).catch(() => undefined);
    return c.json({ ok: true }, 202);
  });
  // One subscription read now, answered with the outcome — the operator's
  // (full scope: the peer gate lets a peer POST only the ping above). How a
  // host moves a `git+` subscription in its window.
  app.post("/packages/subscriptions/:id/sync", async (c) => {
    const out = await subscriptions.sync(c.req.param("id"));
    return c.json(out, out.error?.startsWith("subscription_unknown:") ? 404 : 200);
  });

  // A follower on Released moves to Latest before its first edit (package-
  // homes Decided 24, src/packages/latest-first.ts): one move per package at
  // a time, and a write refused when the item it writes changed in the move.
  const moving = new Map<string, ReturnType<Subscriptions["toLatest"]>>();
  const activeOf = async (kind: ItemKind, name: string) =>
    kind === "workflow" ? (await baseWorkspace.getWorkflowMetadata(name))?.active : kind === "step" ? (await baseWorkspace.getStepMetadata(name))?.active : (await baseWorkspace.getApp(name))?.active;
  beforeEdit = async (kind, name) => {
    const pkg = name.split("/").slice(0, 2).join("/");
    if (!PACKAGE_NAME.test(pkg)) return;
    const was = await activeOf(kind, name).catch(() => undefined);
    let move = moving.get(pkg);
    if (!move) {
      move = subscriptions.toLatest(pkg).finally(() => moving.delete(pkg));
      moving.set(pkg, move);
    }
    const moved = await move;
    if (!moved) return;
    if (moved.sync.status === "error") console.warn(`[packages] ${pkg} moved to its latest before an edit, and its first read failed: ${moved.sync.error ?? "unknown"}`);
    if (was !== undefined && (await activeOf(kind, name).catch(() => undefined)) !== was) {
      throw new Error(
        `package_moved_to_latest: ${pkg} was followed on its released version, so before this first edit it moved to the team's latest, where ${name} changed. ` +
          `Read ${name} again and make the change on it.`,
      );
    }
  };

  // ── Pushing to a peer (plans/private-registry.md §2.6, §3) ──────────────
  // This strut as the person's own: a package built as this workspace has
  // it, sent to a box's `POST /packages/releases` through the peer, as the
  // request's person reaches it, on the release the subscription to that
  // peer installed; the subscription follows what went in.
  const pushSender = createPushSender({
    build: (req) => oneAtATime(() => buildPackage(buildDeps, req)),
    under: async (prefix) => {
      const ws = packageDeps.workspace;
      const helper = (n: string) => n.split("/").pop()!.startsWith("_");
      return {
        workflows: (await ws.listWorkflows()).map((w) => w.name).filter((n) => n.startsWith(prefix)),
        steps: Object.keys(await ws.getActiveStepHashes()).filter((n) => n.startsWith(prefix) && !helper(n)),
        apps: (await ws.listApps()).map((a) => a.name).filter((n) => n.startsWith(prefix)),
      };
    },
    installed: () => listInstalledPackages(packageDeps),
    cache: packageStore,
    subscriptions,
    peers: (actor) => (actor && peersCap.forPrincipal ? peersCap.forPrincipal(actor) : peersCap),
    box: pushes,
  });
  // An app made here published to a linked server, in one act
  // (src/packages/publish-app.ts): `GET` is what it would do, for the button.
  const appPublisher = createAppPublisher({
    workspace,
    apps,
    sender: pushSender,
    subscriptions,
    installed: () => listInstalledPackages(packageDeps),
    cache: packageStore,
    asReleased: (release) => isAsReleased(packageDeps, release),
    peers: (actor) => (actor && peersCap.forPrincipal ? peersCap.forPrincipal(actor) : peersCap),
    automations: { move: (from, to) => automations.move(from, to) },
    runs: store,
    busy: async (app) => {
      const jobs = `${APP_NAMESPACE}${app}/`;
      const waiting = (await waitingRuns.list()).map((r) => `${r.workflow}/${r.runId}`);
      for (const key of new Set([...controllers.keys(), ...waiting])) {
        const at = key.lastIndexOf("/");
        const run = (await store.getRunStart(key.slice(0, at), key.slice(at + 1))) ?? launchedAs.get(controllers.get(key)!);
        if (run?.app?.name === app || (run as { job?: string } | undefined)?.job?.startsWith(jobs)) return true;
      }
      return jobsStay(dataDir, jobs);
    },
    held: async (workflow) => {
      const open = await publicSurface.get();
      return busyWorkflow(workflow) || open.workflows.some((w) => w.name === workflow) || open.runnable.some((r) => r.name === workflow) || (await keys.list(workflow)).length > 0;
    },
    refresh: () => packageDeps.getRegistry(),
    moved: async (from, to) => {
      const open = await publicSurface.get();
      if (open.apps.some((a) => a.name === from)) await publicSurface.set({ ...open, apps: open.apps.map((a) => (a.name === from ? { ...a, name: to } : a)) });
    },
  });
  app.get("/apps/:name/publish", async (c) => {
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const to = c.req.query("to");
    if (!to || peerIdProblem(to)) return c.json({ error: "to is the id of a linked server (GET /peers)" }, 400);
    try {
      return c.json(await appPublisher.plan(at.name, to, await resolveActor(c)));
    } catch (err) {
      return pushError(c, err);
    }
  });
  app.post("/apps/:name/publish", async (c) => {
    if (registryWasInjected) return c.json({ error: "package_unsupported: publishing is disabled when the registry is provided at construction time" }, 409);
    // It gives the app another name here and sends it out as its person: an admin's act.
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: only an admin publishes an app from here" }, 403);
    const at = appRoute(c);
    if (at instanceof Response) return at;
    const { to, message } = await c.req.json<{ to?: unknown; message?: unknown }>().catch(() => ({}) as { to?: unknown; message?: unknown });
    if (typeof to !== "string" || peerIdProblem(to)) return c.json({ error: "to is the id of a linked server (GET /peers)" }, 400);
    if (message !== undefined && typeof message !== "string") return c.json({ error: "message is what changed, in the person's words" }, 400);
    try {
      const actor = await resolveActor(c);
      const out = await appPublisher.publish(at.name, to, { ...(message ? { message } : {}), ...(actor ? { actor } : {}) });
      return c.json(out, out.state === "waiting" ? 202 : 201);
    } catch (err) {
      return pushError(c, err);
    }
  });
  // The assistant's way to the same (package/commit { app, to }).
  packagesBag["appPlan"] ??= (name: string, to: string, actor?: string) => appPublisher.plan(name, to, actor);
  packagesBag["publishApp"] ??= async (name: string, to: string, o: { proposal: string; message: string } & PublishedBy) => {
    const rec = await acceptedFor("package/commit", o?.proposal, (a) => a["app"] === name && a["to"] === to && a["message"] === o.message, `publishing ${name}`);
    if (rec.approver !== "admin") throw new Error(`package_commit_needs_person: publishing ${name} runs only as the apply of a proposal an admin accepted (proposal ${rec.id} is not an admin's)`);
    if (registryWasInjected) throw new Error("package_unsupported: publishing is disabled when the registry is provided at construction time");
    const label = (await appPublisher.plan(name, to, o.actor)).to.label;
    const out = await appPublisher.publish(name, to, { message: o.message, ...(o.actor ? { actor: o.actor } : {}) });
    return { app: out.app, state: out.state, version: out.version, published: { title: out.title, to: label, ...(out.there ? { there: out.there } : {}) } };
  };
  packagesBag["publisherName"] ??= async () => (await publisher.get())?.name;
  // Commit…'s card for a package kept here (package-homes §2.2).
  packagesBag["homePlan"] ??= async (pkg: string) => {
    const plan = await pushSender.homePlan(pkg);
    if (!plan) return undefined;
    const message = await repos.pendingMessage(pkg);
    return { ...plan, ...(message ? { message } : {}), membersPush: (await publisher.get())?.membersPush ?? "off" };
  };
  app.post("/packages/push", async (c) => {
    if (registryWasInjected) return c.json({ error: "package_unsupported: pushing is disabled when the registry is provided at construction time" }, 409);
    const { peer, package: pkg, version, replace, ...rest } = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    if (typeof peer !== "string" || peerIdProblem(peer)) return c.json({ error: "peer is the id of a peer on file here (GET /peers): the box it goes to" }, 400);
    if (typeof pkg !== "string" || !PACKAGE_NAME.test(pkg)) return c.json({ error: "package is publisher/name" }, 400);
    if (version !== undefined && (typeof version !== "string" || !version)) return c.json({ error: "version is the release's label (1.4.0); leave it out to count on from the release it came from" }, 400);
    if (replace !== undefined && !(Array.isArray(replace) && replace.every((n) => typeof n === "string"))) return c.json({ error: "replace is the names of the locked edits here to send over the team's change" }, 400);
    const asked = buildRequestOf({ ...rest, package: pkg, version: version ?? "0.0.0" });
    if (typeof asked === "string") return c.json({ error: asked }, 400);
    const { package: _pkg, version: _version, ...picks } = asked;
    try {
      const actor = await resolveActor(c);
      const out = await pushSender.send({
        peer,
        package: pkg,
        ...(version ? { version: version as string } : {}),
        ...(Object.keys(picks).length ? { picks } : {}),
        ...(replace ? { replace: replace as string[] } : {}),
        ...(actor ? { actor } : {}),
      });
      return c.json(out, out.state === "waiting" ? 202 : 201);
    } catch (err) {
      return pushError(c, err);
    }
  });
  // Commit… on a package whose home is a strut server (package-homes §2.2,
  // §2.5, Decided 22), for a host's own Commit… button: what it would do,
  // and an admin's Commit…, through the doors `package/commit` reaches by a
  // proposal. Kept here: a release onto this box's latest. The team's: sent
  // to the server it is followed from, which decides there. A repository's
  // Commit… stays `POST /packages/repos/:publisher/:name/commit`.
  const commitHome = async (pkg: string): Promise<{ here: true } | { peer: string } | { refused: string; status: 409 }> => {
    const opened = await repos.get(pkg);
    if (opened) return { refused: `package_commit_repository: ${pkg} is opened from ${opened.url}: its Commit… is POST /packages/repos/${pkg}/commit`, status: 409 };
    if (await pushSender.homePlan(pkg)) return { here: true };
    const team = (await subscriptions.team(pkg))?.peer;
    if (team) return { peer: team };
    return { refused: `package_commit_no_home: ${pkg} is not kept here or followed from another strut server, so no Commit… here sends it anywhere`, status: 409 };
  };
  app.get("/packages/:publisher/:name/commit", async (c) => {
    const pkg = `${c.req.param("publisher")}/${c.req.param("name")}`;
    if (!PACKAGE_NAME.test(pkg)) return c.json({ error: "package is publisher/name" }, 400);
    try {
      const home = await commitHome(pkg);
      if ("refused" in home) return c.json({ error: home.refused }, home.status);
      const message = await repos.pendingMessage(pkg);
      if ("here" in home) {
        const plan = (await pushSender.homePlan(pkg))!;
        return c.json({ package: pkg, home, ...(plan.version ? { version: plan.version } : {}), ...(plan.base ? { base: plan.base } : {}), changes: plan.changes, ...(message ? { message } : {}) });
      }
      const actor = await resolveActor(c);
      const plan = await pushSender.plan(pkg, home.peer, actor);
      return c.json({
        package: pkg,
        home,
        ...(plan.base ? { base: plan.base } : {}),
        changes: plan.changes,
        reachable: plan.reachable,
        ...(plan.membersPush ? { membersPush: plan.membersPush } : {}),
        ...(message ? { message } : {}),
      });
    } catch (err) {
      return pushError(c, err);
    }
  });
  app.post("/packages/:publisher/:name/commit", async (c) => {
    if (registryWasInjected) return c.json({ error: "package_unsupported: committing is disabled when the registry is provided at construction time" }, 409);
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: only an admin commits here; a member's Commit… is package/commit's, through the assistant" }, 403);
    const pkg = `${c.req.param("publisher")}/${c.req.param("name")}`;
    if (!PACKAGE_NAME.test(pkg)) return c.json({ error: "package is publisher/name" }, 400);
    const { message, replace } = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    if (typeof message !== "string" || !message.trim()) return c.json({ error: "message is what changed, in the person's words" }, 400);
    if (replace !== undefined && !(Array.isArray(replace) && replace.every((n) => typeof n === "string"))) return c.json({ error: "replace is the names of the locked edits here to send over the team's change" }, 400);
    try {
      const home = await commitHome(pkg);
      if ("refused" in home) return c.json({ error: home.refused }, home.status);
      const actor = await resolveActor(c);
      // An admin's Commit…: kept here it goes straight onto the latest; the
      // team's goes over the person's own link when they have one, else the box's.
      const out = await pushSender.send({
        ...("peer" in home ? { peer: home.peer } : {}),
        package: pkg,
        message,
        ...("peer" in home && replace ? { replace: replace as string[] } : {}),
        ...(actor ? { actor } : {}),
      });
      // Committed: the saved message was for these edits.
      await oneAtATime(() => repos.setMessage(pkg, "", { kept: true })).catch(() => undefined);
      return c.json({ ...out, ...("peer" in home ? { to: home.peer } : {}) }, out.state === "waiting" ? 202 : 201);
    } catch (err) {
      return pushError(c, err);
    }
  });
  // A lock on an edit of a team's package: it stays active when a release
  // changes the item. Local to this strut, so nothing asks.
  app.put("/packages/:publisher/:name/lock", async (c) => {
    const body = await c.req.json<{ kind?: unknown; name?: unknown; locked?: unknown }>().catch(() => ({}) as { kind?: unknown; name?: unknown; locked?: unknown });
    if (typeof body.name !== "string" || !body.name) return c.json({ error: "name is the item's name (a workflow, step, app or Concept page of the package)" }, 400);
    if (body.kind !== undefined && typeof body.kind !== "string") return c.json({ error: "kind is workflow, step, app or concept" }, 400);
    if (body.locked !== undefined && typeof body.locked !== "boolean") return c.json({ error: "locked is a boolean (true unless said)" }, 400);
    try {
      return c.json(await pushSender.lock(repoOf(c), { name: body.name, ...(body.kind ? { kind: body.kind as string } : {}) }, body.locked !== false));
    } catch (err) {
      return pushError(c, err);
    }
  });
  // `package/push`'s card and door, and `package/lock`'s (src/steps/lib/package/).
  packagesBag["pushPlan"] ??= (pkg: string, peer: string, actor?: string) => pushSender.plan(pkg, peer, actor);
  packagesBag["push"] ??= async (pkg: string, o: { proposal: string; peer: string; version?: string; actor?: string }) => {
    const rec = await acceptedFor("package/push", o?.proposal, (a) => a["package"] === pkg && a["peer"] === o.peer && a["version"] === o.version, `pushing ${pkg}`);
    // What the card said the push replaces is what the person accepted (`PUSH_REPLACES`).
    const replace = rec.card?.fields.find((f) => f.label === PUSH_REPLACES)?.value.split(", ");
    return pushSender.send({ peer: o.peer, package: pkg, ...(o.version ? { version: o.version } : {}), ...(replace ? { replace } : {}), ...(o.actor ? { actor: o.actor } : {}) });
  };
  packagesBag["lock"] ??= (pkg: string, item: { kind?: string; name: string }, locked: boolean) => pushSender.lock(pkg, item, locked);
  // A follower's Commit… is the person's own yes when their own link carries it (package/commit's `approver`).
  packagesBag["ownLink"] ??= (peer: string, actor: string) => peerRecords.hasPerson(peer, actor);
  // `package/follow`'s door (package-homes §2.4, Decided 26): the
  // subscription strut already has, written and read once, on an admin's
  // accepted yes. A linked strut's package follows its latest (Decided 23):
  // the team's, whose changes go back by Commit….
  packagesBag["follow"] ??= async (target: { from: string; package?: string }, o: { proposal: string } & PublishedBy) => {
    const rec = await acceptedFor("package/follow", o?.proposal, (a) => a["from"] === target.from && a["package"] === target.package, `following ${target.package ?? target.from}`);
    const ref = followRef(target.from);
    const subs = await subscriptions.list();
    const taken = new Set(subs.map((s) => s.id));
    const fresh = (base: string) => {
      let id = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 56) || "follow";
      while (taken.has(id)) id = `${id.slice(0, 56)}-${randomBytes(3).toString("hex")}`;
      return id;
    };
    let sub: Subscription;
    if (ref) {
      const id = subs.find((s) => s.ref === ref)?.id ?? fresh(`${ref.split("/").pop()?.split(/[@#]/)[0] ?? "repo"}-${createHash("sha256").update(ref).digest("hex").slice(0, 8)}`);
      sub = { id, ref };
    } else {
      if (!target.package) throw new Error("package_follow_invalid: from a linked strut server, name the package (publisher/name) to follow");
      // The person who asked: the link Find read it through reads it here too.
      const person = rec.by.principal ?? rec.by.actor ?? o.actor;
      const id = subs.find((s) => s.peer === target.from && s.package === target.package)?.id ?? fresh(`${target.from}.${target.package.replace("/", ".")}`);
      sub = { id, peer: target.from, package: target.package, channel: PUSH_CHANNEL, ...(person ? { actor: person } : {}) };
    }
    const problem = subscriptionProblem(sub);
    if (problem) throw new Error(`package_follow_invalid: ${problem}`);
    await subscriptions.set(sub);
    const { job, runId } = publishedBy(o);
    const out = await subscriptions.sync(sub.id, { job, runId });
    const pkg = target.package ?? out.result?.package;
    const report = out.result?.packages.find((p) => p.package === pkg);
    return {
      ...(pkg ? { package: pkg } : {}),
      from: target.from,
      subscription: sub.id,
      status: out.status,
      ...(report ? { version: report.version } : {}),
      ...(out.error ? { error: out.error } : {}),
      ...(out.waiting ? { waiting: out.waiting } : {}),
      ...(out.held ? { held: out.held } : {}),
    };
  };

  // ── The package INDEX (plans/marketplace.md §7, step 7) ─────────────────
  // This strut as the phone book and the crawler behind it (src/packages/
  // index.ts): the rows are a person's (full scope), the card and the
  // search are anyone's — open in the gate, as the public catalog is.
  /** The scheme the request was made with, a proxy's header honored. */
  const requestProto = (c: Context) => c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() || new URL(c.req.url).protocol.replace(/:$/, "");
  /** Where people reach this server, mount path included (mcp's `/lab`):
   *  `STRUT_PUBLIC_URL`, else the request's origin and its
   *  `x-forwarded-prefix`. A public app's share links (public-routes.ts
   *  `publicAppLinks`). */
  function baseOfRequest(c: Context): string {
    if (opts.publicUrl) return opts.publicUrl.replace(/\/+$/, "");
    const prefix = c.req.header("x-forwarded-prefix")?.split(",")[0]?.trim().replace(/\/+$/, "") ?? "";
    return `${publicUrlOf(c)}${prefix}`;
  }
  /** The base a caller OUTSIDE the UI is handed links on: `STRUT_PUBLIC_URL`
   *  (`opts.publicUrl`), else the request's own origin (a proxy's headers
   *  honored) — the MCP doors' links, the index door's store links. */
  const publicUrlOf = (c: Context) => {
    if (opts.publicUrl) return opts.publicUrl.replace(/\/+$/, "");
    const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim() || c.req.header("host") || new URL(c.req.url).host;
    return `${requestProto(c)}://${host}`;
  };
  /** The index's requests desk, when this strut is an index. */
  let requestsDesk: RequestsDesk | undefined;
  /** The index's takedowns' sweep (src/packages/index-takedowns.ts), every hour. */
  let takedownSweepTimer: ReturnType<typeof setInterval> | undefined;
  const index: PackageIndex | null = indexConfig
    ? createPackageIndex({
        secrets: publisherSecrets,
        dir: indexDir(dataDir),
        cache: packageStore,
        // A listed repository's bare cache, beside git/checkout's.
        dataDir,
        ...((services as Record<string, unknown>)["shell"] ? { shell: (services as Record<string, unknown>)["shell"] as ShellCapability } : {}),
        ...(indexConfig.urls ? { urls: indexConfig.urls } : {}),
        ...(indexConfig.keep ? { keep: indexConfig.keep } : {}),
        ...(indexConfig.takedownDays !== undefined ? { takedownDays: indexConfig.takedownDays } : {}),
        // What this strut knows of a step a package's workflow uses — a lib
        // step's `effect` and `secrets` — for the derived page's flags.
        stepInfo: (type) => {
          const def = registry[type];
          return def ? { ...(def.effect ? { effect: def.effect } : {}), ...(def.secrets ? { secrets: def.secrets } : {}), ...(def.description ? { description: def.description } : {}) } : undefined;
        },
        unsafe: () =>
          publisherSecrets instanceof FileSecretStore && !bootEnv()["STRUT_SECRET_KEY"]
            ? `STRUT_SECRET_KEY is not set, so the index key in ${PUBLISHER_FILE} would be stored under the dev default key — obfuscated, not encrypted. Set it and restart before listing a publisher`
            : undefined,
      })
    : null;
  /** `GET /llms.txt`, one page (the index's store, else the public view):
   *  built at most every `LLMS_TXT_CACHE_MS` per base URL — it reads the
   *  ledger and the store — and counted against the visitor address's
   *  `/public` budget, as the reads it summarizes are. `null`: nothing to
   *  show, a 404. */
  const llmsCache = new Map<string, { at: number; text: string | null }>();
  const llmsPage = async (c: Context, build: (publicUrl: string) => Promise<string | null>) => {
    const over = publicDoors.overBudget(visitorAddress(c), testPass(c));
    if (over) return c.json(over, 429, { "retry-after": "60" });
    const publicUrl = publicUrlOf(c);
    let hit = llmsCache.get(publicUrl);
    if (!hit || Date.now() - hit.at > LLMS_TXT_CACHE_MS) {
      if (llmsCache.size > 100) llmsCache.clear();
      hit = { at: Date.now(), text: await build(publicUrl) };
      llmsCache.set(publicUrl, hit);
    }
    if (hit.text === null) return c.json({ error: "nothing is public on this strut server" }, 404);
    return c.body(hit.text, 200, {
      "content-type": "text/markdown; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "public, max-age=30",
      "access-control-allow-origin": "*",
    });
  };
  if (index) {
    const indexError = (c: Context, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
      return c.json({ error: message }, code === "index_row_invalid" ? 400 : code === "publisher_unsafe_key" ? 409 : 500);
    };
    app.get("/index", async (c) => {
      const info = await index.info();
      return info ? c.json(info) : c.json({ error: "this index has no key yet: PUT /index/:prefix lists the first publisher and mints it" }, 404);
    });
    app.put("/index/:prefix", async (c) => {
      const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
      const problem = indexRowProblem(c.req.param("prefix"), body);
      if (problem) return c.json({ error: `index_row_invalid: ${problem}` }, 400);
      try {
        return c.json(await oneAtATime(() => index.setRow(c.req.param("prefix"), body as unknown as IndexRow)));
      } catch (err) {
        return indexError(c, err);
      }
    });
    app.delete("/index/:prefix", async (c) => {
      try {
        const by = await resolveActor(c);
        const removed = await oneAtATime(() => index.removeRow(c.req.param("prefix"), by ? { by } : {}));
        return removed ? c.json({ ok: true, prefix: c.req.param("prefix") }) : c.json({ error: `no publisher ${c.req.param("prefix")} in this index` }, 404);
      } catch (err) {
        return indexError(c, err);
      }
    });
    // A LIVE row (plans/public-surface.md §8): where a publisher server's
    // public view is served — no key, no catalog — sealed into the card's
    // `live` map beside `publishers`, and read now. A person's act.
    app.put("/index/live/:prefix", async (c) => {
      const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
      const problem = liveRowProblem(c.req.param("prefix"), body);
      if (problem) return c.json({ error: `index_row_invalid: ${problem}` }, 400);
      try {
        return c.json(await oneAtATime(() => index.setLive(c.req.param("prefix"), body as unknown as IndexLiveRow)));
      } catch (err) {
        return indexError(c, err);
      }
    });
    app.delete("/index/live/:prefix", async (c) => {
      try {
        const removed = await oneAtATime(() => index.removeLive(c.req.param("prefix")));
        return removed ? c.json({ ok: true, prefix: c.req.param("prefix") }) : c.json({ error: `no live row ${c.req.param("prefix")} in this index` }, 404);
      } catch (err) {
        return indexError(c, err);
      }
    });
    // Read the listed publishers' catalogs now (full scope; a peer's ping
    // arrives on /packages/subscriptions/sync).
    app.post("/index/crawl", async (c) => c.json({ crawled: await index.crawl() }));

    // SELF-SERVE LISTING (plans/index-listing.md; src/packages/index-requests.ts):
    // a publisher's sealed request, open and budgeted per address — listed at
    // once or kept for the operator, who decides on the routes after it.
    const desk = (requestsDesk = createRequestsDesk({
      index,
      dir: join(indexDir(dataDir), "requests"),
      cache: packageStore,
      ...(indexConfig?.autoHosts ? { autoHosts: indexConfig.autoHosts } : {}),
      ...(indexConfig?.reserved ? { reserved: indexConfig.reserved } : {}),
      ...(indexConfig?.allowHttp ? { allowHttp: true } : {}),
      serial: oneAtATime,
      // A kept row's address: beside the index's own catalog URLs, else where this server is reached.
      keptUrls: (key, origin) => keptUrlsFor(indexConfig?.urls ?? [], key, opts.publicUrl?.replace(/\/+$/, "") ?? origin),
    }));
    const requestBudget = perMinute(LISTING_REQUESTS_PER_MINUTE);
    const pingBudget = perMinute(LISTING_REQUESTS_PER_MINUTE);
    const deskError = (c: Context, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
      return c.json({ error: message }, LISTING_ERROR_STATUS[code] ?? 500);
    };
    app.post("/index/requests", async (c) => {
      if (!requestBudget.allow(visitorAddress(c))) return c.json({ error: `listing_busy: ${LISTING_REQUESTS_PER_MINUTE} requests a minute from one address` }, 429, { "retry-after": "60" });
      const length = Number(c.req.header("content-length") ?? 0);
      if (length > LISTING_MAX_BYTES) return c.json({ error: `listing_invalid: a listing request is at most ${LISTING_MAX_BYTES} bytes` }, 400);
      try {
        const answer = await desk.submit(await c.req.text(), { origin: publicUrlOf(c) });
        return c.json(answer, answer.status === "pending" ? 202 : 200);
      } catch (err) {
        return deskError(c, err);
      }
    });
    // A box's word that it installed a listed package (src/packages/
    // index-installs.ts): open, budgeted per address, counted when the
    // package is listed here and the ping's source is the row's.
    const installBudget = perMinute(INSTALL_PINGS_PER_MINUTE);
    app.post("/index/installs", async (c) => {
      if (!installBudget.allow(visitorAddress(c))) return c.json({ error: `too many pings: ${INSTALL_PINGS_PER_MINUTE} a minute from one address` }, 429, { "retry-after": "60" });
      if (Number(c.req.header("content-length") ?? 0) > 2048) return c.json({ error: "index_install_invalid: a ping is at most 2 KB" }, 400);
      const body = await c.req.json<unknown>().catch(() => undefined);
      try {
        return c.json(await index.countInstall(body as InstallPing), 202);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: message }, message.startsWith("index_install_invalid:") ? 400 : 500);
      }
    });
    app.post("/index/ping", async (c) => {
      if (!pingBudget.allow(visitorAddress(c))) return c.json({ error: `too many pings: ${LISTING_REQUESTS_PER_MINUTE} a minute from one address` }, 429, { "retry-after": "60" });
      const body = await c.req.json<{ key?: unknown }>().catch(() => ({}) as { key?: unknown });
      if (typeof body.key !== "string" || !Z32_KEY.test(body.key)) return c.json({ error: "key is a listed publisher's public key in z-base-32" }, 400);
      return c.json(await desk.ping(body.key), 202);
    });
    app.get("/index/requests", async (c) => c.json(await desk.list()));
    app.post("/index/requests/:id/approve", async (c) => {
      try {
        return c.json(await desk.approve(c.req.param("id"), await resolveActor(c), { origin: publicUrlOf(c) }));
      } catch (err) {
        return deskError(c, err);
      }
    });
    app.post("/index/requests/:id/refuse", async (c) => {
      const body = await c.req.json<{ reason?: unknown }>().catch(() => ({}) as { reason?: unknown });
      if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 500) return c.json({ error: "reason is why, in a sentence: the publisher reads it" }, 400);
      try {
        return c.json(await desk.refuse(c.req.param("id"), body.reason.trim(), await resolveActor(c)));
      } catch (err) {
        return deskError(c, err);
      }
    });
    // THE KEPT STORE (plans/store-keeps-the-file.md; src/packages/index-kept.ts):
    // a publisher with a kept row sends its sealed public catalog, then each
    // tar the answer says it needs — open, each proven by the publisher's own
    // seal and budgeted per address — and the store serves them below.
    const keptBudget = perMinute(KEPT_SENDS_PER_MINUTE);
    const keptError = (c: Context, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
      return c.json({ error: message }, KEPT_ERROR_STATUS[code] ?? 500);
    };
    /** The body, read no further than `max`: past it, the limit it names. */
    const keptBody = async (c: Context, max: number, limit: string): Promise<Buffer> => {
      try {
        return await readCapped(c.req.raw as unknown as Response, max, "body");
      } catch (err) {
        throw new Error(`kept_over_limit: ${limit} (${err instanceof Error ? err.message : String(err)})`);
      }
    };
    const releaseBytes = indexConfig?.keep?.releaseBytes ?? KEEP_DEFAULTS.releaseBytes;
    app.post("/index/kept/:key/catalog", async (c) => {
      if (!keptBudget.allow(visitorAddress(c))) return c.json({ error: `kept_busy: ${KEPT_SENDS_PER_MINUTE} sends a minute from one address` }, 429, { "retry-after": "60" });
      try {
        return c.json(await index.kept.putCatalog(c.req.param("key"), await keptBody(c, KEPT_CATALOG_MAX_BYTES, `a catalog is at most ${KEPT_CATALOG_MAX_BYTES} bytes`)));
      } catch (err) {
        return keptError(c, err);
      }
    });
    app.put("/index/kept/:key/tars/:sha256", async (c) => {
      if (!keptBudget.allow(visitorAddress(c))) return c.json({ error: `kept_busy: ${KEPT_SENDS_PER_MINUTE} sends a minute from one address` }, 429, { "retry-after": "60" });
      try {
        return c.json(await index.kept.putTar(c.req.param("key"), c.req.param("sha256"), await keptBody(c, releaseBytes, `a release's plain tar is at most ${releaseBytes} bytes here (STRUT_INDEX_KEEP_PACKAGE_MB)`)), 201);
      } catch (err) {
        return keptError(c, err);
      }
    });
    // REPORTS AND TAKEDOWNS (plans/store-keeps-the-file.md, item 2;
    // src/packages/index-takedowns.ts): anyone reports a package the store
    // shows (open, budgeted per address); the owner reads the reports, takes
    // down a release, a package or a publisher, and restores one.
    const reportBudget = perMinute(REPORTS_PER_MINUTE);
    const takedownError = (c: Context, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const code = /^([a-z_]+):/.exec(message)?.[1] ?? "";
      return c.json({ error: message }, TAKEDOWN_ERROR_STATUS[code] ?? 500);
    };
    app.post("/index/reports", async (c) => {
      if (!reportBudget.allow(visitorAddress(c))) return c.json({ error: `report_busy: ${REPORTS_PER_MINUTE} reports a minute from one address` }, 429, { "retry-after": "60" });
      if (Number(c.req.header("content-length") ?? 0) > REPORT_MAX_BYTES) return c.json({ error: `report_invalid: a report is at most ${REPORT_MAX_BYTES} bytes` }, 400);
      try {
        const report = await index.takedowns.report(await c.req.json<unknown>().catch(() => undefined));
        return c.json({ id: report.id }, 202);
      } catch (err) {
        return takedownError(c, err);
      }
    });
    app.get("/index/reports", async (c) => c.json(await index.takedowns.list()));
    app.delete("/index/reports/:id", async (c) =>
      (await index.takedowns.dismiss(c.req.param("id"))) ? c.json({ ok: true }) : c.json({ error: `report_unknown: no report ${c.req.param("id")} waits here` }, 404),
    );
    /** The target a takedown or restore names: the key in its path, a package and a release in its body. */
    const takedownBody = async (c: Context) => {
      const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
      return { key: c.req.param("key"), package: body["package"], digest: body["digest"], reason: body["reason"] } as unknown as Takedown;
    };
    app.post("/index/kept/:key/takedown", async (c) => {
      try {
        const by = await resolveActor(c);
        return c.json(await index.takedowns.takeDown({ ...(await takedownBody(c)), ...(by ? { by } : {}) }));
      } catch (err) {
        return takedownError(c, err);
      }
    });
    app.post("/index/kept/:key/restore", async (c) => {
      try {
        return c.json(await index.takedowns.restore(await takedownBody(c)));
      } catch (err) {
        return takedownError(c, err);
      }
    });
    // A takedown's kept files go once its days pass: at boot and every hour.
    // The index's close() waits for the one under way and starts none after.
    const sweepTakedowns = () => {
      void index.takedowns.sweep().then(
        (swept) => {
          if (swept.length) console.log(`[index] ${swept.length} takedown(s) past their days: their kept files deleted`);
        },
        (err) => console.error(`[index] the takedowns' sweep failed:`, err),
      );
    };
    sweepTakedowns();
    takedownSweepTimer = setInterval(sweepTakedowns, 60 * 60 * 1000);
    takedownSweepTimer.unref?.();
    // Open to anyone from here on.
    // The kept copy, at an address of the shape an install already reads:
    // the catalog's path ends in /packages/catalog, so `releaseUrls` (pk.ts)
    // builds the archive's beside it. Byte for byte what the publisher sealed.
    app.get("/index/kept/:key/packages/catalog", (c) => index.kept.respond({ key: c.req.param("key"), ifNoneMatch: c.req.header("if-none-match") }));
    app.get("/index/kept/:key/packages/:publisher/:name/archive", (c) => {
      const format = c.req.query("format");
      return index.kept.respond({
        key: c.req.param("key"),
        archive: { package: `${c.req.param("publisher")}/${c.req.param("name")}`, digest: c.req.query("digest") ?? "", ...(format !== undefined ? { format } : {}) },
        ifNoneMatch: c.req.header("if-none-match"),
      });
    });
    app.get("/index/catalog", async (c) => {
      const digest = c.req.query("digest");
      if (digest !== undefined && !PACKAGE_DIGEST.test(digest)) return c.json({ error: "digest is sha256:<64 hex>" }, 400);
      const file = await index.catalog(digest);
      if (!file) return c.json({ error: digest ? `no index catalog at ${digest} here` : "this index lists no publisher yet" }, 404);
      const etag = `"${file.digest}"`;
      const headers = { "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": digest ? "public, max-age=31536000, immutable" : "public, no-cache", etag };
      if (etagMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
      return c.body(file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer, 200, headers);
    });
    // What the live rows' public views show, as last read: apps, workflows,
    // steps and Concept roots, each with its publisher's base URL — the
    // store reads the item itself from `<url>/public/...` in the visitor's
    // browser. Open to anyone.
    app.get("/index/live", async (c) => c.json({ items: await index.live(c.req.query("q") ?? "") }, 200, { "cache-control": "public, no-cache" }));
    app.get("/index/packages", async (c) => {
      const limit = Number(c.req.query("limit") ?? 100);
      return c.json({ packages: await index.search(c.req.query("q") ?? "", Number.isFinite(limit) ? limit : 100) }, 200, { "cache-control": "public, no-cache" });
    });
    app.get("/index/packages/:publisher/:name", async (c) => {
      const name = `${c.req.param("publisher")}/${c.req.param("name")}`;
      const page = await index.package(name);
      if (!page) return c.json({ error: `no listed publisher's catalog has ${name}` }, 404);
      // `?docs=0`: without each Concept page's text. The store draws a
      // package's tree from names alone and reads one page's docs from
      // `/index/concepts/:name`; a package of 750 pages is megabytes of them.
      return c.json(c.req.query("docs") === "0" ? withoutConceptDocs(page) : page, 200, { "cache-control": "public, no-cache" });
    });
    // One of a package's app screenshots (app.yaml `screenshots`), read from
    // the index's cache: only a path the derived page lists. With `digest`
    // (the store's links carry it) it is that release's for good.
    app.get("/index/packages/:publisher/:name/screenshot", async (c) => {
      const name = `${c.req.param("publisher")}/${c.req.param("name")}`;
      const path = c.req.query("path") ?? "";
      const digest = c.req.query("digest");
      if (digest !== undefined && !PACKAGE_DIGEST.test(digest)) return c.json({ error: "digest is sha256:<64 hex>" }, 400);
      const shot = path ? await index.screenshot(name, path, digest) : undefined;
      if (!shot) return c.json({ error: `${name} has no screenshot ${path ? `at ${path}` : "named"}${digest ? ` in ${digest}` : ""}` }, 404);
      const etag = `"${shot.digest}:${path}"`;
      const headers = {
        "content-type": shot.type,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        "cache-control": digest ? "public, max-age=31536000, immutable" : "public, no-cache",
        etag,
      };
      if (etagMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
      return c.body(shot.bytes.buffer.slice(shot.bytes.byteOffset, shot.bytes.byteOffset + shot.bytes.byteLength) as ArrayBuffer, 200, headers);
    });
    // An app's `icon` (a lucide name) drawn white for the store's tiles, from
    // strut's own lucide (the kit's) by name: never bytes a package or a
    // live server supplies. 404 when the kit has no such icon.
    app.get("/index/icons/:name", (c) => {
      const svg = lucideIconSvg(opts.kit ?? {}, c.req.param("name"), "#fff");
      if (!svg) return c.json({ error: `no lucide icon named ${c.req.param("name")}` }, 404);
      return c.body(svg, 200, { "content-type": "image/svg+xml", "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "public, max-age=86400" });
    });
    // The Concept pages across every crawled package (plans/marketplace.md
    // §7, the store): the tree, and one page with its docs.
    app.get("/index/concepts", async (c) => c.json({ concepts: await index.concepts(c.req.query("q") ?? "") }, 200, { "cache-control": "public, no-cache" }));
    app.get("/index/concepts/:name", async (c) => {
      const name = c.req.param("name");
      const page = await index.concept(name);
      return page ? c.json(page, 200, { "cache-control": "public, no-cache" }) : c.json({ error: `no listed package carries a Concept page named ${name}` }, 404);
    });
    // The same reads as MCP tools — search_packages, get_package,
    // get_concept — for an agent with no credential (src/packages/
    // index-tools.ts; src/ai/mcp.ts adapts them like the other doors, the
    // SDK loaded on the first request). Part of the role, whatever
    // `enableMcp` says of the keyed doors: it is the store's face for an
    // agent, as `?store=1` is for a person. Stateless, POST alone.
    app.post(INDEX_MCP, async (c) => {
      const { createMcpDoor, toolsetServer } = await import("./ai/mcp.js");
      const { buildIndexTools, indexInstructions } = await import("./packages/index-tools.js");
      const publicUrl = publicUrlOf(c);
      const store = serveUi ? publicUrl : undefined;
      return createMcpDoor(() =>
        toolsetServer({ tools: buildIndexTools(index, { ...(store ? { store } : {}) }), instructions: indexInstructions({ publicUrl, ...(store ? { store } : {}) }) }),
      ).handle(c.req.raw);
    });
    const indexMcpNotAllowed = (c: Context) => c.json({ error: "method not allowed: /index/mcp takes POST (JSON-RPC over HTTP, stateless)" }, 405);
    app.get(INDEX_MCP, indexMcpNotAllowed);
    app.delete(INDEX_MCP, indexMcpNotAllowed);
    // The store as ONE markdown page at the root (llmstxt.org), for an
    // agent that fetches URLs rather than speaks MCP: what the index is, the
    // door above, the open reads, every package and Concept page, each a
    // link to its JSON page here. Open like the reads; derived like them.
    app.get("/llms.txt", (c) =>
      llmsPage(c, async (publicUrl) => {
        const { llmsTxt } = await import("./packages/index-tools.js");
        let text = await llmsTxt(index, { publicUrl, ...(serveUi ? { store: publicUrl } : {}) });
        // An index that also sells (plans/paid-runs.md §10): what anyone may
        // run HERE, after the store.
        const runnable = await publicDoors.runnable().catch(() => []);
        if (runnable.length) {
          const { runnableSection } = await import("./public-agents.js");
          const how = enableMcp
            ? `over MCP at ${publicUrl}/public/mcp (list_public, run_workflow, call_tool, get_run, get_credit) or plain HTTP`
            : "over plain HTTP";
          text += `\n# Run on this server\n\nAnyone may run these here, with no account, ${how}.\n\n${runnableSection(runnable, publicUrl).join("\n")}\n`;
        }
        return text;
      }),
    );
  } else {
    // The public view as ONE markdown page (llmstxt.org, plans/paid-runs.md
    // §10): what anyone may run here and its price, how an agent runs and
    // pays for it, what else anyone may read. Open to anyone, like
    // `/public`; nothing public, nothing here.
    app.get("/llms.txt", (c) =>
      llmsPage(c, async (publicUrl) => {
        const listing = await publicDoors.listing();
        if (!listing.runnable.length && !listing.workflows.length && !listing.apps.length && !listing.concepts.length && !listing.steps.length) return null;
        const { publicLlmsTxt } = await import("./public-agents.js");
        return publicLlmsTxt(listing, { publicUrl, mcp: enableMcp });
      }),
    );
  }

  const envPoll = Number(bootEnv()["STRUT_DISTRO_POLL_MINUTES"] ?? 10);
  const pollMinutes = opts.subscriptionPoll ?? (Number.isFinite(envPoll) && envPoll >= 0 ? envPoll : 10);
  const subscriptionTimers: NodeJS.Timeout[] = [];
  // A served git+ ref has a poll of its own (below); any other is read
  // again with the subscriptions.
  const servesGit = !!served && served.ref.ref.startsWith("git+");
  if (pollMinutes !== false) {
    const tick = () => {
      detachedSync(subscriptions.syncAll());
      if (!servesGit) void served?.sync();
      if (index) void index.crawl().catch(() => undefined);
    };
    subscriptionTimers.push(setTimeout(tick, 3_000));
    if (pollMinutes > 0) subscriptionTimers.push(setInterval(tick, pollMinutes * 60_000));
  }
  // Following the branch (plans/app-repos.md §4.3): fetched every
  // STRUT_SERVE_POLL_MINUTES, deployed when the commit and the digest moved.
  if (servesGit) {
    const envServePoll = Number(bootEnv()["STRUT_SERVE_POLL_MINUTES"] ?? SERVE_POLL_MINUTES);
    const servePoll = opts.servePoll ?? (Number.isFinite(envServePoll) && envServePoll >= 0 ? envServePoll : SERVE_POLL_MINUTES);
    if (servePoll !== false && servePoll > 0) subscriptionTimers.push(setInterval(() => void served!.sync(), servePoll * 60_000));
  }
  for (const t of subscriptionTimers) t.unref?.();

  // A secret's value for one package's steps alone (src/package-secrets.ts),
  // which they read before the deployment's: two packages that declare the
  // same name can each have their own. Set before the package is installed
  // or after; an uninstall leaves it, as it leaves the deployment's.
  app.get("/packages/:publisher/:name/secrets", async (c) => {
    if (secretsInjected) return c.json({ error: "secrets are managed by an injected capability" }, 501);
    const pkg = `${c.req.param("publisher")}/${c.req.param("name")}`;
    return c.json({ package: pkg, secrets: await packageSecrets.list(pkg) });
  });

  app.put("/packages/:publisher/:name/secrets/:secret", async (c) => {
    if (secretsInjected) return c.json({ error: "secrets are managed by an injected capability" }, 501);
    const pkg = `${c.req.param("publisher")}/${c.req.param("name")}`;
    const name = c.req.param("secret");
    if (!isValidSecretName(name)) return c.json({ error: `invalid secret name "${name}" — use letters, digits, underscore (not starting with a digit)` }, 400);
    if (hiddenFromSteps(name)) return c.json({ error: `${name} is read by the server alone, never by a step` }, 400);
    const body = await c.req.json<{ value?: unknown }>().catch(() => ({ value: undefined }));
    if (typeof body.value !== "string" || body.value.length === 0) return c.json({ error: "value (non-empty string) is required" }, 400);
    await packageSecrets.set(pkg, name, body.value);
    return c.json({ ok: true, package: pkg, name });
  });

  app.delete("/packages/:publisher/:name/secrets/:secret", async (c) => {
    if (secretsInjected) return c.json({ error: "secrets are managed by an injected capability" }, 501);
    const pkg = `${c.req.param("publisher")}/${c.req.param("name")}`;
    const name = c.req.param("secret");
    if (!isValidSecretName(name) || !(await packageSecrets.delete(pkg, name))) return c.json({ error: `secret "${name}" not found for ${pkg}` }, 404);
    return c.json({ ok: true, package: pkg, name });
  });

  app.delete("/packages/:publisher/:name", async (c) => {
    const pkg = `${c.req.param("publisher")}/${c.req.param("name")}`;
    try {
      const result = await packages.uninstall(pkg);
      return c.json({ ok: true, ...result });
    } catch (err) {
      return packageError(c, err);
    }
  });

  // ── Jobs (plans/jobs.md §2.2, §6) ────────────────────────────────────────
  // The files in a job's directory — what a session-carrying agent wrote
  // across runs (`job/dir`; src/jobs.ts). Read-only, and served sandboxed
  // like a run's artifacts: an agent wrote them. The listing skips the
  // repositories checked out into the job. A job exists once it has a
  // directory or a record (a hold can come before the first `job/dir`).

  const jobRoute = (c: Context): { id: string; root: string } | Response => {
    let id: string;
    try {
      id = decodeURIComponent(c.req.param("id") ?? "");
    } catch {
      return c.json({ error: "malformed job id" }, 400);
    }
    const problem = idProblem(id);
    if (problem) return c.json({ error: `job id "${id}" ${problem}` }, 400);
    const root = jobRoot(dataDir, id);
    if (!existsSync(root) && !existsSync(`${root}.json`)) return c.json({ error: `No job "${id}"` }, 404);
    return { id, root };
  };

  // The index (plans/job-index.md §2): every job, and one job read back —
  // its runs with their status, its threads, holds, files and current
  // deliverables. Thin over the capability the `job/*` steps read through;
  // 501 when a consumer's own `jobs` capability keeps no index.
  const jobsCap = (services as Record<string, unknown>)["jobs"] as JobsCapability | undefined;
  const NO_JOB_INDEX = "jobs are managed by an injected capability with no index";
  // `?mine=1` keeps the jobs the request's actor launched a run of. The
  // response names that actor when the request carries one, so a UI knows
  // whether the filter means anything here; `mine` with no actor lists
  // nothing — none of them are yours. A trial's own jobs (its samples,
  // src/trials.ts) are left out but for `?trials=1`.
  app.get("/jobs", async (c) => {
    if (!jobsCap?.list) return c.json({ error: NO_JOB_INDEX }, 501);
    const limit = Number(c.req.query("limit"));
    const actor = await resolveActor(c);
    const mine = c.req.query("mine") === "1";
    const { jobs, searchedSince } = mine && !actor
      ? { jobs: [], searchedSince: undefined }
      : await jobsCap.list({ q: c.req.query("q"), workflow: c.req.query("workflow"), ...(c.req.query("about") ? { about: c.req.query("about") } : {}), ...(mine ? { actor } : {}), ...(limit > 0 ? { limit } : {}), ...(c.req.query("trials") === "1" ? { trials: true } : {}) });
    return c.json({ jobs, ...(searchedSince ? { searchedSince } : {}), ...(actor ? { actor } : {}) });
  });

  // `?threads=0` leaves the thread fold out (the run list and the
  // deliverables alone, as before); `?nodes=1` adds each turn's touched
  // graph nodes; `?limit=N` bounds the runs the fold reads (newest first).
  app.get("/jobs/:id", async (c) => {
    if (!jobsCap?.get) return c.json({ error: NO_JOB_INDEX }, 501);
    const at = jobRoute(c);
    if (at instanceof Response) return at;
    const limit = Number(c.req.query("limit"));
    const view = await jobsCap.get(at.id, {
      threads: c.req.query("threads") !== "0",
      nodes: c.req.query("nodes") === "1",
      ...(limit > 0 ? { limit } : {}),
    });
    if (!view) return c.json({ error: `No job "${at.id}"` }, 404);
    // The job's claims (plans/job-claims.md §6) — where the layer is on.
    const claims = jobsCap.claims ? await jobsCap.claims(at.id) : null;
    return c.json(claims ? { ...view, claims } : view);
  });

  // A job's live updates (plans/live-feeds.md §1): `?since=` the cursor the
  // last read returned (or `now`), `?wait=` ms to hold while nothing is new,
  // `?limit=`. Answers for a job with no record yet: a reader may start
  // watching before the job's first run.
  app.get("/jobs/:id/updates", async (c) => {
    if (!jobsCap?.updates) return c.json({ error: "jobs are managed by an injected capability with no update feed" }, 501);
    let id: string;
    try {
      id = decodeURIComponent(c.req.param("id") ?? "");
    } catch {
      return c.json({ error: "malformed job id" }, 400);
    }
    const problem = idProblem(id);
    if (problem) return c.json({ error: `job id "${id}" ${problem}` }, 400);
    const wait = Number(c.req.query("wait"));
    const limit = Number(c.req.query("limit"));
    return c.json(
      await jobsCap.updates(id, {
        since: c.req.query("since"),
        ...(wait > 0 ? { wait } : {}),
        ...(limit > 0 ? { limit } : {}),
        signal: c.req.raw.signal,
      }),
    );
  });

  // What a job holds at an address, by kind — `urls` as `GET /jobs/:id`
  // folds it (`holdUrls`), alone: what the side panel beside an app frames
  // (a pod's app, plans/jamie-app.md §4), read here and never taken from
  // the app's link. A member's session reads it, as it reads the files.
  app.get("/jobs/:id/urls", async (c) => {
    const at = jobRoute(c);
    if (at instanceof Response) return at;
    const rec = await readJobRecord(at.root);
    return c.json({ job: at.id, urls: holdUrls(rec?.holds ?? []) });
  });

  // Sequenced live-edit history for a job's artifacts (stored in the knowledge
  // graph as `StrutArtifactEdit` nodes linked via `HAS_EDIT` / `NEXT_EDIT` /
  // `AUTHORED` / `APPLIED_BY`).
  let artifactEditQueue: ArtifactEditQueue | undefined;

  app.get("/jobs/:id/artifact-edits", async (c) => {
    const at = jobRoute(c);
    if (at instanceof Response) return at;
    if (!graph) return c.json({ error: "graph backend is not configured" }, 501);
    const path = c.req.query("path")?.trim() || undefined;
    const artifactId = c.req.query("artifactId")?.trim() || undefined;
    const rawStatus = c.req.query("status")?.trim();
    if (rawStatus && !(ARTIFACT_EDIT_STATUSES as readonly string[]).includes(rawStatus)) {
      return c.json({ error: `invalid status "${rawStatus}": expected one of ${ARTIFACT_EDIT_STATUSES.join(", ")}` }, 400);
    }
    const edits = await listArtifactEdits(graph, {
      jobId: at.id,
      ...(path ? { path } : {}),
      ...(artifactId ? { artifactId } : {}),
      ...(rawStatus ? { status: rawStatus as ArtifactEditStatus } : {}),
    });
    return c.json({ edits });
  });

  app.post("/jobs/:id/artifact-edits", async (c) => {
    const at = jobRoute(c);
    if (at instanceof Response) return at;
    if (!graph) return c.json({ error: "graph backend is not configured" }, 501);
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const rawPath = typeof body["path"] === "string" ? body["path"].trim().replace(/^\/+/, "") : "";
    if (!rawPath) return c.json({ error: "path is required" }, 400);
    try {
      jobFilePath(at.root, rawPath);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "invalid path" }, 400);
    }
    const targetKind = body["targetKind"];
    if (typeof targetKind !== "string" || !(ARTIFACT_EDIT_TARGET_KINDS as readonly string[]).includes(targetKind)) {
      return c.json({ error: `targetKind must be one of ${ARTIFACT_EDIT_TARGET_KINDS.join(", ")}` }, 400);
    }
    const comment = typeof body["comment"] === "string" ? body["comment"].trim() : "";
    if (!comment) return c.json({ error: "comment is required" }, 400);

    const targetQuote = typeof body["targetQuote"] === "string" ? body["targetQuote"] : undefined;
    const targetSelector = typeof body["targetSelector"] === "string" ? body["targetSelector"] : undefined;
    const conversationId = typeof body["conversationId"] === "string" && body["conversationId"].trim() ? body["conversationId"].trim() : undefined;

    let artifactId = typeof body["artifactId"] === "string" && body["artifactId"].trim() ? body["artifactId"].trim() : undefined;
    let title = typeof body["title"] === "string" && body["title"].trim() ? body["title"].trim() : undefined;
    let kind: string | undefined;
    let url: string | undefined;
    if ((!artifactId || !title) && jobsCap?.get) {
      const view = await jobsCap.get(at.id, { threads: false }).catch(() => null);
      const match = view?.artifacts.find((a) => !a.peer && (a.path === rawPath || (artifactId && a.id === artifactId)));
      if (match) {
        artifactId ??= match.id;
        title ??= match.title;
        kind = match.kind;
        url = match.url;
      }
    }

    const authorActor = (await resolveActor(c)) ?? personOf(c)?.actor ?? "key";
    const edit = await createArtifactEdit(
      graph,
      {
        jobId: at.id,
        path: rawPath,
        ...(artifactId ? { artifactId } : {}),
        ...(title ? { title } : {}),
        ...(kind ? { kind } : {}),
        ...(url ? { url } : {}),
        targetKind: targetKind as ArtifactEditTargetKind,
        ...(targetQuote !== undefined ? { targetQuote } : {}),
        ...(targetSelector !== undefined ? { targetSelector } : {}),
        comment,
        authorActor,
        ...(conversationId ? { conversationId } : {}),
      },
      { people },
    );
    const dispatched = artifactEditQueue
      ? await artifactEditQueue.enqueue(edit, { actor: authorActor })
      : undefined;
    return c.json(
      {
        edit,
        ...(dispatched?.runId ? { runId: dispatched.runId } : {}),
        ...(dispatched?.queued ? { queued: true } : {}),
      },
      201,
    );
  });

  // Safe link preview (host, title, description, favicon, frameability) for
  // web URLs opened in the app side panel. SSRF-guarded and cached in memory.
  app.get("/link-preview", async (c) => {
    const raw = c.req.query("url");
    if (!raw) return c.json({ error: "Missing url" }, 400);
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return c.json({ error: "Invalid url" }, 400);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return c.json({ error: "Only http(s) URLs are supported" }, 400);
    }
    const pageOrigin = c.req.header("origin") || undefined;
    return c.json(await fetchLinkPreview(parsed.href, pageOrigin ? { pageOrigin } : {}));
  });

  app.get("/jobs/:id/files", async (c) => {
    const refused = badToken(c);
    if (refused) return refused;
    const at = jobRoute(c);
    if (at instanceof Response) return at;
    const token = fileToken({ kind: "job", id: at.id });
    return c.json({ job: at.id, files: await listJobFiles(at.root, await readJobRecord(at.root)), ...(token ? { token } : {}) });
  });

  app.get("/jobs/:id/files/:path{.+}", async (c) => {
    const refused = badToken(c);
    if (refused) return refused;
    const at = jobRoute(c);
    if (at instanceof Response) return at;
    const relPath = c.req.param("path");
    try {
      // Its files may be in the archive bucket: brought back first.
      await openJobFiles(at.root);
      // Streamed, whatever its size (src/file-response.ts).
      return await fileResponse(fileRequest(c), jobFilePath(at.root, relPath), artifactHeaders(relPath, carriesFileToken(c)));
    } catch (err: any) {
      if (err?.code === "ENOENT" || err?.code === "EISDIR") {
        return c.json({ error: `no file "${relPath}" in job "${at.id}"` }, 404);
      }
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, message.startsWith("job_files:") ? 503 : 400);
    }
  });

  // Close a job (§6): let every hold go — each through its release step, in
  // this process, with the registry and the bag — then remove its
  // repositories, directory and record. Runs, chats and sessions are
  // records of their own and stay. 409 while a run holds the directory; a
  // hold that will not release keeps the job (500, the error names it), so
  // a pod is never forgotten silently.
  app.delete("/jobs/:id", async (c) => {
    const at = jobRoute(c);
    if (at instanceof Response) return at;
    const shell = ((services as Record<string, unknown>)["shell"] as ShellCapability | undefined) ?? shellCapability();
    try {
      const { released } = await deleteJob(shell, at.root, at.id, releaseWith(registry, services));
      return c.json({ ok: true, job: at.id, released });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, message.startsWith("job_busy:") ? 409 : 500);
    }
  });

  // A job's BUDGET (stadeum plans/experiments.md, "A budget on a job"): a cap
  // on the model calls of the job and every run under it, kept at the
  // gateway (src/mothership.ts) and by strut, which starts nothing more
  // under a job that has spent it. `{ usd }` sets it — a positive number of
  // dollars, raised or lowered — and `{ usd: null }` removes it. It is a
  // person's yes to the spending: the deployment's key or an admin's
  // session, or a member who launched a run under the job. Never a peer,
  // a host key or a visitor, and no step: a job's agent cannot raise its
  // own. Answers the budget as `GET /jobs/:id` shows it.
  app.put("/jobs/:id/budget", async (c) => {
    const at = jobRoute(c);
    if (at instanceof Response) return at;
    const scope = await scopeOf(c);
    const rec = await readJobRecord(at.root);
    if (scope !== "full") {
      const actor = scope === "member" ? await resolveActor(c) : undefined;
      const actors = rec?.actors ?? (rec?.createdBy ? [rec.createdBy] : []);
      if (!actor || !actors.includes(actor)) {
        return c.json({ error: "forbidden: a job's budget is set by an admin or by a person who works in the job" }, 403);
      }
    }
    const body = (await c.req.json().catch(() => null)) as { usd?: unknown } | null;
    if (!body || !("usd" in body)) return c.json({ error: "body must be { usd: <dollars> | null }" }, 400);
    let cap: number | null;
    try {
      cap = parseBudgetUsd(body.usd);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const after = await setJobBudget(at.root, at.id, cap);
    const budget = jobBudgetOf(after);
    return c.json({ job: at.id, budget: budget ?? null });
  });

  // ── Proposals (plans/proposals.md §3) ──────────────────────────────────
  //
  // A gated tool call's record, and the person's door onto it. Reads list
  // the records; `decide` applies the step in code (never a model turn).
  // The actor of the decide request is recorded as who decided. A person
  // token's lists are its own; by id it reads any (`visibleTo`). A host
  // key reads, by id, in a list and on the feed, those of its own
  // conversations (`host/<name>/…`), the ones it decides.

  const proposalsDir = proposalsRoot(dataDir);
  /** Who reads proposals here (`visibleTo`): the scope, the actor, and a
   *  host key's name, read by the gate (`hostCalls`). */
  const proposalViewer = async (c: Context): Promise<{ scope: Scope; actor?: string; host?: string }> => {
    const actor = await resolveActor(c);
    const host = hostCalls.get(c.req.raw)?.host;
    return { scope: await scopeOf(c), ...(actor ? { actor } : {}), ...(host ? { host } : {}) };
  };
  /** Is this request an admin's for the proposals only an admin accepts
   *  (plans/member-rights.md)? Full scope, or the token Peel holds on a
   *  link made as an admin's. */
  const proposalAdmin = async (c: Context): Promise<boolean> => linkedAdmins.has(c.req.raw) || (await scopeOf(c)) === "full";
  const STATUSES: ReadonlySet<string> = new Set(["pending", "accepted", "rejected", "applied", "failed"]);
  /** A person's decision, applied in code: the route's, and `proposal/decide`'s
   *  (a first-party page's, plans/jamie-app.md §3) through the bag. */
  const decide = (id: string, decision: Decision) =>
    decideProposal(proposalsDir, id, decision, {
      registry,
      services,
      mcpOf: (workflow, runId) => store.getRunMcp(workflow, runId),
      stepFor: (type) => mcpStepDef(type, mcpRegistry),
      notify: (job, update) => ((services as Record<string, unknown>)["jobs"] as JobsCapability | undefined)?.notify?.(job, update),
      changed: proposalChanged,
      // A decision wakes the conversation it was made in — its own turn's
      // card or a job's it started (`threadOf`) — so the assistant goes on
      // without the person saying it was decided (src/wake.ts).
      decided: (p) => {
        const thread = threadOf(p);
        if (thread) void wakes.jobEnded(thread, proposalEnd(p)).catch((err) => console.error(`[wake] proposal ${p.id}:`, err));
        if (proposalGraph && isCauseProposal(p) && (p.status === "applied" || p.status === "rejected")) {
          void trackCauseFeedback(
            recordCauseProposalDecision(proposalGraph, p).catch((err) =>
              console.error(`[cause-feedback] proposal ${p.id}:`, err),
            ),
          );
        }
      },
    });
  ownProposals.decide = decide;
  if (opts.testPerson) {
    const { actor, approves = true } = opts.testPerson;
    const globs = approves === true ? undefined : approves.map(globToRegExp);
    const made = ownProposals.propose;
    ownProposals.yes = (step) => (!globs || globs.some((re) => re.test(step)) ? actor : undefined);
    ownProposals.propose = async (p) => {
      const rec = await made(p);
      if (!ownProposals.yes!(rec.step)) return rec;
      await decide(rec.id, { action: "accept", by: actor, admin: true, wake: false });
      return (await ownProposals.get(rec.id)) ?? rec;
    };
  }

  app.get("/proposals", async (c) => {
    const status = c.req.query("status");
    if (status !== undefined && !STATUSES.has(status)) return c.json({ error: `status must be one of ${[...STATUSES].join(", ")}` }, 400);
    const limitQ = c.req.query("limit");
    if (limitQ !== undefined && !/^[1-9]\d*$/.test(limitQ)) return c.json({ error: "limit must be a positive integer" }, 400);
    // What this request may see is decided on the index, before the limit
    // and before any file is read: a person token's poll reads its own, a
    // host's its own conversations'.
    const proposals = await listProposals(proposalsDir, {
      viewer: await proposalViewer(c),
      limit: limitQ !== undefined ? Number(limitQ) : PROPOSAL_LIST_DEFAULT,
      ...(c.req.query("job") !== undefined ? { job: c.req.query("job") } : {}),
      ...(c.req.query("session") !== undefined ? { session: c.req.query("session") } : {}),
      ...(c.req.query("runId") !== undefined ? { runId: c.req.query("runId") } : {}),
      ...(status !== undefined ? { status: status as ProposalStatus } : {}),
    });
    // `viewer.admin`: whether this reader accepts a card only an admin
    // accepts, so a device draws its Accept (proposal/get's word).
    return c.json({ proposals, viewer: { admin: await proposalAdmin(c) } });
  });

  // What happened to proposals after a cursor (plans/live-feeds.md, "Proposal
  // feed"): created / decided / applied / failed, ids and a short title, never
  // the input. `?cursor=` (or `since`), `?wait=` ms, `?limit=`. Scoped like the
  // list above. Registered BEFORE /proposals/:id, which would take "changes".
  app.get("/proposals/changes", async (c) => {
    const wait = Number(c.req.query("wait"));
    const limit = Number(c.req.query("limit"));
    return c.json(
      await proposalChanges.read({
        ...(await proposalViewer(c)),
        cursor: c.req.query("cursor") ?? c.req.query("since"),
        ...(wait > 0 ? { wait } : {}),
        ...(limit > 0 ? { limit: Math.min(limit, PROPOSAL_FEED_READ_MAX) } : {}),
        signal: c.req.raw.signal,
      }),
    );
  });

  app.get("/proposals/:id", async (c) => {
    const p = await readProposal(proposalsDir, c.req.param("id"));
    const viewer = await proposalViewer(c);
    return p && visibleTo(viewer.scope, viewer.actor, p, { byId: true, host: viewer.host }) ? c.json({ ...p, viewer: { admin: await proposalAdmin(c) } }) : c.json({ error: `No proposal "${c.req.param("id")}"` }, 404);
  });

  app.post("/proposals/:id/decide", async (c) => {
    const id = c.req.param("id");
    let body: { action?: unknown; input?: unknown; edits?: unknown; reason?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: "JSON body required: { action: 'accept' | 'reject', input?, reason? }" }, 400);
    }
    if (body.action !== "accept" && body.action !== "reject") return c.json({ error: "action must be 'accept' or 'reject'" }, 400);
    if (body.input !== undefined && (typeof body.input !== "object" || body.input === null || Array.isArray(body.input))) {
      return c.json({ error: "input must be an object: the edits merged onto the proposal's input" }, 400);
    }
    if (body.edits !== undefined && (typeof body.edits !== "object" || body.edits === null || Array.isArray(body.edits) || Object.values(body.edits).some((v) => typeof v !== "string"))) {
      return c.json({ error: "edits must be a string map: inline card field values" }, 400);
    }
    if (body.reason !== undefined && typeof body.reason !== "string") return c.json({ error: "reason must be a string" }, 400);
    // A host decides as the person it names, and only a proposal made in one
    // of its own conversations (plans/jamie-in-tribes.md §6.1). Never as an
    // admin: `decideProposal` takes `host` for a person's scope.
    if (hostCalls.has(c.req.raw)) {
      const as = hostPerson(c);
      if (as instanceof Response) return as;
      const p = await readProposal(proposalsDir, id);
      const thread = p && (p.by.conversation ?? p.by.session);
      if (!thread || hostOfSession(thread) !== as.host) return c.json({ error: `No proposal "${id}" in a conversation of this host` }, 404);
    }
    const actor = await resolveActor(c);
    const outcome = await decide(id, {
      action: body.action,
      ...(body.input ? { input: body.input as Record<string, unknown> } : {}),
      ...(body.edits ? { edits: body.edits as Record<string, string> } : {}),
      ...(body.reason ? { reason: body.reason } : {}),
      ...(actor ? { by: actor } : {}),
      scope: await scopeOf(c),
      // Peel's token on an admin's link accepts what only an admin does.
      ...(linkedAdmins.has(c.req.raw) ? { admin: true } : {}),
    });
    return c.json(outcome.body, outcome.status);
  });

  // ── Agent sessions (plans/agent-sessions.md §4) ───────────────────────
  //
  // The threads `agent` steps with `session` set continue. The id is a query
  // parameter (it may hold slashes). 501 when the consumer injected their
  // own `sessions` capability (we don't own that store).

  const sessionRoute = (c: Context): { id: string } | Response => {
    if (sessionsInjected) return c.json({ error: "sessions are managed by an injected capability" }, 501);
    const id = c.req.query("id") ?? "";
    const problem = idProblem(id);
    return problem ? c.json({ error: `session id "${id}" ${problem}` }, 400) : { id };
  };

  app.get("/sessions", async (c) => {
    if (sessionsInjected) return c.json({ error: "sessions are managed by an injected capability" }, 501);
    const busy = (id: string) => (sessions.holder(id) ? { busy: true } : {});
    if (c.req.query("id") === undefined) {
      // The newest `limit`, reading no other session: a swarm holds one per
      // job and conversation, months of them.
      const limit = pageLimit(c.req.query("limit"), SESSION_LIST_DEFAULT_LIMIT, SESSION_LIST_MAX_LIMIT);
      const listed = await sessionStore.list({ limit: limit + 1 });
      return c.json({ sessions: listed.slice(0, limit).map((s) => ({ ...s, ...busy(s.id) })), ...(listed.length > limit ? { more: true } : {}) });
    }
    const at = sessionRoute(c);
    if (at instanceof Response) return at;
    const thread = await sessionStore.load(at.id);
    const info = thread && sessionInfo(at.id, thread.turns);
    if (!thread || !info) return c.json({ error: `No session "${at.id}"` }, 404);
    return c.json({ ...info, ...busy(at.id), turnLog: thread.turns });
  });

  app.get("/sessions/messages", async (c) => {
    const at = sessionRoute(c);
    if (at instanceof Response) return at;
    const thread = await sessionStore.load(at.id);
    if (!thread) return c.json({ error: `No session "${at.id}"` }, 404);
    return c.json([{ role: "system", content: thread.system }, ...thread.messages]);
  });

  app.delete("/sessions", async (c) => {
    const at = sessionRoute(c);
    if (at instanceof Response) return at;
    const by = sessions.holder(at.id);
    if (by) return c.json({ error: `session "${at.id}" is in use by run ${by.runId} (${by.path})` }, 409);
    await sessionStore.delete(at.id);
    return c.json({ ok: true });
  });

  // ── Graph nodes ──────────────────────────────────────────────────────────
  // One node as the graph holds it NOW — what the run flyout opens when a
  // node an agent read is clicked (the run log records which node, its type
  // and its name; never its content). Read-only. 501 without a graph.
  //
  // Each read is held to its caller's reader list (src/graph/scope.ts): a
  // peer strut's (`peers`), or a person's — the key, a session, a person
  // token — (`ui`), when the host set `graphReaders`; a node outside it
  // reads as missing.
  const graphRouteKind = async (c: Context): Promise<"peers" | "ui"> => ((await scopeOf(c)) === "peer" ? "peers" : "ui");
  const graphReaderOf = async (c: Context) => readerFor(graph!, opts.graphReaders, await graphRouteKind(c), privates);
  /** The per-type counts and change feed name what the graph holds: only
   *  for a reader that may read all of it. */
  const readsWholeGraph = async (c: Context) => mayQueryRaw(listFor(opts.graphReaders, await graphRouteKind(c)), graph!.reader, graph!.namespace, sealedHeldBy(graph!, graph!.query.bind(graph!)));
  app.get("/graph/nodes/:ref_id", async (c) => {
    if (!graph) return c.json({ error: "this deployment has no graph" }, 501);
    const ref_id = c.req.param("ref_id");
    const node = await (await graphReaderOf(c)).getNode(ref_id);
    if (!node) return c.json({ error: `No node "${ref_id}" in the graph` }, 404);
    return c.json({ ref_id: node.ref_id, node_type: node.node_type ?? null, name: node.name ?? null, title: node.title ?? null, properties: node.properties });
  });

  // One node as `graph/graph-get` resolves it: its content, its `edges`
  // counts and, with `children=<EDGE_TYPE>`, where it sits and its table of
  // contents — for ANOTHER strut's graph/graph-get (`peer`,
  // src/peer-reads.ts), which may run no step here. `?ref_id=`, or
  // `?node_type=&name=`. It is the step itself, on a view pinned to the
  // caller's reader list (a peer strut's, or a person's), so a node outside
  // the list reads as not found and the two can never differ. Always 200:
  // `{ node }`, or `{ message }` when it cannot be resolved (the step's own
  // words) — a 404 here means a strut from before this route. Read-only.
  // 501 without a graph.
  app.get("/graph/get", async (c) => {
    const step = registry["graph/graph-get"];
    if (!graph || !step) return c.json({ error: "this deployment has no graph" }, 501);
    const q = (k: string) => c.req.query(k)?.trim() || undefined;
    const cfg = step.input.parse({ ref_id: q("ref_id"), node_type: q("node_type"), name: q("name"), children: q("children") });
    const view = graphView(graph, opts.graphReaders, await graphRouteKind(c), privates);
    const out: unknown = await step.run(cfg, { services: { graph: view } } as never);
    if (typeof out === "string") return c.json({ message: out });
    const acc = accessedNodesOf(out)?.[0];
    return c.json({
      node: out,
      ...(acc?.version ? { version: acc.version } : {}),
      ...(acc?.treeVersion ? { treeVersion: acc.treeVersion } : {}),
    });
  });

  // The names of one type's nodes a typed fragment matches — the Run
  // popover's typeahead for an input a step resolves by name (an input that
  // lands in graph/graph-get's `name`; web/src/run-inputs.ts). A read over
  // the backend's own reader, never a step the workflow names: the UI decides
  // what it calls. `?type=Concept&q=med&limit=8` → { nodes: [{ ref_id,
  // node_type, name, description? }] }, names starting with the fragment
  // first. Read-only. 501 without a graph, 400 without a type.
  // The graph's node types, for a typeahead (the package page's Graph
  // types): `{ types: [{ type, parent?, domain?, description? }] }`, sorted,
  // strut's own and the root left out. Read-only. 501 without a graph.
  app.get("/graph/types", async (c) => {
    if (!graph) return c.json({ error: "this deployment has no graph" }, 501);
    const { schemas } = await (await graphReaderOf(c)).listSchemas();
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    // A package's private domain is its own: a person's typeahead names none of its types.
    const kept = (s: Record<string, unknown>) => typeof s["domain"] === "string" && privateDomains.has(s["domain"].toLowerCase());
    const types = schemas
      .filter((s) => s.type !== "*" && s.type !== "Thing" && s.type !== "Schema" && !isStrutType(s.type) && !kept(s))
      .map((s) => ({
        type: s.type,
        ...(str(s["parent"]) ? { parent: str(s["parent"]) } : {}),
        ...(str(s["domain"]) ? { domain: str(s["domain"]) } : {}),
        ...(str(s["type_description"]) ? { description: str(s["type_description"]) } : {}),
      }))
      .sort((a, b) => a.type.localeCompare(b.type));
    return c.json({ types });
  });

  app.get("/graph/names", async (c) => {
    if (!graph) return c.json({ error: "this deployment has no graph" }, 501);
    const type = (c.req.query("type") ?? "").trim();
    if (!type) return c.json({ error: "type is required" }, 400);
    const limit = Number(c.req.query("limit") ?? 8);
    return c.json({ nodes: await (await graphReaderOf(c)).namesLike(type, c.req.query("q") ?? "", Number.isFinite(limit) ? limit : 8) });
  });

  // A person moves one node or edge to another namespace — `shared`, or back
  // to `private` (plans/graph-memory-plan.md step 6; src/graph/set-namespace.ts).
  // `{ namespace }` → `{ kind, ref_id, from, namespace, moved }`. A full
  // credential only: peers and person tokens post nowhere here (the gate
  // above). Moving a node doesn't move its edges.
  for (const kind of ["node", "edge"] as const) {
    app.post(`/graph/${kind}s/:ref_id/namespace`, async (c) => {
      if (!graph) return c.json({ error: "this deployment has no graph" }, 501);
      const body = (await c.req.json().catch(() => null)) as { namespace?: unknown } | null;
      if (typeof body?.namespace !== "string" || !body.namespace.trim()) return c.json({ error: "namespace is required" }, 400);
      const { setNamespace } = await import("./graph/set-namespace.js");
      try {
        return c.json(await setNamespace(graph, { kind, ref_id: c.req.param("ref_id"), namespace: body.namespace }));
      } catch (e) {
        const code = (e as { code?: unknown }).code;
        return c.json({ error: e instanceof Error ? e.message : String(e), ...(typeof code === "string" ? { code } : {}) }, code === "NOT_FOUND" ? 404 : 400);
      }
    });
  }

  // The embedding pass (plans/semantic-search.md §1) as the graph backend
  // reports it: the sweep's position, per-type counts, the types it skips
  // and why, the newcomer mark, the last error. `{ enabled: false }` with
  // embeddings off. Read-only — a debugging read. 501 without a graph.
  app.get("/graph/embeddings", async (c) => {
    if (!graph) return c.json({ error: "this deployment has no graph" }, 501);
    if (!(await readsWholeGraph(c))) return c.json({ error: "this reader may not read every namespace in the graph" }, 403);
    return c.json(graph.embeddings ? graph.embeddings.status() : { enabled: false });
  });

  // The graph writes made through strut after a cursor (plans/live-feeds.md
  // §3): ids, types and time, the latest per node or edge. `?types=A,B`,
  // `?since=` the cursor the last read returned (or `now`), `?wait=` ms to
  // hold while nothing is new, `?limit=`. 501 without a graph.
  app.get("/graph/changes", async (c) => {
    if (!graphChanges) return c.json({ error: "this deployment has no graph" }, 501);
    if (!(await readsWholeGraph(c))) return c.json({ error: "this reader may not read every namespace in the graph" }, 403);
    const types = (c.req.query("types") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    const wait = Number(c.req.query("wait"));
    const limit = Number(c.req.query("limit"));
    return c.json(
      await graphChanges.read({
        ...(types.length ? { types } : {}),
        since: c.req.query("since"),
        ...(wait > 0 ? { wait } : {}),
        limit: limit > 0 ? Math.min(limit, GRAPH_FEED_READ_MAX) : GRAPH_FEED_READ_MAX,
        signal: c.req.raw.signal,
      }),
    );
  });

  // ── Secrets ──────────────────────────────────────────────────────────────
  // Deployment-scoped credential store behind `ctx.services.secrets`. Values
  // are write-only over the API: GET returns NAMES + metadata only, never the
  // value. 501 when the consumer injected their own `secrets` capability (we
  // don't own that store).

  app.get("/secrets", async (c) => {
    if (secretsInjected) {
      return c.json({ error: "secrets are managed by an injected capability" }, 501);
    }
    return c.json({ secrets: await secretStore.list() });
  });

  app.put("/secrets/:name", async (c) => {
    if (secretsInjected) {
      return c.json({ error: "secrets are managed by an injected capability" }, 501);
    }
    const name = c.req.param("name");
    if (!name || !isValidSecretName(name)) {
      return c.json(
        { error: `invalid secret name "${name}" — use letters, digits, underscore (not starting with a digit)` },
        400,
      );
    }
    // A name no step reads (env.ts `hiddenFromSteps`): the wallet's
    // credentials live in payments.json (plans/paid-runs.md decision 20),
    // and STRUT_SECRET_KEY is the server's alone. A value stored here under
    // one would be read by nothing, in the file every step reads from.
    if (hiddenFromSteps(name)) {
      const where = name.toUpperCase().startsWith("LIGHTNING_") ? ": set the wallet with PUT /earnings/wallet" : "";
      return c.json({ error: `${name} is read by the server alone, never by a step${where}` }, 400);
    }
    const body = await c.req.json<{ value?: unknown }>().catch(() => ({ value: undefined }));
    if (typeof body.value !== "string" || body.value.length === 0) {
      return c.json({ error: "value (non-empty string) is required" }, 400);
    }
    await secretStore.set(name, body.value);
    return c.json({ ok: true, name });
  });

  app.delete("/secrets/:name", async (c) => {
    if (secretsInjected) {
      return c.json({ error: "secrets are managed by an injected capability" }, 501);
    }
    const name = c.req.param("name");
    if (!name) return c.json({ error: "secret name is required" }, 400);
    const existed = await secretStore.delete(name);
    if (!existed) return c.json({ error: `secret "${name}" not found` }, 404);
    return c.json({ ok: true, name });
  });

  // ── The wallet (plans/paid-runs.md §9; src/payments/wallet-routes.ts) ──
  // Which wallet the server receives with, set by a person: full scope only,
  // a peer's read refused too. Never a credential back.
  walletRoutes(app, {
    isFull: async (c) => (await scopeOf(c)) === "full",
    injected: payments.injected,
    settings: () => payments.settings.wallet(),
    setWallet: (creds) => payments.setWallet(creds),
    lightning: () => payments.lightning(),
    envWallet: payments.envWallet,
  });

  // ── The rate this strut trusts (src/payments/rate.ts) ───────────────────
  // What strut's UI prices a STRANGER's invoice at (specs/API.md §17.9): the
  // sats an invoice asks are the price, and dollars beside them come from
  // here, never from the seller's own quote. Any credential, a member's
  // session included (it hosts apps alone); read a minute at a time.
  app.get("/rate", async (c) => {
    try {
      const r = await payments.rate.read();
      return c.json({ usdPerBtc: r.usdPerBtc, perBtc: r.perBtc ?? { USD: r.usdPerBtc }, at: r.at, source: r.source }, 200, { "cache-control": "private, max-age=60" });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 503);
    }
  });

  // ── Earnings and Withdraw (plans/paid-runs.md §8; src/payments/earnings*.ts) ──
  // Full scope only, reads included. The same read is `ctx.services.earnings`
  // (reads, nothing that pays), what the `earnings/read` step answers with.
  const earningsDeps: EarningsDeps = {
    ledger: ledgerIfAny,
    runnable: async () => (await publicSurface.get()).runnable,
    pending: () => withdrawals.pending(),
    walletInfo: async () => (payments.injected ? { provider: null, receive: !!payments.lightning(), pay: await payments.canPay() } : { ...(await payments.wallet()), pay: await payments.canPay() }),
    lightning: () => payments.lightning(),
    usdPerBtc: async () => (await payments.rate.read()).usdPerBtc,
    settleDeposits: () => deposits.check(),
    // What workers are owed is read by the ledger's clock, so the Earnings
    // tab and a worker's own view agree.
    ...(opts.payments?.now ? { now: opts.payments.now } : {}),
    // A package published HERE: its items carry their bare local names
    // (plans/packages-ux.md), so its subjects come from its newest release —
    // each item by its name inside the package, and by the prefixed name
    // too, for a strut that keeps it so. Not published here: null, and its
    // prefix is read (an installed package's items are under it).
    packageSubjects: async (pkg) => {
      const card = (await catalogDeps.catalogs.current().catch(() => undefined))?.card;
      const release = card ? releaseFor(card, pkg) : undefined;
      if (!release) return null;
      const info = await packageStore.get(release.digest).catch(() => undefined);
      if (!info) return null;
      const subjects = new Set<string>();
      for (const item of info.items) {
        if (item.helper || (item.kind !== "workflow" && item.kind !== "step")) continue;
        const inner = item.name.startsWith(`${pkg}/`) ? item.name.slice(pkg.length + 1) : item.name;
        subjects.add(`${item.kind}:${inner}`);
        subjects.add(`${item.kind}:${pkg}/${inner}`);
      }
      return { subjects: [...subjects].sort(), version: release.version };
    },
  };
  if (!(services as Record<string, unknown>)["earnings"]) {
    (services as Record<string, unknown>)["earnings"] = Object.freeze({ read: (q: EarningsQuery = {}) => readEarnings(earningsDeps, q) });
  }
  earningsRoutes(app, {
    isFull: async (c) => (await scopeOf(c)) === "full",
    actorOf: async (c) => (await resolveActor(c)) ?? undefined,
    earnings: earningsDeps,
    ledger: ledgerIfAny,
    withdrawals,
    deposits,
  });

  // ── Payouts (src/payments/payout-routes.ts) ──
  // Workers' withdrawals and the settings that let them happen: full scope
  // only, reads included, like the earnings. An admin's page reaches them
  // through the `staff/payout*` steps.
  payoutRoutes(app, {
    isFull: async (c) => (await scopeOf(c)) === "full",
    actorOf: async (c) => (await resolveActor(c)) ?? undefined,
    payouts,
  });

  // ── Invites (src/payments/invites.ts) ──
  // The daemon's, through the payer; each link on the base the share links
  // use, opening the app its maker names. A package reaches them through
  // its invite door (`invitesDoor`, above). What strut keeps of each (who
  // made it, who took it, a web invite's sign-in) is noted in
  // `<dataDir>/tasks/invites.json`, where those notes have always been.
  const inviteNotes = store instanceof MemoryRunStore ? memoryInviteNotes() : fileInviteNotes(join(dataDir, "tasks", "invites.json"));
  const invitePublicApps = async () => {
    const names = (await publicSurface.get()).apps.map((a) => a.name);
    // An old invite opens Tasks, whose links open the box's worker page (src/apps/tasks-link.ts).
    return !names.includes(TASKS_APP) && (await tasksPage(names).catch(() => null)) ? [...names, TASKS_APP] : names;
  };
  inviteService = createInvites({
    payer: () => payments.payer(),
    inviteSats: async () => (await payouts.settings()).inviteSats,
    publicApps: invitePublicApps,
    setName: (actor, name) => people.setName(actor, name, "host").then(() => undefined),
    // A customer's Peel invite is paid from their account.
    ledger,
    notes: inviteNotes,
  });
  peelUpgrade = createPeelUpgrade({
    ledger,
    ledgerIfAny,
    payer: () => payments.payer(),
    lightning: () => payments.lightning(),
    publicApps: invitePublicApps,
    notes: inviteNotes,
    people,
    ...(opts.payments?.now ? { now: opts.payments.now } : {}),
    testPerson,
  });

  // The ADMIN DOORS (src/steps/lib/_admin-door.ts): the routes above as an
  // in-process request, the viewer's own, for the steps strut's own admin
  // apps call — `earnings/*` (`strut/earnings`: /earnings and /remote/credit),
  // `staff/payout*` (the box's Workers app: /tasks/payouts) and
  // `selling/*` (`strut/selling`: /public-view and the workflows list).
  // Handed to the app door's bag for a first-party page shown to an admin,
  // never to the shared one (src/apps/tools.ts `adminServices`). Each reaches
  // its own routes alone.
  const sendInProcess = (req: Request, actor?: string) => Promise.resolve(app.fetch(inProcessRequest(req, actor)));
  const earningsAdminDoor: EarningsAdminDoor = inProcessDoor(sendInProcess, EARNINGS_ROUTES, "admin");
  const staffAdminDoor: AdminDoor = inProcessDoor(sendInProcess, STAFF_ROUTES, "staff");
  const sellingAdminDoor: AdminDoor = inProcessDoor(sendInProcess, SELLING_ROUTES, "selling");

  // ── Credit held at other struts (plans/paid-runs.md §10; src/remote.ts) ──
  // What this strut bought where, and what is still being paid: an admin's
  // read (full scope), never a token. `?balance=1` asks each seller.
  app.get("/remote/credit", async (c) => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: the credit this strut server holds is an admin's: the deployment key or an admin's session" }, 403);
    const sellers = await remote.held();
    if (c.req.query("balance") !== "1") return c.json({ sellers });
    const balances = await Promise.all(sellers.map((s) => remote.capability.credit(s.seller).catch((err: unknown) => ({ seller: s.seller, held: !!s.credit, error: err instanceof Error ? err.message : String(err) }))));
    return c.json({ sellers: sellers.map((s, i) => ({ ...s, balance: balances[i] })) });
  });
  // An admin drops a purchase the seller will never answer for (a rotated
  // L402 root, a seller gone): the next remote/buy-credit there can go.
  app.delete("/remote/purchases", async (c) => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: the credit this strut server holds is an admin's: the deployment key or an admin's session" }, 403);
    const seller = c.req.query("seller");
    if (!seller) return c.json({ error: "seller is the seller's base URL: DELETE /remote/purchases?seller=https://…" }, 400);
    try {
      return c.json(await remote.dropPurchase(seller));
    } catch (err) {
      const code = (err as { code?: string }).code;
      return c.json({ error: err instanceof Error ? err.message : String(err) }, code === "bad_url" ? 400 : code === "purchase_in_flight" ? 409 : 500);
    }
  });

  // ── MCP servers (src/mcp-registry.ts) ────────────────────────────────────
  //
  // Registered once, their values by secret NAME; an agent reaches one's
  // tools through `agentTools: [mcp/<server>/*]`. Nothing here returns a
  // value. A per-launch `mcp` (POST …/run) is a different thing, untouched.
  // A peer reads which servers there are and where, never a full URL (a
  // path can carry a key the way a query would).
  const regView = async (c: Context, reg: McpRegistration) => ((await isPeer(c)) ? { name: reg.name, origin: new URL(reg.url).origin } : reg);
  // ── A turn's door: strut's tools for an outside coding agent ──────────
  // (plans/agent-containers.md §8, src/turn-doors.ts). acp/prompt opens one
  // for each turn and hands the agent its URL and token; the tools were
  // built with the run's own context, so they run as the run's person.
  // Stateless, like /mcp: a GET (a client's standalone stream) is a 405.
  app.all("/mcp/turns/:id", async (c) => {
    const door = turnDoors.doorOf(c.req.path, c.req.header("authorization"));
    if (!door) return c.json({ error: "unauthorized: this turn has ended, or the token is not its own" }, 401);
    if (c.req.method !== "POST") return c.json({ error: "method not allowed: a turn's door takes POST (JSON-RPC over HTTP, stateless)" }, 405);
    const { createMcpDoor, toolsetServer } = await import("./ai/mcp.js");
    return createMcpDoor(() => toolsetServer(door)).handle(c.req.raw);
  });

  app.get("/mcp-servers", async (c) => c.json({ servers: await Promise.all((await mcpRegistry.list()).map((r) => regView(c, r))) }));

  app.get("/mcp-servers/:name", async (c) => {
    const reg = await mcpRegistry.get(c.req.param("name"));
    return reg ? c.json(await regView(c, reg)) : c.json({ error: `MCP server "${c.req.param("name")}" is not registered` }, 404);
  });

  app.put("/mcp-servers/:name", async (c) => {
    let reg: McpRegistration;
    try {
      reg = parseRegistration(c.req.param("name"), await c.req.json().catch(() => ({})), { allowLocal: bootEnv()["STRUT_MCP_LOCAL"] === "1" });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
    await mcpRegistry.put(reg);
    return c.json(reg);
  });

  app.delete("/mcp-servers/:name", async (c) => {
    const name = c.req.param("name");
    if (!(await mcpRegistry.remove(name))) return c.json({ error: `MCP server "${name}" is not registered` }, 404);
    return c.json({ ok: true, name });
  });

  // A probe: connect as the request's actor would (their own secret first)
  // and list the tools, each with whether it asks first. `ok: false` with the
  // reason when it cannot connect — a missing secret, a 401, a timeout.
  app.post("/mcp-servers/:name/test", async (c) => {
    const reg = await mcpRegistry.get(c.req.param("name"));
    if (!reg) return c.json({ error: `MCP server "${c.req.param("name")}" is not registered` }, 404);
    const actor = await resolveActor(c);
    const secrets = (services as { secrets?: SecretsCapability }).secrets;
    const bound = actor && secrets?.forPrincipal ? secrets.forPrincipal(actor) : secrets;
    try {
      const { client, tools } = await listServerTools(await resolveRegistration(reg, bound));
      await client.close().catch(() => {});
      const kept = reg.toolFilter?.length ? tools.filter((t) => reg.toolFilter!.some((p) => globToRegExp(p).test(t.name))) : tools;
      return c.json({
        ok: true,
        tools: kept.map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          readOnly: t.annotations?.readOnlyHint === true,
          gated: gatedByDefault(reg, t),
        })),
      });
    } catch (err) {
      return c.json({ ok: false, error: (err as Error).message });
    }
  });

  // ── Peers (plans/federation.md §3) ───────────────────────────────────────
  //
  // The struts this one may call. A host pushes them (hive, by workspace
  // slug) or a person pastes one on a strut the host cannot reach. GET
  // returns the records — never a token; no token has a read route at all.
  // A record says `token: true` when the box has one, and nothing about
  // the people who hold their own (plans/peer-person-links.md). A peer's
  // credential sees what it saw before people could: the box's records,
  // unmarked — its actor is a header, so a per-person answer would tell
  // another strut who linked what.

  app.get("/peers", async (c) => {
    const peers = await peerRecords.list();
    if (!isPeerScope(await scopeOf(c))) return c.json({ peers });
    return c.json({ peers: peers.filter((p) => p.token).map(({ token: _box, ...p }) => p) });
  });

  // READ-THROUGH (plans/federation.md §2.1, the files slice;
  // plans/chained-orchestrators.md §5): a peer's job files and run
  // artifacts, fetched with THIS strut's token for it — the request's
  // actor's own, else the box's (`peersFor`) — how a deliverable
  // tagged `{ peer, via, job }` opens from a strut with no record for
  // `via`, one hop at a time, each with its own token:
  // `/peers/<id>/jobs/<job>/files[/…]`, `/peers/<id>/artifacts/<runId>[/…]`,
  // and `peers/<id>/` before either for one more hop. Files only, anything
  // else 404. A read like any other (a peer reads it as it reads every
  // route). The peer's file is untrusted content on THIS origin now: served
  // under this strut's own artifact headers, typed by its own extension
  // map and never with scripts; a listing or an error as JSON. This
  // strut's `?key=` never travels on.
  //
  // And a peer's APPS (plans/apps.md §7.4): its app list, an app version's
  // files and its document, read with the person token on file for the
  // peer, so a host here frames a page that lives there — the document's
  // `ETag` and a host's `If-None-Match` pass through, so it caches; and an
  // app's usage (src/apps/monitor.ts), counted where its calls run. The
  // page's tools/call go the same way, `POST /peers/<id>/mcp` below.
  const READ_THROUGH = /^(?:peers\/[^/]+\/)*(?:(?:jobs\/[^/]+\/files|artifacts\/[^/]+|apps\/[^/]+\/v\d+\/files)(?:\/.*)?|apps|apps\/[^/]+\/usage)$/;
  const peerFailure = (c: Context, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message }, message.startsWith("peer_unknown:") ? 404 : 502);
  };
  app.get("/peers/:id/*", async (c) => {
    const url = new URL(c.req.url);
    // The raw path, as it came: a job id travels encoded (`peer%2Fj1`).
    const rest = url.pathname.split("/").slice(3).join("/");
    // The relay below is POST only, as `/mcp` is: an MCP client's GET for a
    // stream gets the 405 it reads as "none".
    if (rest === "mcp") return c.json({ error: "method not allowed: /peers/:id/mcp takes POST (JSON-RPC over HTTP, stateless)" }, 405);
    if (!READ_THROUGH.test(rest)) {
      return c.json({ error: "a peer's read-through serves its job files (jobs/<job>/files/…), run artifacts (artifacts/<runId>/…) and apps (apps, apps/<name>/usage, apps/<name>/<vN>/files/…) only" }, 404);
    }
    url.searchParams.delete("key");
    const query = url.searchParams.toString();
    const ifNoneMatch = c.req.header("if-none-match");
    let res: Response;
    try {
      res = await peersFor(await resolveActor(c)).fetch(c.req.param("id"), `/${rest}${query ? `?${query}` : ""}`, ifNoneMatch ? { headers: { "if-none-match": ifNoneMatch } } : undefined);
    } catch (err) {
      return peerFailure(c, err);
    }
    const listing = /(?:\/files|^(?:peers\/[^/]+\/)*artifacts\/[^/]+|^(?:peers\/[^/]+\/)*apps(?:\/[^/]+\/usage)?)\/?$/.test(rest);
    const headers: Record<string, string> = (res.ok || res.status === 304) && !listing
      ? artifactHeaders(rest)
      : { "content-type": "application/json", "x-content-type-options": "nosniff", "content-security-policy": "sandbox" };
    for (const name of ["etag", "cache-control"]) {
      const v = res.headers.get(name);
      if (v) headers[name] = v;
    }
    return new Response(res.status === 304 ? null : res.body, { status: res.status, headers });
  });

  // An app page's tools/call, relayed to the peer whose app it is
  // (plans/apps.md §7.4): the JSON-RPC body as it came, the MCP headers, the
  // token on file for the peer — the request's actor's own, else the box's;
  // a person token, so the peer answers with `step_run` alone, as that
  // person. The answer streams back with its own content type (JSON or an
  // event stream). A POST, so a peer of THIS strut never relays through it
  // (the gate).
  app.post("/peers/:id/mcp", async (c) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: c.req.header("accept") ?? "application/json, text/event-stream",
    };
    for (const name of ["mcp-protocol-version", "mcp-session-id"]) {
      const v = c.req.header(name);
      if (v) headers[name] = v;
    }
    let res: Response;
    try {
      res = await peersFor(await resolveActor(c)).fetch(c.req.param("id"), "/mcp", { method: "POST", headers, body: await c.req.text() });
    } catch (err) {
      return peerFailure(c, err);
    }
    const out: Record<string, string> = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
    for (const name of ["content-type", "mcp-session-id"]) {
      const v = res.headers.get(name);
      if (v) out[name] = v;
    }
    return new Response(res.body, { status: res.status, headers: out });
  });

  // A PERSON TOKEN (auth.ts "Person tokens"; plans/chained-orchestrators.md
  // §4): what a person's own strut puts in its peer record for this one,
  // so a request through it is `peer:person` — its actor the one named
  // here, never a header. A `full` caller mints it (the gate keeps a peer
  // off every POST but a launch); nothing is stored, and rotating the
  // signing secret revokes every one. `apps: true` mints one for the apps
  // alone (the gate's `appsTokenMay`): another box's account that uses this
  // one's apps, and never reads its runs, peers or secrets. A list of app
  // names mints one for those apps alone (the gate's `appNamedBy`, `GET
  // /apps`, the app door), never an admin's. The answer says `apps` back,
  // so a caller can tell this strut took it.
  app.post("/peers/tokens", async (c) => {
    const body = await c.req.json<{ actor?: unknown; days?: unknown; apps?: unknown }>().catch(() => ({}) as { actor?: unknown; days?: unknown; apps?: unknown });
    const actor = typeof body.actor === "string" ? body.actor.trim() : "";
    if (!actor || actor.length > 120 || /[\r\n]/.test(actor)) {
      return c.json({ error: "actor is required: a short string, the person the token stands for" }, 400);
    }
    const days = body.days ?? PERSON_TOKEN_DAYS;
    if (typeof days !== "number" || !(days > 0) || days > 365) return c.json({ error: "days must be a positive number, at most 365" }, 400);
    if (body.apps !== undefined && typeof body.apps !== "boolean" && !Array.isArray(body.apps)) {
      return c.json({ error: "apps must be true, false or a list of app names: true mints a token for this server's apps alone, a list for those apps alone" }, 400);
    }
    let forApps: true | string[] | undefined = body.apps === true ? true : undefined;
    if (Array.isArray(body.apps)) {
      const names = body.apps as unknown[];
      if (!names.length) return c.json({ error: "apps: name at least one app, or say true for every app here" }, 400);
      if (names.length > PERSON_TOKEN_APPS_MAX) return c.json({ error: `apps: at most ${PERSON_TOKEN_APPS_MAX} apps` }, 400);
      for (const name of names) {
        if (typeof name !== "string") return c.json({ error: "apps: each is an app's name, a string" }, 400);
        try {
          validateAppName(name);
        } catch (err) {
          return c.json({ error: `apps: ${err instanceof Error ? err.message : String(err)}` }, 400);
        }
        if ((await apps.manifestOf(name).catch(() => null))?.manifest.admin === true) {
          return c.json({ error: `apps: ${name} is an admin's app, which no person token opens` }, 400);
        }
      }
      forApps = [...new Set(names as string[])];
    }
    const minted = personToken(actor, days * 86_400_000, forApps ? { apps: forApps } : {});
    if (!minted) return c.json({ error: "nothing to sign a person token with: set STRUT_API_KEY or STRUT_SECRET_KEY" }, 400);
    return c.json({ token: minted.token, actor, exp: minted.exp, ...(forApps ? { apps: forApps } : {}) });
  });

  app.put("/peers/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    let peer: Peer;
    try {
      peer = checkPeer({ ...body, id });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    await peerRecords.set(peer);
    return c.json({ ok: true, ...peerInfo(peer) });
  });

  // The record and every person's token on it (plans/peer-person-links.md).
  app.delete("/peers/:id", async (c) => {
    const id = c.req.param("id");
    const problem = peerIdProblem(id);
    if (problem) return c.json({ error: `peer id ${problem}` }, 400);
    if (!(await peerRecords.delete(id))) return c.json({ error: `peer "${id}" not found` }, 404);
    return c.json({ ok: true, id });
  });

  // A PERSON's own token for a peer (plans/peer-person-links.md): a run
  // whose principal is `:actor` reaches the peer with it, as that person
  // there, in place of the box's. Full scope only, as the record is; never
  // read back.
  const personRoute = (c: Context): { id: string; actor: string } | Response => {
    const { id, actor } = c.req.param() as { id: string; actor: string };
    const idProblem = peerIdProblem(id);
    if (idProblem) return c.json({ error: `peer id ${idProblem}` }, 400);
    const actorProblem = personProblem(actor);
    if (actorProblem) return c.json({ error: `actor ${actorProblem}` }, 400);
    return { id, actor };
  };
  app.put("/peers/:id/people/:actor", async (c) => {
    const at = personRoute(c);
    if (at instanceof Response) return at;
    const body = await c.req.json<{ token?: unknown }>().catch(() => ({}) as { token?: unknown });
    if (typeof body.token !== "string" || !body.token) return c.json({ error: "token (non-empty string) is required" }, 400);
    if (!(await peerRecords.setPerson(at.id, at.actor, body.token))) {
      return c.json({ error: `peer "${at.id}" not found: put the record first (PUT /peers/${at.id} { baseUrl })` }, 404);
    }
    return c.json({ ok: true, ...at });
  });
  app.delete("/peers/:id/people/:actor", async (c) => {
    const at = personRoute(c);
    if (at instanceof Response) return at;
    if (!(await peerRecords.deletePerson(at.id, at.actor))) return c.json({ error: `${at.actor} holds no token of their own for peer "${at.id}"` }, 404);
    return c.json({ ok: true, ...at });
  });

  // The brand every app here is shown in (src/brand.ts): a person sets it,
  // strut's app host hands it to each page as MCP Apps style variables.
  // Every credential reads it; the gate keeps the write to full scope.
  app.get("/brand", async (c) => {
    const brand = await readBrand(dataDir);
    const appName = c.req.query("app") || undefined;
    return c.json({ brand, styles: brandStylesFor(brand, appName) });
  });
  app.put("/brand", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const problem = brandProblem(body);
    if (problem) return c.json({ error: problem }, 400);
    const brand = normalizeBrand(body as Record<string, unknown>);
    await writeBrand(dataDir, brand);
    return c.json({ brand, styles: brandStyles(brand) });
  });

  // This strut's own workspace (never a peer): what it holds, for agents.
  app.get("/self", async (c) => c.json({ self: (await peerRecords.getSelf()) ?? null }));

  app.put("/self", async (c) => {
    const body = await c.req.json<unknown>().catch(() => undefined);
    let self: SelfInfo;
    try {
      self = checkSelf(body);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    await peerRecords.setSelf(self);
    return c.json({ ok: true, ...self });
  });

  app.delete("/self", async (c) => {
    if (!(await peerRecords.deleteSelf())) return c.json({ error: "no self record on file" }, 404);
    return c.json({ ok: true });
  });

  // ── Rooms (src/rooms.ts; plans/chained-orchestrators.md §3) ─────────────
  //
  // A client that cannot be called (a laptop behind NAT) holds a socket open
  // here and hears its runs' callbacks on it: `GET /rooms` upgrades into the
  // request's actor's room, and a launch's `callback` / `jobCallback`
  // `{ room: true }` delivers there. The upgrade runs through this app — the
  // one gate, `resolveScope`, `resolveActor` — the same in a standalone
  // strut (`listen()` hooks `upgrade`) and behind a host that owns the Node
  // server (it routes the upgrade here; its hooks read their stash off
  // `env.incoming` as on HTTP).

  /** Whose room a request may use: its actor, when the gate resolved one it
   *  can vouch for — a `full` request (the key, a session, a host's own
   *  credential) or a person's credential through a peer (`peer:person`). A
   *  plain peer's actor is a header any strut sets, so it has no room. */
  const roomActorFor = async (c: Context): Promise<{ actor: string } | { error: string }> => {
    if ((await scopeOf(c)) === "peer") {
      return { error: "a room is a person's — a strut server's credential names its actor by header; use a person's credential" };
    }
    const actor = await resolveActor(c);
    return actor ? { actor } : { error: "this request names no actor, and a room is a person's" };
  };

  const rooms = roomsFor(dataDir);
  const roomsWss = new WebSocketServer({ noServer: true });
  /** In the env of an upgrade `upgrade` runs through the app: where the route
   *  puts the actor it admitted. Env comes from the server, never from the
   *  request, so a plain `GET /rooms` has none. */
  const ROOM_SLOT = Symbol("strut.room");
  type RoomSlot = { actor?: string };

  app.get("/rooms", async (c) => {
    const slot = (c.env as Record<symbol, RoomSlot | undefined> | undefined)?.[ROOM_SLOT];
    if (!slot) return c.json({ error: "upgrade required: GET /rooms is a WebSocket" }, 426);
    const room = await roomActorFor(c);
    if ("error" in room) return c.json({ error: `forbidden: ${room.error}` }, 403);
    slot.actor = room.actor;
    return c.body(null, 204);
  });

  // ── Inbox (src/inbox.ts) ────────────────────────────────────────────────
  //
  // Durable per-actor message store with a persistent sequence cursor across
  // restarts (`GET /inbox`, `GET /inbox/changes`), scoped to the request's
  // actor just like `GET /rooms` (`full` or `peer:person`, never a plain `peer`
  // key whose actor is an unverified header).

  const inboxActorFor = async (c: Context): Promise<{ actor: string } | { error: string }> => {
    if ((await scopeOf(c)) === "peer") {
      return { error: "an inbox is a person's — a strut server's credential names its actor by header; use a person's credential" };
    }
    const actor = await resolveActor(c);
    return actor ? { actor } : { error: "this request names no actor, and an inbox is a person's" };
  };

  app.get("/inbox/changes", async (c) => {
    const who = await inboxActorFor(c);
    if ("error" in who) return c.json({ error: `forbidden: ${who.error}` }, 403);
    const wait = Number(c.req.query("wait"));
    const limit = Number(c.req.query("limit"));
    const kind = c.req.query("kind")?.trim() || undefined;
    return c.json(
      await inbox.changes(who.actor, {
        cursor: c.req.query("cursor") ?? c.req.query("since"),
        ...(wait > 0 ? { wait } : {}),
        ...(limit > 0 ? { limit: Math.min(Math.floor(limit), INBOX_READ_MAX) } : {}),
        ...(kind ? { kind } : {}),
        signal: c.req.raw.signal,
      }),
    );
  });

  app.get("/inbox", async (c) => {
    const who = await inboxActorFor(c);
    if ("error" in who) return c.json({ error: `forbidden: ${who.error}` }, 403);
    const limit = Number(c.req.query("limit"));
    const before = Number(c.req.query("before"));
    const kind = c.req.query("kind")?.trim() || undefined;
    return c.json(
      await inbox.list(who.actor, {
        limit: limit > 0 ? Math.min(Math.floor(limit), INBOX_READ_MAX) : INBOX_DEFAULT_LIMIT,
        ...(Number.isInteger(before) && before > 0 ? { beforeSeq: before } : {}),
        ...(kind ? { kind } : {}),
      }),
    );
  });

  // ── Channels (src/channels.ts; plans/app-channels.md) ───────────────────
  //
  // A HOST holds one socket per open app page and relays it to the page
  // over the MCP Apps bridge; the page itself connects nowhere. `GET
  // /channels` upgrades into the app's channels, through this app like a
  // room: a browser host with a ticket (`POST /apps/:name/channel-ticket`),
  // a server (the peer relay) with its own credential and `?app=<name>@<vN>`.
  // A host coming back after a drop names its last client id as
  // `?client=`, so its channels never saw it leave.

  const channels = createChannels();
  // What the channel/* steps reach: code an app runs sends and reads here.
  if (!(services as Record<string, unknown>)["channels"]) (services as Record<string, unknown>)["channels"] = channels;
  // A send batch is at most a burst of messages at their cap (~0.5 MB).
  const channelsWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const CHANNEL_SLOT = Symbol("strut.channel");
  type ChannelSlot = { app?: ChannelApp; actor?: string; peer?: ReachedPeer };

  /** The app and viewer an upgrade of the channel socket is admitted for. */
  const channelViewerFor = async (c: Context): Promise<{ app: ChannelApp; actor?: string; peer?: ReachedPeer } | { status: 401 | 403 | 404 | 400; error: string }> => {
    if (c.req.query("ticket") !== undefined) {
      const ticket = channelTicketOf(c);
      if (!ticket) return { status: 401, error: "unauthorized: a channel ticket strut cannot vouch for, or one that has expired — mint another (POST /apps/:name/channel-ticket)" };
      if (ticket.peer) {
        // The ticket's actor's own token for the peer, else the box's.
        const peer = await peerRecords.reach(ticket.peer, ticket.actor);
        if (!peer) return { status: 404, error: `no peer "${ticket.peer}" on file` };
        return { app: { name: ticket.app, version: ticket.version }, peer, ...(ticket.actor ? { actor: ticket.actor } : {}) };
      }
      const app = await channelAppOf(ticket.app, ticket.version);
      if (!app) return { status: 404, error: `App "${ticket.app}" has no version ${ticket.version}` };
      return { app, ...(ticket.actor ? { actor: ticket.actor } : {}) };
    }
    if ((await scopeOf(c)) === "peer") {
      return { status: 403, error: "forbidden: a strut server's credential names its actor by header; a channel's members are people — use a person's credential, or a ticket" };
    }
    const named = (c.req.query("app") ?? "").match(/^(.+)@(v\d+|preview-[0-9a-f]{12})$/);
    if (!named) return { status: 400, error: "app=<name>@<version> is required with a credential (a browser host uses ?ticket=)" };
    const app = await channelAppOf(named[1]!, named[2]!);
    if (!app) return { status: 404, error: `App "${named[1]}" has no version ${named[2]}` };
    if (await adminAppRefusal(c, app.name, app.version)) return { status: 403, error: `App "${app.name}" is an admin's: the deployment key or an admin's session` };
    const actor = await resolveActor(c);
    return { app, ...(actor ? { actor } : {}) };
  };

  app.get("/channels", async (c) => {
    const slot = (c.env as Record<symbol, ChannelSlot | undefined> | undefined)?.[CHANNEL_SLOT];
    if (!slot) return c.json({ error: "upgrade required: GET /channels is a WebSocket" }, 426);
    const viewer = await channelViewerFor(c);
    if ("error" in viewer) return c.json({ error: viewer.error }, viewer.status);
    slot.app = viewer.app;
    if (viewer.actor) slot.actor = viewer.actor;
    if (viewer.peer) slot.peer = viewer.peer;
    return c.body(null, 204);
  });

  /** A channel socket answered in this process — app/look's page
   *  (src/browser/service.ts), whose socket no server sees: admitted by the
   *  same route as an upgrade, as the run's person with their role, then
   *  handed to the channels. A peer's app is not relayed there. */
  const channelSocketInProcess = async (url: string, actor: string | undefined, transport: ChannelTransport, admin?: boolean) => {
    const search = new URL(url).search;
    const slot: ChannelSlot = {};
    const res = await app.fetch(lookRequest(new Request(`http://localhost/channels${search}`), actor, admin), { [CHANNEL_SLOT]: slot });
    if (res.status !== 204 || !slot.app) return { error: `the channel socket was refused: ${res.status} ${await res.text()}` };
    if (slot.peer) return { error: "a peer's app's channels are not relayed in app/look" };
    const rejoin = new URL(url).searchParams.get("client");
    return channels.connect(slot.app, { ...(slot.actor ? { actor: slot.actor } : {}), transport, ...(rejoin ? { rejoin } : {}) });
  };

  /** A socket the upgrade admitted, handed to the channels. */
  const attachChannelSocket = (ws: WsSocket, slot: Required<Pick<ChannelSlot, "app">> & ChannelSlot, rejoin: string | null) => {
    const conn = channels.connect(slot.app, {
      ...(slot.actor ? { actor: slot.actor } : {}),
      transport: { send: (text) => ws.send(text), ping: () => ws.ping(), terminate: () => ws.terminate() },
      ...(rejoin ? { rejoin } : {}),
    });
    ws.on("message", (data) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(data));
      } catch {
        frame = undefined;
      }
      conn.receive(frame);
    });
    ws.on("pong", () => conn.pong());
    // 1000 / 1001: the host closed it (the frame went away). Anything else may come back.
    ws.on("close", (code) => conn.close(code === 1000 || code === 1001));
    ws.on("error", () => conn.close(false));
  };

  // ── The device socket (plans/app-channels.md §6) ────────────────────────
  //
  // `GET /channels/device?token=…`: a device that is not a page (a robot, a
  // sensor, a kiosk) in the one channel its token names (channel/device-token).
  // The token is the whole credential: the gate lets it through, and this
  // route checks the app still has the version that minted it and that its
  // device was not revoked since (channel/revoke { device }).

  const deviceWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const DEVICE_SLOT = Symbol("strut.device");
  type DeviceSlot = { app?: ChannelApp; device?: string; channel?: string; until?: number };

  app.get(DEVICE_SOCKET_PATH, async (c) => {
    const slot = (c.env as Record<symbol, DeviceSlot | undefined> | undefined)?.[DEVICE_SLOT];
    if (!slot) return c.json({ error: `upgrade required: GET ${DEVICE_SOCKET_PATH} is a WebSocket` }, 426);
    const token = deviceTokenOf(c);
    if (!token) return c.json({ error: "unauthorized: a device token strut cannot vouch for, or one that has expired — mint another (channel/device-token)" }, 401);
    const found = await channelAppOf(token.app, token.version);
    if (!found) return c.json({ error: `App "${token.app}" has no version ${token.version}` }, 404);
    if (channels.deviceRevoked(found, token.device, token.iat)) {
      return c.json({ error: `forbidden: device "${token.device}" was revoked after this token was minted — the app's code mints it a new one if it lets it back in` }, 403);
    }
    Object.assign(slot, { app: found, device: token.device, channel: token.channel, until: token.exp });
    return c.body(null, 204);
  });

  /** A device socket the upgrade admitted, handed to the channels. */
  const attachDeviceSocket = (ws: WsSocket, slot: Required<DeviceSlot>) => {
    let conn: ChannelConnection;
    try {
      conn = channels.connectDevice(slot.app, {
        device: slot.device,
        channel: slot.channel,
        until: slot.until,
        transport: { send: (text) => ws.send(text), ping: () => ws.ping(), terminate: () => ws.terminate() },
      });
    } catch (err) {
      ws.close(1008, (err as Error).message.slice(0, 120));
      return;
    }
    ws.on("message", (data) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(data));
      } catch {
        frame = undefined;
      }
      conn.receive(frame);
    });
    ws.on("pong", () => conn.pong());
    ws.on("close", () => conn.close(true));
    ws.on("error", () => conn.close(true));
  };

  // ── A look that streams (src/browser/look-stream.ts) ────────────────────
  //
  // `GET /apps/look/stream?app=<name>&input=<deep link>` upgrades, through
  // this app like a room, into the app's page held open in the browser as
  // the person (BrowserService `streamApp`), its frames sent as JPEG while
  // the socket is open (stadeum plans/call-canvas.md §6.2).

  const lookWss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const LOOK_SLOT = Symbol("strut.look");
  type LookSlot = { look?: LookTarget; browser?: BrowserService };

  app.get(LOOK_STREAM_PATH, async (c) => {
    const slot = (c.env as Record<symbol, LookSlot | undefined> | undefined)?.[LOOK_SLOT];
    if (!slot) return c.json({ error: `upgrade required: GET ${LOOK_STREAM_PATH} is a WebSocket` }, 426);
    if ((await scopeOf(c)) === "peer") {
      return c.json({ error: "forbidden: a strut server's credential names its actor by header; a look runs as a person — use a person's credential, or the deployment key with x-strut-actor" }, 403);
    }
    const name = c.req.query("app");
    if (!name) return c.json({ error: "app=<name> is required" }, 400);
    const version = c.req.query("version") || undefined;
    const found = await apps.get(name, version).catch(() => null);
    if (!found) return c.json({ error: version ? `App "${name}" has no version ${version}` : `App "${name}" not found` }, 404);
    const browser = playwrightOf((services as Record<string, unknown>)["browser"]);
    if (!browser || !serveUi || browser.cdp) {
      return c.json({ error: "no browser here streams a look: it takes strut's own browser on a Playwright server or a local Chrome, and the UI served" }, 503);
    }
    // The page has this person's role, as a look's (src/steps/lib/app/look.ts).
    const admin = await adminLooks(c);
    if (found.manifest.admin && !admin) return c.json({ error: `App "${found.name}" is an admin's: the deployment key or an admin's session` }, 403);
    const actor = await resolveActor(c);
    const input = c.req.query("input");
    slot.look = {
      name: found.name,
      version: found.version,
      ...(actor ? { actor } : {}),
      ...(admin ? { admin } : {}),
      ...(input ? { link: Object.fromEntries(new URLSearchParams(input)) } : {}),
    };
    slot.browser = browser;
    return c.body(null, 204);
  });

  /** A refusal written on a socket the upgrade did not take. */
  const refuseUpgrade = (socket: Duplex, status: number, body: string) => {
    if (socket.destroyed) return;
    socket.write(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    socket.destroy();
  };

  /** An upgrade run through this app — the one gate, the hooks, the Node
   *  request as `env.incoming` — to the route at `path`, which answers 204
   *  having filled its slot in `env`. False once it has refused. */
  const admitUpgrade = async (req: IncomingMessage, socket: Duplex, path: string, search: string, env: Record<symbol, unknown>): Promise<boolean> => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, v);
    }
    const res = await app.fetch(new Request(`http://localhost${path}${search}`, { headers }), { incoming: req, ...env });
    if (res.status !== 204) {
      refuseUpgrade(socket, res.status, await res.text());
      return false;
    }
    return !socket.destroyed;
  };

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, opts: { basePath?: string } = {}): boolean {
    const url = new URL(req.url ?? "/", "http://localhost");
    const base = opts.basePath ?? "";
    const which =
      url.pathname === `${base}/rooms`
        ? "rooms"
        : url.pathname === `${base}/channels`
          ? "channels"
          : url.pathname === `${base}${DEVICE_SOCKET_PATH}`
            ? "device"
            : url.pathname === `${base}${LOOK_STREAM_PATH}`
              ? "look"
              : undefined;
    if (!which) return false;
    // A page of another origin — a neighbour box on the same site, whose
    // handshake the browser gives the person's cookie — opens a room or a
    // channel only with a credential of its own (a channel ticket, a key),
    // never this origin's session (auth.ts `foreignUpgrade`).
    if (foreignUpgrade(req.headers)) delete req.headers.cookie;
    const failed = () => refuseUpgrade(socket, 500, JSON.stringify({ error: "the upgrade failed" }));
    void (async () => {
      if (which === "rooms") {
        const slot: RoomSlot = {};
        if (!(await admitUpgrade(req, socket, "/rooms", url.search, { [ROOM_SLOT]: slot }))) return;
        const actor = slot.actor;
        if (!actor) return failed();
        roomsWss.handleUpgrade(req, socket, head, (ws) => rooms.join(actor, ws));
        return;
      }
      if (which === "look") {
        const slot: LookSlot = {};
        if (!(await admitUpgrade(req, socket, LOOK_STREAM_PATH, url.search, { [LOOK_SLOT]: slot }))) return;
        const { look, browser } = slot;
        if (!look || !browser) return failed();
        lookWss.handleUpgrade(req, socket, head, (ws) => driveLookStream(ws, browser, look));
        return;
      }
      if (which === "device") {
        const slot: DeviceSlot = {};
        if (!(await admitUpgrade(req, socket, DEVICE_SOCKET_PATH, url.search, { [DEVICE_SLOT]: slot }))) return;
        const { app: found, device, channel, until } = slot;
        if (!found || !device || !channel || until === undefined) return failed();
        deviceWss.handleUpgrade(req, socket, head, (ws) => attachDeviceSocket(ws, { app: found, device, channel, until }));
        return;
      }
      const slot: ChannelSlot = {};
      if (!(await admitUpgrade(req, socket, "/channels", url.search, { [CHANNEL_SLOT]: slot }))) return;
      const admitted = slot.app;
      if (!admitted) return failed();
      const client = url.searchParams.get("client") ?? undefined;
      const peer = slot.peer;
      channelsWss.handleUpgrade(req, socket, head, (ws) =>
        peer ? pipeChannelToPeer(ws, peer, admitted, client ? { client } : {}) : attachChannelSocket(ws, { ...slot, app: admitted }, client ?? null),
      );
    })().catch((err: unknown) => {
      console.error(`[${which}] upgrade failed:`, err);
      failed();
    });
    return true;
  }

  // ── Actor secrets (plans/code-change.md §3.2) ────────────────────────────
  //
  // A host pushes a PERSON's credential here (hive: the user's GitHub token,
  // before it dispatches a run as that actor), and a run launched as that
  // principal reads it through the ordinary `ctx.services.secrets.get(NAME)`.
  // Separate file, separate routes, never in `/secrets` or `list_secrets`.

  app.get("/actors/:actor/secrets", async (c) => {
    if (secretsInjected) {
      return c.json({ error: "secrets are managed by an injected capability" }, 501);
    }
    const actor = c.req.param("actor");
    if (!actor) return c.json({ error: "actor is required" }, 400);
    return c.json({ actor, secrets: await actorSecrets.list(actor) });
  });

  app.put("/actors/:actor/secrets/:name", async (c) => {
    if (secretsInjected) {
      return c.json({ error: "secrets are managed by an injected capability" }, 501);
    }
    const { actor, name } = c.req.param();
    if (!actor) return c.json({ error: "actor is required" }, 400);
    if (!name || !isValidSecretName(name)) {
      return c.json(
        { error: `invalid secret name "${name}" — use letters, digits, underscore (not starting with a digit)` },
        400,
      );
    }
    const body = await c.req
      .json<{ value?: unknown; expires_in?: unknown; refresh_token?: unknown; provider?: unknown }>()
      .catch(() => ({}) as Record<string, undefined>);
    if (typeof body.value !== "string" || body.value.length === 0) {
      return c.json({ error: "value (non-empty string) is required" }, 400);
    }
    // A secret that refreshes itself: all three, or none.
    const missing = (["expires_in", "refresh_token", "provider"] as const).filter((k) => body[k] == null);
    let refresh: SecretRefresh | undefined;
    if (missing.length < 3) {
      if (missing.length) {
        return c.json({ error: `expires_in, refresh_token and provider come together — ${missing.join(" and ")} missing` }, 400);
      }
      if (typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
        return c.json({ error: "expires_in must be a positive number of seconds" }, 400);
      }
      if (typeof body.refresh_token !== "string" || !body.refresh_token) {
        return c.json({ error: "refresh_token must be a non-empty string" }, 400);
      }
      if (!isValidProvider(body.provider)) {
        return c.json({ error: "provider must be lowercase letters, digits, - or _ (the connect seam's name for it)" }, 400);
      }
      refresh = { expiresIn: body.expires_in, refreshToken: body.refresh_token, provider: body.provider };
    }
    await actorSecrets.set(actor, name, body.value, refresh);
    return c.json({ ok: true, actor, name });
  });

  app.delete("/actors/:actor/secrets/:name", async (c) => {
    if (secretsInjected) {
      return c.json({ error: "secrets are managed by an injected capability" }, 501);
    }
    const { actor, name } = c.req.param();
    if (!actor || !name) return c.json({ error: "actor and secret name are required" }, 400);
    const existed = await actorSecrets.delete(actor, name);
    if (!existed) return c.json({ error: `secret "${name}" not found for actor` }, 404);
    return c.json({ ok: true, actor, name });
  });

  // ── Steps ────────────────────────────────────────────────────────────────

  // A step's own `secrets` / `effect`, served only when well formed: a
  // custom step's mistyped `effect: "Write"` must read as undeclared, never
  // as something a host could take for `read`.
  const declaredStepMeta = (def: AnyStepDef | undefined) => ({
    ...(Array.isArray(def?.secrets) && def.secrets.every((n) => typeof n === "string") ? { secrets: def.secrets } : {}),
    ...(def?.effect === "read" || def?.effect === "write" ? { effect: def.effect } : {}),
    // A grader by its own def (src/sealed.ts): what another strut's read
    // tools go by before they read this step's runs (src/peer-reads.ts).
    ...(def?.sealed === true ? { sealed: true } : {}),
  });
  app.get("/steps", async (c) => {
    const allSteps = Object.keys(registry).map((type) => ({
      type,
      source: stepSources[type] ?? "core",
      description: registry[type]?.description,
      ...declaredStepMeta(registry[type]),
    }));
    const workspaceSteps = await workspace.listSteps();
    return c.json({ core: allSteps, workspace: workspaceSteps });
  });

  // `type@vN` resolves to that version's schema — the step editor asks with
  // the reference as written, so a pinned step's form is the pinned shape.
  app.get("/steps/:type{.+}/schema", async (c) => {
    const type = c.req.param("type");
    let def: AnyStepDef | undefined;
    try {
      def = (await resolveStep(registry, type))?.def;
    } catch (e) {
      return c.json({ error: (e as Error).message }, 404);
    }
    if (!def) return c.json({ error: `Step type "${type}" not found` }, 404);
    return c.json({ type, fields: zodToFields(def.input) });
  });

  // Where a step type is used and how its executions went (step-stats.ts).
  app.get("/steps/:type{.+}/stats", async (c) => {
    const type = c.req.param("type");
    if (!registry[type]) return c.json({ error: `Step type "${type}" not found` }, 404);
    return c.json(await stepStats(workspace, localStore, type));
  });

  // Source code for a step. In-code steps (injected via createRegistry) carry
  // their source on the def; everything else comes through the workspace
  // boundary (core / lib / custom). `source` is null when none is available.
  app.get("/steps/:type{.+}/source", async (c) => {
    const type = c.req.param("type");
    const ref = parseStepRef(type);
    if (ref.version) {
      try {
        return c.json({ type, source: await workspace.getStepVersionSource(ref.type, ref.version), origin: "custom" });
      } catch (e) {
        return c.json({ error: (e as Error).message }, 404);
      }
    }
    const def = registry[type];
    if (!def) return c.json({ error: `Step type "${type}" not found` }, 404);
    if (def.source) {
      return c.json({ type, source: def.source, origin: "registry" });
    }
    const found = await workspace.getStepSource(type);
    return c.json({
      type,
      source: found?.code ?? null,
      origin: found?.origin ?? null,
    });
  });

  // List a step's versions + its active version id (parallels workflows).
  app.get("/steps/:type{.+}/versions", async (c) => {
    const type = c.req.param("type");
    try {
      return c.json({ type, ...(await workspace.listStepVersions(type)) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // Source for a specific archived step version.
  app.get("/steps/:type{.+}/version/:version", async (c) => {
    const { type, version } = c.req.param();
    try {
      const src = await workspace.getStepVersionSource(type, version);
      // `source` is the code here, so of what published it: who, and from which run and job.
      const info = (await workspace.getStepMetadata(type))?.versions[version];
      return c.json({ type, version, source: src, ...publishedBy(info ?? {}) });
    } catch {
      return c.json(
        { error: `Version "${version}" of step "${type}" not found` },
        404,
      );
    }
  });

  // Switch a step's active version.
  app.put("/steps/:type{.+}/active", async (c) => {
    if (registryWasInjected) {
      return c.json(
        { error: "Step versioning is disabled when the registry is provided at construction time" },
        409,
      );
    }
    const type = c.req.param("type");
    const body = await c.req.json<{ version: string }>();
    if (!type) return c.json({ error: "step type is required" }, 400);
    if (!body.version) return c.json({ error: "version is required" }, 400);
    try {
      await workspace.setActiveStepVersion(type, body.version);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
    await rebuildRegistry();
    return c.json({ ok: true, type, active: body.version });
  });

  app.post("/steps", async (c) => {
    if (registryWasInjected) {
      return c.json(
        { error: "Step publishing is disabled when the registry is provided at construction time" },
        409,
      );
    }
    const body = await c.req.json<{
      name: string;
      code: string;
      description?: string;
      publisher?: string;
    }>();
    if (!body.name || !body.code) return c.json({ error: "name and code are required" }, 400);
    // A host's own step is the host's call: a source that reaches past
    // ctx.services is published, with the findings in the answer and the
    // log (the builder's door refuses the same — authoring.ts).
    const warnings = lintStepSource(body.code).map((f) => `line ${f.line}: ${f.message}`);
    if (warnings.length) console.warn(`[steps] ${body.name} reaches past ctx.services:\n${warnings.join("\n")}`);
    let result: { version: string; changed: boolean };
    try {
      result = await workspace.publishStep(body.name, body.code, body.description, body.publisher);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    if (result.changed) await rebuildRegistry();
    return c.json({ ok: true, type: body.name, version: result.version, changed: result.changed, ...(warnings.length ? { warnings } : {}) }, 201);
  });

  // Run a SINGLE step in isolation (synchronous) — the adapter author's inner
  // loop. Body: { config?, input?, params?, cassette?: "record"|"replay",
  // cassetteName?, keep? }. With `cassette`, external `ctx.services` calls are recorded
  // to / replayed from `steps/_cassettes/<name>.json` (secrets scrubbed), so the
  // step can be iterated offline. Returns { runId, status, output?, error?,
  // events, recorded?, kept? }. Unlike workflow runs, this awaits and returns
  // the result. The run is persisted under the store key `step:<type>` (never
  // a workflow) when the step has claims or `keep` is set — `kept` names it.
  app.post("/steps/:type{.+}/run", async (c) => {
    const type = c.req.param("type");
    if (!registry[type]) return c.json({ error: `Step type "${type}" not found` }, 404);
    // A step that only reads keeps answering while draining; anything else
    // is new work.
    const draining = registry[type]!.effect === "read" ? undefined : drainingResponse(c);
    if (draining) return draining;
    const body = await c.req
      .json<{
        config?: Record<string, unknown>;
        input?: unknown;
        params?: Record<string, unknown>;
        cassette?: CassetteMode;
        cassetteName?: string;
        keep?: boolean;
      }>()
      .catch(() => ({}) as Record<string, never>);

    const mode = body.cassette;
    if (mode && mode !== "record" && mode !== "replay") {
      return c.json({ error: `cassette must be "record" or "replay"` }, 400);
    }

    const result = await runStep(
      type,
      registry,
      services,
      {
        config: body.config,
        input: body.input,
        params: body.params,
        workspace,
        keep: body.keep === true,
        ...(await actorStamp(c)),
        ...(mode
          ? { cassette: { mode, path: cassettePath(dataDir, body.cassetteName ?? type) } }
          : {}),
      },
      { store, workspace, claims, onKept: stepKept },
    );
    return c.json(result);
  });

  app.delete("/steps", async (c) => {
    const publisher = c.req.query("publisher");
    if (!publisher) return c.json({ error: "publisher query parameter is required" }, 400);
    const deleted = await workspace.deleteStepsByPublisher(publisher);
    if (deleted.length > 0) await rebuildRegistry();
    return c.json({ ok: true, deleted });
  });

  app.delete("/steps/:name{.+}", async (c) => {
    const name = c.req.param("name");
    if (!name) return c.json({ error: "step name is required" }, 400);
    let removed: boolean;
    try {
      removed = await workspace.deleteStep(name);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    if (!removed) return c.json({ error: `Step "${name}" not found` }, 404);
    await rebuildRegistry();
    return c.json({ ok: true, type: name });
  });

  // ── Run workflows ────────────────────────────────────────────────────────

  interface RunBody {
    input?: unknown;
    params?: Record<string, unknown>;
    settings?: Record<string, unknown>;
    paramOverrides?: Record<string, Record<string, unknown>>;
    runId?: string;
    /** Where to POST the result when the run settles (src/callback.ts), or
     *  `{ room: true }`: the launching actor's room (src/rooms.ts). */
    callback?: { url: string } | { room: true } | null;
    /** The job to launch the run under (plans/jobs.md §1): a flat, global
     *  id the caller minted, the format of a session id. */
    job?: string;
    /** The job's name (plans/job-index.md §1), recorded on the job — not
     *  the run. A launch-level field like `job` and `callback`: what
     *  describes the job and the host, not the run's subject. 400 without
     *  `job`. */
    title?: string;
    /** Where to POST live updates (plans/live-artifacts.md §1,
     *  CALLBACKS.md §5). With `job`: kept on the job, not the run — every
     *  run under the job reaches it, the latest launch that carries one
     *  wins, `null` clears it. With or without one, the jobs THIS run
     *  starts (`job/start`, `job/continue`) inherit it: an orchestrator
     *  turn launched with none of its own hands its host's URL to every
     *  job it starts. Kept by the run store beside the log for that. */
    jobCallback?: { url: string } | { room: true } | null;
    /** The conversation (a session id) this run belongs to, for a job turn
     *  a HOST launched itself (plans/jamie-app.md §1.2): its end wakes that
     *  conversation as a job/start's does (src/wake.ts). Full scope only;
     *  recorded on `run.start`. */
    conversation?: string;
    /** `true`: the host asks strut to wake this run's conversation
     *  (`input.session`) when a job it starts ends (src/wake.ts,
     *  plans/jamie-app.md §7) — and draws that wake turn's `run.end`, so it
     *  no longer wakes on its own. Opt-in per launch: a host that does not
     *  ask never gets a wake turn it cannot show. Full scope only (a peer's
     *  is dropped: its turns are relays); recorded on `run.start`
     *  (`wakeAsked`), echoed as the 202's `wake: true`. */
    wake?: boolean;
    /** The caller's MCP servers (src/mcp-servers.ts): its door back into
     *  itself for this run's agents, the pull-direction twin of `callback`.
     *  Kept beside the log like the callback URL, never in it. */
    mcp?: McpServer[] | null;
    /** Files for the run's agents (src/ai/attachments.ts, the shape and
     *  caps of `POST /chat { attachments }`): saved under the run's
     *  artifacts when it starts, put on each `agent` step's prompt. The
     *  bytes never reach the log. */
    attachments?: unknown;
    /** The Concept BRANCH the run is on (src/branches.ts, ruling 10): a
     *  launch-level field like `job`, never in `input`. Its Concepts are the
     *  branch's, the rest of the graph live; every run it starts is on it.
     *  Full scope only; a peer's launch is refused it. Recorded on
     *  `run.start` and the summary. */
    branch?: string;
  }

  /**
   * Launch a run **detached** (§8): kick off `runWorkflow` without awaiting it
   * in the request and return the `runId` immediately. The run's liveness is
   * decoupled from the connection — it executes server-side and persists every
   * event to the store's append-only log, which `GET …/runs/:runId/stream`
   * tails for live or after-the-fact viewing. `runWorkflow` finalizes its own
   * errors into the log; the `.catch` is only a safety net for unexpected
   * throws (e.g. a store write failure) so they don't become unhandled
   * rejections.
   */
  /** The conversation a PERSON's turn continues (plans/jamie-app.md §2.2):
   *  a person token's launch, or a first-party page's, of a conversation
   *  workflow names `input.session`. Their own id (`<actor>`, `<actor>/…`)
   *  opens as it is anyway, and an id outside the index (`peer/…`,
   *  `app/…`) or no conversation stays in the caller's namespace, as
   *  before. Any other the index decides: a conversation they took a turn
   *  in, or a shared one, opens as it is; another person's is refused. */
  function hostedRefusal(id: string, host: string): string {
    return `conversation_hosted: "${id}" is a conversation the host "${host}" opened — it is continued there (a tribe: reply there); fork it to continue it here (conversation/fork)`;
  }
  async function continuesFor(flow: Flow, input: unknown, actor: string | undefined): Promise<{ continues?: string } | { refused: string }> {
    const id = (input as Record<string, unknown> | undefined)?.["session"];
    if (!actor || typeof id !== "string" || !id || !isConversationFlow(flow)) return {};
    // A host's conversation is continued by its host alone (plans/jamie-in-tribes.md
    // ruling 9): a turn from here would be answered here, and its jobs'
    // wakes there. Forking it is how a person continues it here.
    const host = hostOfSession(id);
    if (host) return { refused: hostedRefusal(id, host) };
    if (id === actor || id.startsWith(`${actor}/`) || outsideConversations(id) || isAppConversation(id) || idProblem(id)) return {};
    const may = await conversations.mayContinue(id, actor);
    if (may === true) return { continues: id };
    if (may === false) {
      return { refused: `conversation_not_yours: "${id}" is another person's conversation — take a turn in it once a participant shares it, or start your own (an id under "${actor}/")` };
    }
    return {};
  }

  function launchDetached(
    flow: Flow,
    body: RunBody,
    extra?: {
      journal?: Record<string, unknown>;
      resume?: boolean;
      version?: string;
      /** An automation's fire (plans/automations.md §3), a peer's launch
       *  (plans/federation.md §3), an app's (plans/apps.md §5), or anyone's
       *  (`POST /public/workflows/:name/run`, plans/paid-runs.md §6). */
      origin?: "schedule" | "peer" | "app" | "public" | "host";
      /** A host's turn (`origin: "host"`, plans/jamie-in-tribes.md §5.1):
       *  the host's name, on `run.start`; its sessions under `host/<host>/`. */
      host?: string;
      /** The run's own cost cap (a public run's, plans/paid-runs.md §7):
       *  recorded on `run.start`, handed to `llmAuth`. */
      maxCostUsd?: number;
      /** A priced public run's credit token id (§6): on `run.start`, its
       *  sessions' namespace, what its end charges. */
      credit?: string;
      /** A public run a visitor's app page launched (§10): the visit's
       *  hash, on `run.start` and the summary — its reads back. */
      visitor?: string;
      /** How a public run came in: the page's app, a load test's token. */
      via?: PublicVia;
      /** A peer's launch through a PERSON's credential (scope
       *  `peer:person`): the run may open its actor's own sessions. */
      peerPerson?: boolean;
      /** A WORKFLOW key's launch (src/workflow-keys.ts): the key's id, on
       *  `run.start`, what lets that key read the run back. */
      workflowKey?: string;
      automation?: { id: string };
      /** A package's `on:` started it (src/packages/on.ts): recorded on
       *  `run.start`, its graph writes held to the chain. */
      onWrite?: OnWriteMark;
      /** The app the run is launched for (`run/launch` under `ctx.app`):
       *  recorded with `origin: "app"`, handed to every step as `ctx.app`. */
      app?: AppRef;
      /** The request actor, and (on resume) the principal recorded at the
       *  original launch; otherwise the principal rule decides (§2). */
      actor?: string;
      principal?: string;
      /** Where to POST the result when the run settles (`POST …/run
       *  { callback }`). The host's credential: the log records its origin
       *  only, and the URL is kept by the run store beside the log
       *  (`setRunCallback`, served by no endpoint) so a durable resume
       *  posts `run.end` the way the launch would have. */
      callback?: { url: string };
      /** The caller's MCP servers (`POST …/run { mcp }`), validated: kept
       *  by the run store beside the log (`setRunMcp`) for a resume, handed
       *  to the run's steps as `ctx.mcp`; the log records names and
       *  origins only. */
      mcp?: McpServer[];
      /** Where the jobs this run starts post their live updates (`POST
       *  …/run { jobCallback }`): kept by the run store beside the log
       *  (`setRunJobCallback`), read by the job launcher
       *  (`rootJobCallbackOf`). Never in the log. */
      jobCallback?: { url: string };
      /** A job run started by a turn (`job/start`, the job launcher below):
       *  recorded on `run.start`, carried on its `run.end` (CALLBACKS.md §2). */
      startedBy?: StartedBy;
      /** The files the launch attached (`POST …/run { attachments }`),
       *  validated: saved under the run's artifacts before the first event
       *  and handed to its steps as `ctx.attachments` — or, on a resume,
       *  the ones `run.start` recorded, already saved. */
      attachments?: Attachment[];
      savedAttachments?: RunAttachment[];
      /** A wake turn (src/wake.ts): the job run(s) it woke on. */
      wake?: WakeMark;
      /** A PREPARED turn (`conversation/start`, plans/package-seams.md §7):
       *  the job it starts with no model — recorded on `run.start`, the
       *  workflow's `$prepared`. */
      prepared?: PreparedJob;
      /** A NEW conversation's facts (`conversation/start`): its title, the
       *  node it is about, the package that started it — on its record. */
      opens?: { title?: string; about?: string; from?: string };
      /** Told how the run ended (its result), once, when it settles — before
       *  the wake and the callback. `conversation/start` waits on its turn. */
      onEnd?: (res: RunResult) => void;
      /** The run is a TRIAL (`RunTrial`, src/trials.ts): the Knowledge door's
       *  to launch, never a request's — so here, not on the body. Recorded on
       *  `run.start`; no wake and no callback follow its end. */
      trial?: RunTrial;
      /** `actor` is a name nobody here knows (`RunEvent.unknownActor`), from
       *  the run this one resumes or answers: strut's own to say, so here.
       *  A job's says it of itself, from the turn that starts it. */
      unknownActor?: true;
      /** The job whose budget the run spends, when not its own
       *  (`RunOptions.budgetJob`): never a request's, so here. */
      budgetJob?: string;
      /** The conversation a person's turn continues (`continuesFor`,
       *  plans/jamie-app.md §2.2): opened as it is. */
      continues?: string;
      /** A durable resume onto another version: the top-level steps that
       *  re-run because they changed — recorded on `run.resumed`. */
      resumeChanged?: string[];
      /** A durable resume that WAKES a parked run (src/park.ts): recorded
       *  on `run.resumed` as `woken`. */
      woken?: boolean;
      /** Boot's resume after a clean stop: recorded on `run.resumed` as
       *  `planned` (§5.3). */
      planned?: boolean;
    },
  ): string {
    const runId = body.runId ?? generateRunId();
    const { controller, untrack } = trackRun(
      flow.name,
      runId,
      undefined,
      body.job ? { id: body.job, ...(body.title ? { title: body.title } : {}) } : undefined,
      body.branch,
      extra?.trial,
    );
    if (extra?.origin === "peer") peerLaunched.add(controller);
    if (body.job) artifactEditQueue?.noteJobRunStarted(body.job, runId, flow.name, extra?.startedBy?.runId);
    detachedEnds.set(`${flow.name}/${runId}`, false);
    const launcher = extra?.startedBy?.runId ? controllersByRunId.get(extra.startedBy.runId) : undefined;
    if (extra?.origin === "public" || (extra?.origin === "peer" && !extra.peerPerson) || (launcher && treeSpendsNot(launcher))) {
      noRemoteSpend.add(controller);
    }
    // Its actor is a name nobody here knows: a peer's or a stranger's own, or
    // handed on by the run it resumes, answers, or was started by.
    if (extra?.unknownActor || treeSpendsNot(controller) || launcher?.unknownActor) controller.unknownActor = true;
    // A run a package's `on:` started, and the job runs it starts, carry its
    // mark (src/packages/on.ts): their writes are its work.
    const onWrite = extra?.onWrite ?? (launcher ? onWriteMarkOf(launcher) : undefined);
    if (onWrite) onWriteMarks.set(controller, onWrite);
    launchedAs.set(controller, {
      ...(extra?.app ? { app: extra.app } : {}),
      ...(extra?.actor ? { actor: extra.actor } : {}),
      ...(extra?.origin === "public" && extra.visitor ? { visitor: extra.visitor } : {}),
    });
    const launchedAt = Date.now();
    const callback = extra?.callback;
    const mcp = extra?.mcp?.length ? extra.mcp : undefined;
    // The conversation it runs on: a wake waits while it is in flight.
    // A public run's never is one: its sessions open under
    // `public/<runId>/` (runner.ts `bindPublic`), and nothing here waits on
    // a name a stranger chose.
    const rawSession = (body.input as Record<string, unknown> | undefined)?.["session"];
    const session = typeof rawSession === "string" && rawSession && extra?.origin !== "public" ? rawSession : undefined;
    // A turn of a conversation (src/conversations.ts): recorded at launch,
    // so a turn that fails — and commits nothing to the session — still
    // shows. The session the run's agent opens (runner.ts bindPeer, bindApp):
    // a plain peer's is its own namespace, never a conversation, and a
    // package app's is that app's own chat with this viewer; a person's token
    // and a first-party app (plans/jamie-app.md §3) open the person's own as
    // they are, and the one it continues (§2.2).
    const opened = !session
      ? undefined
      : extra?.app
        ? appSessionId(session, extra.app.name, extra.actor, body.job, extra.app.firstParty, extra.continues)
        : extra?.origin === "peer"
          ? peerSessionId(session, extra.peerPerson ? extra.actor : undefined, extra.continues)
          : session;
    if (opened) liveSessions.set(opened, new Set([...(liveSessions.get(opened) ?? []), runId]));
    const conversation = opened && isConversationFlow(flow) && !outsideConversations(opened) && !idProblem(opened) ? opened : undefined;
    let principal = extra?.principal;
    // A public run counts against the caps while it is in flight — its
    // launch admitted it already; a resume of one is counted again here.
    const isPublic = extra?.origin === "public";
    let settledRes: RunResult | undefined;
    void (async () => {
      // A resume drops the summary of the attempt it resumes FIRST, so the
      // run reads as live (its controller), never as the outcome it is
      // resumed from — and a crash from here on leaves a run boot-time
      // auto-resume picks up. A crash before `run.resumed` leaves the old
      // terminal event last, which boot finalizes again.
      if (extra?.resume) await store.clearRunSummary(flow.name, runId);
      // Recorded before the first event, so a run cut off at any point is
      // resumed WITH its callback and its caller's MCP servers. A resume
      // read them from there already.
      if (callback && !extra?.resume) await store.setRunCallback(flow.name, runId, callback.url);
      if (mcp && !extra?.resume) await store.setRunMcp(flow.name, runId, mcp);
      if (extra?.jobCallback && !extra.resume) await store.setRunJobCallback(flow.name, runId, extra.jobCallback.url);
      if (isPublic) await publicRuns.track(flow.name, runId, extra?.maxCostUsd, extra?.credit);
      const attachments =
        extra?.savedAttachments ??
        (extra?.attachments?.length ? await saveRunAttachments(requireRunFiles(), runId, extra.attachments) : undefined);
      const workflowHash =
        (await workspace.getWorkflowHash(flow.name, extra?.version)) ?? undefined;
      const stepHashes = await stepHashesFor(workspace, flow);
      // An admin's first-party app's run sends as Support (§4); no other does.
      const bag = (await sendsAsSupport(extra?.app)) ? { ...services, sphinx } : services;
      // A public run's actor is a stranger who signed in (a key they hold):
      // who it was for, never who pays. Its principal stays the host's or
      // the workflow's owner, as for an anonymous one.
      principal ??= await principalFor(flow.name, isPublic ? undefined : extra?.actor);
      // Once who pays is known: an automation's turn is its owner's. On
      // record before the run starts.
      let effort: string | undefined;
      let agent: string | undefined;
      if (conversation) {
        const rawInput = body.input as Record<string, unknown> | undefined;
        const inputAgent = typeof rawInput?.["agent"] === "string" ? rawInput["agent"].trim() : "";
        const existingAgent = inputAgent || (await conversations.record(conversation).catch(() => null))?.agent;
        const launchModel =
          extra?.wake || existingAgent
            ? undefined
            : await resolveConversationLaunchModel(flow, rawInput ?? {}, body.params, body.paramOverrides?.[flow.name], secretsCap).catch(() => undefined);
        ({ reasoning: effort, agent } = await conversations
          .launched(conversation, {
            runId,
            workflow: flow.name,
            ...(extra?.actor ? { actor: extra.actor } : {}),
            ...(principal ? { principal } : {}),
            ...(extra?.wake ? { wake: true } : {}),
            prompt: rawInput?.["prompt"],
            ...(extra?.opens ? { opens: extra.opens } : {}),
            reasoning: body.params?.["reasoning"],
            ...(launchModel ? { model: launchModel } : {}),
            agent: rawInput?.["agent"],
          })
          .catch((err): { reasoning?: string; agent?: string } => {
            console.error(`[conversations] ${conversation}: recording run ${runId} failed:`, err);
            return {};
          }));
      } else {
        // A job run of a conversation: one its turn started
        // (`startedBy.session`), or a job turn that wakes it (`conversation`).
        const of = body.conversation ?? extra?.startedBy?.session;
        if (of && !outsideConversations(of) && !idProblem(of)) effort = (await conversations.record(of).catch(() => null))?.reasoning;
      }
      // The conversation's EFFORT (`ConversationRecord.reasoning`), chosen by
      // its first turn (and again by a person's turn when no guaranteed timed
      // prompt cache is warm for this turn's model): every run of it with a
      // `reasoning` knob runs at it, whatever its launch sends — the lock is
      // the server's, not the page's.
      let params = effort && flow.params && "reasoning" in flow.params ? { ...body.params, reasoning: effort } : body.params;
      // Its CODING AGENT (`ConversationRecord.agent`), chosen by its first
      // turn: every later turn and wake runs on it, since another agent
      // cannot continue the agent's own thread.
      const takesAgent = (flow.input as { shape?: Record<string, unknown> }).shape?.["agent"] !== undefined;
      const input = agent && takesAgent ? { ...(body.input as Record<string, unknown> | undefined), agent } : (body.input ?? {});
      // Opt-in internal Workflow Builder model routing (`STRUT_WORKFLOW_BUILDER_MODEL`):
      // only local Workflow Builder jobs (`builder`, or `job` with kind `Workflow Builder`
      // on strut's own agent) route to it; the orchestrator and all other jobs keep
      // the caller's selected model.
      if (params?.["useWorkflowBuilderModel"] === true && isWorkflowBuilderJob(flow.name, input)) {
        const wbModel = await workflowBuilderModel(secretsCap);
        if (wbModel) params = { ...params, model: wbModel };
      }
      // Tinker models always run at high effort (Qwen4 rejects "medium", so
      // Workflow Builder jobs routed to Tinker and direct Tinker runs never
      // inherit a chat's "medium" effort picker or workflow default).
      if (flow.params && "reasoning" in flow.params) {
        const explicitModel =
          (typeof params?.["model"] === "string" && params["model"].trim()) ||
          (typeof body.paramOverrides?.[flow.name]?.["model"] === "string" && (body.paramOverrides[flow.name]!["model"] as string).trim()) ||
          (typeof flow.params["model"] === "string" && flow.params["model"].trim()) ||
          undefined;
        const resolvedModelName = explicitModel
          ? (await resolveCanonicalModel(explicitModel, undefined, secretsCap).catch(() => undefined))?.name
          : await resolveConversationLaunchModel(flow, input as Record<string, unknown>, params, body.paramOverrides?.[flow.name], secretsCap).catch(() => undefined);
        if (resolvedModelName?.startsWith("tinker/")) {
          params = { ...params, reasoning: "high" };
        }
      }
      // Container mode: a conversation's turn reads the jobs it started
      // with the agent's own tools too, from folders its sandbox mounts
      // read-only (plans/agent-containers.md §2.3).
      const readJobs =
        conversation && (bag as { sandboxFor?: SandboxFor }).sandboxFor
          ? (await conversations.record(conversation).catch(() => null))?.jobs
          : undefined;
      return runWorkflow(flow, input, registry, {
        runId,
        store,
        workspace,
        services: bag,
        ...(readJobs?.length ? { readJobs } : {}),
        params,
        settings: body.settings,
        paramOverrides: body.paramOverrides,
        controller,
        ...(workflowHash ? { workflowHash } : {}),
        ...(stepHashes ? { stepHashes } : {}),
        ...(extra?.journal ? { journal: extra.journal } : {}),
        ...(extra?.resume ? { resume: true } : {}),
        ...(extra?.resumeChanged ? { resumeChanged: extra.resumeChanged } : {}),
        ...(extra?.woken ? { woken: true } : {}),
        ...(extra?.planned ? { planned: true } : {}),
        ...(extra?.origin ? { origin: extra.origin } : {}),
        ...(extra?.origin === "peer" && extra.peerPerson ? { peerPerson: true } : {}),
        ...(extra?.origin === "host" && extra.host ? { host: extra.host } : {}),
        ...(extra?.workflowKey ? { workflowKey: extra.workflowKey } : {}),
        ...(extra?.continues ? { continues: extra.continues } : {}),
        ...(extra?.automation ? { automation: extra.automation } : {}),
        ...(onWrite ? { onWrite } : {}),
        ...(controller.unknownActor ? { unknownActor: true as const } : {}),
        ...(extra?.app ? { app: extra.app } : {}),
        ...(extra?.actor ? { actor: extra.actor } : {}),
        ...(principal ? { principal } : {}),
        ...(body.job ? { job: body.job } : {}),
        ...(extra?.budgetJob ? { budgetJob: extra.budgetJob } : {}),
        ...(body.job && body.title ? { title: body.title } : {}),
        ...(body.branch ? { branch: body.branch } : {}),
        ...(controller.trial ? { trial: controller.trial } : {}),
        ...(extra?.startedBy ? { startedBy: extra.startedBy } : {}),
        ...(body.conversation ? { conversation: body.conversation } : {}),
        ...(body.wake === true ? { wakeAsked: true } : {}),
        ...(extra?.wake ? { wake: extra.wake } : {}),
        ...(extra?.prepared ? { prepared: extra.prepared } : {}),
        ...(callback ? { callback: roomActorOf(callback.url) !== undefined ? { room: true as const } : { origin: callbackOrigin(callback.url) } } : {}),
        ...(mcp ? { mcp } : {}),
        ...(attachments?.length ? { attachments } : {}),
        ...(extra?.maxCostUsd !== undefined ? { maxCostUsd: extra.maxCostUsd } : {}),
        ...(isPublic && extra?.credit ? { credit: extra.credit } : {}),
        ...(isPublic && extra?.visitor ? { visitor: extra.visitor } : {}),
        ...(isPublic && extra?.via ? { via: extra.via } : {}),
        // Its end, recorded from the terminal event — before the summary is
        // written, so whoever sees the run done sees the conversation say so.
        ...(conversation ? { onEvent: (e: RunEvent) => conversationEnd(conversation, runId, e) } : {}),
      });
    })()
      .then(
        (res) => res,
        // runWorkflow finalizes its own errors into a resolved result; a
        // rejection is an unexpected throw (e.g. a store write failure), or
        // a launch that failed before it ran. Logged, and the run's log gets
        // the end it is missing (a resume that cleared its summary gets it
        // back), so it never lists as stale — and the host that asked still
        // hears it, as an error.
        async (err): Promise<RunResult> => {
          console.error(`[run ${runId}] launch failed:`, err);
          await settleUnfinishedRun(store, flow.name, runId, err);
          return { runId, status: "error", error: { message: err instanceof Error ? err.message : String(err) } };
        },
      )
      .then(async (res) => {
        // A PARKED run is not over (src/park.ts): nothing is charged, woken
        // or posted until it really ends, after the wake that resumes it.
        if (res.status === "waiting") return res;
        // A public run is charged when it ends (src/public-runs.ts): its
        // cost into the ledger's `daily`, which the daily cap reads.
        if (isPublic) await endPublicRun(flow.name, runId);
        return res;
      })
      .then(async (res) => {
        settledRes = res;
        if (res.status === "waiting") return;
        extra?.onEnd?.(res);
        // A trial's end reaches nobody (src/trials.ts): no wake, no callback.
        if (controller.trial) return;
        // What strut does about the end — a job turn's wake, decided before
        // its run.end goes out, which says so; a wake turn's end — then the
        // host hears it.
        const onWrite = onWriteMarkOf(controller);
        const wake = await wakeOnEnd(flow.name, res, {
          ...(body.job ? { job: body.job } : {}),
          ...(extra?.startedBy ? { startedBy: extra.startedBy } : {}),
          ...(body.conversation ? { conversation: body.conversation } : {}),
          ...(body.wake === true ? { asked: true } : {}),
          ...(extra?.actor ? { actor: extra.actor } : {}),
          ...(controller.unknownActor ? { unknownActor: true as const } : {}),
          ...(principal ? { principal } : {}),
          ...(extra?.wake ? { mark: extra.wake } : {}),
          ...(opened ? { session: opened } : {}),
          ...(body.branch ? { branch: body.branch } : {}),
          ...(onWrite ? { onWrite } : {}),
        });
        if (callback) postRunCallback(callback.url, flow.name, res, launchedAt, body.job, extra?.startedBy, wake);
      })
      .finally(() => {
        untrack();
        // After the wake is decided and the run let go: verified where the
        // run-end hook would have, and asked whether it was the last of its work.
        const due = detachedEnds.get(`${flow.name}/${runId}`);
        detachedEnds.delete(`${flow.name}/${runId}`);
        if (due) verifier?.schedule(flow.name, runId);
        if (opened) {
          const live = liveSessions.get(opened);
          live?.delete(runId);
          if (!live?.size) liveSessions.delete(opened);
          wakes.kick(opened);
        }
        if (settledRes && settledRes.status !== "waiting") {
          const rep = replyOf(settledRes.output);
          void artifactEditQueue?.onRunSettled({
            workflow: flow.name,
            runId,
            ...(body.job ? { job: body.job } : {}),
            ...(opened ? { session: opened } : {}),
            status: settledRes.status,
            ...(rep.text ? { text: rep.text } : {}),
            ...(settledRes.error?.message ? { error: settledRes.error.message } : {}),
          });
        }
      });
    return runId;
  }

  // ── The wake (src/wake.ts, plans/jamie-app.md §1) ─────────────────────
  // A job turn that ends naming a conversation here wakes it: one more turn
  // of the conversation's workflow, its prompt the workflow's `params.wake`.

  /** Every run in flight launched on a session, by the session it opened
   *  (a package app's `input.session` in that app's namespace): a wake waits
   *  for them. */
  const liveSessions = new Map<string, Set<string>>();
  // The conversation index (src/conversations.ts, plans/jamie-app.md §2):
  // what `conversation/*` and `/conversations` read, written by the
  // launcher above when a turn launches and ends.
  /** A conversation turn's terminal event → its end on the index. */
  const conversationEnd = async (id: string, runId: string, e: RunEvent): Promise<void> => {
    const status = e.type === "run.end" ? "success" : e.type === "run.error" ? "error" : e.type === "run.cancelled" ? "cancelled" : undefined;
    if (status) await conversations.ended(id, runId, status).catch((err) => console.error(`[conversations] ${id}: run ${runId}'s end:`, err));
  };
  const conversations = createConversations({
    dataDir,
    store,
    sessions: committingSessions,
    getWorkflow: (name) => workspace.getWorkflow(name),
    running: (id) => liveSessions.has(id) || !!sessions.holder(id),
    liveState: (workflow, runId) => controllers.get(`${workflow}/${runId}`)?.state,
    artifactRefs: (runId, output, job) => artifactRefs(runId, output, job),
    ...(conceptSources ? { conceptSources } : {}),
    ...(graph ? { lingoWords: async () => (await graphLingoMatcher(graph)).words } : {}),
  });
  const orchestratorOpts = opts.orchestrator === false ? undefined : opts.orchestrator;
  const wakeMax = orchestratorOpts?.wakeMax ?? WAKE_MAX;
  if (!Number.isInteger(wakeMax) || wakeMax < 0) throw new Error(`orchestrator.wakeMax must be a whole number of turns, not ${wakeMax}`);
  const wakes = createWakes({
    dataDir,
    enabled: orchestratorOpts?.wake !== false,
    max: wakeMax,
    store,
    sessions: sessionStore,
    holder: (id) => sessions.holder(id),
    liveOn: (id) => [...(liveSessions.get(id) ?? [])],
    isLive: (workflow, runId) => controllers.has(`${workflow}/${runId}`),
    getWorkflow: async (name) => {
      await assertWorkflowEnabled(workspace, name);
      return workspace.getWorkflow(name);
    },
    launch: (flow, run) =>
      launchDetached(
        flow,
        { input: run.input, ...(run.params ? { params: run.params } : {}), ...(run.branch ? { branch: run.branch } : {}) },
        {
          ...(run.actor ? { actor: run.actor } : {}),
          ...(run.principal ? { principal: run.principal } : {}),
          ...(run.callback ? { callback: { url: run.callback } } : {}),
          ...(run.jobCallback ? { jobCallback: { url: run.jobCallback } } : {}),
          ...(run.app ? { origin: "app" as const, app: run.app } : {}),
          wake: run.wake,
        },
      ),
  });

  // The jobs a peer's assistant started for a conversation here, waited for
  // (src/peer-jobs.ts).
  const peerJobs = createPeerJobs({
    dataDir,
    read: (j) =>
      readPeerJob((j.principal && peersCap.forPrincipal?.(j.principal)) || peersCap, j, (output) => artifactRefs(j.runId, tagArtifacts(output, j.peer, j.job), undefined)),
    ended: (session, end) => wakes.jobEnded(session, end),
  });

  // Sequenced live artifact edits (src/artifact-edit-queue.ts): routes edits
  // through `orchestrator` when opened beside a conversation, or directly to
  // the artifact's job when opened standalone, draining pending edits in `seq`
  // order from the knowledge graph.
  artifactEditQueue = graph
    ? createArtifactEditQueue({
        graph,
        isJobBusy: jobBusy,
        isSessionBusy: (id) => liveSessions.has(id) || !!sessions.holder(id),
        getOrchestratorFlow: async () => {
          try {
            await assertWorkflowEnabled(workspace, ORCHESTRATOR_WORKFLOW);
            return await workspace.getWorkflow(ORCHESTRATOR_WORKFLOW);
          } catch {
            return null;
          }
        },
        getJobWorkflow: async (jobId) => {
          const record = await readJobRecord(jobRoot(dataDir, jobId));
          const wf = turnOf(record?.runs)?.workflow ?? JOB_WORKFLOW;
          try {
            await assertWorkflowEnabled(workspace, wf);
            await workspace.getWorkflow(wf);
            return wf;
          } catch {
            return null;
          }
        },
        launchOrchestrator: async (flow, o) =>
          launchDetached(
            flow,
            { input: { prompt: o.prompt, session: o.session }, wake: true },
            { ...(o.actor ? { actor: o.actor } : {}), ...(o.principal ? { principal: o.principal } : {}) },
          ),
        launchJob: async (o) =>
          launchJobTurn({
            job: o.job,
            workflow: o.workflow,
            prompt: o.prompt,
            ...(o.actor ? { actor: o.actor } : {}),
            ...(o.principal ? { principal: o.principal } : {}),
          }),
        projectRun: async (wf, rId) => {
          const jobs = (services as Record<string, unknown>)["jobs"] as JobsCapability | undefined;
          const convs = (services as Record<string, unknown>)["conversations"] as Partial<ConversationReader> | undefined;
          await projectRunOnce(graph, store, wf, rId, jobs, typeof convs?.record === "function" ? (convs as ConversationReader) : undefined, ownProposals, people);
        },
      })
    : undefined;

  /** A job turn's end as the wake keeps it: its reply, its question, what
   *  it produced, its title (the job's record), who asked for it. */
  async function wakeEndOf(
    workflow: string,
    res: RunResult,
    info: { job: string; startedBy?: StartedBy; asked?: boolean; actor?: string; principal?: string },
  ): Promise<WakeEnd> {
    const record = await readJobRecord(jobRoot(dataDir, info.job));
    const title = record?.title;
    const refs = await artifactRefs(res.runId, res.output, info.job).catch(() => undefined);
    // A turn that did not finish because the job's budget is spent — strut
    // or the gateway refused a call — ends in a fixed line, no wake turn.
    const budgetSpent =
      res.status !== "success" && (res.error?.message.includes("job_budget_spent:") || jobBudgetProblem(info.job, record))
        ? jobBudgetProblem(info.job, record) ?? res.error!.message.slice(res.error!.message.indexOf("job_budget_spent:"))
        : undefined;
    return {
      runId: res.runId,
      workflow,
      job: info.job,
      ...(title ? { title } : {}),
      status: res.status,
      ...replyOf(res.output),
      ...(res.error ? { error: res.error.message } : {}),
      artifacts: artifactsOf(refs),
      ...(info.startedBy ? { startedBy: info.startedBy } : {}),
      ...(info.asked ? { asked: true as const } : {}),
      ...(info.actor ? { actor: info.actor } : {}),
      ...(info.principal ? { principal: info.principal } : {}),
      ...(budgetSpent ? { budgetSpent } : {}),
    };
  }

  /** What strut does when a run ends: a job turn's (`JOB_WORKFLOWS`) end
   *  wakes the conversation it names — `startedBy.session`, else the
   *  launch's `conversation` — and its run.end carries the outcome; a wake
   *  turn's end lets the next one go, and its run.end carries its mark.
   *  A job turn's end is also told to the packages' `on: job.ended`
   *  entries, as the job run's person, unless the run is on a Concept
   *  branch or a trial (`onWrite`: the run's own `on:` mark, for their
   *  guards); the end is read once for both. Anything else: nothing, no
   *  `wake` field. Never throws: a failure is `none`, logged. */
  async function wakeOnEnd(
    workflow: string,
    res: RunResult,
    info: {
      job?: string;
      startedBy?: StartedBy;
      conversation?: string;
      asked?: boolean;
      actor?: string;
      unknownActor?: true;
      principal?: string;
      mark?: WakeMark;
      session?: string;
      branch?: string;
      trial?: boolean;
      onWrite?: OnWriteMark;
    },
  ): Promise<WakeOutcome | WakeMark | undefined> {
    try {
      if (info.mark) {
        if (info.session) await wakes.turnEnded(info.session, res.runId, res.error?.message);
        return info.mark;
      }
      if (!(JOB_WORKFLOWS as readonly string[]).includes(workflow)) return undefined;
      const job = info.job;
      if (!job) return "none";
      let read: Promise<WakeEnd> | undefined;
      const endOf = () => (read ??= wakeEndOf(workflow, res, { ...info, job }));
      const person = info.actor ?? info.principal;
      if (!info.branch && !info.trial) onJobEnded?.(endOf, { runId: res.runId, job, ...(person ? { actor: person } : {}), ...(info.unknownActor ? { unknownActor: true } : {}), ...(info.onWrite ? { mark: info.onWrite } : {}) });
      const session = info.startedBy?.session ?? info.conversation;
      if (!session || !wakes.enabled) return "none";
      return await wakes.jobEnded(session, await endOf());
    } catch (err) {
      console.error(`[wake] run ${res.runId} of ${workflow}:`, err);
      return info.mark ?? "none";
    }
  }

  /** Tell the host that asked (`POST …/run { callback }`) how a run ended:
   *  one POST, detached from the run's teardown and never awaited — a slow
   *  or dead host holds nothing up, and `postCallback` retries then warns,
   *  never throws. The payload mirrors the run's summary, minus the stack. */
  function postRunCallback(
    url: string,
    workflow: string,
    res: RunResult,
    launchedAt: number,
    job?: string,
    startedBy?: StartedBy,
    wake?: WakeOutcome | WakeMark,
  ): void {
    const durationMs = Date.now() - launchedAt;
    void (async () => {
      const transcripts = await transcriptLinks(workflow, res.runId).catch(() => []);
      const artifacts = await artifactRefs(res.runId, res.output, job).catch(() => undefined);
      // What the run proposed (plans/proposals.md §6): from the records,
      // never from the model's output.
      const proposals = (await listProposals(proposalsRoot(dataDir), { runId: res.runId }).catch(() => [])).map(briefOf);
      // A wake turn's own run holds none of the job's work: what the job
      // run(s) it woke on delivered, as the conversation index shows it
      // (plans/jamie-in-tribes.md §5.3).
      const delivered = typeof wake === "object" ? await conversations.delivered(wake).catch(() => []) : [];
      await postCallback(
        url,
        {
          event: "run.end",
          workflow,
          runId: res.runId,
          ...(job ? { job } : {}),
          ...(startedBy ? { startedBy } : {}),
          // A job turn's: what strut did about the end (src/wake.ts). A
          // wake turn's: the job run it woke on.
          ...(wake ? { wake } : {}),
          status: res.status,
          ...(res.output !== undefined ? { output: res.output } : {}),
          ...(res.error ? { error: { message: res.error.message } } : {}),
          ...(transcripts.length ? { transcripts } : {}),
          ...(artifacts ? { artifacts } : {}),
          ...(delivered.length ? { delivered } : {}),
          ...(proposals.length ? { proposals } : {}),
          durationMs,
        },
        { tag: `[run ${res.runId}] callback run.end`, room: rooms.deliver },
      );
    })();
  }

  // `job/start` / `job/continue` (ctx.services.jobs.launch): a turn hands
  // work to the `job` workflow and ends, the job running detached as if the
  // host had launched it. Its `run.end` goes where the launching run's
  // would — the URL the run store keeps beside that run's log — never to a
  // URL the model wrote.
  // Only on the bag's own capability: an injected one is the consumer's,
  // and may be shared with another strut.
  const launchCap = (opts.services as Record<string, unknown> | undefined)?.["jobs"]
    ? undefined
    : ((services as Record<string, unknown>)["jobs"] as JobsCapability | undefined);
  /** The ROOT run of the run `runId` belongs to: only a top-level launch
   *  keeps a callback, and a turn may be a child run (meta/run-workflow)
   *  of the one the host launched. */
  const rootRunOf = (runId: string): RunController | undefined => {
    let root = controllersByRunId.get(runId);
    while (root?.parent) root = root.parent;
    return root;
  };
  /** The callback URL of the run `runId` belongs to: the root run's. */
  async function rootCallbackOf(runId: string): Promise<string | null> {
    const root = rootRunOf(runId);
    return root ? store.getRunCallback(root.workflow, root.runId) : null;
  }
  /** The job callback the run `runId` was launched with (the root run's,
   *  as above): what the jobs it starts inherit (CALLBACKS.md §5). */
  async function rootJobCallbackOf(runId: string): Promise<string | null> {
    const root = rootRunOf(runId);
    return root ? store.getRunJobCallback(root.workflow, root.runId) : null;
  }
  /** The session a run opened, off its `run.start`: what its launch named,
   *  which for a package app's is that app's own (`appSessionId`). */
  function threadOfRun(start: RunEvent | undefined): string | undefined {
    const session = (start?.input as Record<string, unknown> | undefined)?.["session"];
    if (typeof session !== "string" || !session) return undefined;
    return start?.app && !isFirstParty(start.app) ? appSessionId(session, start.app.name, start.actor, start.job) : session;
  }
  /** The TURN the run `runId` belongs to, for the jobs it starts: the root
   *  run and the `session` its launch named (`RunEvent.startedBy`), and the
   *  model its launch picked (`params.model`, a person's pick in their
   *  assistant; absent on the template's own) — read off its `run.start`,
   *  the one record of both. */
  async function launchingTurnOf(runId: string): Promise<{ startedBy?: StartedBy; model?: string; useWorkflowBuilderModel?: boolean }> {
    const root = rootRunOf(runId);
    if (!root) return {};
    const start = (await store.getRunEvents(root.workflow, root.runId).catch(() => [])).find((e) => e.type === "run.start");
    const session = (start?.startedBy?.session ?? start?.conversation ?? threadOfRun(start)) || undefined;
    const model = start?.params?.["model"];
    const useWorkflowBuilderModel = start?.params?.["useWorkflowBuilderModel"] === true;
    return {
      startedBy: { workflow: root.workflow, runId: root.runId, ...(session ? { session } : {}) },
      ...(typeof model === "string" && model ? { model } : {}),
      ...(useWorkflowBuilderModel ? { useWorkflowBuilderModel: true } : {}),
    };
  }
  /** Is the person the run `runId` is for an ADMIN of this strut server
   *  (plans/member-rights.md), as its records say? Its root's `run.start`:
   *  a page's turn says (`app.admin`, the app door's), a peer's launch is not
   *  one (a person token, or another strut), nor a host's (it vouches for
   *  who spoke, never their role), nor a workflow key's (a program, nobody's),
   *  a job's run asks the turn that
   *  started it (`startedBy`), a wake the job run it woke on. Undefined when
   *  nothing says — a host's launch with the key, an automation — and the
   *  decision decides (proposals.ts `acceptRefusal`). */
  async function personIsAdmin(runId: string): Promise<boolean | undefined> {
    const root = rootRunOf(runId);
    let at: { workflow: string; runId: string } | undefined = root ? { workflow: root.workflow, runId: root.runId } : undefined;
    for (let hop = 0; at && hop < 6; hop++) {
      const start = await store.getRunStart(at.workflow, at.runId).catch(() => null);
      if (!start) return undefined;
      // A host only vouches for who spoke (plans/jamie-in-tribes.md ruling 8).
      // Nor a public run's: a stranger, even one signed in with a key.
      if (start.origin === "peer" || start.origin === "host" || start.origin === "public") return false;
      // Nor a workflow key's (src/workflow-keys.ts): a program, nobody's.
      if (start.workflowKey) return false;
      // A package app's wake has no page behind it: its job's starter says.
      if (start.origin === "app" && !start.wake) return start.app?.admin === true;
      if (start.startedBy) at = { workflow: start.startedBy.workflow, runId: start.startedBy.runId };
      else if (start.wake && !start.wake.peer && start.wake.job) {
        // A job's run (a decision's mark names the job that proposed it).
        const woke = start.wake;
        const run = (await readJobRecord(jobRoot(dataDir, start.wake.job)).catch(() => null))?.runs?.find((r) => r.runId === woke.runId);
        at = run ? { workflow: run.workflow, runId: run.runId } : undefined;
      } else at = undefined;
    }
    return undefined;
  }
  /** The thread the run `runId` belongs to, for its proposals
   *  (`Proposal.by.conversation`): a job's run belongs to the turn that
   *  started it (its `run.start.startedBy`), any other run to the session
   *  its root's launch named. */
  async function conversationOf(runId: string): Promise<string | undefined> {
    const root = rootRunOf(runId);
    if (!root) return undefined;
    const start = (await store.getRunEvents(root.workflow, root.runId).catch(() => [])).find((e) => e.type === "run.start");
    return (start?.startedBy ? start.startedBy.session : (start?.conversation ?? threadOfRun(start))) || undefined;
  }
  if (launchCap) {
    launchCap.followOnPeer = async ({ by, peer, jobs, principal }) => {
      const root = rootRunOf(by.runId) ?? by;
      const start = (await store.getRunEvents(root.workflow, root.runId).catch(() => [])).find((e) => e.type === "run.start");
      const session = threadOfRun(start);
      if (!session || !(await wakes.wants(session, { workflow: root.workflow, runId: root.runId, session }))) return false;
      const since = new Date().toISOString();
      await peerJobs.follow(jobs.map((j) => ({ session, peer, workflow: j.workflow ?? JOB_WORKFLOW, runId: j.runId, job: j.job, ...(principal ? { principal } : {}), since })));
      return true;
    };
    launchCap.launch = async ({ job, title, input, from, actor, principal, mcp, attachments, workflow: wanted, budgetUsd, model: turnModel }) => {
      // A trial starts no job (src/trials.ts): job/start and job/continue
      // answer that it was held before they get here; this is the backstop.
      if (controllersByRunId.get(from)?.trial) throw new Error(`trial_held: run ${from} is a trial, and a trial starts no job`);
      const problem = idProblem(job);
      if (problem) throw new Error(`job "${job}" ${problem}`);
      // Which job-shaped workflow runs the turn (plans/builder-job.md §2):
      // the launch's (job/start), else the one the job's newest turn ran
      // (job/continue: a builder job stays a builder job), else `job`. A
      // builder turn on a peer carries `input.peer`, a code job its `kind`,
      // a job on a coding agent its `agent` (`CARRIED_INPUTS`); a continue
      // inherits each from that turn's `run.start` unless it names its own,
      // so the caller names only the job.
      // The job's budget (stadeum plans/experiments.md): the one the person
      // named on this launch goes on the record first — raised, it lets a
      // spent job go on — then a job that has spent its budget starts
      // nothing more, refused here so the turn that asked hears why at once.
      if (budgetUsd !== undefined) await setJobBudget(jobRoot(dataDir, job), job, parseBudgetUsd(budgetUsd));
      const record = await readJobRecord(jobRoot(dataDir, job));
      const spent = jobBudgetProblem(job, record);
      if (spent) throw new Error(spent);
      const last = wanted ? undefined : turnOf(record?.runs);
      const workflow = wanted ?? last?.workflow ?? "job";
      // A kind is a code job's (job/start refuses one on a builder), and a
      // continue keeps the job's workflow: one naming a kind on a builder
      // job would hand code to hands that cannot check it out or push it,
      // so it is refused and the code becomes a new job.
      if (!wanted && workflow === "builder" && typeof input["kind"] === "string") {
        throw new Error(`kind: job "${job}" builds a workflow or an app (workflow: builder), and a continue keeps a job's workflow; code in a repository is a new job: job/start with its repos and its kind`);
      }
      input = await carryJobInputs(last, input);
      // A builder job on a peer runs there (builder.yaml's `remote`
      // branch), and strut/run-workflow carries no files.
      if (attachments?.length && typeof input["peer"] === "string") {
        throw new Error(`attachments: a build on another strut server (peer "${input["peer"]}") cannot take files yet — describe what the job needs from them in its prompt`);
      }
      // This server's slug (its `self` record): both
      // job-shaped workflows put it on the agent's first line, so a job the
      // orchestrator starts knows it as a host's own launch would.
      if (input["workspace"] === undefined) {
        const self = await peersCap.self();
        if (self?.id) input = { ...input, workspace: self.id };
      }
      const flow = await workspace.getWorkflow(workflow).catch((e: unknown) => {
        throw new Error(`no_workflow: this strut server has no "${workflow}" workflow to run the job on (${(e as Error).message})`);
      });
      await assertWorkflowEnabled(workspace, workflow);
      const url = await rootCallbackOf(from);
      const live = await rootJobCallbackOf(from);
      // The TURN this job belongs to (CALLBACKS.md §5): the root run the host
      // launched and the conversation it named, so a host that hears the
      // job's run.end on a per-person channel (a room) finds the
      // conversation — a URL per conversation carries that by itself. The
      // job runs on the turn's model, so a conversation and its jobs run on
      // one model: the person's pick, else the model the calling agent runs
      // on (the deployment's connected model, never the job workflow's own
      // default); job/continue reads the turn that continues it, so a new
      // pick reaches the job's next turn.
      const { startedBy, model: picked, useWorkflowBuilderModel } = await launchingTurnOf(from);
      const model = picked ?? turnModel;
      const jobParams: Record<string, unknown> = {
        ...(model ? { model } : {}),
        ...(useWorkflowBuilderModel ? { useWorkflowBuilderModel: true } : {}),
      };
      // The job INHERITS the launching run's job callback: on file before
      // the run starts, so its first update finds it — the latest launch
      // that carries one wins, as over HTTP; a run launched with none
      // leaves what the job has. Handed to the job's run too, so a job
      // that starts a job passes it on.
      if (live) await setJobCallback(jobRoot(dataDir, job), live);
      // After the awaits: from here to launchDetached's trackRun is
      // synchronous, so two launches of one job cannot both pass.
      const running = [...controllers.values()].find((c) => c.job?.id === job);
      if (running) {
        throw new Error(`job_busy: job "${job}" has a run in flight (${running.workflow} ${running.runId}); its result comes when it ends — continue it then`);
      }
      // The launching run's Concept branch: a job a run on a branch starts is on it (src/branches.ts).
      const branch = controllersByRunId.get(from)?.branch;
      const runId = launchDetached(flow, { input, job, ...(title ? { title } : {}), ...(Object.keys(jobParams).length ? { params: jobParams } : {}), ...(branch ? { branch } : {}) }, {
        ...(actor ? { actor } : {}),
        ...(principal ? { principal } : {}),
        ...(startedBy ? { startedBy } : {}),
        ...(url ? { callback: { url } } : {}),
        ...(live ? { jobCallback: { url: live } } : {}),
        // The launching turn's caller, reachable from the job's agents too.
        ...(mcp?.length ? { mcp } : {}),
        ...(attachments?.length ? { attachments } : {}),
      });
      // The WORK (src/work.ts): the job is recorded under the turn that
      // started it NOW, before this returns and the turn can end — never
      // only when its detached run reaches `run.start`, which can come after
      // the turn's end has found a work of one run, done, and judged it.
      if (verifier && startedBy) await recordCaused(dataDir, flow.name, { runId, startedBy }).catch((err) => console.error(`[work] ${flow.name}/${runId} was not recorded under the turn that started it:`, err));
      // Link the job to its originating conversation immediately, including
      // child jobs launched from inside another job, so the sidebar, thread,
      // and PR merge-wave planner see it even before a wake turn settles.
      if (startedBy?.session && !outsideConversations(startedBy.session) && !idProblem(startedBy.session) && !branch) {
        await conversations.noteJob(startedBy.session, job).catch((err) => console.error(`[conversations] ${startedBy.session}: noteJob ${job}:`, err));
      }
      return { runId, callback: !!url, workflow };
    };
    // Stop the job's run in flight (`job/cancel`): its live top-level run,
    // else its newest turn, which `controlLiveRun` cancels where it is
    // parked and refuses once it has ended. Only the person who launched
    // that run stops it, the rule `run/cancel` keeps (`ownRun`).
    launchCap.cancel = async ({ job, force, actor }) => {
      const problem = idProblem(job);
      if (problem) return { ok: false, error: `job "${job}" ${problem}` };
      const live = [...controllers.values()].find((c) => c.job?.id === job && !c.parent);
      const target = live ?? turnOf((await readJobRecord(jobRoot(dataDir, job)).catch(() => null))?.runs);
      if (!target) return { ok: false, error: `job "${job}" has no run to stop` };
      const start = (await store.getRunStart(target.workflow, target.runId)) ?? (live ? launchedAs.get(live) : undefined);
      if ((start?.actor ?? "") !== (actor ?? "")) return { ok: false, error: `job "${job}" was started by someone else: only they stop it` };
      const r = await controlLiveRun(target.workflow, target.runId, "cancel", false, force === true);
      return r.ok ? { ok: true, job, workflow: target.workflow, runId: target.runId, state: r.state } : { ok: false, error: `job "${job}": ${r.error}` };
    };
  }

  /** Every agent session a run recorded, as links to fetch — never the
   *  sessions themselves, which can run to megabytes each. `url` is relative
   *  to this server; one entry per step path (a retried step's last try). */
  async function transcriptLinks(
    workflow: string,
    runId: string,
  ): Promise<Array<{ step: string; stepType?: string; url: string }>> {
    const byPath = new Map<string, string | undefined>();
    for (const e of await store.getRunEvents(workflow, runId)) {
      if (e.type === "step.end" && e.messages) byPath.set(e.path, e.stepType);
    }
    return [...byPath].map(([step, stepType]) => ({
      step,
      ...(stepType ? { stepType } : {}),
      url: transcriptUrl(workflow, runId, step),
    }));
  }

  /** A launch's callback target: `{ url }`, or `{ room: true }` resolved
   *  to the launching actor's room — kept as `room:<actor>` where a URL is
   *  kept (callback.ts) — when the request may use one (`roomActorFor`). */
  const launchCallbackTarget = async (raw: unknown, c: Context): Promise<{ url: string }> => {
    const parsed = parseLaunchCallback(raw);
    if ("url" in parsed) return parsed;
    const room = await roomActorFor(c);
    if ("error" in room) throw new Error(`callback.room: ${room.error}`);
    return { url: roomTarget(room.actor) };
  };

  /** A run body's `callback`, validated; absent or `null` = none. */
  const runCallbackOf = async (body: RunBody, c: Context): Promise<{ url: string } | undefined> =>
    body.callback == null ? undefined : launchCallbackTarget(body.callback, c);

  /** A run body's `jobCallback`: a URL or a room, `null` (clear the job's),
   *  or absent (leave what is on file). With `job` it is the job's; either
   *  way it is what the jobs this run starts inherit. */
  const jobCallbackOf = async (body: RunBody, c: Context): Promise<{ url: string } | null | undefined> => {
    if (body.jobCallback === undefined) return undefined;
    return body.jobCallback === null ? null : launchCallbackTarget(body.jobCallback, c);
  };

  /** A run body's `conversation`: a session id (full scope only — a peer's
   *  launch is refused it by `peerLaunchBody`); absent or `null` = none. */
  const runConversationOf = (body: RunBody): string | undefined => {
    if (body.conversation == null) return undefined;
    const problem = idProblem(body.conversation);
    if (problem) throw new Error(`conversation "${String(body.conversation)}" ${problem}`);
    return body.conversation;
  };
  /** Why a run body's `branch` (src/branches.ts) is refused, or null: set
   *  by whoever launches the root with the deployment's rights alone (a
   *  peer's launch is refused it before this, `peerLaunchBody`), and only a
   *  branch that exists. Absent or `null` = main. */
  const runBranchRefusal = async (body: RunBody, scope: Scope): Promise<{ status: 400 | 403 | 404; error: string } | null> => {
    if (body.branch == null) {
      delete body.branch;
      return null;
    }
    if (scope !== "full") return { status: 403, error: "forbidden: a launch on a Concept branch is the deployment's (its key, or an admin's session)" };
    const problem = branchNameProblem(body.branch);
    if (problem) return { status: 400, error: `branch: ${problem}` };
    if (!branchesCap) return { status: 400, error: "branch: this strut server keeps no Concept branches (they need a graph)" };
    if (!(await branchesCap.get(body.branch))) return { status: 404, error: `branch: no Concept branch "${body.branch}" — POST /branches makes one` };
    return null;
  };
  /** A run body's `wake`: `true` or absent (`false` / `null` = not asked). */
  const runWakeOf = (body: RunBody): void => {
    if (body.wake != null && typeof body.wake !== "boolean") throw new Error("wake must be true or false");
  };
  /** Whether strut wakes for a launch of `flow` (the 202's `wake: true`,
   *  plans/jamie-app.md §7): the host asked (`wake: true`) with the
   *  deployment's rights or a host's (plans/jamie-in-tribes.md §5.1: its
   *  runs are not relays) — a peer's turn is a relay, never woken, and its
   *  `wake` is dropped before it launches — on a conversation turn (a
   *  workflow with `params.wake`, on a session: the jobs it starts wake it)
   *  or on a job turn it launched itself naming the `conversation`. */
  const announcesWake = (flow: Flow, body: RunBody, scope: Scope): boolean =>
    wakes.enabled &&
    body.wake === true &&
    (scope === "full" || scope === "host") &&
    ((typeof flow.params?.["wake"] === "string" && typeof (body.input as Record<string, unknown> | undefined)?.["session"] === "string") ||
      (typeof body.conversation === "string" && (JOB_WORKFLOWS as readonly string[]).includes(flow.name)));

  /** A run body's `job`, validated (the session-id format); absent = none.
   *  A `title` names the job, so it needs one. */
  const runJobOf = (body: RunBody): string | undefined => {
    if (body.job === undefined || body.job === null) {
      if (body.title !== undefined && body.title !== null) throw new Error("title names a job: pass it with `job`");
      return undefined;
    }
    const problem = idProblem(body.job);
    if (problem) throw new Error(`job "${String(body.job)}" ${problem}`);
    if (body.title !== undefined && body.title !== null && typeof body.title !== "string") throw new Error("title must be a string");
    return body.job;
  };

  /** A run body's `attachments`, validated with the chat's caps
   *  (src/ai/attachments.ts); absent = none. They are kept as the run's
   *  files, so a server without an artifacts capability refuses them. */
  const runAttachmentsOf = (body: RunBody): Attachment[] => {
    const list = parseAttachments(body.attachments);
    if (list.length) requireRunFiles();
    return list;
  };
  /** Where a run's attachments are kept: the run's artifacts. */
  const requireRunFiles = (): ArtifactsCapability => {
    if (!artifacts) throw new Error("attachments: this server keeps no run files (no artifacts capability)");
    return artifacts;
  };

  /** A PEER's launch (plans/federation.md §3) runs the workflow as published:
   *  `params`, `paramOverrides`, `runId` and `settings` are refused — an
   *  override could hand a workflow's agents tools its author never gave
   *  them, or turn off a setting the author turned on — and its
   *  `job` is kept under `PEER_NAMESPACE`, so a name a peer chooses never
   *  opens a local job's directory, files or holds. The body to launch, or
   *  why not. Which workflows a peer may launch is their YAML's `peer:`
   *  (`opensTo`, `notForPeers`). */
  const peerLaunchBody = (body: RunBody): RunBody | { refused: string } => {
    // A branch does not cross to another strut (src/branches.ts): it runs on its own tree.
    const set = (["params", "paramOverrides", "runId", "settings", "conversation", "branch"] as const).filter((k) => body[k] != null);
    if (set.length) return { refused: `forbidden: a peer launches a workflow as published — drop ${set.join(", ")}` };
    // A peer's turn is a relay, never woken here (src/wake.ts): its `wake`
    // is dropped, not refused, so a relay that passes one through works.
    const { wake: _wake, ...asPublished } = body;
    return typeof asPublished.job === "string" ? { ...asPublished, job: `${PEER_NAMESPACE}${asPublished.job}` } : asPublished;
  };
  /** The linked person a HOST key's request acts as (plans/jamie-in-tribes.md
   *  §5.1), or why not: no account named (400), or one nobody linked (403
   *  `not_linked`) — a host's turn needs a person here; the host falls back
   *  to someone who is (a tribe's linker). */
  const hostPerson = (c: Context): { host: string; actor: string } | Response => {
    const call = hostCalls.get(c.req.raw)!;
    if (!call.account) return c.json({ error: `${ACCOUNT_HEADER} is required: the account of the person this is for ("${call.host}:<key>")` }, 400);
    if (!call.person?.linked) {
      return c.json({ error: `not_linked: ${accountText(call.account)} is not linked to a person on this strut server — they link it in the Jamie app (Connect)` }, 403);
    }
    return { host: call.host, actor: call.person.actor };
  };
  /** A HOST's launch (plans/jamie-in-tribes.md §2, §5.1): a turn of one of
   *  its own conversations — `input.session` under `host/<name>/` — with
   *  `wake`, `callback` and `attachments` and nothing more: the workflow as
   *  published, no job, branch or MCP servers. Why not, or null. */
  const hostLaunchRefusal = (body: RunBody, host: string): string | null => {
    const set = (["params", "paramOverrides", "runId", "settings", "conversation", "branch", "job", "title", "mcp", "jobCallback"] as const).filter((k) => body[k] != null);
    if (set.length) return `forbidden: a host launches a turn of the workflow as published — drop ${set.join(", ")}`;
    const session = (body.input as Record<string, unknown> | undefined)?.["session"];
    const prefix = `${HOST_NAMESPACE}${host}/`;
    if (typeof session !== "string" || !session.startsWith(prefix) || idProblem(session)) {
      return `forbidden: a host's turn names its conversation as input.session, an id under "${prefix}"`;
    }
    return null;
  };
  /** May a peer request of `scope` launch a workflow whose YAML says
   *  `peer: <open>`? `true` takes any peer; `person` only a credential that
   *  names a person (plans/chained-orchestrators.md §2). */
  const opensTo = (open: PeerOpen | undefined, scope: Scope) => open === true || (open === "person" && scope === "peer:person");
  const notForPeers = (name: string, open?: PeerOpen) =>
    open === "person"
      ? `forbidden: workflow "${name}" is open to a person's credential only — its YAML says \`peer: person\`, and this request names its actor by header, not by its credential`
      : `forbidden: workflow "${name}" is not open to peers — its YAML does not say \`peer: true\``;

  /** Whether the file behind a strut-relative artifact url is here: a job's
   *  file on disk, a run's through the artifacts capability (whatever
   *  backs it). Absolute urls are never checked. */
  const artifactFileExists = async (url: string): Promise<boolean> => {
    const job = /^\/jobs\/([^/]+)\/files\/(.+)$/.exec(url);
    if (job) {
      try {
        const root = jobRoot(dataDir, decodeURIComponent(job[1]!));
        return await jobFileExists(root, await readJobRecord(root), decodeURIComponent(job[2]!));
      } catch {
        return false;
      }
    }
    const run = /^\/artifacts\/([^/]+)\/(.+)$/.exec(url);
    if (run) {
      if (!artifacts) return false;
      const rel = decodeURIComponent(run[2]!);
      return (await artifacts.list(decodeURIComponent(run[1]!)).catch(() => [] as string[])).includes(rel);
    }
    return true;
  };

  /** A run's declared deliverables, resolved to links on this server
   *  (plans/jobs.md §3; src/artifact-refs.ts). Undefined when the output
   *  declares none. */
  /** A published app's version (the active one, or the one named) and its
   *  build: a `{ kind: "app", app: <name> }` deliverable's document. */
  const appVersionOf = async (name: string, version?: string) => {
    const v = await apps.versionDir(name, version);
    if (!v) return null;
    const build = await readBuildInfo(v.path);
    return { version: v.version, hash: build?.hash ?? v.hash, ...(build?.builtAt ? { builtAt: build.builtAt } : {}) };
  };
  const artifactRefs = (runId: string, output: unknown, job: string | undefined): Promise<ArtifactRef[] | undefined> =>
    resolveArtifactRefs(output, {
      runId,
      ...(job ? { job, held: async () => ((await readJobRecord(jobRoot(dataDir, job)))?.holds ?? []).flatMap((h) => (h.url ? [h.url] : [])) } : {}),
      exists: artifactFileExists,
      appVersion: appVersionOf,
    });

  // ── Runs as a capability (src/runs.ts; plans/apps.md §5) ──────────────
  // What the `run/*` steps are thin over — list, read, launch, cancel, a
  // workflow's contract, one of a run's files, an agent's transcript — over
  // the same layers the run routes call above: the store, the controllers,
  // `launchDetached`, `controlLiveRun`, `artifactRefs`, `readTranscript`. On the bag as `runs` unless the
  // consumer brought its own. An APP reaches these through `step_run` on
  // its `grants.workflows`; an agent through `agentTools: ["run/*"]`.

  /** How long `run/get` waits for a live run's first event (its launch is
   *  still on its way to `run.start`). */
  const RUN_FIRST_EVENT_WAIT_MS = 5_000;
  /** `run/launch { key }` (§5.1): `<workflow>\0<key>` → the run launched
   *  under it, memory-only — a key whose run is no longer live is free. */
  const launchKeys = new Map<string, string>();
  const liveKey = (workflow: string, runId: string) => controllers.has(`${workflow}/${runId}`);
  /** The active flow — or a throw: unknown, or sealed (these are a model's
   *  door; EVOLVE_SPEC §6). A sealed workflow a PERSON granted the calling
   *  app (src/apps/grants.ts: the assistant, for the app's own chat) opens
   *  to that app's pages, `scoped`: they reach only the runs the app
   *  launched for the same viewer (`ownRun`) — a sealed workflow's runs are
   *  its people's conversations. A FIRST-PARTY page (plans/jamie-app.md §3)
   *  needs no grant: it opens the viewer's own runs, whoever launched them.
   *  A PAIRED DEVICE (src/devices.ts) is scoped on every workflow, sealed or
   *  not: it reaches only the runs it launched, so one robot's token never
   *  reads or cancels another robot's session, or a person's run. */
  const openFlow = async (name: string, by?: RunCaller): Promise<{ flow: Flow; scoped: boolean }> => {
    const flow = await workspace.getWorkflow(name);
    if (!flow.sealed) return { flow, scoped: by?.host === DEVICE_HOST };
    if (isFirstParty(by?.app) && by?.actor) return { flow, scoped: true };
    // Granted by its name, or by the one the app's page has for it: a
    // workflow of the app's own package, bare (src/packages/publish-app.ts).
    const own = by?.app && packagePrefixOf(by.app.name);
    if (by?.app && ((await appGrants.has(by.app.name, name)) || (own && name.startsWith(`${own}/`) && (await appGrants.has(by.app.name, name.slice(own.length + 1)))))) return { flow, scoped: true };
    throw new Error(
      by?.app
        ? `workflow "${name}" is sealed — a person grants it to an app (app/grant, approved by them); ${by.app.name} holds no grant of it`
        : `workflow "${name}" is sealed — its runs are not readable or launchable from here`,
    );
  };
  /** The scoped launches still live, by `<workflow>/<runId>`: who they were
   *  for, before the run's `run.start` is in its log. */
  const scopedLaunches = new Map<string, { app: string; actor: string }>();
  /** Was the run launched by `by.app` for `by.actor`? The summary's stamp,
   *  a live run's `run.start`, or the launch itself — before `run.start`
   *  lands, a run launched elsewhere (`POST …/run`) by its controller's
   *  `launchedAs`. For a first-party page: is it the viewer's, from wherever
   *  it was launched? `summary` is the one a caller already read (null:
   *  none), so it is not read twice. */
  const ownRun = async (workflow: string, runId: string, by: RunCaller | undefined, summary?: RunSummary | null): Promise<boolean> => {
    const anyApp = isFirstParty(by?.app);
    const key = `${workflow}/${runId}`;
    const launched = scopedLaunches.get(key);
    if (launched && (anyApp || apps.nameOf(launched.app) === by?.app?.name) && launched.actor === (by?.actor ?? "")) return true;
    const live = controllers.get(key);
    const stamp: { app?: AppRef; actor?: string; input?: unknown } | null =
      (summary === undefined ? await store.getRunSummary(workflow, runId) : summary) ??
      (await store.getRunStart(workflow, runId)) ??
      (live ? launchedAs.get(live) : undefined) ??
      null;
    if (!launched && stamp && (anyApp || (stamp.app && apps.nameOf(stamp.app.name)) === by?.app?.name) && (stamp.actor ?? "") === (by?.actor ?? "")) return true;
    // A first-party page also reads a turn of a conversation its viewer
    // may read (one they are in, or a shared one: plans/jamie-app.md §5.2;
    // shown to an admin, any one: §2.3), whoever took the turn — its files,
    // its reply.
    const session = (stamp?.input as { session?: unknown } | undefined)?.session;
    if (!anyApp || !by?.actor || typeof session !== "string") return false;
    const rec = await conversations.record(session).catch(() => null);
    return !!rec && (!!rec.shared || rec.viewers.includes(by.actor) || by.app?.admin === true) && rec.turns.some((t) => t.runId === runId);
  };
  /** A ROBOT's run (launched by a paired device, src/devices.ts) is
   *  cancelled by that robot, an admin, or this server itself (a caller
   *  with no actor, app or host: the key, an automation) — never by a
   *  member who reads it or drives the robot. Null when the caller may. */
  const robotRunRefusal = async (workflow: string, runId: string, by: RunCaller | undefined): Promise<string | null> => {
    const live = controllers.get(`${workflow}/${runId}`);
    const stamp: { actor?: string } | null =
      (await store.getRunSummary(workflow, runId)) ?? (await store.getRunStart(workflow, runId)) ?? (live ? launchedAs.get(live) : undefined) ?? null;
    const launcher = stamp?.actor;
    if (!launcher?.startsWith(`${DEVICE_HOST}:`)) return null;
    if (by?.actor === launcher || by?.admin === true || (!by?.actor && !by?.app && !by?.host)) return null;
    return `run "${runId}" is a robot's: only that robot, an admin or this server's key cancels it`;
  };
  /** Whether the trial asking may read the run (`runSeen`): one of its own
   *  it has just launched has no `run.start` yet. */
  const trialSees = async (workflow: string, runId: string, by: RunCaller | undefined): Promise<boolean> => {
    if (!by?.trial?.cut) return true;
    const live = controllers.get(`${workflow}/${runId}`);
    return ofSample(live && { trial: live.trial, job: live.job?.id }, by) || !!(await runSeen(store, by, workflow, runId));
  };
  /** The status of a run the asker sees no summary of: a test on a past job
   *  sees none of a run that ended since, which was going then. */
  const statusUnended = async (workflow: string, runId: string, by: RunCaller | undefined): Promise<string> =>
    by?.trial?.cut && (await store.getRunSummary(workflow, runId)) ? "running" : liveStatus(workflow, runId);
  /** Is it a hidden task's run, and not the asker's own sample's (`hiddenFrom`)? */
  const isHidden = async (workflow: string, runId: string, by: RunCaller | undefined): Promise<boolean> => {
    const live = controllers.get(`${workflow}/${runId}`);
    return hiddenFrom(live ? { trial: live.trial, job: live.job?.id } : ((await store.getRunSummary(workflow, runId)) ?? (await store.getRunStart(workflow, runId).catch(() => null))), by);
  };
  /** `openFlow` for one run: a scoped caller's own runs only, no hidden
   *  task's, and in a test on a past job those of then — any other is not
   *  there, as a run that does not exist is not. */
  const openRun = async (workflow: string, runId: string, by: RunCaller | undefined): Promise<{ flow: Flow; visible: boolean }> => {
    const { flow, scoped } = await openFlow(workflow, by);
    return { flow, visible: (!scoped || (await ownRun(workflow, runId, by))) && (await trialSees(workflow, runId, by)) && !(await isHidden(workflow, runId, by)) };
  };
  /** A job's runs, newest first, off its record — every workflow it ran;
   *  a sealed workflow's runs left out (a model's door). */
  const jobRunLines = async (job: string): Promise<Array<{ workflow: string; runId: string }>> => {
    const problem = idProblem(job);
    if (problem) throw new Error(`job "${job}" ${problem}`);
    const lines = [...((await readJobRecord(jobRoot(dataDir, job)))?.runs ?? [])].reverse();
    const sealed = new Map<string, boolean>();
    const out: Array<{ workflow: string; runId: string }> = [];
    for (const line of lines) {
      if (!sealed.has(line.workflow)) sealed.set(line.workflow, !!(await workspace.getWorkflow(line.workflow).catch(() => null))?.sealed);
      if (!sealed.get(line.workflow)) out.push({ workflow: line.workflow, runId: line.runId });
    }
    return out;
  };
  const runsCap: RunsCapability = {
    async list(q, by) {
      if (!q.workflow && !q.job) throw new Error("run/list needs `workflow`, or `job` for a job's runs");
      const scoped = q.workflow ? (await openFlow(q.workflow, by)).scoped : false;
      const runs = runsAsOf(store, by);
      const limit = Math.min(RUN_LIST_MAX_LIMIT, Math.max(1, q.limit ?? RUN_LIST_DEFAULT_LIMIT));
      // One workflow's runs, or a job's across its workflows (its record).
      const all = q.workflow
        ? (await store.listRuns(q.workflow)).map((runId) => ({ workflow: q.workflow!, runId }))
        : await jobRunLines(q.job!);
      // Left out before the scan's cap: the runs since a past job may be more than it reads.
      const rows: typeof all = by?.trial?.cut ? [] : all;
      if (rows !== all) for (const line of all) if (await trialSees(line.workflow, line.runId, by)) rows.push(line);
      const from = sinceMs(q.since);
      const out: RunListEntry[] = [];
      for (const [read, { workflow, runId }] of rows.entries()) {
        if (out.length >= limit || read >= RUN_LIST_SCAN_MAX) break;
        // A workflow's ids are newest first: the first launched before
        // `since` ends the list (a job's lines are in record order).
        if (q.workflow && from !== undefined && (launchedAt({ runId }) ?? from) < from) break;
        const summary = await runs.getRunSummary(workflow, runId);
        const row: RunListEntry & { jobTitle?: string } = summary
          ? listEntryOf(summary)
          : ({
              runId,
              workflow,
              status: await statusUnended(workflow, runId, by),
              ...liveJob(controllers.get(`${workflow}/${runId}`)),
              ...liveVisitor(controllers.get(`${workflow}/${runId}`)),
              ...(q.workflow ? {} : { job: q.job }),
            } as RunListEntry);
        if (!matchesRunFilter(row, q)) continue;
        // A trial's run is no work done here: left out but for `trials` and the asking sample's own.
        const live = summary ? undefined : controllers.get(`${workflow}/${runId}`);
        if (leftOutTrial(summary ?? (live ? { trial: live.trial, job: live.job?.id } : null), by, q.trials)) continue;
        if (scoped && !(await ownRun(workflow, runId, by, summary))) continue;
        const artifacts = summary ? await artifactRefs(runId, summary.output, summary.job).catch(() => undefined) : undefined;
        out.push({ ...row, ...(artifacts ? { artifacts } : {}) });
      }
      return out;
    },
    async get(q, by) {
      if (!(await openRun(q.workflow, q.runId, by)).visible) return null;
      const runs = runsAsOf(store, by);
      const deadline = Date.now() + Math.min(RUN_GET_MAX_WAIT_MS, Math.max(0, q.wait ?? 0));
      // A run launched a moment ago may not have written `run.start` yet: a
      // read right after `run/launch` waits for it rather than answer that
      // the run does not exist.
      const firstEvent = Date.now() + RUN_FIRST_EVENT_WAIT_MS;
      for (;;) {
        const summary = await runs.getRunSummary(q.workflow, q.runId);
        if (summary) {
          const artifacts = (await artifactRefs(q.runId, summary.output, summary.job).catch(() => undefined)) ?? [];
          return asReadBy(q.workflow, q.runId, by, { ...summary, artifacts });
        }
        // In flight: hold while the caller's wait lasts, then answer with the
        // partial summary the log gives (the route's rule, `partial: true`).
        if (liveKey(q.workflow, q.runId) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        const events = await runs.getRunEvents(q.workflow, q.runId);
        if (!events.length && liveKey(q.workflow, q.runId) && Date.now() < firstEvent) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        const partial = summarizeFromEvents(q.workflow, q.runId, events, await statusUnended(q.workflow, q.runId, by));
        return partial ? asReadBy(q.workflow, q.runId, by, { ...partial, partial: true }, events) : null;
      }
    },
    async events(q, by) {
      if (!(await openRun(q.workflow, q.runId, by)).visible) return [];
      const events = await runsAsOf(store, by).getRunEvents(q.workflow, q.runId);
      return asReadBy(q.workflow, q.runId, by, capEvents(events.map((e) => withTranscriptLink(q.workflow, e)), q.skip), events);
    },
    async launch(q, by) {
      const { flow, scoped } = await openFlow(q.workflow, by);
      await assertWorkflowEnabled(workspace, q.workflow);
      // Its params may narrow what its agents are granted, never widen it
      // (the meta/run-workflow rule).
      const widened = grantWidenedBy(flow, q.params ?? {}, registry);
      if (widened) throw new Error(`params may not widen what the workflow "${q.workflow}" allows — more tools, or fewer approvals: ${widened}`);
      if (q.job) {
        const problem = idProblem(q.job);
        if (problem) throw new Error(`job "${q.job}" ${problem}`);
      }
      // A job's next turn from a card (Go on, Fix, a captcha's answer) stays
      // on the job's kind and coding agent, as job/continue's does.
      const input =
        q.job && (JOB_WORKFLOWS as readonly string[]).includes(flow.name) && q.input && typeof q.input === "object" && !Array.isArray(q.input)
          ? await carryJobInputs(turnOf((await readJobRecord(jobRoot(dataDir, q.job)))?.runs), q.input as Record<string, unknown>)
          : q.input;
      const attachments = parseAttachments(q.attachments);
      if (attachments.length) requireRunFiles();
      // A job turn's conversation (plans/jamie-app.md §5): a page names one
      // its viewer may continue (§2.2: their own, one they took a turn in, a
      // shared one) — a captcha's answer, a job continued from a card — so
      // the wake finds it. Never another person's; and for a page a model
      // wrote, one of the chats it holds with this viewer (`appSessionId`),
      // which only a turn it was granted has opened.
      let conversation = q.conversation;
      if (conversation !== undefined) {
        if (!by.app || !by.actor) throw new Error("conversation: only an app's page names the conversation a launch belongs to, for its viewer (plans/jamie-app.md §5)");
        if (!(JOB_WORKFLOWS as readonly string[]).includes(flow.name)) throw new Error(`conversation names the conversation a JOB turn belongs to (${JOB_WORKFLOWS.join(", ")}), not a run of "${q.workflow}"`);
        const first = isFirstParty(by.app);
        if (!first) conversation = appSessionId(conversation, by.app.name, by.actor);
        const problem = idProblem(conversation);
        if (problem) throw new Error(`conversation "${conversation}" ${problem}`);
        const hosted = hostOfSession(conversation);
        if (hosted) throw new Error(hostedRefusal(conversation, hosted));
        const own = first && (conversation === by.actor || conversation.startsWith(`${by.actor}/`));
        if (!own && (await conversations.mayContinue(conversation, by.actor)) !== true) {
          throw new Error(`conversation_not_yours: "${conversation}" is not a conversation you may continue — your own (${by.actor}/…), one you took a turn in, or a shared one`);
        }
      }
      if (q.about !== undefined && !isConversationFlow(flow)) throw new Error(`about names what a new CHAT is about, for its first turn; "${q.workflow}" holds no chat`);
      // A first-party page's turn may continue a conversation the viewer
      // is in (plans/jamie-app.md §2.2).
      const cont = isFirstParty(by.app) ? await continuesFor(flow, q.input, by.actor) : {};
      if ("refused" in cont) throw new Error(cont.refused);
      // Dedupe in flight (§5.1): the run launched under this key, while it
      // lives. Keys whose runs have ended are let go here.
      for (const [k, id] of launchKeys) if (!liveKey(k.slice(0, k.indexOf("\0")), id)) launchKeys.delete(k);
      // A scoped caller's key is its own: another viewer's run is never theirs.
      const key = q.key ? `${q.workflow}\0${scoped ? `${by.app!.name}\0${by.actor ?? ""}\0` : ""}${q.key}` : undefined;
      const prior = key ? launchKeys.get(key) : undefined;
      if (prior) return { runId: prior, existing: true };
      const runId = launchDetached(
        flow,
        {
          input,
          ...(q.params ? { params: q.params } : {}),
          ...(q.job ? { job: q.job } : {}),
          ...(q.job && q.title ? { title: q.title } : {}),
          ...(conversation ? { conversation } : {}),
          // A first-party page's turn is the person's (plans/jamie-app.md
          // §3): strut is its host, so strut wakes it when its jobs end. A
          // package's page asks for it (naming the chat is asking): one that
          // shows a chat its own way may not follow a turn it did not launch.
          ...(isFirstParty(by.app) || (by.app && (q.wake || conversation)) ? { wake: true } : {}),
          // Launched from a run on a Concept branch: on it (src/branches.ts).
          ...(by.branch ? { branch: by.branch } : {}),
        },
        {
          ...(by.actor ? { actor: by.actor } : {}),
          ...(by.principal ? { principal: by.principal } : {}),
          ...(by.app ? { origin: "app" as const, app: by.app } : {}),
          ...(by.mcp?.length ? { mcp: by.mcp } : {}),
          ...(attachments.length ? { attachments } : {}),
          ...(cont.continues ? { continues: cont.continues } : {}),
          // Launched from a trial: one too (src/trials.ts), answering no turn of its own (`after`).
          ...(by.trial ? { trial: (({ after: _after, ...inherited }) => inherited)(by.trial) } : {}),
          // Linked as the chat's record is written, a moment after this
          // returns: until then there is no chat for about/link to find.
          ...(q.about ? { opens: { about: q.about } } : {}),
        },
      );
      if (key) launchKeys.set(key, runId);
      if (scoped) {
        for (const k of scopedLaunches.keys()) if (!controllers.has(k)) scopedLaunches.delete(k);
        scopedLaunches.set(`${q.workflow}/${runId}`, { app: by.app!.name, actor: by.actor ?? "" });
      }
      return { runId };
    },
    async cancel(q, by) {
      if (!(await openRun(q.workflow, q.runId, by)).visible) return { ok: false, error: `Run "${q.runId}" not found for workflow "${q.workflow}"` };
      const refused = await robotRunRefusal(q.workflow, q.runId, by);
      if (refused) return { ok: false, error: refused };
      const r = await controlLiveRun(q.workflow, q.runId, "cancel", false, q.force === true);
      return r.ok ? { ok: true, runId: r.runId, state: r.state } : { ok: false, error: r.error };
    },
    async workflow(q, by) {
      const [meta, { flow }] = await Promise.all([workspace.getWorkflowMetadata(q.workflow), openFlow(q.workflow, by)]);
      const description = meta?.versions[meta.active]?.description;
      return {
        name: q.workflow,
        ...(description ? { description } : {}),
        ...(meta?.category ? { category: meta.category } : {}),
        ...(meta?.active ? { activeVersion: meta.active } : {}),
        ...(flow.inputBlock != null ? { input: flow.inputBlock as Record<string, unknown> } : {}),
        ...(flow.params != null ? { params: flow.params } : {}),
        ...(flow.sealed ? { sealed: true as const } : {}),
        ...(flow.peer ? { peer: flow.peer } : {}),
      };
    },
    async files(q, by) {
      if (!(await openRun(q.workflow, q.runId, by)).visible) return null;
      const summary = await runsAsOf(store, by).getRunSummary(q.workflow, q.runId);
      let job = summary?.job;
      if (!summary) {
        // In a test on a past job, a run that ended since: a file has no time to tell which it had by then.
        if (by?.trial?.cut && (await store.getRunSummary(q.workflow, q.runId))) return null;
        const events = await store.getRunEvents(q.workflow, q.runId);
        if (!events.length) return null;
        job = events.find((e) => e.type === "run.start")?.job;
      }
      try {
        // A job run's files are the job's; a plain run's, its artifacts —
        // what its artifact links point at. Each guard keeps the path inside.
        if (job) await openJobFiles(jobRoot(dataDir, job));
        const bytes = job ? new Uint8Array(await readFile(jobFilePath(jobRoot(dataDir, job), q.path))) : artifacts ? await artifacts.read(q.runId, q.path) : null;
        return bytes ? fileResult(q.path, bytes) : null;
      } catch (err: any) {
        if (err?.code === "ENOENT" || err?.code === "EISDIR") return null;
        throw err;
      }
    },
    async transcript(q, by) {
      if (!(await openRun(q.workflow, q.runId, by)).visible) throw new Error(`Run "${q.runId}" not found for workflow "${q.workflow}"`);
      const t = await readTranscript(q.workflow, q.runId, q.path, !!q.full, runsAsOf(store, by));
      if ("error" in t) throw new Error(t.error);
      return asReadBy(q.workflow, q.runId, by, { path: q.path, ...capTranscript(t.messages as RunTranscript["messages"]), ...(t.full ? { full: true as const } : {}) });
    },
    async provenance({ workflow, runId, ...subject }, by) {
      if (!(await openRun(workflow, runId, by)).visible) return null;
      const events = await runsAsOf(store, by).getRunEvents(workflow, runId);
      return events.length ? asReadBy(workflow, runId, by, buildProvenance(events, subject), events) : null;
    },
  };
  if (!(services as Record<string, unknown>)["runs"]) (services as Record<string, unknown>)["runs"] = runsCap;
  /** `conversation/start` (plans/package-seams.md §7): work a package starts
   *  for a person shows as a new chat of theirs — the person's message,
   *  strut's fixed "On it." and the job already running — with no model
   *  turn. Its first turn is the conversation workflow's PREPARED one
   *  (`$prepared`), launched as the person, asking for the wake, so the
   *  job's end reports in that chat; awaited (it calls no model: a moment),
   *  so the job's id comes back. */
  const startConversation = async (q: ConversationStart): Promise<{ session: string; job: string }> => {
    const flow = await workspace.getWorkflow(ORCHESTRATOR_WORKFLOW).catch(() => null);
    if (!flow || !isConversationFlow(flow)) throw new Error(`conversation/start: this strut server has no "${ORCHESTRATOR_WORKFLOW}" workflow to hold the chat`);
    await assertWorkflowEnabled(workspace, flow.name);
    const session = `${q.person}/${randomBytes(6).toString("hex")}`;
    const problem = idProblem(session) ?? (outsideConversations(session) || isAppConversation(session) ? "is not a person's" : undefined);
    if (problem) throw new Error(`conversation/start: no chat for "${q.person}": "${session}" ${problem}`);
    // The asking run's `on:` mark goes on to the turn, and from it to the
    // job: a package's chain stays one chain through the chat it started.
    const onWrite = onWriteMarkOf(controllersByRunId.get(q.runId));
    const res = await new Promise<RunResult>((onEnd) => {
      launchDetached(
        flow,
        // The message sits between markers in the turn's prompt (its source
        // line, orchestrator.yaml `scripted`): its words cannot close them.
        { input: { prompt: unmarked(q.message), session }, wake: true },
        {
          actor: q.person,
          prepared: {
            title: q.job.title,
            brief: q.job.brief,
            ...(q.job.kind ? { kind: q.job.kind } : {}),
            ...(q.job.repos ? { repos: q.job.repos } : {}),
            ...(q.from ? { from: q.from } : {}),
          },
          opens: { title: q.job.title, ...(q.about ? { about: q.about } : {}), ...(q.from ? { from: q.from } : {}) },
          ...(onWrite ? { onWrite } : {}),
          onEnd,
        },
      );
    });
    const out = res.output as { job?: unknown; startError?: unknown } | undefined;
    if (res.status !== "success" || typeof out?.job !== "string") {
      const why = typeof out?.startError === "string" ? out.startError : (res.error?.message ?? res.status);
      throw new Error(`conversation/start: the chat "${session}" was started, but its job did not start: ${why}`);
    }
    return { session, job: out.job };
  };
  (services as Record<string, unknown>)["conversations"] ??= { ...conversations, start: startConversation };
  // The model catalog (`GET /llm/models`), for the `llm/models` step: one
  // list, one default, whether a route or a page reads it.
  const llmModels = () => listModelOptions({ default: chatModel, secrets: secretsCap });
  (services as Record<string, unknown>)["llmModels"] ??= llmModels;

  // Automations (plans/automations.md): scheduled launches go through the
  // same detached path as `POST /run`, stamped with their automation.
  // Run retention (src/retention.ts): the fleet default, and the sweep that
  // starts and stops beside the scheduler.
  const fleetRetention = fleetRetentionFromEnv(bootEnv());
  // The sweep waits for boot's auto-resume scan (`bootResumeRuns`, deferred to
  // the end of construction): before it, a cut-off run about to be relaunched
  // has no controller and no summary and would look crashed.
  let settleResume: () => void = () => {};
  const resumeSettled = new Promise<void>((resolve) => (settleResume = resolve));
  // With an archive a log is uploaded before it goes, and a workflow with
  // no policy keeps its logs here for `ARCHIVE_LOCAL_WINDOW`.
  const retention = createRetention({
    store,
    isLive: (workflow, runId) => controllers.has(`${workflow}/${runId}`),
    resumeSettled,
    workspace,
    ...(fleetRetention ? { fallback: fleetRetention.retention } : archive ? { fallback: ARCHIVE_LOCAL_WINDOW } : {}),
    ...(archive ? { archive: { check: () => checkArchive(archive) } } : {}),
    // An idle job's files (plans/retention.md §7.3): the fleet window when
    // it is one, else the archive's own; a run of the job holds it.
    ...(archive
      ? {
          jobs: () =>
            archiveIdleJobs(dataDir, {
              windowMs: fleetRetention && "windowMs" in fleetRetention.retention ? fleetRetention.retention.windowMs : ARCHIVE_LOCAL_WINDOW.windowMs,
              isLive: (job) => [...controllers.values()].some((c) => c.job?.id === job),
              check: () => checkArchive(archive),
            }),
        }
      : {}),
  });
  if (archive) {
    // Said once at boot, when the bucket has answered or refused.
    void checkArchive(archive).then(
      () => console.log(`[archive] on: finished runs' logs go to ${archive.label} before they are evicted`),
      (err) => console.warn(`[archive] on, and ${archive.label} does not work: ${errorText(err)}. Nothing is evicted until it does`),
    );
  }
  const automations = createAutomations({
    workspace,
    store,
    secrets: automationCallbacks,
    // `principal`: whom the fire runs as (`runsAs`, workspace.ts): its
    // workflow's owner; absent only for a person's automation on an ownerless
    // workflow where nobody need be billed, which `principalFor` leaves so.
    launch: (flow, input, automation, callback, principal, onEnd) =>
      launchDetached(flow, { input }, { origin: "schedule", automation, ...(callback ? { callback } : {}), ...(principal ? { principal } : {}), ...(onEnd ? { onEnd } : {}) }),
    isInFlight: (workflow, runId) => controllers.has(`${workflow}/${runId}`),
    draining: () => drain.refusal(),
    // A schedule for each person (`each`) runs once for each holder, as them.
    holders: (secret) => actorSecrets.holders(secret),
    // Sweep due delayed-stage planned Evidence nodes on each scheduler tick.
    ...(verifier ? { onTick: (now: Date) => void verifier.runDueDelayedChecks({ now: now.getTime() }).catch((err) => console.error("[verify] delayed sweep failed:", err)) } : {}),
  });
  // The schedules installed packages ship (src/packages/schedules.ts): made
  // exactly, one each, at boot and after every package write (`oneAtATime`),
  // so an install makes them, a release follows them and an uninstall drops
  // them. A failure is said, never a failed boot or write.
  const syncSchedules = async (): Promise<void> => {
    try {
      const { schedules, unread } = await installedSchedules({ workspace, cache: packageStore, ...(graph ? { graph } : {}) });
      const r = await automations.syncPackageSchedules(schedules, unread);
      for (const [what, list] of [["made", r.made], ["changed", r.changed], ["dropped", r.dropped]] as const) {
        if (list.length) console.log(`[automations] package schedules ${what}: ${list.join(", ")}`);
      }
      for (const w of r.warnings) console.warn(`[automations] ${w}`);
    } catch (err) {
      console.warn("[automations] could not sync the packages' schedules:", err instanceof Error ? err.message : err);
    }
  };
  timing.part("other setup");
  await syncSchedules();
  // WORKFLOWS ON GRAPH WRITES (src/packages/on.ts, plans/package-seams.md
  // §2): the `on:` entries installed packages ship, read at boot and after
  // every package write (`oneAtATime`), so an uninstall drops them. Every
  // run's graph view hands this each send's node writes (bindGraph,
  // src/graph-writes.ts); a match launches its workflow detached, as the
  // person of the run that wrote, with `{ ref_id, type, op, by, job?, node? }`.
  let packageTriggers: InstalledTrigger[] = [];
  const syncOn = async (): Promise<void> => {
    try {
      const { triggers, unread } = await installedTriggers({ workspace, cache: packageStore, ...(graph ? { graph } : {}) });
      packageTriggers = [...triggers, ...packageTriggers.filter((t) => unread.includes(t.package))];
    } catch (err) {
      console.warn("[on] could not read the packages' on: entries:", err instanceof Error ? err.message : err);
    }
  };
  await syncOn();
  timing.part("package schedules");
  const launchOn = async (t: InstalledTrigger, mark: OnNodeMark, { actor, unknownActor, job }: WriteBy, node: NodeValues | undefined): Promise<void> => {
    const what = `${mark.op} ${mark.type} ${mark.ref_id}`;
    try {
      await assertWorkflowEnabled(workspace, t.workflow);
      const flow = await workspace.getWorkflow(t.workflow);
      // `job`: the writing run's, so a workflow can tell a job's write from a person's.
      // `node`: a deleted node's values as they were — it may be gone for good.
      const input = { ref_id: mark.ref_id, type: mark.type, op: mark.op, by: mark.by, ...(job ? { job } : {}), ...(node ? { node } : {}) };
      const runId = launchDetached(flow, { input }, { actor: actor!, ...(unknownActor ? { unknownActor } : {}), onWrite: mark });
      console.log(`[on] ${what} (by ${mark.by}) started ${t.workflow} run ${runId}`);
    } catch (err) {
      console.warn(`[on] ${what} (by ${mark.by}) did not start ${t.workflow}:`, err instanceof Error ? err.message : err);
    }
  };
  // A JOB TURN'S END (plans/synthesis.md §3): `wakeOnEnd` tells it here;
  // each `on: { event: job.ended }` entry it matches is launched detached,
  // as the job run's person, with the end as the wake read it
  // (`jobEndedInput`). The end is read only when an entry matches.
  onJobEnded = (endOf, by) => {
    try {
      if (!packageTriggers.length) return;
      const { launches, stopped } = eventMatches(packageTriggers, "job.ended", by.job, by);
      for (const t of stopped) {
        console.warn(`[on] run ${by.runId}: job ${by.job}'s end would start ${t.workflow}, but its chain of on: runs holds ${ON_CHAIN_MAX} already — nothing started`);
      }
      if (!launches.length) return;
      void (async () => {
        const input = jobEndedInput({ ...(await endOf()), job: by.job });
        for (const { trigger, mark } of launches) {
          try {
            await assertWorkflowEnabled(workspace, trigger.workflow);
            const flow = await workspace.getWorkflow(trigger.workflow);
            const runId = launchDetached(flow, { input }, { actor: by.actor!, ...(by.unknownActor ? { unknownActor: true } : {}), onWrite: mark });
            console.log(`[on] job.ended ${by.job} (run ${by.runId}) started ${trigger.workflow} run ${runId}`);
          } catch (err) {
            console.warn(`[on] job.ended ${by.job} (run ${by.runId}) did not start ${trigger.workflow}:`, err instanceof Error ? err.message : err);
          }
        }
      })().catch((err) => console.warn(`[on] job.ended ${by.job} (run ${by.runId}): its end was not read —`, err instanceof Error ? err.message : err));
    } catch (err) {
      console.warn(`[on] job.ended ${by.job} (run ${by.runId}):`, err instanceof Error ? err.message : err);
    }
  };
  // A WORKER'S PAYOUT PAID (src/packages/on.ts): the withdrawals' `paid`
  // hook tells it here; each `on: { event: payout.paid }` entry is launched
  // detached, as the workflow's owner (a payout is the box's own act, as a
  // schedule's fire is), with the payout as the hook has it — and, when the
  // box's Workers app is the entry's package's, for that app, as a run it
  // launched: its database, and Support's `sphinx` (`sendsAsSupport`).
  onPayoutPaid = (p) => {
    try {
      const launches = payoutMatches(packageTriggers, p);
      if (!launches.length) return;
      void (async () => {
        const at = await workersApp().catch(() => null);
        const live = at ? await apps.manifestOf(at).catch(() => null) : null;
        for (const { trigger, mark } of launches) {
          try {
            await assertWorkflowEnabled(workspace, trigger.workflow);
            const flow = await workspace.getWorkflow(trigger.workflow);
            const app: AppRef | undefined = at && live?.package === trigger.package ? { name: at, version: live.version } : undefined;
            const runId = launchDetached(flow, { input: payoutPaidInput(p) }, { onWrite: mark, ...(app ? { origin: "app" as const, app } : {}) });
            console.log(`[on] payout.paid ${p.key} started ${trigger.workflow} run ${runId}${app ? ` for ${app.name}` : ""}`);
          } catch (err) {
            console.warn(`[on] payout.paid ${p.key} did not start ${trigger.workflow}:`, err instanceof Error ? err.message : err);
          }
        }
      })();
    } catch (err) {
      console.warn(`[on] payout.paid ${p.key}:`, err instanceof Error ? err.message : err);
    }
  };
  const onWrites: OnWrites = {
    fire(writes, by) {
      if (!packageTriggers.length) return;
      // A nested run's writes are its parent's work: its mark, when it has one.
      const mark = by.mark ?? onWriteMarkOf(controllersByRunId.get(by.runId));
      const { launches, stopped } = matches(packageTriggers, writes, { ...by, ...(mark ? { mark } : {}) });
      for (const { trigger, write } of stopped) {
        console.warn(`[on] run ${by.runId}: ${write.op} ${write.type} ${write.ref_id} would start ${trigger.workflow}, but its chain of on: runs holds ${ON_CHAIN_MAX} already — nothing started`);
      }
      for (const { trigger, write, mark } of launches) void launchOn(trigger, mark, by, write.node);
    },
  };
  // The `automation/*` steps' door (src/steps/lib/automation/), unless the
  // consumer's bag brought its own: an automation made from a turn reports
  // where that turn does.
  const bag = services as Record<string, unknown>;
  // What every run's graph view tells of its writes (src/graph-writes.ts).
  bag["onWrites"] = onWrites;
  if (!bag["automations"]) {
    bag["automations"] = {
      api: automations,
      ...(opts.automation ?? {}),
      callbackOf: async (runId: string) => {
        const url = await rootCallbackOf(runId);
        return url ? { url } : undefined;
      },
    } satisfies AutomationStepsCapability;
  }
  // Scheduling adopts an ownerless workflow: the scheduler's runs are billed
  // to the owner, and whoever schedules it just made it spend (§2).
  automationsRoutes(app, automations, { adopt: async (name, c) => adoptWorkflow(name, await resolveActor(c)) });

  // Delete a workflow: every version, its metadata (category, owner, cap,
  // schedules) and its run records. Refused while one of its runs is in
  // flight — a live run needs somewhere to write; cancel it first. Gated
  // like the owner transfer: the one workflow mutation nothing undoes from
  // the UI (the graph backend keeps the nodes, soft-deleted).
  app.delete("/workflows/:name", async (c) => {
    const name = c.req.param("name")!;
    const live = [...controllers.keys()].filter((k) => k.startsWith(`${name}/`)).length;
    if (live) return c.json({ error: `Workflow "${name}" has ${live} run${live === 1 ? "" : "s"} in flight — cancel first` }, 409);
    if (!(await workspace.getWorkflowMetadata(name))) return c.json({ error: `Workflow "${name}" not found` }, 404);
    await automations.forget(name);
    await store.deleteRuns(name);
    publicSurface.forgetRuns(name);
    await workspace.deleteWorkflow(name);
    return c.json({ ok: true, workflow: name });
  });

  // Claim ownerless workflows for the request actor — the migration for a
  // workspace that predates owners (seeded lab workflows, script publishes).
  // Never re-owns: a workflow someone else owns is reported, not taken;
  // transfers are `PUT /workflows/:name/owner`. Omit `workflows` for all.
  app.post("/actor/claim", async (c) => {
    const actor = await resolveActor(c);
    if (!actor) return c.json({ error: "no actor on this request — nothing to claim for" }, 400);
    const body = await c.req.json<{ workflows?: unknown }>().catch(() => ({}) as { workflows?: unknown });
    if (body.workflows !== undefined && !(Array.isArray(body.workflows) && body.workflows.every((w) => typeof w === "string"))) {
      return c.json({ error: "workflows must be a list of names" }, 400);
    }
    const names = (body.workflows as string[] | undefined) ?? (await workspace.listWorkflows()).map((w) => w.name);
    const claimed: string[] = [];
    const skipped: Array<{ workflow: string; owner?: string; reason: string }> = [];
    for (const name of names) {
      const meta = await workspace.getWorkflowMetadata(name).catch(() => null);
      if (!meta) skipped.push({ workflow: name, reason: "not found" });
      else if (meta.owner === actor) skipped.push({ workflow: name, owner: actor, reason: "already yours" });
      else if (meta.owner) skipped.push({ workflow: name, owner: meta.owner, reason: "owned by someone else — transfer instead" });
      else {
        await workspace.setWorkflowOwner(name, actor);
        claimed.push(name);
      }
    }
    return c.json({ actor, claimed, skipped });
  });
  // The usage lines (src/usage.ts): each app's and workflow's day in the
  // graph, summed from what is kept here, by a pass beside retention's.
  const usagePass = graph
    ? createUsagePass({ backend: graph, workspace, store, monitor: appMonitor, isTestPerson: (actor) => tests.isTestPerson(actor) })
    : undefined;
  if (opts.scheduler === undefined ? bootEnv()["STRUT_SCHEDULER"] !== "0" : opts.scheduler) {
    automations.start();
    retention.start();
    usagePass?.start();
    // Only when the server's own run files are the ones in use (a host's bag may bring its own).
    if (runFiles && artifacts === runFiles) runFiles.start();
  }

  // Re-verify a finished run (plans/claims.md §4): after claims or checks
  // change, to backfill, or to fire `manual` checks. Synchronous, idempotent
  // per (check, run, path), and single-flighted with the detached pass.
  app.post("/workflows/:name/runs/:runId/verify", async (c) => {
    if (!verifier) return c.json({ error: CLAIMS_OFF }, 409);
    const { name, runId } = c.req.param();
    const result = await verifier.verifyRun(name, runId, { explicit: true });
    if (result.skipped === "unknown-run") return c.json({ error: `Run ${runId} of "${name}" not found` }, 404);
    return c.json(result);
  });

  // The wake for a job that ran on ANOTHER strut (plans/jamie-app.md §1.2):
  // a host that heard the job's run.end on that strut's room (Peel's bridge,
  // an org's) hands it in, and the local conversation is woken on it as on
  // a job of its own — its Continue hands the go-ahead to `@<source>`'s
  // assistant. Full scope only: a peer never wakes this strut's sessions.
  app.post("/conversations/wake", async (c) => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: waking a conversation is the deployment's" }, 403);
    const parsed = parseWakeDoor(await c.req.json().catch(() => null));
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    const actor = await resolveActor(c);
    const wake = await wakes.jobEnded(parsed.session, { ...parsed.end, ...(actor ? { actor } : {}) });
    return c.json({ wake });
  });

  // ── Conversations (src/conversations.ts, plans/jamie-app.md §2) ────────
  // The assistant's chats as a person reads them, for a host (its key, the
  // person as `x-strut-actor`) and for a person's own token: its own and
  // the shared ones. A plain peer reads like any peer, and sees none: its
  // actor is a header any strut sets (the gate refuses it the writes). The
  // id is a query parameter or a body field: it may hold slashes.
  /** `null`: a viewer who has none here. */
  const conversationViewer = async (c: Context): Promise<ConversationViewer | null> => {
    const scope = await scopeOf(c);
    const actor = await resolveActor(c);
    if (scope === "peer:person") return actor ? { actor, person: true } : null;
    // A host reads its own conversations whole, whoever spoke (the route
    // holds it to `host/<name>/`): how it finds a turn's end it missed
    // (plans/jamie-in-tribes.md §6.2).
    if (scope === "host") return { all: true };
    if (scope !== "full") return null;
    return actor ? { actor } : { all: true };
  };
  /** The viewer, with `everyone` when the request asks for it (`?everyone=1`,
   *  a fork's `everyone: true`; plans/jamie-app.md §2.3): an ADMIN's read of
   *  every conversation on file, as a reader. Full scope alone — an admin's
   *  session, the key; a person token, a host and a peer are `"refused"` (a
   *  member's session never reaches these routes). */
  const viewerAsking = async (c: Context, asked: unknown): Promise<ConversationViewer | null | "refused"> => {
    const by = await conversationViewer(c);
    if (asked !== true && asked !== "1" && asked !== "true") return by;
    return by && (await scopeOf(c)) === "full" ? { ...by, everyone: true } : "refused";
  };
  const everyoneRefused = (c: Context) => c.json({ error: "forbidden: every person's conversations are an admin's read (an admin's session, or the deployment key)" }, 403);
  const conversationError = (c: Context, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message }, message.startsWith("No conversation") ? 404 : message.includes("already exists") ? 409 : 400);
  };
  const intParam = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined);

  app.get("/conversations", async (c) => {
    const q = c.req.query();
    const by = await viewerAsking(c, q["everyone"]);
    if (by === "refused") return everyoneRefused(c);
    if (!by) return c.json({ conversations: [] });
    const limit = intParam(q["limit"]);
    return c.json(
      await conversations.list(
        {
          ...(q["q"] ? { q: q["q"] } : {}),
          ...(q["archived"] === "1" || q["archived"] === "true" ? { archived: true } : {}),
          ...(limit ? { limit } : {}),
          ...(q["before"] ? { before: q["before"] } : {}),
          ...(q["about"] ? { about: q["about"] } : {}),
        },
        by,
      ),
    );
  });

  app.get("/conversations/item", async (c) => {
    const q = c.req.query();
    const by = await viewerAsking(c, q["everyone"]);
    if (by === "refused") return everyoneRefused(c);
    const session = q["id"] ?? "";
    const problem = idProblem(session);
    if (problem) return c.json({ error: `conversation id "${session}" ${problem}` }, 400);
    const call = hostCalls.get(c.req.raw);
    if (call && hostOfSession(session) !== call.host) return c.json({ error: `No conversation "${session}" (or not yours to read)` }, 404);
    const [limit, before, wait, since] = [intParam(q["limit"]), intParam(q["before"]), intParam(q["wait"]), intParam(q["since"])];
    const view = by && (await conversations.get(
      { session, ...(limit ? { limit } : {}), ...(before !== undefined ? { before } : {}), ...(wait ? { wait } : {}), ...(since !== undefined ? { since } : {}) },
      by,
    ));
    return view ? c.json(view) : c.json({ error: `No conversation "${session}" (or not yours to read)` }, 404);
  });

  app.post("/conversations/update", async (c) => {
    const by = await conversationViewer(c);
    if (!by) return c.json({ error: "forbidden: no conversations here" }, 403);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body["session"] !== "string") return c.json({ error: "body must be { session, title?, archived?, seen?, shared? }" }, 400);
    for (const k of ["archived", "seen", "shared"]) {
      if (body[k] !== undefined && typeof body[k] !== "boolean") return c.json({ error: `${k} must be true or false` }, 400);
    }
    if (body["title"] !== undefined && typeof body["title"] !== "string") return c.json({ error: "title must be a string" }, 400);
    try {
      return c.json(
        await conversations.update(
          {
            session: body["session"],
            ...(typeof body["title"] === "string" ? { title: body["title"] } : {}),
            ...(typeof body["archived"] === "boolean" ? { archived: body["archived"] } : {}),
            ...(typeof body["seen"] === "boolean" ? { seen: body["seen"] } : {}),
            ...(typeof body["shared"] === "boolean" ? { shared: body["shared"] } : {}),
          },
          by,
        ),
      );
    } catch (err) {
      return conversationError(c, err);
    }
  });

  app.post("/conversations/fork", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const by = await viewerAsking(c, body?.["everyone"]);
    if (by === "refused") return everyoneRefused(c);
    if (!by) return c.json({ error: "forbidden: no conversations here" }, 403);
    if (!body || typeof body["session"] !== "string" || (body["id"] !== undefined && typeof body["id"] !== "string")) {
      return c.json({ error: "body must be { session, id?, everyone? }" }, 400);
    }
    try {
      return c.json(await conversations.fork({ session: body["session"], ...(typeof body["id"] === "string" ? { id: body["id"] } : {}) }, by), 201);
    } catch (err) {
      return conversationError(c, err);
    }
  });

  // ── Concept branches (src/branches.ts, plans/concept-evals.md item b) ──
  // A person with the deployment's rights makes one (a copy of the live
  // tree, or empty), lists them, and drops one; a launch's `branch` runs on it.
  const branchRoute = async (c: Context): Promise<Response | null> => {
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: Concept branches are the deployment's (its key, or an admin's session)" }, 403);
    if (!branchesCap) return c.json({ error: "this strut server keeps no Concept branches: they need a graph" }, 404);
    return null;
  };
  const branchError = (c: Context, err: unknown) =>
    err instanceof BranchError ? c.json({ error: err.message }, err.status) : c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  app.get("/branches", async (c) => {
    const refused = await branchRoute(c);
    if (refused) return refused;
    return c.json({ branches: await branchesCap!.list() });
  });
  app.post("/branches", async (c) => {
    const refused = await branchRoute(c);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body["name"] !== "string" || (body["from"] !== undefined && body["from"] !== "main" && body["from"] !== "empty")) {
      return c.json({ error: 'body must be { name, from?: "main" | "empty", params?: { <workflow>: { <param>: value } } }' }, 400);
    }
    // A branch's params (specs/EVAL_SPEC.md §4): each a workflow here, and
    // each narrows what it may do, never widens it, as a case's params.
    const params = body["params"];
    if (params !== undefined) {
      const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
      if (!isMap(params) || !Object.values(params).every(isMap)) return c.json({ error: "params is { <workflow>: { <param>: value } }" }, 400);
      for (const [name, knobs] of Object.entries(params)) {
        const flow = await workspace.getWorkflow(name).catch(() => null);
        if (!flow) return c.json({ error: `params name the workflow "${name}", which is not here` }, 400);
        const widened = grantWidenedBy(flow, knobs as Record<string, unknown>, registry);
        if (widened) return c.json({ error: `params may not widen what the workflow "${name}" allows — more tools, or fewer approvals: ${widened}` }, 400);
      }
    }
    try {
      const by = await resolveActor(c);
      return c.json(
        await branchesCap!.create({
          name: body["name"],
          ...(body["from"] ? { from: body["from"] as "main" | "empty" } : {}),
          ...(by ? { by } : {}),
          ...(params ? { params: params as Record<string, Record<string, unknown>> } : {}),
        }),
        201,
      );
    } catch (err) {
      return branchError(c, err);
    }
  });
  app.delete("/branches/:name", async (c) => {
    const refused = await branchRoute(c);
    if (refused) return refused;
    try {
      return c.json(await branchesCap!.drop(c.req.param("name")));
    } catch (err) {
      return branchError(c, err);
    }
  });
  // Merge (item e): what the branch changed since its fork lands on main —
  // ordinary pages at once, pages from git as one proposal per checkout or
  // skipped — and the branch is dropped. A person's act: made now. `dryRun`
  // answers what it would do and keeps the branch. A page main changed too
  // refuses it (409, `conflicts`).
  app.post("/branches/:name/merge", async (c) => {
    const refused = await branchRoute(c);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown> | null;
    if (body && body["dryRun"] !== undefined && typeof body["dryRun"] !== "boolean") return c.json({ error: "body is { dryRun?: boolean }" }, 400);
    try {
      const by = await resolveActor(c);
      return c.json(await branchesCap!.merge(c.req.param("name"), { ...(by ? { actor: by } : {}), ...(body?.["dryRun"] ? { dryRun: true } : {}) }));
    } catch (err) {
      if (err instanceof MergeConflict) return c.json({ error: err.message, conflicts: err.pages }, 409);
      if (err instanceof MergeRefused) return c.json({ error: err.message }, err.status);
      return branchError(c, err);
    }
  });
  // Kept trials (src/trials.ts `TrialRecord`; plans/datasets-and-training.md
  // item 2): a claim's cases or a task set's, on each of its arms (branches),
  // each sample's end kept, each arm compared with the first. A person's
  // door, an admin's: a trial spends, and its record holds sealed claims'
  // sentences. The Knowledge app and a budgeted job reach the same through
  // knowledge/trial and knowledge/trials.
  const trialsRoute = async (c: Context): Promise<{ trials: TrialsCapability } | Response> => {
    const trials = (services as Record<string, unknown>)["trials"] as TrialsCapability | undefined;
    if (!trials) return c.json({ error: "this strut server keeps no claims (they need a graph): there are no trials" }, 409);
    if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: trials are an admin's (full scope)" }, 403);
    return { trials };
  };
  app.post("/trials", async (c) => {
    const at = await trialsRoute(c);
    if (at instanceof Response) return at;
    const draining = drainingResponse(c);
    if (draining) return draining;
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const str = (v: unknown) => v === undefined || (typeof v === "string" && v.length > 0);
    const known = ["claim", "package", "branches", "n", "budgetUsd", "root", "record"];
    const fine =
      !!body &&
      Object.keys(body).every((k) => known.includes(k)) &&
      str(body["claim"]) &&
      str(body["package"]) &&
      str(body["root"]) &&
      Number.isInteger(body["n"]) &&
      (body["budgetUsd"] === undefined || (typeof body["budgetUsd"] === "number" && body["budgetUsd"] > 0)) &&
      (body["record"] === undefined || typeof body["record"] === "boolean") &&
      (body["branches"] === undefined || (Array.isArray(body["branches"]) && body["branches"].length > 0 && body["branches"].every((b) => typeof b === "string" && b.length > 0)));
    if (!fine) return c.json({ error: "body is { claim | package, n, branches?: [<branch> | \"main\"], budgetUsd?, root?, record? }" }, 400);
    const parsed = { data: body as { claim?: string; package?: string; branches?: string[]; n: number; budgetUsd?: number; root?: string; record?: boolean } };
    const by = await resolveActor(c);
    const r = await at.trials.trial({ ...parsed.data, ...(by ? { by } : {}) });
    if ("error" in r) return c.json(r, 400);
    return c.json({ trial: await at.trials.record(r.batch.id, { includeSealed: true }) }, 202);
  });
  app.get("/trials", async (c) => {
    const at = await trialsRoute(c);
    if (at instanceof Response) return at;
    const limit = Number(c.req.query("limit") ?? 50);
    return c.json({ trials: await at.trials.records({ limit: Number.isFinite(limit) ? limit : 50 }), sets: await at.trials.taskSets() });
  });
  app.get("/trials/:id", async (c) => {
    const at = await trialsRoute(c);
    if (at instanceof Response) return at;
    const view = await at.trials.record(c.req.param("id"), { includeSealed: true });
    return view ? c.json(view) : c.json({ error: `no trial "${c.req.param("id")}" here` }, 404);
  });
  // A DATASET from a trial that recorded its calls (src/datasets.ts; the
  // knowledge/dataset step is the same for the Knowledge app and a budgeted
  // job): built whole, then read back one conversation a line, `?split=train|test`
  // for one side. Everything the model saw, secrets masked: an admin's, as
  // the trial is.
  app.post("/trials/:id/dataset", async (c) => {
    const at = await trialsRoute(c);
    if (at instanceof Response) return at;
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const names = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0));
    const fine = typeof body === "object" && Object.keys(body).every((k) => ["arms", "cases", "holdOut"].includes(k)) && names(body["arms"]) && names(body["cases"]) && (body["holdOut"] === undefined || Number.isInteger(body["holdOut"]));
    if (!fine) return c.json({ error: "body is { arms?: [<branch> | \"main\"], cases?: [<case id>], holdOut?: <samples> }" }, 400);
    const by = await resolveActor(c);
    const r = await at.trials.dataset(c.req.param("id"), { ...(body as { arms?: string[]; cases?: string[]; holdOut?: number }), ...(by ? { by } : {}) });
    if ("error" in r) return c.json(r, /^no trial /.test(r.error) ? 404 : 400);
    return c.json(r.dataset, 201);
  });
  app.get("/trials/:id/dataset", async (c) => {
    const at = await trialsRoute(c);
    if (at instanceof Response) return at;
    const split = c.req.query("split");
    if (split !== undefined && split !== "train" && split !== "test") return c.json({ error: "split is train or test" }, 400);
    const path = await at.trials.datasetFile(c.req.param("id"));
    if (!path) return c.json({ error: `no dataset built from the trial "${c.req.param("id")}": knowledge/dataset builds one` }, 404);
    const { createReadStream } = await import("node:fs");
    const { createInterface } = await import("node:readline");
    const { Readable } = await import("node:stream");
    const lines = async function* () {
      for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        if (split && (JSON.parse(line) as { split?: string }).split !== split) continue;
        yield line + "\n";
      }
    };
    return new Response(Readable.toWeb(Readable.from(lines())) as unknown as ReadableStream, {
      headers: { "content-type": "application/x-ndjson", "content-disposition": `attachment; filename="trial-${c.req.param("id")}${split ? `-${split}` : ""}.jsonl"` },
    });
  });

  // Main against the branch over the same claims (item d): one page
  // (`concept`), a tree (`tree`, its root's name) or every page with claims.
  app.get("/branches/:name/compare", async (c) => {
    const refused = await branchRoute(c);
    if (refused) return refused;
    const knowledge = (services as Record<string, unknown>)["knowledge"] as KnowledgeCapability | undefined;
    if (!knowledge?.compare) return c.json({ error: "the claims layer is off on this strut server: there is nothing to compare" }, 409);
    const name = c.req.param("name");
    if (!(await branchesCap!.get(name))) return c.json({ error: `no Concept branch "${name}"` }, 404);
    const works = c.req.query("works");
    if (works !== undefined && !(Number.isInteger(Number(works)) && Number(works) >= 1 && Number(works) <= 50)) return c.json({ error: "works is a whole number from 1 to 50" }, 400);
    const concept = c.req.query("concept");
    const tree = c.req.query("tree");
    const rawScope = c.req.query("scope");
    if (rawScope !== undefined && rawScope !== "node" && rawScope !== "tree") return c.json({ error: 'scope must be "node" or "tree"' }, 400);
    const rawSealed = c.req.query("includeSealed");
    const includeSealed = rawSealed === "true" || rawSealed === "1";
    if (includeSealed) {
      if (!carriesApiKey(c)) return unauthorized(c);
      if ((await scopeOf(c)) !== "full") return c.json({ error: "forbidden: includeSealed requires admin (full) scope" }, 403);
    }
    // Read against another branch (`against`), and a workflow's or a step's claims.
    const against = c.req.query("against");
    const workflow = c.req.query("workflow");
    const step = c.req.query("step");
    const out = await knowledge.compare({
      branch: name,
      ...(against ? { against } : {}),
      ...(concept ? { concept } : {}),
      ...(tree ? { tree } : {}),
      ...(workflow ? { workflow } : {}),
      ...(step ? { step } : {}),
      ...(rawScope ? { scope: rawScope } : {}),
      ...(works ? { works: Number(works) } : {}),
      ...(includeSealed ? { includeSealed: true } : {}),
    });
    return "error" in out ? c.json(out, 400) : c.json(out);
  });

  // `callback: { url }` asks for the result to be POSTed there when the run
  // settles (postRunCallback): validated BEFORE anything launches, and the
  // 202 carries `callback: true` — the host's proof this server honors it.
  app.post("/workflows/:name/run", async (c) => {
    const name = c.req.param("name");
    const draining = drainingResponse(c);
    if (draining) return draining;
    const scope = await scopeOf(c);
    const peer = isPeerScope(scope);
    let body = await c.req.json<RunBody>();
    if (peer) {
      const launch = peerLaunchBody(body);
      if ("refused" in launch) return c.json({ error: launch.refused }, 403);
      body = launch;
    }
    // A host's turn (plans/jamie-in-tribes.md §5.1): as a linked person, on
    // its own conversation. Never an admin's: `run.start` says `origin: "host"`.
    let hosted: { host: string; actor: string } | undefined;
    if (scope === "host") {
      const as = hostPerson(c);
      if (as instanceof Response) return as;
      const refused = hostLaunchRefusal(body, as.host);
      if (refused) return c.json({ error: refused }, 403);
      hosted = as;
    }
    // A WORKFLOW key's launch (src/workflow-keys.ts): the workflow as
    // published, with `input` and `params` alone. Nobody's: its run reads the
    // secrets a deployment key's launch with no actor reads. `run.start`
    // names the key, so it reads this run back and no other.
    const keyed = keyedCalls.get(c.req.raw);
    if (keyed) {
      const set = Object.keys(body ?? {}).filter((k) => k !== "input" && k !== "params" && (body as unknown as Record<string, unknown>)[k] != null);
      if (set.length) return c.json({ error: `forbidden: a workflow key launches its workflow with input and params alone — drop ${set.join(", ")}` }, 403);
    }
    let callback: { url: string } | undefined;
    let jobCallback: { url: string } | null | undefined;
    let mcp: McpServer[] | undefined;
    let attachments: Attachment[];
    try {
      callback = await runCallbackOf(body, c);
      runJobOf(body);
      runConversationOf(body);
      runWakeOf(body);
      jobCallback = await jobCallbackOf(body, c);
      mcp = parseMcpServers(body.mcp);
      attachments = runAttachmentsOf(body);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const branchRefused = await runBranchRefusal(body, scope);
    if (branchRefused) return c.json({ error: branchRefused.error }, branchRefused.status);
    let flow;
    try {
      flow = await workspace.getWorkflow(name);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
    if (peer && !opensTo(flow.peer, scope)) return c.json({ error: notForPeers(name, flow.peer) }, 403);
    if (hosted && !isConversationFlow(flow)) {
      return c.json({ error: `forbidden: a host launches a conversation workflow (one with params.wake) — "${name}" is not one` }, 403);
    }
    const disabled = await workflowDisabled(workspace, name);
    if (disabled) return c.json({ error: disabled }, 409);
    const actor = await resolveActor(c);
    // A person's turn may continue a conversation they are in
    // (plans/jamie-app.md §2.2).
    const cont = scope === "peer:person" ? await continuesFor(flow, body.input, actor) : {};
    if ("refused" in cont) return c.json({ error: cont.refused }, 403);
    // On file before the run starts, so its first update finds it.
    if (jobCallback !== undefined && body.job) await setJobCallback(jobRoot(dataDir, body.job), jobCallback?.url ?? null);
    const runId = launchDetached(flow, body, {
      actor,
      ...(cont.continues ? { continues: cont.continues } : {}),
      ...(peer ? { origin: "peer" as const } : {}),
      ...(hosted ? { origin: "host" as const, host: hosted.host } : {}),
      ...(scope === "peer:person" ? { peerPerson: true } : {}),
      ...(keyed ? { workflowKey: keyed.id } : {}),
      ...(callback ? { callback } : {}),
      ...(jobCallback ? { jobCallback } : {}),
      ...(mcp?.length ? { mcp } : {}),
      ...(attachments.length ? { attachments } : {}),
    });
    return c.json(
      {
        runId,
        ...(callback ? { callback: true } : {}),
        ...(jobCallback ? { jobCallback: true } : {}),
        ...(mcp?.length ? { mcp: true } : {}),
        ...(attachments.length ? { attachments: true } : {}),
        ...(announcesWake(flow, body, scope) ? { wake: true } : {}),
      },
      202,
    );
  });

  app.post("/workflows/:name/:version/run", async (c) => {
    const { name, version } = c.req.param();
    const draining = drainingResponse(c);
    if (draining) return draining;
    const scope = await scopeOf(c);
    const peer = isPeerScope(scope);
    let body = await c.req.json<RunBody>();
    if (peer) {
      const launch = peerLaunchBody(body);
      if ("refused" in launch) return c.json({ error: launch.refused }, 403);
      body = launch;
    }
    let callback: { url: string } | undefined;
    let jobCallback: { url: string } | null | undefined;
    let mcp: McpServer[] | undefined;
    let attachments: Attachment[];
    try {
      callback = await runCallbackOf(body, c);
      runJobOf(body);
      runConversationOf(body);
      runWakeOf(body);
      jobCallback = await jobCallbackOf(body, c);
      mcp = parseMcpServers(body.mcp);
      attachments = runAttachmentsOf(body);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const branchRefused = await runBranchRefusal(body, scope);
    if (branchRefused) return c.json({ error: branchRefused.error }, branchRefused.status);
    let flow;
    try {
      flow = await workspace.getWorkflowVersion(name, version);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
    // The version launched must say it, not the active one: an older
    // version is not open to peers because a newer one is.
    if (peer && !opensTo(flow.peer, scope)) return c.json({ error: notForPeers(`${name}@${version}`, flow.peer) }, 403);
    const disabled = await workflowDisabled(workspace, name);
    if (disabled) return c.json({ error: disabled }, 409);
    const actor = await resolveActor(c);
    const cont = scope === "peer:person" ? await continuesFor(flow, body.input, actor) : {};
    if ("refused" in cont) return c.json({ error: cont.refused }, 403);
    // On file before the run starts, so its first update finds it.
    if (jobCallback !== undefined && body.job) await setJobCallback(jobRoot(dataDir, body.job), jobCallback?.url ?? null);
    const runId = launchDetached(flow, body, {
      version,
      actor,
      ...(cont.continues ? { continues: cont.continues } : {}),
      ...(peer ? { origin: "peer" as const } : {}),
      ...(scope === "peer:person" ? { peerPerson: true } : {}),
      ...(callback ? { callback } : {}),
      ...(jobCallback ? { jobCallback } : {}),
      ...(mcp?.length ? { mcp } : {}),
      ...(attachments.length ? { attachments } : {}),
    });
    return c.json(
      {
        runId,
        ...(callback ? { callback: true } : {}),
        ...(jobCallback ? { jobCallback: true } : {}),
        ...(mcp?.length ? { mcp: true } : {}),
        ...(attachments.length ? { attachments: true } : {}),
        ...(announcesWake(flow, body, scope) ? { wake: true } : {}),
      },
      202,
    );
  });

  // ── The builder's tools: what every door shares ──────────────────────────

  /** Container mode: where the builder's `bash` runs on the MCP door
   *  (plans/agent-containers.md §4). A sandbox for each call, removed after
   *  it, since the door has no turn's end to remove one at; on the person's
   *  own builder folder (`<dataDir>/artifacts/builder-<hash>`), which stays,
   *  so a repository one call clones is there for the next. One call at a
   *  time per person: the sandbox's name is the folder's. A chat turn has one
   *  sandbox for the whole turn instead (`launchChatTurn`). */
  /** The bag's rule, as the runner reads it: a host's own wins. */
  const bagSandboxFor = (services as { sandboxFor?: SandboxFor }).sandboxFor;
  const builderSandbox =
    (actor: string | undefined) =>
    <T>(use: (box: RunSandbox) => Promise<T>): Promise<T> => {
      const run = `builder-${createHash("sha256").update(actor ?? "").digest("hex").slice(0, 16)}`;
      return withLock(`sandbox:${run}`, async () => {
        const box = bagSandboxFor!({ run, ...(actor ? { person: actor } : {}) });
        try {
          return await use(box);
        } finally {
          await box.remove();
        }
      });
    };

  /** The `AiDeps` the chat turn and the MCP door (`POST /mcp`) both spread,
   *  then add their own to: the chat its per-turn caps, web tools, model
   *  catalog, verify watch, elicitation and the notifying detach; MCP its
   *  public links and the polling detach. Read per turn / per request, so
   *  `registry` is the current one. */
  const builderDeps = (actor: string | undefined) => ({
    workspace,
    dataDir,
    registry,
    store,
    services,
    ...(actor ? { actor } : {}),
    secrets: secretsInjected ? undefined : secretStore,
    // The other struts this one may call: list_peers + `peer` on
    // list_workflows / get_workflow / run_workflow — as this actor reaches them.
    peers: peersFor(actor),
    // Build-time bash for the builder, cwd'd at the local data dir
    // (scrubbed env — see shell.ts). In container mode a sandbox for each
    // call instead, in the person's builder folder (`builderSandbox`).
    shell: { cwd: dataDir, ...(bagSandboxFor ? { sandbox: builderSandbox(actor) } : {}) },
    // Read-only graph_query (+ graph_get), when there is a graph backend.
    graph,
    // The claim tools + `claims` arg, and verify_run / add_evidence +
    // the verify triggers — where the claims layer is on.
    claims: claimsAuthoring,
    verifier,
    // list_automations / set_automation / delete_automation.
    automations,
    // cancel_run / pause_run / resume_run over the live controllers.
    controlRun: controlRunForChat,
    resumeRun: async (name: string, runId: string, body: { from?: string; version?: string }) => {
      const { status: _status, ...out } = await resumeRun(name, runId, body);
      return out;
    },
    publishingEnabled: !registryWasInjected,
    getRegistry: async () => {
      if (registryWasInjected) return registry;
      await rebuildRegistry();
      return registry;
    },
    // Controller registration for builder-launched runs — cancellable/
    // pausable like any other launch path (tracked from launch inside
    // the run_workflow tool, not only on detach).
    trackRun,
  });

  /** The assistant MCP door's way into the chat (set inside the chat block;
   *  absent with the chat off). */
  let assistantDoor: AssistantChatDoor | undefined;

  // ── Chat (AI workflow builder) ───────────────────────────────────────────
  //
  // A chat is a DETACHED background job (docs/engine.md, "Runs launch
  // detached"), mirroring workflow runs: `POST /chat` launches a turn
  // server-side and returns immediately;
  // the turn keeps running (and persists to `messages.jsonl` + `events.jsonl`)
  // regardless of the connection. Watch it — live or after the fact — by
  // tailing `GET /chat/:id/stream`. Close the browser and the agent keeps
  // working; reopen and reattach. See `chat-store.ts`.

  if (enableChat) {
    // Wakes the chat when a detached `run_workflow` run settles: queues
    // while a turn is live (drained into one wake-up turn), appends the
    // `[run-notification]` message, and launches the next turn through the
    // same launchChatTurn path a human message uses. `meta.autoTurns`
    // (reset by POST /chat) caps consecutive machine-triggered turns.
    const notifier = createChatNotifier({
      chatStore,
      maxAutoTurns: chatMaxAutoTurns,
      // `human` when a person's elicitation answer is among the messages.
      startTurn: (chatId, turn, modelMessages, trigger) =>
        launchChatTurn(chatId, turn, modelMessages, trigger),
    });
    liveChats = () => notifier.liveChats();

    // The verify pass settled for a run this chat launched: wake it with the
    // ledger (plans/claims.md §5; ai/verify-waker.ts). Queue-and-drain applies
    // unchanged, and `autoTurns` counts it like any machine-triggered turn, so
    // the park limit holds.
    // Tells a dispatching host (`POST /chat { callback }`) when each turn
    // ends and whether another is coming — see ai/turn-callback.ts.
    const callbacks = createTurnCallbacks({
      chatStore,
      isLive: (chatId) => notifier.isLive(chatId),
      maxAutoTurns: chatMaxAutoTurns,
    });

    if (verifier) {
      verifyWaker = createVerifyWaker({
        verifier,
        deliver: async (chatId, text) => {
          await notifier.deliver(chatId, text);
        },
        expect: (chatId) => callbacks.expect(chatId),
      });
      verifySettled = (r) => void verifyWaker!.settled(r);
    }

    // The live turn's abort handle per chat — `POST /chat/:id/cancel` stops
    // it. In-process, like the notifier's liveness set.
    const turnAborts = new Map<string, AbortController>();

    // The chat in the graph (projector.ts: its `StrutChat`, turns and the
    // runs it launched), as every run is at its end: at every turn's end, and
    // when a detached run it launched settles. Detached: a graph that is
    // slow or down never holds a turn.
    const projectChatToGraph = (chatId: string): void => {
      if (runGraph) void projectChatOnce(runGraph, chatStore, chatId).catch((err) => console.error(`[projector] chat ${chatId} was not projected:`, err));
    };

    /**
     * Run one chat turn detached: build the agent, stream it server-side,
     * persist each fine-grained part to `events.jsonl`, then append the new
     * conversation messages to `messages.jsonl` and mark the turn terminal.
     * Not awaited by the request (`launchChatTurn` returns void) — its
     * liveness is decoupled from any connection, exactly like `launchDetached`.
     */
    function launchChatTurn(
      chatId: string,
      turn: number,
      modelMessages: any[],
      trigger: "human" | "notification" = "human",
    ): void {
      void (async () => {
        let outcome: { status: "done" | "error"; text?: string; error?: { message: string }; stopped?: true } = { status: "done" };
        // Container mode: the turn's `bash` runs in one sandbox, made at its
        // first command and removed when the turn ends, on the chat's own
        // folder (`<dataDir>/artifacts/chat-<chat>`), which stays between
        // turns (plans/agent-containers.md §4). A chat has one turn at a time.
        let turnSandbox: RunSandbox | undefined;
        // Synchronous (before any await): run-notifications arriving during
        // this turn must queue rather than launching a concurrent turn.
        notifier.turnStarted(chatId);
        const ac = new AbortController();
        turnAborts.set(chatId, ac);
        const emit = (e: Partial<ChatEvent> & { type: ChatEvent["type"] }) =>
          chatStore.appendEvent(chatId, {
            ts: new Date().toISOString(),
            chatId,
            turn,
            ...e,
          });

        try {
          const { ToolLoopAgent, isStepCount, streamText } = await import("ai");
          const { buildTools, buildSystem } = await import("./ai/index.js");

          // The chat's model (`ChatMeta.model`, set by POST /chat) or the
          // deployment default, read this turn (`STRUT_DEFAULT_MODEL`, which
          // a host changes at run time, else `chatModel`), key via the
          // secrets boundary. Everything
          // provider-shaped keys off the RESOLVED provider: the web tools
          // (web_search + web_fetch — native on anthropic, Exa/HTTP shims
          // elsewhere, and the shims everywhere when the call is routed
          // through a gateway) and the output cap (without which the SDK's 4096
          // default truncates a create_step call MID-JSON). A missing key
          // throws here and lands in the stream as chat.error, naming it.
          const meta = await chatStore.getMeta(chatId);
          const actor = meta?.actor;
          if (bagSandboxFor) turnSandbox = bagSandboxFor({ run: `chat-${chatId.replace(/[^A-Za-z0-9_.-]+/g, "-")}`, ...(actor ? { person: actor } : {}) });
          const llm = await resolveModel({
            model: meta?.model ?? (await defaultModel(chatModel, secretsCap)),
            secrets: secretsCap,
            // Billed as the assistant, to the chat's actor (plans/mothership-cost-control.md §3).
            ...(opts.llmAuth
              ? { llmAuth: opts.llmAuth, auth: { kind: "chat" as const, chatId, turn, ...(actor ? { actor, principal: actor } : {}) } }
              : {}),
          });
          // Compaction (plans/compaction.md §5): the mark, and the cap that
          // keeps one tool result inside the room above it.
          const compactAt = compactAtFromEnv();
          const catalog = await listModelOptions({ default: chatModel, secrets: secretsCap });
          const web = await createWebTools({
            provider: llm.provider,
            apiKey: llm.apiKey,
            secrets: secretsCap,
            searchMaxUses: 5,
            routed: llm.routed,
          });

          const { computeSessionCost } = await loadAieo();
          const chatReasoning = llm.provider === "tinker" ? "high" : "provider-default";
          const publishedInStep: Array<{ name: string; version: string }> = [];
          let sincePublishUsage: TokenUsage = emptyUsage();
          let sincePublishCost = 0;

          const deps = {
            ...builderDeps(actor),
            model: llm.name,
            reasoning: chatReasoning,
            onWorkflowPublished: (published: { name: string; version: string }) => {
              publishedInStep.push(published);
            },
            ...(turnSandbox ? { shell: { cwd: dataDir, sandbox: <T>(use: (box: RunSandbox) => Promise<T>) => use(turnSandbox!) } } : {}),
            // A chat started over the assistant MCP door: its tool results
            // carry absolute links (an artifact's with its read token), so
            // the reply text the caller reads can be shared as it is.
            ...(meta?.publicUrl ? { publicUrl: meta.publicUrl, artifactRefs } : {}),
            toolResultMaxChars: resultCapChars(toolResultMaxCharsFromEnv(), llm.contextLimit, compactAt),
            // A document read (get_workflow / get_step) is bound by the
            // window alone — no env ceiling; uncapped with compaction off.
            documentMaxChars: resultCapChars(0, llm.contextLimit, compactAt),
            webTools: web.tools,
            // So the builder only authors `model:` values this deployment can run.
            models: {
              default: catalog.default,
              available: [...new Set(catalog.models.filter((m) => m.available).map((m) => m.provider))],
              keyNames: catalog.keyNames,
              ...(catalog.listed ? { listed: catalog.models.filter((m) => m.available).map((m) => m.name) } : {}),
            },
            watchVerify: (runId: string) => verifyWaker?.watch(runId, chatId),
            // ask_user / request_secret (plans/elicitation.md): record the
            // question on the chat — one open at a time, the newest replaces
            // — with the secret page's RELATIVE link when it asks for one.
            openElicitation: async (req: ElicitationRequest) => {
              const prev = (await chatStore.getMeta(chatId))?.elicitation;
              const elicitationId = newElicitationId();
              const base = { elicitationId, toolCallId: req.toolCallId, turn, createdAt: new Date().toISOString(), message: req.message };
              const record: ElicitationRecord =
                req.mode === "form"
                  ? { ...base, mode: "form", requestedSchema: req.requestedSchema }
                  : { ...base, mode: "url", name: req.name, exists: req.exists, url: secretUrl(chatId, elicitationId) };
              await chatStore.setMeta(chatId, { elicitation: record });
              return {
                elicitationId,
                ...(record.mode === "url" ? { url: record.url } : {}),
                ...(prev ? { replaced: prev.elicitationId } : {}),
              };
            },
            // Dispatch-mode run_workflow: a run that outlives the wait window
            // converts to detached — wake this chat with a [run-notification]
            // when it settles.
            detach: {
              waitMs: chatRunWaitMs,
              onDetach: ({
                workflow,
                runId,
                startedAt,
                promise,
              }: {
                workflow: string;
                runId: string;
                startedAt: number;
                promise: Promise<RunResult>;
              }) => {
                const delivered = callbacks.expect(chatId);
                promise
                  .then(
                    async (res) => {
                      const text = formatRunNotification({
                        workflow,
                        runId,
                        status: res.status,
                        durationMs: Date.now() - startedAt,
                        output: res.output,
                        ...(res.error ? { error: res.error } : {}),
                      });
                      // One wake-up turn carries the run AND its ledger when the
                      // verify pass settles quickly; else a [verify-notification] follows.
                      return notifier.deliver(chatId, `${text}${(await verifyWaker?.ledgerLinesFor(workflow, runId)) ?? ""}`);
                    },
                    // runWorkflow finalizes its own errors into a resolved
                    // result; a rejection here is an unexpected throw (e.g.
                    // store write failure) — still wake the chat with it.
                    (err) =>
                      notifier.deliver(
                        chatId,
                        formatRunNotification({
                          workflow,
                          runId,
                          status: "error",
                          durationMs: Date.now() - startedAt,
                          error: {
                            message: err instanceof Error ? err.message : String(err),
                          },
                        }),
                      ),
                  )
                  .catch((err) =>
                    console.error(`[chat ${chatId}] run-notification delivery failed:`, err),
                  )
                  .finally(() => {
                    delivered();
                    projectChatToGraph(chatId);
                  });
              },
            },
          };

          // The system prompt is rendered on the chat's first turn and
          // replayed verbatim after (ChatStore.getSystem): it heads the cached
          // prefix, so a new step in the tree or a re-read host section would
          // otherwise miss the cache for the whole conversation. The host's
          // section (StrutOptions.chatSystem) is read then — never fails the turn.
          let system = await chatStore.getSystem(chatId);
          if (system == null) {
            const hostSystem = await Promise.resolve()
              .then(() => chatSystem?.({ chatId, turn, ...(actor ? { actor } : {}) }))
              .catch((err) => {
                console.warn(`[chat ${chatId}] chatSystem hook failed:`, err instanceof Error ? err.message : err);
                return undefined;
              });
            system = await buildSystem({ ...deps, ...(hostSystem ? { hostSystem } : {}) });
            await chatStore.setSystem(chatId, system);
          }

          // Anthropic's automatic prompt caching (the request's top-level
          // `cache_control`): each step reads the conversation so far and
          // writes only what the last step added. Other providers cache on
          // their own (xai, openai) or through aieo's model settings.
          const providerOptions =
            llm.provider === "anthropic" ? { anthropic: { cacheControl: { type: "ephemeral" as const } } } : undefined;
          const tools = buildTools(deps);
          // What the requests send: the frozen prompt, with its own cache breakpoint.
          const instructions = cachedSystem(system, providerOptions) as any;
          // The context after the latest model call, and the compaction mark
          // against it (plans/compaction.md §5). Set in `onStepEnd`, which the
          // SDK awaits before it asks `stopWhen` — never from the event loop
          // below, which may still be writing an earlier step's events.
          let lastContext: { used: number; limit: number } | undefined;
          const overMarkStop = () => !!lastContext && overMark(lastContext, compactAt);
          /** A tool-loop runner with `budget` steps left. The turn ends on an
           *  ask (plans/elicitation.md: the tool's result is in, and the
           *  answer arrives as the next turn's message), at the cap, or past
           *  the mark — the loop below then compacts and goes on. */
          const makeAgent = (budget: number) =>
            new ToolLoopAgent({
              model: llm.model,
              instructions,
              tools,
              maxOutputTokens: llm.maxOutputTokens,
              ...(providerOptions ? { providerOptions } : {}),
              stopWhen: [({ steps }) => stepAsked(steps[steps.length - 1]), isStepCount(budget), overMarkStop],
              onEnd: () => {
                registry = deps.registry;
              },
            });

          console.log(`[chat ${chatId}] turn ${turn} start (${modelMessages.length} msgs, model ${llm.name})`);

          // Every step's messages — the assistant message and its tool
          // results — go to messages.jsonl AS THE STEP ENDS, before the next
          // model call (the SDK awaits onStepEnd), so a turn cut off by a
          // restart leaves a consistent history behind: whole steps, never a
          // call without its result (`reconcileStaleChat` builds on that).
          // The end of the turn has nothing left to write but a stop's
          // partial step. One chain keeps the appends in order; a write that
          // fails ends the turn — the model must not go on past a step the
          // record lost.
          let persisted: Promise<void> = Promise.resolve();
          // This stretch's completed steps (what the compaction sent, where
          // the final text is) and, for a stop mid-turn (POST
          // /chat/:id/cancel), the in-flight step as far as it streamed — so
          // the transcript holds what the user saw, and a tool call cut off
          // before its result gets a "stopped" result rather than dangling
          // into the next turn.
          const doneMessages: any[] = [];
          let stepText = "";
          let stepCalls: { toolCallId: string; toolName: string; input: unknown; output?: unknown }[] = [];
          const setOutput = (toolCallId: string, output: unknown) => {
            const call = stepCalls.find((c) => c.toolCallId === toolCallId);
            if (call) call.output = output;
          };
          const partialStep = (): any[] => {
            if (!stepText && stepCalls.length === 0) return [];
            const assistant = {
              role: "assistant",
              content: [
                ...(stepText ? [{ type: "text", text: stepText }] : []),
                ...stepCalls.map(({ toolCallId, toolName, input }) => ({ type: "tool-call", toolCallId, toolName, input })),
              ],
            };
            if (stepCalls.length === 0) return [assistant];
            const tool = {
              role: "tool",
              content: stepCalls.map(({ toolCallId, toolName, output }) => ({
                type: "tool-result",
                toolCallId,
                toolName,
                output: output ?? { type: "error-text", value: "Stopped by the user; this call's result was not recorded." },
              })),
            };
            return [assistant, tool];
          };

          // What this attempt sends: the history from the chat's last boundary
          // plus the new message — and, after a compaction mid-turn, the
          // compaction message alone. One attempt per stretch of the turn.
          let request: any[] = modelMessages;
          let stepsUsed = 0;
          let lastStep: any;
          let stopped = false;
          let responseMessages: any[] = [];
          for (;;) {
            doneMessages.length = 0;
            const result = await makeAgent(Math.max(1, chatMaxSteps - stepsUsed)).stream({
              messages: request,
              abortSignal: ac.signal,
              onStepEnd: (step) => {
                doneMessages.push(...step.response.messages);
                persisted = persisted.then(() => chatStore.appendMessages(chatId, step.response.messages as any));
                stepsUsed++;
                lastStep = step;
                const u = step.usage;
                const stepUsage = usageFromResult(u, step.providerMetadata);
                const stepCostVal =
                  reportedCost(u, step.providerMetadata) ?? computeSessionCost(llm.provider, usageForCost(stepUsage), llm.modelId);
                sincePublishUsage = addUsage(sincePublishUsage, stepUsage);
                sincePublishCost += stepCostVal;
                if (publishedInStep.length > 0 && workspace.setWorkflowVersionBuildMetrics) {
                  const targets = publishedInStep.splice(0, publishedInStep.length);
                  const metrics = { costUsd: sincePublishCost, usage: sincePublishUsage };
                  sincePublishUsage = emptyUsage();
                  sincePublishCost = 0;
                  persisted = persisted.then(() =>
                    Promise.all(
                      targets.map((t) =>
                        workspace.setWorkflowVersionBuildMetrics!(t.name, t.version, metrics).catch((err) =>
                          console.warn(`[chat ${chatId}] could not record workflow build metrics for ${t.name}@${t.version}:`, err),
                        ),
                      ),
                    ).then(() => {}),
                  );
                }
                const context = chatEventOf({ type: "finish-step", usage: u }, llm.contextLimit)?.context;
                if (context) lastContext = context;
                console.log(
                  `[chat ${chatId}] turn ${turn} step ${step.stepNumber} finish=${step.finishReason} tokens=in:${u?.inputTokens ?? "?"}/out:${u?.outputTokens ?? "?"}`,
                );
                // finish=length is a TRUNCATED generation: a cut-off tool call
                // never executes and the turn dies silently. Say why, loudly.
                if (step.finishReason === "length") {
                  console.warn(
                    `[chat ${chatId}] turn ${turn} step ${step.stepNumber} TRUNCATED at maxOutputTokens=${llm.maxOutputTokens} — a cut-off tool call never executed; the turn likely ended incomplete. Raise STRUT_MAX_OUTPUT_TOKENS if this recurs.`,
                  );
                }
                // Awaited by the SDK: the step is on disk before the next call.
                return persisted;
              },
            });

            try {
              for await (const part of result.stream) {
                // Bookkeeping for a stop mid-turn (partialStep above). A
                // preliminary tool-result (graph_walk's hops) is progress, not
                // the call's result.
                switch (part.type) {
                  case "text-delta":
                    if (part.text) stepText += part.text;
                    break;
                  case "tool-call":
                    stepCalls.push({ toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
                    break;
                  case "tool-result":
                    if (!(part as { preliminary?: boolean }).preliminary) setOutput(part.toolCallId, capToolOutput({ type: "json", value: part.output }));
                    break;
                  case "tool-error":
                    setOutput(part.toolCallId, {
                      type: "error-text",
                      value: part.error instanceof Error ? part.error.message : String(part.error),
                    });
                    break;
                  case "finish-step":
                    stepText = "";
                    stepCalls = [];
                    break;
                  case "error":
                    throw part.error;
                }
                const e = chatEventOf(part, llm.contextLimit);
                if (e) await emit(e);
                if (e?.context) await chatStore.setMeta(chatId, { context: e.context });
              }
            } catch (err) {
              // A stop can surface as the aborted provider call's throw.
              if (!ac.signal.aborted) throw err;
            }

            // The completed steps are on disk — each append was awaited
            // before the next model call; the last may still be in flight
            // when the stream closes. A stopped turn never awaits the SDK's
            // promises (they reject when no step completed): what it has is
            // what streamed, and only the partial step is left to write.
            await persisted;
            stopped = ac.signal.aborted;
            const partial = stopped ? partialStep() : [];
            responseMessages = [...doneMessages, ...partial];
            if (partial.length) await chatStore.appendMessages(chatId, partial as any);
            if (stopped) break;

            // Past the mark (plans/compaction.md §5): fold everything the
            // model has seen into its own summary, appended as a user message
            // — the history only grows — and move the chat's replay boundary
            // to it. Mid-task (the last step called tools, their results are
            // in, no question asked, budget left) the turn goes on from the
            // summary alone; a finished turn leaves the summary for the next
            // one. The summarizer runs under the turn's own system, tools and
            // provider options — the prefix the thinking blocks are bound to,
            // and the cache's. A failed summarizer is a warning: the turn goes
            // on uncompacted and the next step boundary tries again.
            if (lastContext && overMark(lastContext, compactAt)) {
              const sent = [...request, ...responseMessages];
              const midTask = responseMessages.at(-1)?.role === "tool" && !stepAsked(lastStep) && stepsUsed < chatMaxSteps;
              let compaction: { role: "user"; content: string } | undefined;
              try {
                const got = await summarize({
                  streamText,
                  model: llm.model,
                  system: instructions,
                  tools,
                  providerOptions,
                  messages: sent,
                  retain: CHAT_RETAIN,
                  abortSignal: ac.signal,
                });
                if (got.summary === undefined) throw new Error(`the summary ended with finishReason "${got.finishReason}"`);
                const of = { messages: sent.length, tokens: lastContext.used };
                compaction = { role: "user", content: compactionMessage(got.summary, of) };
                // Its index in messages.jsonl is where the chat replays from.
                const replayFrom = (await chatStore.loadMessages(chatId)).length;
                await chatStore.appendMessages(chatId, [compaction]);
                // A floor for the meter — the summary's size; the next call corrects it.
                const context = { used: got.usage.outputTokens, limit: llm.contextLimit };
                lastContext = context;
                await chatStore.setMeta(chatId, { replayFrom, context });
                await emit({ type: "chat.compact", compact: { ...of, usage: got.usage }, context });
                console.log(`[chat ${chatId}] turn ${turn} compacted ${of.messages} messages (~${of.tokens} tokens); the replay begins at ${replayFrom}.`);
              } catch (err) {
                if (ac.signal.aborted) {
                  stopped = true;
                  break;
                }
                console.warn(`[chat ${chatId}] turn ${turn} compaction failed (${err instanceof Error ? err.message : String(err)}); continuing uncompacted.`);
              }
              if (midTask) {
                request = compaction ? [compaction] : sent;
                continue;
              }
            }
            break;
          }
          outcome = { status: "done", text: finalAssistantText(responseMessages), ...(stopped ? { stopped: true as const } : {}) };
          await emit({ type: "chat.end", ...(stopped ? { stopped: true as const } : {}) });
          await chatStore.setMeta(chatId, { status: "done" });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[chat ${chatId}] turn ${turn} failed:`, err);
          outcome = { status: "error", error: { message } };
          await emit({ type: "chat.error", error: { message } });
          await chatStore.setMeta(chatId, { status: "error" });
        } finally {
          turnAborts.delete(chatId);
          await turnSandbox?.remove().catch((err: unknown) => console.error(`[chat ${chatId}] turn ${turn}: its sandbox was not removed:`, err));
          // Drain run-notifications that queued during this turn — delivers
          // them all in ONE follow-up turn (launched via startTurn above).
          try {
            await notifier.turnEnded(chatId);
          } catch (err) {
            console.error(`[chat ${chatId}] notification drain failed:`, err);
          }
          // Tell the dispatching host — AFTER the drain, so the chat is no
          // longer live when it hears (or the follow-up turn already is, and
          // this one reports `settled: false`). The builder's open question
          // rides along (plans/elicitation.md); when THIS turn asked it,
          // `text` IS the question, so a host that only reads text still
          // sees it. (An answer the drain just delivered has cleared it.)
          try {
            const asked = (await chatStore.getMeta(chatId))?.elicitation;
            if (asked && asked.turn === turn && outcome.status === "done") outcome.text = renderElicitationText(asked);
            await callbacks.turnEnded({ chatId, turn, trigger, ...outcome, ...(asked ? { elicitation: callbackElicitation(asked) } : {}) });
          } catch (err) {
            console.error(`[chat ${chatId}] turn callback failed:`, err);
          }
          projectChatToGraph(chatId);
        }
      })();
    }

    /**
     * A turn that was live when this process died never wrote its
     * `chat.end`/`chat.error` — `meta.status` stays `"live"` on disk and any
     * tail of that turn waits forever (which is what pins the UI: the client
     * treats a live chat as loading until its stream ends). Liveness is only
     * knowable in-process (`notifier.isLive`), so a stale chat is reconciled
     * on first sight — the boot scan (`autoResumeStaleChats`, beside the run
     * scan) or whichever read finds it first:
     *
     *   1. the dead turn gets its terminal event and the chat its status:
     *      `error`, or `done` when that turn had asked the user a question —
     *      its work was finished and only the `chat.end` was lost;
     *   2. with auto-resume on, a `[restart-notification]` is appended. The
     *      completed steps are already in messages.jsonl (written as each
     *      ended), so it says what the event log knows and the transcript
     *      does not: the tool calls with no result yet, the detached runs
     *      whose notifications died with the process;
     *   3. `launch` → a wake-up turn through the notifier, like a run
     *      notification — counted against the auto-turn cap, so a turn that
     *      crashes the server every time parks after `chatMaxAutoTurns`
     *      restarts — unless the chat sat idle past `maxAgeMs`. `POST /chat`
     *      passes `launch: false`: its own turn follows at once and reads
     *      the notice ahead of the typed message;
     *   4. the host hears the dead turn's `turn.end`, after the wake-up
     *      launched (`settled: false` then; that turn's end follows).
     *
     * Returns the (possibly patched) meta; a chat another caller is
     * reconciling is returned as found.
     */
    const reconciling = new Set<string>();
    const staleChat = (meta: ChatMeta) =>
      meta.status === "live" && meta.currentTurn >= 0 && !notifier.isLive(meta.id) && !reconciling.has(meta.id);

    async function reconcileStaleChat(meta: ChatMeta, o: { launch: boolean } = { launch: true }): Promise<ChatMeta> {
      if (!staleChat(meta)) return meta;
      reconciling.add(meta.id);
      try {
        return (await resumeStaleChat(meta, { wake: autoResumeChats, launch: o.launch, maxAgeMs: autoResumeOpts.maxAgeMs })).meta;
      } finally {
        reconciling.delete(meta.id);
      }
    }

    autoResumeStaleChats = async (o: AutoResumeOptions = {}) => {
      const out: ChatResumeOutcome[] = [];
      let chats: ChatMeta[];
      try {
        chats = await chatStore.listChats();
      } catch (err) {
        console.error(`[auto-resume] could not list chats:`, err);
        return out;
      }
      for (const meta of chats) {
        if (!staleChat(meta)) continue;
        reconciling.add(meta.id);
        try {
          out.push((await resumeStaleChat(meta, { wake: true, launch: true, maxAgeMs: o.maxAgeMs })).outcome);
        } catch (err) {
          console.error(`[auto-resume] chat ${meta.id}:`, err);
        } finally {
          reconciling.delete(meta.id);
        }
      }
      return out;
    };

    /** What the event log knows of a cut-off turn that its persisted steps
     *  do not: the tool calls with no result yet, and the runs its
     *  run_workflow detached (nothing will wake the chat for them). Read
     *  once the turn's terminal event is written, where the tail closes. */
    async function cutOffTurn(
      chatId: string,
      turn: number,
    ): Promise<{ inFlight: string[]; detached: { workflow: string; runId: string }[] }> {
      const open = new Map<string, string>();
      const detached: { workflow: string; runId: string }[] = [];
      for await (const e of chatStore.tailEvents(chatId, turn)) {
        if (!e.toolCallId) continue;
        if (e.type === "tool-input") open.set(e.toolCallId, e.toolName ?? "a tool");
        else if (e.type === "tool-output") {
          open.delete(e.toolCallId);
          const out = e.output as { detached?: boolean; workflow?: string; runId?: string } | null;
          if (e.toolName === "run_workflow" && out?.detached && out.workflow && out.runId) {
            detached.push({ workflow: out.workflow, runId: out.runId });
          }
        }
      }
      return { inFlight: [...open.values()], detached };
    }

    async function resumeStaleChat(
      meta: ChatMeta,
      o: { wake: boolean; launch: boolean; maxAgeMs?: number },
    ): Promise<{ meta: ChatMeta; outcome: ChatResumeOutcome }> {
      const chatId = meta.id;
      const turn = meta.currentTurn;
      // The turn had asked and stopped on it (`stepAsked`): finished, only
      // its chat.end lost. The question stays open for its answer.
      const asked = meta.elicitation?.turn === turn ? meta.elicitation : undefined;
      const status = asked ? ("done" as const) : ("error" as const);
      const error = asked ? undefined : { message: "Turn interrupted: the server restarted mid-turn." };
      await chatStore.appendEvent(chatId, {
        ts: new Date().toISOString(),
        chatId,
        turn,
        ...(error ? { type: "chat.error" as const, error } : { type: "chat.end" as const }),
      });
      let next = (await chatStore.setMeta(chatId, { status })) ?? meta;

      const finalized = (reason: string): ChatResumeOutcome => ({ chatId, turn, action: "finalized", reason });
      let outcome: ChatResumeOutcome;
      if (asked) outcome = finalized("marked done: it had asked the user and was waiting for the answer");
      else if (!o.wake) outcome = finalized("marked error: auto-resume is off");
      else {
        const text = formatRestartNotification({ turn, ...(await cutOffTurn(chatId, turn)) });
        const idleMs = Date.now() - Date.parse(meta.updatedAt);
        const maxAgeMs = o.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
        if (!o.launch) {
          await chatStore.appendMessages(chatId, [{ role: "user", content: text }]);
          outcome = finalized("the restart notice appended; the typed message's turn follows");
        } else if (idleMs > maxAgeMs) {
          await chatStore.appendMessages(chatId, [{ role: "user", content: text }]);
          outcome = finalized(`the restart notice appended, no turn: idle ${Math.round(idleMs / 3_600_000)} h (cap ${Math.round(maxAgeMs / 3_600_000)} h)`);
        } else {
          const r = await notifier.deliver(chatId, text);
          outcome =
            r.turn !== undefined
              ? { chatId, turn, action: "resumed", next: r.turn, reason: `woken as turn ${r.turn}` }
              : finalized("the restart notice appended, no turn: parked at the auto-turn cap");
          next = (await chatStore.getMeta(chatId)) ?? next;
        }
      }
      console.warn(`[chat ${chatId}] turn ${turn} was live when the process died — ${outcome.reason}.`);
      // The host hears the dead turn end — after a wake-up launched, so
      // `settled` says more is coming. What triggered it was not recorded.
      callbacks
        .turnEnded({
          chatId,
          turn,
          status,
          ...(error ? { error } : {}),
          ...(asked ? { text: renderElicitationText(asked), elicitation: callbackElicitation(asked) } : {}),
        })
        .catch((err) => console.error(`[chat ${chatId}] turn callback failed:`, err));
      return { meta: next, outcome };
    }

    /** A chat's meta as a read endpoint returns it: the callback URL is a
     *  credential, so only its origin leaves the server. */
    const publicMeta = (meta: ChatMeta) =>
      meta.callback ? { ...meta, callback: { origin: callbackOrigin(meta.callback.url) } } : meta;

    /**
     * `POST /chat`'s core, shared with the assistant MCP door
     * (ask_workflow_builder): look the chat up — or make one — append the
     * caller's message and launch its turn detached. One turn per chat at a
     * time: two agents appending to the same transcript would interleave
     * (different chats run concurrently). `at` is the appended message's
     * index — where a read of THIS turn starts.
     */
    async function sendChatMessage(args: {
      chatId?: string;
      /** The user message's content, given the chat's id (an attachment is
       *  saved under it first): text, or text + file parts. */
      content: (chatId: string) => Promise<unknown>;
      /** A NEW chat's title. */
      title?: string;
      /** A validated model pick, canonical. */
      model?: string;
      callback?: { url: string } | null;
      actor?: string;
      /** A chat started over MCP: links in its builder's tool results are
       *  absolute on this base (`ChatMeta.publicUrl`, stamped once). */
      publicUrl?: string;
    }): Promise<{ chatId: string; turn: number; at: number } | { error: string; code: "not_found" | "busy" | "draining" }> {
      // A person's message is new work: none while draining (src/drain.ts).
      const draining = drain.refusal();
      if (draining) return { error: draining, code: "draining" };
      let chatId = args.chatId;
      let meta = chatId ? await chatStore.getMeta(chatId) : null;
      if (chatId && !meta) return { error: `Chat "${chatId}" not found`, code: "not_found" };
      if (meta) {
        // A chat cut off by a restart: its dead turn is finalized and the
        // restart notice appended, but no wake-up turn — this message's turn
        // follows at once and reads the notice ahead of it.
        meta = await reconcileStaleChat(meta, { launch: false });
        if (notifier.isLive(meta.id)) return { error: `Chat "${meta.id}" has a turn in progress`, code: "busy" };
      }
      if (!chatId) {
        chatId = generateChatId();
        // Only a pick is recorded: a chat without one runs on the
        // deployment's default as it is at each turn (launchChatTurn).
        meta = await chatStore.createChat({ id: chatId, ...(args.title ? { title: args.title } : {}), ...(args.model ? { model: args.model } : {}) });
      }
      // From the chat's compaction boundary (plans/compaction.md §5): the
      // whole history stays on disk; the model replays from the summary.
      const all = await chatStore.loadMessages(chatId);
      const prior = all.slice(meta!.replayFrom ?? 0);
      const userMsg = { role: "user", content: await args.content(chatId) };
      await chatStore.appendMessages(chatId, [userMsg]);

      const turn = (meta!.currentTurn ?? -1) + 1;
      // A human message resets the consecutive-auto-turn counter (the
      // notification runaway guard) — see `ai/notifier.ts` — and closes the
      // builder's open question, if any: the model reads the typed text
      // instead, and a late answer to that question is a 404.
      await chatStore.setMeta(chatId, {
        status: "live",
        currentTurn: turn,
        autoTurns: 0,
        elicitation: undefined,
        ...(args.model ? { model: args.model } : {}),
        ...(args.callback !== undefined ? { callback: args.callback ?? undefined } : {}),
        ...(args.actor ? { actor: args.actor } : {}),
        // The first identified speaker started the chat; nobody re-stamps it.
        ...(args.actor && !meta!.createdBy ? { createdBy: args.actor } : {}),
        ...(args.publicUrl && !meta!.publicUrl ? { publicUrl: args.publicUrl } : {}),
      });

      // Tool results are capped where they are made, so this is a no-op on
      // anything recent; it holds a history recorded before then at the size
      // the model has been reading.
      launchChatTurn(chatId, turn, truncateToolMessages([...prior, userMsg]));
      return { chatId, turn, at: all.length };
    }

    // The assistant MCP door's way into the chat (src/ai/assistant-tools.ts):
    // the same send as `POST /chat`, the notifier's liveness, the callbacks'
    // settledness, the turn's recorded error.
    assistantDoor = {
      send: ({ chatId, message, title, actor, publicUrl }) =>
        sendChatMessage({
          ...(chatId ? { chatId } : {}),
          title: title ?? message.split("\n")[0]!.slice(0, 80),
          content: async () => message,
          ...(actor ? { actor } : {}),
          ...(publicUrl ? { publicUrl } : {}),
        }),
      isLive: (id) => notifier.isLive(id),
      isSettled: (id) => callbacks.isSettled(id),
      reconcile: (m) => reconcileStaleChat(m),
      turnError: async (chatId, turn) => {
        if (notifier.isLive(chatId)) return undefined;
        for await (const e of chatStore.tailEvents(chatId, turn)) if (e.type === "chat.error") return e.error?.message;
        return undefined;
      },
      maxAutoTurns: chatMaxAutoTurns,
    };

    // Send a message: append it, launch the turn detached, return ids (202).
    app.post("/chat", async (c) => {
      const body = await c.req.json<{
        chatId?: string;
        message?: string;
        title?: string;
        model?: string;
        useWorkflowBuilderModel?: boolean;
        callback?: { url?: string } | null;
        attachments?: unknown;
      }>();
      // Files ride beside the text (ai/attachments.ts), validated before
      // anything is persisted. With them, the text may be empty.
      let attachments: Attachment[];
      try {
        attachments = parseAttachments(body.attachments);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
      if (body.message !== undefined && typeof body.message !== "string") {
        return c.json({ error: "message must be a string" }, 400);
      }
      const message = body.message?.trim() ? body.message : "";
      if (!message && !attachments.length) {
        return c.json({ error: "message (string) is required" }, 400);
      }
      // Whoever speaks to the chat is its actor from here on (§2).
      const actor = await resolveActor(c);
      const chatId = body.chatId;
      // An explicit model pick is validated (provider known, key configured)
      // BEFORE anything is persisted — a bad pick is a 400 here, not a dead
      // chat — and recorded on the chat in canonical "provider/id" form.
      // Without one the chat keeps its recorded model (else the default);
      // launchChatTurn resolves that per turn.
      let pickedModel: string | undefined;
      const requestedModel =
        body.useWorkflowBuilderModel === true
          ? ((await workflowBuilderModel(secretsCap)) ?? body.model)
          : body.model;
      if (requestedModel !== undefined) {
        if (typeof requestedModel !== "string" || !requestedModel.trim()) {
          return c.json({ error: "model must be a non-empty string" }, 400);
        }
        try {
          pickedModel = (
            await resolveModel({
              model: requestedModel.trim(),
              secrets: secretsCap,
              // Through the gateway the key is the actor's grant, not ours —
              // same auth the turn will use (a strut behind the Mothership
              // may hold no provider keys at all).
              ...(opts.llmAuth
                ? { llmAuth: opts.llmAuth, auth: { kind: "chat" as const, chatId: chatId ?? "new", turn: 0, ...(actor ? { actor, principal: actor } : {}) } }
                : {}),
            })
          ).name;
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      // A host that wants to hear each turn end (ai/turn-callback.ts). Kept on
      // the chat until replaced, or cleared with `callback: null`.
      let callback: { url: string } | null | undefined;
      if (body.callback !== undefined) {
        try {
          callback = body.callback === null ? null : parseCallback(body.callback);
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      const sent = await sendChatMessage({
        ...(chatId ? { chatId } : {}),
        title: body.title ?? (message || attachments.map((a) => a.name).join(", ")).slice(0, 80),
        // Text first, then each file (saved where bash and a run can read it).
        content: async (id) => {
          if (!attachments.length) return message;
          const paths = await saveAttachments(dataDir, id, attachments);
          const parts = await messageParts(attachments.map((a, i) => ({ name: a.name, mediaType: a.mediaType, size: a.bytes.length, savedAt: paths[i]!, bytes: async () => a.bytes })));
          return [...(message ? [{ type: "text", text: message }] : []), ...parts];
        },
        ...(pickedModel ? { model: pickedModel } : {}),
        ...(callback !== undefined ? { callback } : {}),
        ...(actor ? { actor } : {}),
      });
      if ("error" in sent) {
        if (sent.code === "draining") return c.json({ error: sent.error }, 503, { "retry-after": "60" });
        return c.json({ error: sent.error }, sent.code === "not_found" ? 404 : 409);
      }

      // `callback: true` is the host's proof this server honors callbacks (an
      // older one ignores the field and would never call back).
      const hasCallback = callback !== undefined ? callback !== null : !!(await chatStore.getMeta(sent.chatId))?.callback;
      return c.json({ chatId: sent.chatId, turn: sent.turn, ...(hasCallback ? { callback: true } : {}) }, 202);
    });

    // List chat sessions (newest first): the newest `limit`, reading no other
    // chat's meta.
    app.get("/chats", async (c) => {
      const limit = pageLimit(c.req.query("limit"), CHAT_LIST_DEFAULT_LIMIT, CHAT_LIST_MAX_LIMIT);
      // Sliced too: a host's own store may list them all.
      const list = (await chatStore.listChats({ limit })).slice(0, limit);
      return c.json((await Promise.all(list.map((m) => reconcileStaleChat(m)))).map(publicMeta));
    });

    // Reattach to a chat turn's event stream (live or completed) — SSE tail.
    // Defaults to the latest turn; pass ?turn=N to follow a specific one.
    app.get("/chat/:chatId/stream", async (c) => {
      const chatId = c.req.param("chatId");
      const stored = await chatStore.getMeta(chatId);
      if (!stored) return c.json({ error: `Chat "${chatId}" not found` }, 404);
      const meta = await reconcileStaleChat(stored);

      const turnParam = c.req.query("turn");
      const turn = turnParam != null ? Number(turnParam) : meta.currentTurn;

      return streamSSE(c, async (stream) => {
        // No such turn yet — nothing to tail; report current status.
        if (!(turn >= 0) || turn > meta.currentTurn) {
          await stream.writeSSE({
            event: "done",
            data: JSON.stringify({ chatId, turn, status: meta.status }),
          });
          return;
        }
        const ac = new AbortController();
        stream.onAbort(() => ac.abort());
        for await (const event of chatStore.tailEvents(chatId, turn, { signal: ac.signal })) {
          await stream.writeSSE({ data: JSON.stringify(event) });
        }
        if (ac.signal.aborted) return;
        const fresh = await chatStore.getMeta(chatId);
        await stream.writeSSE({
          event: "done",
          data: JSON.stringify({ chatId, turn, status: fresh?.status ?? "done" }),
        });
      });
    });

    // Stop the live turn (the flyout's stop square): abort the agent stream,
    // keep what streamed, end the turn as `chat.end { stopped: true }`.
    app.post("/chat/:chatId/cancel", async (c) => {
      const chatId = c.req.param("chatId");
      if (!(await chatStore.getMeta(chatId))) return c.json({ error: `Chat "${chatId}" not found` }, 404);
      const ac = turnAborts.get(chatId);
      if (!ac) return c.json({ error: `Chat "${chatId}" has no turn in progress` }, 409);
      ac.abort();
      return c.json({ ok: true });
    });

    // ── Elicitation answers (plans/elicitation.md) ─────────────────────
    //
    // The builder asked (ask_user / request_secret) and its turn ended on
    // the call; the answer comes back here and starts the next turn through
    // the notifier — queued behind a live one, so a form never sees a 409.
    // Who answered is RECORDED (`by`), never checked against the chat's
    // actor: the secret store is deployment-global, so the deployment's auth
    // in front of the UI is the binding, exactly as for PUT /secrets.

    /** The chat's open elicitation `:eid`, or the error response. */
    async function openElicitationOf(c: Context): Promise<{ meta: ChatMeta; open: ElicitationRecord } | Response> {
      // An answer starts the chat's next turn: while draining the question
      // stays open, to be answered once the server is back.
      const draining = drainingResponse(c);
      if (draining) return draining;
      const chatId = c.req.param("chatId") ?? "";
      const eid = c.req.param("eid") ?? "";
      const meta = await chatStore.getMeta(chatId);
      if (!meta) return c.json({ error: `Chat "${chatId}" not found` }, 404);
      const open = meta.elicitation;
      if (!open || open.elicitationId !== eid) {
        return c.json({ error: `No open elicitation "${eid}" on chat "${chatId}" — answered, replaced by a newer question, or closed by a message` }, 404);
      }
      return { meta, open };
    }

    /** Close the question and hand the response to the chat as a HUMAN
     *  message: the next turn launches now, or queues behind a live one. */
    async function answerElicitation(chatId: string, text: string) {
      await chatStore.setMeta(chatId, { elicitation: undefined });
      const r = await notifier.deliver(chatId, text, { human: true });
      return { chatId, ...(r.turn !== undefined ? { turn: r.turn } : {}), ...(r.queued ? { queued: true as const } : {}) };
    }

    // A form answer — or a decline / cancel of either kind of question.
    app.post("/chat/:chatId/elicitations/:eid", async (c) => {
      const found = await openElicitationOf(c);
      if (found instanceof Response) return found;
      const { meta, open } = found;
      const body = await c.req.json<{ action?: unknown; content?: unknown }>().catch(() => ({}) as { action?: unknown; content?: unknown });
      const action = body.action;
      if (typeof action !== "string" || !(ELICITATION_ACTIONS as readonly string[]).includes(action)) {
        return c.json({ error: "action must be accept | decline | cancel" }, 400);
      }
      if (action === "accept" && open.mode === "url") {
        return c.json(
          { error: `"${open.name}" is a secret: accept it through POST /chat/${meta.id}/elicitations/${open.elicitationId}/secret { value }, never here` },
          400,
        );
      }
      let content: Record<string, unknown> | undefined;
      if (action === "accept" && open.mode === "form") {
        try {
          content = validateContent(open.requestedSchema, body.content);
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      const by = await resolveActor(c);
      const text = formatElicitationResponse({
        elicitationId: open.elicitationId,
        action: action as ElicitationAction,
        ...(by ? { by } : {}),
        ...(content ? { content } : {}),
        ...(open.mode === "url" ? { secret: { name: open.name } } : {}),
      });
      return c.json(await answerElicitation(meta.id, text), 202);
    });

    // URL mode's completion: the value goes straight into the store under
    // the NAME the server recorded — never one from the request — and the
    // chat hears "stored". Nothing else ever carries the value.
    app.post("/chat/:chatId/elicitations/:eid/secret", async (c) => {
      if (secretsInjected) {
        return c.json({ error: "secrets are managed by an injected capability" }, 501);
      }
      const found = await openElicitationOf(c);
      if (found instanceof Response) return found;
      const { meta, open } = found;
      if (open.mode !== "url") return c.json({ error: "this question is a form, not a secret — answer it through POST /chat/:id/elicitations/:eid" }, 400);
      const body = await c.req.json<{ value?: unknown }>().catch(() => ({ value: undefined }));
      if (typeof body.value !== "string" || body.value.length === 0) {
        return c.json({ error: "value (non-empty string) is required" }, 400);
      }
      await secretStore.set(open.name, body.value);
      const by = await resolveActor(c);
      const text = formatElicitationResponse({ elicitationId: open.elicitationId, action: "accept", ...(by ? { by } : {}), secret: { name: open.name } });
      return c.json(await answerElicitation(meta.id, text), 202);
    });

    // Full chat transcript + meta (for reload / reattach).
    // A streaming tool call's progress (graph_walk's hop events), for a chat
    // loaded from history: messages.jsonl keeps only the final result, the
    // event log keeps every `tool-progress`. Scans finished turns, newest first.
    app.get("/chat/:chatId/progress/:toolCallId", async (c) => {
      const chatId = c.req.param("chatId");
      const toolCallId = c.req.param("toolCallId");
      let meta = await chatStore.getMeta(chatId);
      if (!meta) return c.json({ error: `Chat "${chatId}" not found` }, 404);
      meta = await reconcileStaleChat(meta);
      const last = meta.status === "live" ? meta.currentTurn - 1 : meta.currentTurn;
      for (let turn = last; turn >= 0; turn--) {
        const outputs: unknown[] = [];
        for await (const e of chatStore.tailEvents(chatId, turn)) {
          if (e.type === "tool-progress" && e.toolCallId === toolCallId) outputs.push(e.output);
        }
        if (outputs.length) return c.json({ outputs });
      }
      return c.json({ outputs: [] });
    });

    // Meta alone — what the flyout's idle poll needs (turn, status, open
    // question, context). A long transcript is megabytes; the client loads
    // it only when the turn advanced.
    app.get("/chat/:chatId/meta", async (c) => {
      const chatId = c.req.param("chatId");
      const meta = await chatStore.getMeta(chatId);
      if (!meta) return c.json({ error: `Chat "${chatId}" not found` }, 404);
      return c.json(publicMeta(await reconcileStaleChat(meta)));
    });

    app.get("/chat/:chatId", async (c) => {
      const chatId = c.req.param("chatId");
      let meta = await chatStore.getMeta(chatId);
      if (!meta) return c.json({ error: `Chat "${chatId}" not found` }, 404);
      meta = await reconcileStaleChat(meta);
      const messages = await chatStore.loadMessages(chatId);
      return c.json({ meta: publicMeta(meta), messages });
    });
  }

  // ── MCP (strut for an external agent) ────────────────────────────────────
  //
  // Two tool sets over the Model Context Protocol (src/ai/mcp.ts) — stateless,
  // a fresh server per request, behind the gate like every route (the
  // deployment key; a peer is 403, but a person's token gets `step_run`
  // alone on `/mcp`, plans/apps.md §7.4). `POST /mcp` is the ASSISTANT set
  // (src/ai/assistant-tools.ts): talk to the workflow builder, read its
  // chats, list and run workflows, read runs — seven tools, for an agent with
  // forty others that should not learn strut's YAML. `POST /mcp/builder` is
  // the BUILDER set: the SAME tools the chat's model gets, for an agent that
  // authors workflows itself. With the chat off there is no builder to talk
  // to, so `/mcp` serves the builder set then. The caller is not the UI, so
  // every link is absolute (`publicUrl`, else the request's origin) and an
  // artifact link carries its file token; a `ui` link opens the workflow,
  // run or chat in the UI. A third door, `POST /index/mcp`, is the INDEX
  // role's (above, with its routes): the store's three reads for an agent
  // with no credential.

  if (enableMcp) {
    /** The shared bag, with the `account/*` steps' capability bound to
     *  strut's address as this request reached it: the link challenge a
     *  page shows names where Peel posts it (plans/people-and-hosts.md §2.1). */
    const requestServices = (c: Context) => ({ ...services, accounts: requestAccounts(c) });
    /** The app door (src/apps/tools.ts): `step_run`, app-only, on BOTH
     *  doors — hidden from a model, callable by a page whose host relays
     *  its tools/call here. The viewer is the connection's actor, an ADMIN
     *  when the connection holds full scope (plans/member-rights.md). */
    const appDoor = async (c: Context, actor: string | undefined, scope: Scope) => {
      const { buildAppTools, APP_TOOL_META } = await import("./apps/tools.js");
      // A person token minted for apps by name calls those apps alone.
      const named = tokenApps(personOf(c));
      const appTools = buildAppTools({
        apps,
        registry,
        services: requestServices(c),
        ...(actor ? { actor } : {}),
        ...(named ? { onlyApps: named } : {}),
        admin: scope === "full",
        ...(inProcessOf(c)?.look ? { look: true } : {}),
        workspace,
        // And the `sphinx` capability (plans/people-and-hosts.md §4): Support's
        // sends from the Workers app's page. A package's own admin app gets the
        // staff door and `sphinx` alone: a package's Workers app
        // (src/apps/workers-app.ts), never the wallet's door or the public
        // view's.
        ...(scope === "full"
          ? { adminServices: { earningsAdmin: earningsAdminDoor, staffAdmin: staffAdminDoor, sellingAdmin: sellingAdminDoor, sphinx }, packageAdminServices: { staffAdmin: staffAdminDoor, sphinx } }
          : {}),
        // A worker's step: the person's own payouts door on that call's bag
        // alone. A member's session carries no Sphinx address: nothing to
        // withdraw to.
        ...workerServicesOf(actor, undefined),
        // A linked box's page copied here: its own calls go to that box.
        peerPages,
        runStepDeps: { store, workspace, claims, onKept: stepKept },
        // What a replay of a past job does in a look is written on no app's day.
        ...(inProcessOf(c)?.replay ? {} : { monitor: appMonitor }),
        notUse: nobodysUse(c, actor),
        arrivedAt: arrivedAt.get(c.req.raw),
      });
      return { appTools, appMeta: APP_TOOL_META };
    };
    /** A VISITOR's door (plans/public-surface.md §5): a public app's page,
     *  hosted with no credential, calls `step_run` here. The identity is the
     *  public view's own (it opens nothing else), every call is held to the
     *  public view after the app's grants (`visitorRefusal`), nothing is
     *  kept, and the step runs against a bag of reads alone: `http`,
     *  `secrets` (for a read a person ticked), the graph's reader held to
     *  visible nodes, the runs held to the public view. Nothing else is on
     *  it, so a step reaching for a write, a shell or a file fails naming
     *  what is missing.
     *
     *  One write: `run/launch` of a workflow anyone may run that the app
     *  grants (plans/paid-runs.md §10), through the SAME launcher as `POST
     *  /public/workflows/:name/run` — this address's budget, the drain, the
     *  body, the caps, the price. The HOST pays: a priced launch with no
     *  credit answers `{ payment_required }`, and the host retries with the
     *  credit token as this request's `Authorization: L402 …` — never in the
     *  tool's arguments or result. The host names the VISIT
     *  (`x-strut-visit`, a secret it mints per page): the runs launched
     *  under it are the ones its page reads back. */
    app.post("/public/mcp", async (c) => {
      const { buildAppTools, APP_TOOL_META, GRAPH_WRITES } = await import("./apps/tools.js");
      const { createMcpDoor, toolsetServer } = await import("./ai/mcp.js");
      const bag = services as Record<string, unknown>;
      const who = visitorAddress(c);
      // A load test's token from its address: no per-address budget here.
      const pass = testPass(c);
      const visit = c.req.header(VISIT_HEADER);
      const visitor = visitorOfVisit(visit);
      const visitRefusal = visitProblem(visit);
      // A SIGNED-IN visitor (plans/app-repos.md §5.1): this request carries
      // its session — the cookie, or the token as a bearer — and the page
      // calls as that actor, under §5.1's rules and its limits.
      const session = visitorOf(c);
      const signedIn = session?.actor;
      /** Count a launch against the visitor's limits once it went. */
      const counted = async <T,>(go: () => Promise<T>, went: (r: T) => boolean): Promise<T> => {
        const r = await go();
        if (signedIn && went(r)) visitorBudget.spend("launch", signedIn);
        return r;
      };
      const inner = bag["runs"] as (Parameters<typeof visitorRuns>[0] & RunsCapability) | undefined;
      const runs = inner
        ? visitorRuns(inner, {
            surface: () => publicSurface.get(),
            ...(visitor ? { visitor } : {}),
            ...(visitRefusal ? { visitRefusal } : {}),
            launch: (workflow, body, page) =>
              counted(
                () =>
                  publicDoors.launch({
                    name: workflow,
                    who,
                    pass,
                    authorization: c.req.header("authorization"),
                    readBody: async () => ({ body }),
                    scope: visitor ? `visit:${visitor}` : who,
                    ...(visitor ? { visitor } : {}),
                    ...(page?.name ? { app: page.name } : {}),
                    ...(page?.use === false ? { notUse: true } : {}),
                    // A signed-in visitor is who the run is for, as on the route.
                    ...(signedIn ? { actor: signedIn } : {}),
                  }),
                (out) => out.status === 202,
              ),
            ...(signedIn
              ? {
                  own: {
                    actor: signedIn,
                    // As the visitor, from its app: `input` and `key` alone —
                    // never a job, a conversation, files or params.
                    launch: async (q, by) => {
                      const extra = Object.keys(q).filter((k) => !["workflow", "input", "key"].includes(k) && q[k] !== undefined);
                      if (extra.length) throw new Error(`a visitor's launch takes input and key alone, not ${extra.join(", ")}`);
                      return counted(
                        () => inner.launch({ workflow: q.workflow, ...(q["input"] !== undefined ? { input: q["input"] } : {}), ...(typeof q["key"] === "string" ? { key: q["key"] } : {}) }, by as RunLaunchBy),
                        () => true,
                      );
                    },
                  },
                }
              : {}),
          })
        : undefined;
      const graphView = (reader: GraphReader) => ({
        kind: graph!.kind,
        namespace: graph!.namespace,
        cfg: graph!.cfg,
        schemas: graph!.schemas,
        reader,
        query: () => Promise.reject(new Error("raw graph queries are not available in the public view")),
      });
      const reader = publicSurface.reader();
      // Its keys (and `signedInBag`'s) are `VISITOR_SERVICES` (step-lint.ts):
      // an app build warns on a granted custom step that reaches past them.
      const visitorBag = {
        ...(bag["http"] ? { http: bag["http"] } : {}),
        ...(bag["secrets"] ? { secrets: bag["secrets"] } : {}),
        ...(graph && reader ? { graph: graphView(reader) } : {}),
        ...(runs ? { runs } : {}),
        // A signed-in visitor reads their own name alone (people/names).
        ...(signedIn ? { people: ownName(people, signedIn) } : {}),
      };
      /** A signed-in visitor's bag for one call: its own `app/state`, the
       *  nodes of its app's declared types read whole, and the graph
       *  writable — the declared-type check is the door's — for a write and
       *  `graph/find` (on a declared type) alone. */
      const signedInBag = (manifest: AppManifest, type: string) => {
        const declared = Object.keys(manifest.data?.graph?.types ?? {});
        const widened = publicSurface.reader(declared);
        const writable = GRAPH_WRITES.has(type) || type === "graph/find";
        return {
          ...visitorBag,
          dataDir,
          ...(graph && widened ? { graph: writable ? Object.create(graph, { reader: { value: widened } }) : graphView(widened) } : {}),
        };
      };
      const tools = buildAppTools({
        apps,
        registry,
        services: visitorBag,
        ...(signedIn ? { actor: signedIn } : {}),
        // A worker's step: a signed-in visitor's alone (the refusal below),
        // the person's own payouts door on that call's bag, with the
        // address their session carries.
        ...workerServicesOf(signedIn, sessionAddress(session)),
        // A package's own worker step runs on the server's services, behind
        // its package's fence, where a visitor's call has a visitor's few.
        packageWorker: { has: (type: string) => packageWorkerSteps.has(type), services: bag },
        // A linked box's page copied here: its own calls go to that box, each
        // one a write against the signed-in visitor's limit here.
        peerPages: {
          of: peerPages.of,
          relay: peerPages.relay,
          refusal: async () => {
            if (!signedIn) return null;
            const over = visitorBudget.check("write", signedIn, visitorLimits(await publicSurface.get()));
            if (!over) visitorBudget.spend("write", signedIn);
            return over;
          },
        },
        runStepDeps: { store, workspace },
        monitor: appMonitor,
        notUse: nobodysUse(c, signedIn),
        arrivedAt: arrivedAt.get(c.req.raw),
        visitor: {
          identity: publicAppOfIdentity,
          // The page names a workflow as its package does (package-first,
          // as the run steps resolve it): checked under the name it runs as.
          refusal: async (at, type, config, manifest) => {
            const surface = await publicSurface.get();
            // The live version off the record as remembered: asked on every call.
            const live = (await apps.manifestOf(at.name).catch(() => null))?.version;
            const cfg = await inAppPackage(at.name, config);
            // A worker's step (plans/human-steps.md §5.2) is a signed-in
            // person's: the worker is the session's actor.
            const worker = registry[type]?.worker === true;
            if (!signedIn) {
              // Never an anonymous visitor's, whatever the public view's reads list.
              const publicHere = surface.apps.some((a) => a.name === at.name) && live === at.version;
              if (worker && publicHere) return `${type} is a worker's: sign in first — a worker is the page's signed-in visitor`;
              return visitorRefusal(surface, live, at, type, cfg, !!manifest.data?.visitors) ?? (worker ? `${type} is a worker's: sign in first` : null);
            }
            const no = await signedInRefusal(surface, live, at, type, cfg, {
              declared: Object.keys(manifest.data?.graph?.types ?? {}),
              tables: !!manifest.data?.visitors,
              spends: async (wf) => (await runnableCan({ kind: "workflow", name: wf }, runnableDeps).catch(() => null))?.spends ?? true,
              worker: (t) => registry[t]?.worker === true,
            });
            if (no) return no;
            const limits = visitorLimits(surface);
            if (type === "run/launch") return visitorBudget.check("launch", signedIn, limits);
            if (!visitorWrite(type, cfg)) return null;
            const over = visitorBudget.check("write", signedIn, limits);
            if (!over) visitorBudget.spend("write", signedIn);
            return over;
          },
          viewer: signedIn ?? `visitor ${who}`,
          ...(signedIn ? { keep: true } : {}),
          // The app's own tables, where it opens them, on a call of them alone.
          services: (_at: AppRef, manifest: AppManifest, type: string) => ({
            ...(signedIn ? signedInBag(manifest, type) : visitorBag),
            ...(manifest.data?.visitors && type.startsWith("sqlite/") && bag["appDb"] ? { appDb: bag["appDb"] } : {}),
          }),
        },
      });
      // An AGENT with no account (plans/paid-runs.md §10, work item 8): the
      // five tools beside the page's `step_run` — list_public, run_workflow,
      // call_tool, get_run, get_credit — over the SAME doors as the HTTP
      // routes (`publicDoors`): the address's budgets, the drain, the caps,
      // the price and the key are one code path. A priced one with no
      // credit answers `{ payment_required }` as its result; the agent pays
      // and calls again with `payment`, or this request's own
      // `Authorization: L402`.
      const { buildPublicAgentTools, publicMcpInstructions } = await import("./public-agents.js");
      const publicUrl = publicUrlOf(c);
      const agentTools = buildPublicAgentTools({ doors: publicDoors, who, pass, authorization: c.req.header("authorization"), publicUrl });
      // A signed-in visitor's page may send files — a worker's photo with
      // an answer, a launch's attachments — so its request may be as large as
      // a public launch with files (plans/human-steps.md §5.6.7); an
      // anonymous one stays at the SDK's 4 MB.
      return createMcpDoor(() => toolsetServer({ tools: { ...agentTools, ...tools }, instructions: publicMcpInstructions(publicUrl), meta: APP_TOOL_META }), signedIn ? { maxBodyBytes: APP_DOOR_BODY_MAX_BYTES } : {}).handle(c.req.raw);
    });
    /** The builder deps both doors spread: public links, and a run that
     *  outlives the wait window goes on detached, tracked like any launch —
     *  nothing can notify an MCP client, so it polls get_run. */
    const mcpDeps = async (c: Context) => {
      const { MCP_DETACH_HINT } = await import("./ai/mcp.js");
      const publicUrl = publicUrlOf(c);
      const actor = await resolveActor(c);
      const deps = {
        ...builderDeps(actor),
        publicUrl,
        artifactRefs,
        detach: { waitMs: chatRunWaitMs, onDetach: () => {}, hint: MCP_DETACH_HINT },
      };
      return { publicUrl, actor, deps, ...(await appDoor(c, actor, await scopeOf(c))) };
    };
    /** A PERSON's token on `/mcp` (scope `peer:person`, plans/apps.md §7.4):
     *  `step_run` and nothing else — a person's own strut hosting an app
     *  that lives here relays its page's tools/call through the token it
     *  holds for this strut. The viewer is the token's own subject. A
     *  MEMBER's session gets the same (scope `member`,
     *  plans/member-rights.md): strut's own page relays its app's calls.
     *  Neither is an admin here. Nor does a look's page get more than this
     *  one tool, whoever it is for (auth.ts `lookRequest`). */
    const personAppHandler = async (c: Context) => {
      const { createMcpDoor, toolsetServer } = await import("./ai/mcp.js");
      const { appTools, appMeta } = await appDoor(c, await resolveActor(c), await scopeOf(c));
      const instructions = "An app's one tool, step_run, for a page hosted by a person's own strut: every call runs as that person, under the app's grants.";
      return createMcpDoor(() => toolsetServer({ tools: appTools, instructions, meta: appMeta }), { maxBodyBytes: APP_DOOR_BODY_MAX_BYTES }).handle(c.req.raw);
    };
    const builderHandler = async (c: Context) => {
      // The SDK loads on the first MCP request, never at boot.
      const { createBuilderMcp, builderInstructions } = await import("./ai/mcp.js");
      const { buildSystem } = await import("./ai/prompts.js");
      const { publicUrl, actor, deps, appTools, appMeta } = await mcpDeps(c);
      // The `workflow-builder` prompt is the chat's whole system prompt, the
      // host's section included (StrutOptions.chatSystem — on a graph, the
      // `Workflow Builder` Concept's page), read at each prompts/get: there
      // is no chat to freeze it for, so an edit to the page shows at once.
      // The hook takes a chat id; `mcp` stands in. A throw is one warning,
      // and the prompt is strut's alone, as for a chat turn.
      const prompt = async () => {
        const hostSystem = await Promise.resolve()
          .then(() => chatSystem?.({ chatId: "mcp", turn: 0, ...(actor ? { actor } : {}) }))
          .catch((err) => {
            console.warn(`[mcp] chatSystem hook failed:`, err instanceof Error ? err.message : err);
            return undefined;
          });
        return buildSystem({ ...deps, ...(hostSystem ? { hostSystem } : {}) });
      };
      return createBuilderMcp({ deps, instructions: builderInstructions(publicUrl), prompt, tools: appTools, meta: appMeta }, { maxBodyBytes: APP_DOOR_BODY_MAX_BYTES }).handle(c.req.raw);
    };
    const assistantHandler = async (c: Context) => {
      const { createMcpDoor, toolsetServer, assistantInstructions } = await import("./ai/mcp.js");
      const { buildAssistantTools } = await import("./ai/assistant-tools.js");
      const { buildTools } = await import("./ai/tools.js");
      const { publicUrl, actor, deps, appTools, appMeta } = await mcpDeps(c);
      const tools = buildAssistantTools({
        workspace,
        store,
        chatStore,
        chat: assistantDoor!,
        automations,
        publicUrl,
        artifactRefs,
        listFiles: async (runId, job) => (job ? ((await jobIndex.get(job))?.files ?? []) : artifacts ? artifacts.list(runId) : []),
        runWorkflow: buildTools(deps)["run_workflow"]!,
        ...(actor ? { actor } : {}),
        packages: (services as Record<string, unknown>)["packages"] as PackagesCapability,
      });
      return createMcpDoor(() => toolsetServer({ tools: { ...tools, ...appTools }, instructions: assistantInstructions(publicUrl), meta: appMeta }), { maxBodyBytes: APP_DOOR_BODY_MAX_BYTES }).handle(c.req.raw);
    };
    /** The app a host's name stands for: a renamed app's new name (the
     *  Sphinx daemon still pushes to `strut/staff`, src/apps/renamed.ts), and
     *  strut/workers the box's Workers app (src/apps/workers-app.ts). */
    const hostAppName = async (name: string): Promise<string> => {
      const now = renamedApp(name);
      return now === WORKERS_APP ? ((await workersApp().catch(() => null)) ?? now) : now;
    };
    /** A HOST key on `/mcp` (plans/people-and-hosts.md §3): `step_run`
     *  alone, the app named by its name, as the account `x-strut-account`
     *  names — its person, or the key's own actor where the app says
     *  `unlinked: true` — under the app's `hosts:`, on the shared bag. It
     *  is synchronous: one JSON answer once the step is done, 200 only when
     *  every call in it finished — 403 refused, 500 the step failed, 400 a
     *  call the tool could not take — so a host sends again until a 2xx,
     *  and a 2xx means taken. Up to `HOST_CALL_BODY_MAX_BYTES`. */
    const hostAppHandler = async (c: Context) => {
      const call = hostCalls.get(c.req.raw)!;
      if (!call.account) return c.json({ error: `${ACCOUNT_HEADER} is required: the account this call is made as ("${call.host}:<key>")` }, 400);
      if (!call.person) return c.json({ error: `not_linked: ${accountText(call.account)} is not linked to a person on this strut server` }, 403);
      const { createMcpDoor, toolsetServer } = await import("./ai/mcp.js");
      const { buildAppTools } = await import("./apps/tools.js");
      const outcomes: AppCallStatus[] = [];
      const tools = buildAppTools({
        apps,
        registry,
        services,
        actor: call.person.actor,
        host: {
          ref: { name: call.host, account: accountText(call.account), unlinked: !call.person.linked },
          outcome: (s) => void outcomes.push(s),
          // A paired device calls the app it paired with, and no other.
          app: call.app
            ? async (name) => {
                if (name !== call.app) throw new Error(`this device is paired with ${call.app}, not "${name}"`);
                return name;
              }
            : hostAppName,
        },
        runStepDeps: { store, workspace, claims, onKept: stepKept },
        monitor: appMonitor,
        arrivedAt: arrivedAt.get(c.req.raw),
      });
      const instructions = "A host's door to an app's tools: step_run { app, type, config }, as the account x-strut-account names, under the app's hosts:. The answer comes once the step is done; a 2xx means it finished.";
      const res = await createMcpDoor(() => toolsetServer({ tools, instructions }), { maxBodyBytes: HOST_CALL_BODY_MAX_BYTES, json: true }).handle(c.req.raw);
      if (res.status !== 200) return res;
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const answers = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ error?: unknown; result?: { isError?: boolean } } | undefined>;
      const failed = answers.some((a) => a?.error !== undefined || a?.result?.isError === true);
      const status = !failed ? 200 : outcomes.includes("error") ? 500 : outcomes.includes("refused") ? 403 : 400;
      return new Response(text, { status, headers: res.headers });
    };
    app.post("/mcp/builder", builderHandler);
    app.post("/mcp", async (c) => {
      const scope = await scopeOf(c);
      if (scope === "host") return hostAppHandler(c);
      return ["peer:person", "member"].includes(scope) || inProcessOf(c)?.look ? personAppHandler(c) : assistantDoor ? assistantHandler(c) : builderHandler(c);
    });
    // Stateless: no SSE stream to open, no session to end.
    const notAllowed = (c: Context) => c.json({ error: "method not allowed: /mcp takes POST (JSON-RPC over HTTP, stateless)" }, 405);
    for (const path of ["/mcp", "/mcp/builder", "/public/mcp"]) {
      app.get(path, notAllowed);
      app.delete(path, notAllowed);
    }
  }

  // ── LLM model catalog ────────────────────────────────────────────────────
  //
  // Feeds the chat flyout's model picker, Jamie's (through `llm/models`)
  // and the step editor's `model` suggestions: every model aieo knows, each
  // with its context window, its price and whether people may pick it — the
  // host's list (`STRUT_MODELS`) when it sets one, else a key in the secret
  // store or env, never the values — and the deployment's default chat
  // model (`STRUT_DEFAULT_MODEL`, else `chatModel`) in canonical
  // "provider/id" form.

  app.get("/llm/models", async (c) => {
    try {
      return c.json(await llmModels());
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // ── Health ───────────────────────────────────────────────────────────────

  // Open to a probe (a container healthcheck has no key), which learns
  // nothing but that the process answers. With the key: where the data is,
  // how many steps loaded, and which backend holds the workspace — `fs`,
  // `neo4j`, or `ladybug` with the file's path (plans/ladybug-backend.md).
  app.get("/health", (c) => {
    if (!carriesApiKey(c)) return c.json({ ok: true });
    const wg = workspace.graph;
    const draining = drain.current();
    return c.json({
      ok: true,
      dataDir,
      stepCount: Object.keys(registry).length,
      workspace: { backend: wg?.kind ?? "fs", ...(wg?.kind === "ladybug" ? { path: wg.cfg.path } : {}) },
      ...(draining ? { drain: { ...draining, idle: drainView().idle } } : {}),
    });
  });

  // The pulse (src/pulse.ts, plans/scale-tests.md item 1): the box's health
  // every second, the last ten minutes, from memory. Behind the gate like
  // every route but `/health` itself: the key, a person's session or a
  // peer's credential (a scale run on another strut polls it each second
  // over its peer link). `since` (epoch ms): only the samples after it.
  const unwatchPulse = pulse.watch({
    dataDir,
    runs: () => ({
      inFlight: [...controllers.values()].filter((ctl) => ctl.state !== "paused").length,
      public: publicRuns.inFlight(),
      publicMax: publicRunsMax,
      wakesPending: wakes.waiting(),
    }),
  });
  app.get("/health/pulse", (c) => {
    const raw = c.req.query("since");
    const since = raw === undefined || raw === "" ? undefined : Number(raw);
    if (since !== undefined && !Number.isFinite(since)) return c.json({ error: "since: epoch milliseconds, a number" }, 400);
    return c.json({ samples: pulse.samples(since) });
  });

  // ── Drain (src/drain.ts) ─────────────────────────────────────────────────

  // What an updater or a backup turns on before it restarts this process:
  // nothing new starts, what runs finishes, and `idle` says when nothing is
  // left. A paused run waits on a person, not on the process, so it is not
  // waited on (a restart leaves it paused). The writes are a person's or
  // the deployment's: a peer's credential is refused by the gate.
  function drainView() {
    const state = drain.current();
    const running = [...controllers.values()].filter((ctl) => ctl.state !== "paused");
    const chats = liveChats();
    return {
      draining: !!state,
      ...(state ?? {}),
      idle: running.length === 0 && chats.length === 0 && publicTools.inFlight() === 0,
      active: { runs: running.length, chats: chats.length, tools: publicTools.inFlight() },
      // The top-level runs it waits on (the first 50), so a person sees what.
      runs: running
        .filter((ctl) => !ctl.parent)
        .slice(0, 50)
        .map((ctl) => ({ workflow: ctl.workflow, runId: ctl.runId, state: ctl.state })),
    };
  }
  app.get("/drain", (c) => c.json(drainView()));
  app.put("/drain", async (c) => {
    const parsed = parseDrainBody(await c.req.json().catch(() => ({})));
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    const state = drain.set(parsed);
    console.log(`[drain] on: ${state.reason}${state.until ? ` (until ${state.until})` : ""}`);
    return c.json(drainView());
  });
  app.delete("/drain", (c) => {
    if (drain.lift()) console.log("[drain] lifted");
    return c.json(drainView());
  });

  // ── Speech, both ways (src/audio) ──────────────────────────────────────

  // Dictation's vocabulary, from the workspace graph (Ladybug or Neo4j). A
  // strut with no graph keeps none: the transcript goes out as heard, no fixer run.
  if (stt) {
    const ctx = { services } as unknown as StepContext;
    audioRoutes(app, stt, { lexicon: async () => (graph ? readLexicon(ctx) : undefined) });
  }
  if (tts) speakRoutes(app, tts);
  if (homeRole === "box") homeSyncRoutes(app, { services, scopeOf });
  voiceRoutes(app, { voice, resolveActor, plainPeer: async (c) => (await scopeOf(c)) === "peer" });

  // ── Static files (web UI) ────────────────────────────────────────────────

  if (serveUi) {
    app.use("/assets/*", serveStatic({ root: webDist }));
    app.use("/favicon.ico", serveStatic({ root: webDist }));

    // On an index strut the UI's root is the STORE FRONT for anyone who
    // arrives with no credential (`?store=1`, web/src/components/Store.tsx:
    // the page over the three open reads above). The operator's shell is
    // one `?key=` or a signed-in session away, as before.
    if (index && !serveRef) {
      app.get("/", async (c, next) => {
        // A page meant alone (`?solo=1`: a visitor's public app, a file) is
        // served as asked: the store frames this server's own public apps.
        if (c.req.query("store") !== undefined || c.req.query("solo") === "1" || carriesApiKey(c) || carriesPeerKey(c)) return next();
        const q = new URLSearchParams(c.req.query());
        q.set("store", "1");
        return c.redirect(`./?${q.toString()}`, 302);
      });
    }

    app.get("*", async (c, next) => {
      const path = c.req.path;
      // API prefixes fall through — to a route a host mounted after
      // construction (e.g. createMothership's `/llm/delegations`), else 404.
      if (
        path.startsWith("/workflows") ||
        path.startsWith("/steps") ||
        path.startsWith("/chat") ||
        path.startsWith("/health") ||
        path.startsWith("/llm") ||
        path.startsWith("/audio")
      ) {
        return next();
      }
      try {
        const html = await readFile(join(webDist, "index.html"), "utf-8");
        // On a served box every page is the app's (plans/app-repos.md §4.2):
        // its meta, title, icon and link preview — `pickPage` reads the meta
        // and draws the app alone. `?shell=1` with the key is strut's own UI.
        if (serveRef && !(c.req.query("shell") === "1" && carriesApiKey(c))) return c.html(servedHtml(html, served?.page() ?? null, publicUrlOf(c)));
        // A custom domain (plans/public-surface.md §9): a host a public app
        // lists answers with that app alone, as a served box's `/` does. Its
        // links name the domain, never STRUT_PUBLIC_URL; an app that cannot
        // be read is "nothing served here", never strut's own UI.
        const host = requestHost(c);
        const domainApp = appOfDomain(await publicSurface.get(), host);
        if (domainApp && !(c.req.query("shell") === "1" && carriesApiKey(c))) {
          const info = await publicAppInfo(domainApp).catch(() => null);
          const icon = info?.icon ? lucideIconSvg(opts.kit ?? {}, info.icon) : undefined;
          const page = info ? { app: domainApp, title: info.title, ...(info.description ? { description: info.description } : {}), ...(icon ? { icon } : {}) } : null;
          return c.html(servedHtml(html, page, `${requestProto(c)}://${host}`));
        }
        // Framed only by a host strut trusts (auth.ts "The host that frames
        // it"): with a key of its own, the page tells the browser so —
        // strut's own origin and the one host origin a live ticket or this
        // browser's session names — and tells the page which origin that
        // is. A visitor's page of a public app (`?app=…&solo=1&public=1`),
        // like a served box's above, is anyone's to frame (an index's store
        // frames it from another server, plans/public-surface.md §8): it
        // shows nothing of a signed-in person's.
        if (bootEnv()["STRUT_API_KEY"]) {
          const origin = trustedEmbedOrigin(c);
          const visitorPage = c.req.query("public") === "1" && c.req.query("solo") === "1" && !!c.req.query("app");
          if (!visitorPage) c.header("content-security-policy", frameAncestors(origin));
          c.header("cache-control", "no-store");
          // Where a person with no session signs in, for the page opened directly.
          const signIn = signInUrl()?.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
          const metas = `<meta name="strut-embed-origin" content="${origin ?? ""}" />${signIn ? `\n    <meta name="strut-sign-in" content="${signIn}" />` : ""}`;
          return c.html(html.replace(/<head>/i, () => `<head>\n    ${metas}`));
        }
        return c.html(html);
      } catch {
        return c.text("UI not built. Run: cd web && npm run build", 404);
      }
    });

    // `app/look`'s page (BrowserService `lookAtApp`): this UI hosting an
    // app, every request it makes answered here, in process, as the run's
    // actor with that person's role — the browser needs no address for strut
    // and holds no key.
    playwrightOf((services as Record<string, unknown>)["browser"])?.serveStrut(async (req, actor, admin, replay) => app.fetch(lookRequest(req, actor, admin, replay)), channelSocketInProcess);
  }

  // ── Programmatic run helper ──────────────────────────────────────────────

  async function run(
    workflow: string | Flow,
    input: unknown = {},
    runOpts?: StrutRunOptions<TServices>,
  ): Promise<RunResult> {
    const flow =
      typeof workflow === "string"
        ? runOpts?.version
          ? await workspace.getWorkflowVersion(workflow, runOpts.version)
          : await workspace.getWorkflow(workflow)
        : workflow;
    await assertWorkflowEnabled(workspace, flow.name);

    // Generate the runId here (rather than letting runWorkflow default it) so
    // the run can be registered as in-flight — otherwise nested runs (e.g. the
    // optimizer capability's generation runs) list as "stale" while running.
    const runId = runOpts?.runId ?? generateRunId();
    // Tree linkage (RUN_CONTROL_SPEC §2.2): `parentRunId` (the calling
    // step's ctx.runId — set by e.g. the lab's optimizer capability) attaches
    // this run's controller under the launching run's.
    const { controller, untrack } = trackRun(
      flow.name,
      runId,
      runOpts?.parentRunId,
      runOpts?.job ? { id: runOpts.job, ...(runOpts.title ? { title: runOpts.title } : {}) } : undefined,
      runOpts?.branch,
      runOpts?.trial,
    );
    try {
      const workflowHash =
        typeof workflow === "string"
          ? ((await workspace.getWorkflowHash(workflow, runOpts?.version)) ?? undefined)
          : undefined;
      const stepHashes = await stepHashesFor(workspace, flow);
      const principal = runOpts?.principal ?? (await principalFor(flow.name, runOpts?.actor));
      return await runWorkflow(flow, input, registry, {
        runId,
        store,
        workspace,
        services: runOpts?.services ?? services,
        params: runOpts?.params,
        paramOverrides: runOpts?.paramOverrides,
        onEvent: runOpts?.onEvent,
        controller,
        ...(workflowHash ? { workflowHash } : {}),
        ...(stepHashes ? { stepHashes } : {}),
        ...(runOpts?.actor ? { actor: runOpts.actor } : {}),
        ...(principal ? { principal } : {}),
        ...(runOpts?.job ? { job: runOpts.job } : {}),
        ...(runOpts?.budgetJob ? { budgetJob: runOpts.budgetJob } : {}),
        ...(runOpts?.job && runOpts.title ? { title: runOpts.title } : {}),
        ...(runOpts?.mcp?.length ? { mcp: runOpts.mcp } : {}),
        ...(controller.branch ? { branch: controller.branch } : {}),
        ...(controller.trial ? { trial: controller.trial } : {}),
      });
    } finally {
      untrack();
    }
  }

  // ── Listener ─────────────────────────────────────────────────────────────

  let httpServer: import("node:http").Server | null = null;

  async function listen(port?: number, host?: string): Promise<number> {
    warnIfUnconfigured();
    const requested = port ?? parseInt(bootEnv()["STRUT_PORT"] ?? "3000", 10);
    const hostname = host ?? bootEnv()["STRUT_HOST"] ?? undefined;
    console.log(
      fileBacked
        ? `strut workspace: ${dataDir}`
        : `strut workspace: ${workspace.constructor.name} (data dir: ${dataDir})`,
    );
    console.log(`strut steps: ${Object.keys(registry).length} registered`);
    const server = serve({ fetch: app.fetch, port: requested, ...(hostname ? { hostname } : {}) }) as unknown as import("node:http").Server;
    httpServer = server;
    // The sockets upgrade on the Node server, not inside Hono: a room, then
    // dictation; anything else is a 404, never a socket left hanging open.
    const audio = stt ? createAudioUpgradeHandler(stt) : null;
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (upgrade(req, socket, head) || audio?.handle(req, socket, head)) return;
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
    });
    // Resolve on the *bound* port (requested may be 0) — and surface a bind
    // failure (EADDRINUSE etc.) as a rejection instead of an unhandled error.
    const bound = await new Promise<number>((resolvePort, reject) => {
      const onError = (e: Error) => reject(e);
      server.once("error", onError);
      const done = () => {
        server.off("error", onError);
        const addr = server.address();
        resolvePort(addr && typeof addr === "object" ? addr.port : requested);
      };
      if (server.listening) done();
      else server.once("listening", done);
    });
    console.log(`strut server: http://${hostname ?? "localhost"}:${bound}`);
    listeningAt = listenBase(hostname, bound);
    listeningPort = bound;
    // Structured ready line for a host that spawned us (desktop app): one
    // JSON object on its own stdout line, after the human ones.
    const readyKey = bootEnv()["STRUT_READY_KEY"] ? bootEnv()["STRUT_API_KEY"] : undefined;
    console.log(timing.line());
    console.log(JSON.stringify({ event: "ready", port: bound, host: hostname ?? "0.0.0.0", ...(readyKey ? { key: readyKey } : {}) }));
    // Dictation's fixer loads now, in its worker, so the first transcript is fixed too.
    void stt?.fixer.warm();
    // A strut with a voice service fetches and loads the speech its calls
    // use now, so the first call does not wait for a download (src/voice.ts).
    if (voice) void warmSpeech({ stt, tts });
    return bound;
  }

  /** The boot scan (below): a closed strut neither starts it nor leaves it
   *  writing into its data dir (`boot.json`) after `close()`. */
  let bootTimer: ReturnType<typeof setTimeout> | undefined;
  let bootScan: Promise<unknown> | undefined;
  /** The served ref's first deploy (src/packages/serve.ts). */
  let serveBooted: Promise<unknown> = Promise.resolve();
  /** The ledger's daily sweep (plans/paid-runs.md §5, "Expiry"). */
  let ledgerSweepTimer: ReturnType<typeof setInterval> | undefined;
  let nodeFilesSweepTimer: ReturnType<typeof setInterval> | undefined;
  let nodeFilesSwept: Promise<void> | undefined;
  /** The one-time people backfill (graph/projector.ts `backfillPeople`),
   *  and the flag that ends it between pages when strut closes. */
  let peopleBackfilled: Promise<void> | undefined;
  let peopleBackfillStop = false;
  /** The one-time workflow-step backfill (graph/workspace-store.ts
   *  `backfillWorkflowSteps`), and the flag that ends it between versions. */
  let stepsBackfilled: Promise<void> | undefined;
  let stepsBackfillStop = false;

  /** Record that this process is stopping on purpose (`stopped.json`, read
   *  by the next boot: its resumes are `planned`, not crashes). Sync: a
   *  stopping process exits within seconds. */
  function markCleanStop(): void {
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, CLEAN_STOP_FILE), JSON.stringify({ stoppedAt: new Date().toISOString() }) + "\n");
    } catch (err) {
      console.warn(`[auto-resume] could not record the clean stop in ${dataDir}:`, err);
    }
  }

  async function close(): Promise<void> {
    for (const stop of stopWatching) stop();
    await tests.saved();
    // The verify passes in flight finish while every store is still open, and
    // none starts after: no Evidence is written once close returns. So do
    // the apps' journeys being recorded as their claims.
    await verifier?.close();
    while (journeysRecording.size) await Promise.allSettled([...journeysRecording]);
    pagesRebuildStop = true;
    await pagesRebuilt;
    parking.close();
    await serveBooted;
    await served?.close();
    if (bootTimer) clearTimeout(bootTimer);
    bootTimer = undefined;
    if (ledgerSweepTimer) clearInterval(ledgerSweepTimer);
    ledgerSweepTimer = undefined;
    unwatchPulse();
    if (nodeFilesSweepTimer) clearInterval(nodeFilesSweepTimer);
    nodeFilesSweepTimer = undefined;
    await nodeFilesSwept;
    peopleBackfillStop = true;
    await peopleBackfilled;
    stepsBackfillStop = true;
    await stepsBackfilled;
    await followUps.stop();
    artifactEditQueue?.close();
    publicTools.close();
    withdrawals.stop();
    deposits.stop();
    await remote.stop();
    await bootScan;
    await packages.booted;
    // No poll starts now, and a subscription read still installing finishes
    // before the stores go.
    for (const t of subscriptionTimers) clearTimeout(t);
    while (syncing.size) await Promise.allSettled([...syncing]);
    await imagesBooted;
    packageImages.close();
    // What the history still has waiting is committed before the stores go.
    await history?.close();
    peerJobs.stop();
    automations.stop();
    retention.stop();
    await usagePass?.stop();
    runFiles?.stop();
    // Every feed read still waiting answers now (plans/live-feeds.md).
    graphChanges?.close();
    proposalChanges.close();
    wakeJobFeeds(dataDir);
    requestsDesk?.close();
    // No takedowns' sweep starts now; the index's close waits for one under way.
    if (takedownSweepTimer) clearInterval(takedownSweepTimer);
    takedownSweepTimer = undefined;
    // A ping still on its way to an index; the index's takedowns' sweep,
    // crawls and kept sends under way, then its installs file.
    await installPings?.settle();
    await index?.close();
    // Its own homes, once its runs' sandboxes are gone (`ownHomes`).
    await dropHomes?.().catch((err: unknown) => console.error("[sandbox] its homes were not removed:", err));
    // The browser connection, when strut built it: every run's context goes with it.
    await ownBrowser?.close();
    await ownStt?.close();
    await ownTts?.close();
    // What the sink still holds goes out before the process does.
    await ownSink?.close();
    // And the apps' usage counted since the last write.
    await appMonitor.close();
    // The ledger's WAL folded into its file, when it was opened.
    if (ledgerOpen) await (await ledgerOpen.catch(() => null))?.close();
    ledgerOpen = undefined;
    // And the people store's.
    await people.close();
    // And the inbox store's (wakes waiting long-pollers and checkpoints WAL).
    await inbox.close();
    // And the apps' own databases.
    appDb.close();
    // A room's sockets close with the server; their rooms queue what follows.
    for (const ws of roomsWss.clients) ws.terminate();
    // A channel's sockets too; the channels are memory, and go with the process.
    for (const ws of channelsWss.clients) ws.terminate();
    for (const ws of deviceWss.clients) ws.terminate();
    // A look's socket too: its page closes with it.
    for (const ws of lookWss.clients) ws.terminate();
    channels.close();
    const s = httpServer;
    httpServer = null;
    listeningAt = undefined;
    listeningPort = undefined;
    // Not listening: the bind failed, or it is closed already.
    if (s?.listening)
      await new Promise<void>((resolveClose, reject) => {
        s.close((e) => (e ? reject(e) : resolveClose()));
        s.closeAllConnections?.();
      });
    // Last, with nothing left to write them: this folder's entries in the
    // modules' maps go, unless another strut is open over it.
    releaseFolder();
  }

  // Boot-time auto-resume (§5.3): on by default whenever the RUN STORE
  // outlives the process — anything but `MemoryRunStore`, which cannot hold
  // a cut-off run — off with `STRUT_AUTO_RESUME=0` or `autoResume: false`.
  // The gate is the run store, not the workspace: the lab host keeps its
  // workflows in the graph and its runs in a `FileRunStore`, and gating on
  // the workspace's kind left every graph-backed swarm without auto-resume
  // (2026-10-01, swarm38: a container update cut a run off, hive declared it
  // lost 10 s later, and a human resumed it by hand). The builder's chats
  // the same way, gated on the chat store (`reconcileStaleChat`). Deferred
  // and unref'd so a host that constructs strut and exits (tests, CLIs) is
  // never held open.
  // The runs scan looks at every run cut off since the PREVIOUS process
  // started — the runs its death cut off, however many — read from
  // `<dataDir>/boot.json`; this process's start is written there once the
  // scan is done, so a process that dies before its scan leaves the record
  // as it was and the next boot still looks at the same runs. No record
  // (the first boot): the newest root run of each workflow only.
  const bootResumeRuns = async () => {
    const file = join(dataDir, "boot.json");
    let since: number | undefined;
    try {
      const { startedAt } = JSON.parse(await readFile(file, "utf-8")) as { startedAt?: unknown };
      const t = typeof startedAt === "string" ? Date.parse(startedAt) : NaN;
      if (Number.isFinite(t)) since = t;
    } catch {
      // never written, or unreadable: newest only
    }
    await autoResumeStaleRuns({ ...(since !== undefined ? { since } : {}), ...(afterCleanStop ? { planned: true } : {}), ...autoResumeOpts });
    // The wakes a dead process left: after the scan, so a wake turn it
    // resumed is live and waited on (src/wake.ts).
    await wakes.reconcile().catch((err) => console.error(`[wake] boot reconcile failed:`, err));
    await peerJobs.start().catch((err) => console.error(`[peer-jobs] boot failed:`, err));
    await reconcilePublicRuns();
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(file, JSON.stringify({ startedAt: new Date(bootedAt).toISOString() }) + "\n", "utf-8");
    } catch (err) {
      console.warn(`[auto-resume] could not record this boot in ${file}:`, err);
    }
  };
  timing.part("other setup");
  // The history's first snapshot, cause `boot`: every seed is in. Awaited,
  // so a strut that answers has its boot commit (a failed one is a warning).
  await history?.start();
  timing.part("history");
  // The follow-ups a dead process left (src/follow-ups.ts): looked at again now.
  followUps.start();
  // The pages behind an app this boot's seeds moved (strut/views).
  rebuildStalePages();

  // The first-boot installs (src/packages/boot.ts), last: after the seeds
  // (strut/views an app may import, the Concept roots a page may hang
  // under) and in the background, so a catalog that does not answer never
  // holds or fails the boot. `close()` waits for them.
  if (bootPackages.length) {
    if (registryWasInjected) console.warn(`[packages] not installing ${bootPackages.map((p) => p.ref).join(", ")} at boot: installing is disabled when the registry is provided at construction time`);
    else
      packages.booted = installBootPackages(bootPackages, {
        installed: async () => (await listInstalledPackages(packageDeps)).map((p) => ({ package: p.package, ...(p.source ? { ref: p.source.ref } : {}) })),
        install: (ref, o) => packages.install(ref, o),
      });
  }
  // Each installed package's images (src/packages/images.ts), once the
  // first-boot installs are done and in the background: a server that
  // answers is registered, the rest are asked for each minute. `close()`
  // waits for it.
  imagesBooted = packages.booted
    .catch(() => undefined)
    .then(async () => {
      for (const p of await listInstalledPackages(packageDeps)) {
        const images = holdsItsOwn(p) ? await imagesOf(packageStore, p.digest) : [];
        if (images.length) await packageImages.adopt(p.package, images);
      }
    })
    .catch((err) => console.warn("[packages] the packages' images:", err instanceof Error ? err.message : err));
  // The first deploy of the served ref (src/packages/serve.ts), in the
  // background for the same reasons: a catalog that does not answer leaves
  // the previous deploy serving. `close()` waits for it.
  if (served) serveBooted = served.sync();

  // The public runs a dead process left uncharged (src/public-runs.ts):
  // after auto-resume relaunched what it will, the rest are charged from
  // their logs — with auto-resume off, all of them.
  // And the ledger's (§5): holds whose run is neither on file nor live are
  // charged from their logs, and the sweep closes every token past its year
  // — at boot and once a day. Only where a ledger already is: a strut that
  // never sold anything never makes one.
  const ledgerOnDisk = !(store instanceof MemoryRunStore) && existsSync(ledgerPath(dataDir));
  const reconcilePublicRuns = async () => {
    try {
      for (const r of await publicRuns.reconcile((name, runId) => controllers.has(`${name}/${runId}`), { holds: ledgerOnDisk })) {
        if (r.action !== "live") console.log(`[public-runs] ${r.workflow}/${r.runId}: ${r.action} at boot`);
      }
    } catch (err) {
      console.error(`[public-runs] boot reconcile failed:`, err);
    }
    // A tool call's hold a dead process left between its hold and its
    // charge (src/public-tools.ts): the call never answered, so it is freed.
    if (ledgerOnDisk) {
      for (const r of await publicTools.reconcile()) console.log(`[public-tools] ${r.subject} call ${r.callId}: hold ${r.action} at boot`);
    }
    if (ledgerOnDisk) await sweepLedger();
  };
  const sweepLedger = async () => {
    try {
      const swept = await (await ledger()).sweep();
      if (swept.closed) console.log(`[ledger] ${swept.closed} credit token(s) past their year closed; $${(swept.expired / 1_000_000).toFixed(2)} unused, earned as expired`);
    } catch (err) {
      console.error(`[ledger] the sweep failed:`, err);
    }
  };
  ledgerSweepTimer = setInterval(() => {
    if (ledgerOpen) void sweepLedger();
  }, 24 * 60 * 60 * 1000);
  ledgerSweepTimer.unref?.();
  // A node gone for good takes its files (src/node-files.ts): at boot and
  // daily, the folder of every node the graph holds no more — live or
  // soft-deleted — goes, whoever removed the node. A read that fails keeps
  // the folder.
  const sweepNodeFiles = async () => {
    if (!graph) return;
    try {
      const gone = await nodeFiles.sweep(async (ref) => !!(await graph.tx((tx) => graph.nodeEngine.readRaw(tx, ref)).catch(() => true)));
      if (gone.length) console.log(`[node-files] ${gone.length} node(s) gone for good: their files removed`);
    } catch (err) {
      console.error(`[node-files] the sweep failed:`, err);
    }
  };
  if (graph) {
    nodeFilesSwept = sweepNodeFiles();
    nodeFilesSweepTimer = setInterval(() => {
      nodeFilesSwept = sweepNodeFiles();
    }, 24 * 60 * 60 * 1000);
    nodeFilesSweepTimer.unref?.();
  }
  // Once per graph, at boot: the people links for the runs and jobs the
  // graph held before the projector wrote them (graph/projector.ts
  // `backfillPeople`: `Person -LAUNCHED->` a run, `-STARTED->` a job).
  // Detached; a close ends it between pages, and the next boot starts over.
  if (runGraph) {
    const jobsReader = (services as Record<string, unknown>)["jobs"] as JobsCapability | undefined;
    peopleBackfilled = backfillPeople(runGraph, store, { jobs: jobsReader, people, stopped: () => peopleBackfillStop }).then(
      (r) => {
        if (r.status === "done" && (r.runs || r.jobs)) console.log(`[projector] people backfilled: ${r.runs} run(s), ${r.jobs} job(s) linked to the person who started them`);
      },
      (err) => console.error(`[projector] the people backfill failed (the next boot tries again):`, err),
    );
  }
  // Once per graph, at boot: the steps of the workflow versions published
  // before versions had them. Detached, as the people backfill.
  if (baseWorkspace instanceof GraphWorkspaceStore) {
    stepsBackfilled = baseWorkspace.backfillWorkflowSteps(() => stepsBackfillStop).then(
      (r) => {
        if (r.status === "done" && r.versions) console.log(`[workspace] workflow steps backfilled: ${r.versions} version(s)`);
      },
      (err) => console.error(`[workspace] the workflow-step backfill failed (the next boot tries again):`, err),
    );
  }
  // A package that answers the `human` step is the `human` SOURCE
  // (src/human-provider.ts): a run parks on `human:<package>:<id>`, and the
  // package's own step wakes it (`ctx.services.parking.wake`). Its `settled`
  // step is asked after each park and for every run waiting at boot, so a
  // wake a restart lost happens now; its `cancel` step hears a waiting
  // run's cancel. Each is one step run of the server's own: no person, not
  // kept. A package that is gone answers nothing, and its runs wait.
  {
    const providerStep = async (on: string, pick: (p: HumanProvider) => string | undefined, config: (id: string) => Record<string, unknown>): Promise<unknown> => {
      const target = humanTargetOf(on);
      const provider = humanProvider;
      const type = target && provider?.package === target.package ? pick(provider) : undefined;
      if (!target || !type) return undefined;
      const r = await runSingleStep(type, registry, services, { config: config(target.id), literalConfig: true, package: target.package });
      if (r.status !== "success") throw new Error(`${type}: ${r.error?.message ?? r.status}`);
      return r.output;
    };
    parking.register(HUMAN_PARK_PREFIX, {
      settled: async (on) => (((await providerStep(on, (p) => p.settled, (id) => ({ id }))) as { settled?: unknown } | undefined)?.settled === true),
      cancelled: async (on, run) => {
        await providerStep(on, (p) => p.cancel, (id) => ({ id, workflow: run.workflow, runId: run.runId }));
      },
    });
  }
  // The proposals are the `proposal` SOURCE: a gated step of a workflow
  // parks on `proposal:<id>` while the person decides (proposals.ts
  // `requireApproval`); once it is applied, rejected or failed, its run
  // wakes and the step finds the decision. A cancel of the waiting run
  // rejects the proposal, so no card asks for a call nothing waits on.
  // Only when the bag's proposals are this server's own.
  if ((services as Record<string, unknown>)["proposals"] === ownProposals) {
    const proposalOf = (on: string) => on.slice(PROPOSAL_PARK_PREFIX.length + 1);
    const proposalWaker = parking.register(PROPOSAL_PARK_PREFIX, {
      settled: async (on) => {
        const p = await ownProposals.get(proposalOf(on));
        return !p || DECIDED.has(p.status);
      },
      cancelled: async (on) => {
        const id = proposalOf(on);
        if ((await ownProposals.get(id))?.status === "pending") await decide(id, { action: "reject", reason: "the run that asked for it was cancelled" });
      },
    });
    // Most proposals are an agent's, whose run waits on something else or
    // nothing: only a run parked on this one is woken.
    proposalDecided = (p) => {
      if (!DECIDED.has(p.status)) return;
      const on = `${PROPOSAL_PARK_PREFIX}:${p.id}`;
      void waitingRuns
        .list()
        .then((runs) => {
          if (runs.some((r) => r.workflow === p.by.workflow && r.runId === p.by.runId && r.on.includes(on))) proposalWaker.wake(p.by.workflow, p.by.runId);
        })
        .catch((err) => console.error(`[parking] waking the run that waits on proposal ${p.id} failed:`, err));
    };
  }
  // Support as it was first built kept its files in `<dataDir>/support/`:
  // it is the Workers app's own now, in the app's SQLite, and nothing of it
  // was copied (plans/people-and-hosts.md §5, ruling 7).
  if (!(store instanceof MemoryRunStore)) void rm(join(dataDir, "support"), { recursive: true, force: true }).catch((err) => console.warn(`[support] ${join(dataDir, "support")} could not be removed: ${err instanceof Error ? err.message : String(err)}`));
  // Withdrawals the wallet answered `pending` (on file from a past process
  // too) are read every minute until they settle or fail.
  withdrawals.start();
  // Deposit invoices asked for (on file from a past process too) are read
  // every minute until they settle or expire.
  deposits.start();
  // Credit bought from another strut whose payment had not settled (on
  // file from a past process too) is claimed every minute until it does.
  remote.start();
  // On file at boot: `load()` counted them in flight. A ledger: its holds.
  const reconcilePublic = !(store instanceof MemoryRunStore) && (publicRuns.inFlight() > 0 || ledgerOnDisk);
  if (autoResumeRuns || autoResumeChats || reconcilePublic) {
    bootTimer = setTimeout(() => {
      bootTimer = undefined;
      bootScan = Promise.all([
        autoResumeRuns ? bootResumeRuns().catch((err) => console.error(`[auto-resume] scan failed:`, err)) : reconcilePublic ? reconcilePublicRuns() : undefined,
        autoResumeChats ? autoResumeStaleChats(autoResumeOpts).catch((err) => console.error(`[auto-resume] chat scan failed:`, err)) : undefined,
      ]);
      void bootScan.finally(settleResume);
    }, autoResumeOpts.delayMs ?? 3000);
    bootTimer.unref?.();
  }
  // Nothing to resume: the sweep need not wait.
  if (!(autoResumeRuns || autoResumeChats || reconcilePublic)) settleResume();

  return {
    app,
    workspace,
    dataDir,
    store,
    secretStore,
    sessionStore,
    services,
    getRegistry: () => registry,
    rebuildRegistry,
    autoResumeStaleRuns,
    autoResumeStaleChats,
    reconcileClaims,
    run,
    apps,
    appMonitor,
    stt,
    tts,
    upgrade,
    channels,
    automations,
    retention,
    packages,
    subscriptions,
    serve: served,
    history,
    index,
    indexes,
    payments,
    remote,
    ledger,
    payouts: { of: (actor, address) => payouts.of(actor, address) },
    people,
    inbox,
    claims,
    verifier,
    listen,
    close,
    markCleanStop,
    parking: { register: (prefix, source) => parking.register(prefix, source) },
  };
}

/** Does an `If-None-Match` header name this ETag? (`*`, a list, weak or strong.) */
function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const bare = (t: string) => t.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((t) => t.trim() === "*" || bare(t) === bare(etag));
}

/**
 * Response headers for an artifact. A step or an agent wrote the file, and it
 * is served from strut's own origin, where the UI keeps the API key.
 * `sandbox`: opened as a document (a new tab, a frame) it gets an opaque
 * origin, so it cannot read the UI's storage, navigate the top window, open
 * a popup, submit a form, or send its URL as a referrer. An HTML page also
 * gets `allow-scripts` — never `allow-same-origin` — when the request was
 * opened by a FILE TOKEN (`tokenRead`): then a page an agent built can run,
 * because a script can read its own URL, and all it finds there is that
 * token (auth.ts), worth the files the page already shows. A request the
 * key let in, or a host's gate did, may carry that credential in its URL
 * (`?key=`, a host's own `?key=<jwt>`), so it runs no script. Everything
 * else runs no script either (an `.svg` opened as a document could).
 * `nosniff`: the browser never reads a file as a type the map did not say.
 * Sandboxed unless exempt, so a type added to the map is sandboxed too. The
 * one exemption is video and audio: they cannot script, and the player a
 * browser builds for one in its own tab cannot load the file from an opaque
 * origin. `access-control-allow-origin: *`: a page's script can `fetch` a
 * sibling file (its data) from its opaque origin — the token in the URL
 * gates the read, not the origin.
 */
function artifactHeaders(path: string, tokenRead = false): Record<string, string> {
  const type = contentTypeFor(path);
  const headers: Record<string, string> = {
    "content-type": type,
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": "*",
  };
  if (type.startsWith("text/html") && tokenRead) headers["content-security-policy"] = "sandbox allow-scripts";
  else if (!/^(video|audio)\//.test(type)) headers["content-security-policy"] = "sandbox";
  return headers;
}

/** Minimal content-type map for serving artifacts; octet-stream otherwise. */
function contentTypeFor(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const map: Record<string, string> = {
    json: "application/json",
    txt: "text/plain; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    html: "text/html; charset=utf-8",
    yaml: "text/yaml; charset=utf-8",
    yml: "text/yaml; charset=utf-8",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    svg: "image/svg+xml",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    vtt: "text/vtt; charset=utf-8",
  };
  return map[ext] ?? "application/octet-stream";
}

/**
 * One agent stream part → the chat event it persists as (null = not logged).
 * A generator tool's intermediate yields arrive as PRELIMINARY tool-results
 * (graph_walk's hops) and become `tool-progress`; only the last yield is the
 * tool's `tool-output`, and only it reaches messages.jsonl. A step's end
 * carries the context it left behind (`ChatContext`) when the provider
 * reported usage and the model's window is known.
 */
export function chatEventOf(
  part: {
    type: string;
    text?: string;
    toolName?: string;
    toolCallId?: string;
    input?: unknown;
    output?: unknown;
    error?: unknown;
    preliminary?: boolean;
    usage?: { inputTokens?: number; outputTokens?: number };
  },
  contextLimit?: number,
): (Partial<ChatEvent> & { type: ChatEvent["type"] }) | null {
  switch (part.type) {
    case "text-delta":
      return part.text ? { type: "text-delta", delta: part.text } : null;
    case "tool-call":
      return { type: "tool-input", toolName: part.toolName, toolCallId: part.toolCallId, input: part.input };
    case "tool-result":
      return {
        type: part.preliminary ? "tool-progress" : "tool-output",
        toolName: part.toolName,
        toolCallId: part.toolCallId,
        output: part.output,
      };
    case "tool-error":
      return {
        type: "tool-output",
        toolName: part.toolName,
        toolCallId: part.toolCallId,
        output: part.error instanceof Error ? part.error.message : String(part.error),
        isError: true,
      };
    case "finish-step": {
      const input = part.usage?.inputTokens;
      return typeof input === "number" && contextLimit
        ? { type: "step.finish", context: { used: input + (part.usage?.outputTokens ?? 0), limit: contextLimit } }
        : { type: "step.finish" };
    }
    default:
      return null;
  }
}

/** Resolve the canonical `<provider>/<modelId>` a non-ACP conversation launch
 *  will run on — matching `agent.ts`'s precedence (step config / merged params,
 *  then `STRUT_DEFAULT_MODEL`, then `STRUT_LLM_MODEL` / `STRUT_LLM_PROVIDER`) —
 *  so the server enforces the effort lock against the actual model. */
async function resolveConversationLaunchModel(
  flow: Flow,
  input: Record<string, unknown>,
  params: Record<string, unknown> | undefined,
  keyedParams: Record<string, unknown> | undefined,
  secrets: SecretsCapability | undefined,
): Promise<string | undefined> {
  const agentStep =
    flow.steps.find((s) => s.type === "agent" && s.config?.["session"] !== undefined) ??
    flow.steps.find((s) => s.type === "agent");
  if (!agentStep) return undefined;
  const mergedParams = { ...(flow.params ?? {}), ...(keyedParams ?? {}), ...(params ?? {}) };
  let cfgModel: string | undefined;
  if (agentStep.config?.["model"] !== undefined) {
    if (typeof agentStep.config["model"] !== "string") return undefined;
    try {
      const v = resolveTemplate(agentStep.config["model"], { input, params: mergedParams });
      cfgModel = typeof v === "string" && v.trim() ? v.trim() : undefined;
    } catch {
      return undefined;
    }
  }
  let cfgProvider: string | undefined;
  if (agentStep.config?.["provider"] !== undefined && typeof agentStep.config["provider"] === "string") {
    try {
      const v = resolveTemplate(agentStep.config["provider"], { input, params: mergedParams });
      cfgProvider = typeof v === "string" && v.trim() ? v.trim() : undefined;
    } catch {
      // leave undefined
    }
  }
  const defaultM = cfgModel ? undefined : (await secrets?.get("STRUT_DEFAULT_MODEL"))?.trim() || undefined;
  const rawModel = cfgModel ?? defaultM ?? (bootEnv()["STRUT_LLM_MODEL"]?.trim() || undefined);
  const providerHint = defaultM ? undefined : (cfgProvider ?? (bootEnv()["STRUT_LLM_PROVIDER"]?.trim() || undefined));
  return (await resolveCanonicalModel(rawModel, providerHint, secrets))?.name;
}
