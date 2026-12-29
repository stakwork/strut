/** `@strut/kit` (plans/apps.md §3): the hooks over one tool, `step_run`, the
 *  provider they run under, the client and host contracts an app's bridge
 *  implements and a host's own page supplies, and the folds (also alone as
 *  `@strut/kit/folds`, for a page with no React). React, react-dom and
 *  react-query are peers. The bootstrap — the bridge itself — is
 *  `@strut/kit/bootstrap`; Node-side helpers for the app build are
 *  `@strut/kit/node`. */
export {
  STEP_RUN_TOOL, REPORT_ERROR_STEP, LAUNCH_TIMEOUT_MS, StrutError, appOfToken, createBridgeClient, unwrapToolResult, PUBLIC_VIEW_META, isPublicView, SERVER_NAME_META, serverName, workerPackage, FILES_META, FILE_LINK_PREFIX, fileLinkUrl, PUBLIC_RUNNABLE_META, publicRunnable, publicRunnableItems, paymentRequiredOf,
  type AppIdentity, type PaymentRequired, type PublicResults, type StrutClient, type ToolCaller, type ToolResult,
} from "./client.js";
export {
  BridgeHost, StaticHost, createStaticHost, DEFAULT_HOST_STATE, HOST_WALLET_CONTEXT,
  type BridgeApp, type DisplayMode, type HostContext, type HostState, type StrutHost, type Theme,
} from "./host.js";
export { StrutProvider, createKitQueryClient, useStrutClient, useStrutHost, useStrutWallet, useStrutChannels, useStrutVisitor, useStrutAccount, useStrutCamera, useStrutHaptics, useStrutLocation, useStrutImages, useStrutUploadQueue, type StrutProviderProps } from "./provider.js";
export { useWallet, useTransaction, TRANSACTION_POLL_MS, type UseWallet, type UseTransaction } from "./wallet-hooks.js";
export * from "./wallet/index.js";
export { useChannel, newChannel, type UseChannel, type UseChannelOptions } from "./channel-hooks.js";
export * from "./channels/index.js";
export { useVisitor, useAccountWidget, type UseVisitor, type UseAccountWidget } from "./visitor-hooks.js";
export { WorkerGate, useOwnAccessScreen, noWorkHere } from "./worker-gate.js";
export * from "./visitor/index.js";
export { useCamera, type UseCamera } from "./camera-hooks.js";
export * from "./camera/index.js";
export { useHaptics, type UseHaptics } from "./haptics-hooks.js";
export * from "./haptics/index.js";
export { useLocation, type UseLocation } from "./location-hooks.js";
export * from "./location/index.js";
export { useImages, useHostImage, type UseImages, type UseHostImage } from "./image-hooks.js";
export * from "./image/index.js";
export { useLiveVideo, LiveVideo, type UseLiveVideo, type LiveVideoProps, type LiveVideoFit, type LiveVideoFacing, type LiveVideoState, type LiveVideoStatus } from "./live-video-hooks.js";
export { useUploadQueue, type UseUploadQueue, type UseUploadQueueOptions } from "./upload-queue-hooks.js";
export * from "./upload-queue/index.js";
export {
  RUN_STEPS, JOB_STEPS, LIVE_INTERVAL_MS, RUN_WAIT_MS, RUN_EVENTS_MAX, runKeys, isInFlight, anyInFlight, eventsSettled, fileData, filesData, FILE_PART_BYTES, APP_UPLOAD_STEP,
  useRuns, useRun, useRunEvents, useWorkProducts, useTranscript, useTranscripts, useRunFile, useRunFileUrl, runFileBlob, useLaunch, useUpload, useJobFileUrl, jobFileBlob, useCancel, useWorkflow, useStep, useToolInput, useAppLink, useShareLink, useUiBase, useHost, useApp, useLocale, useSetLocale, useWords, useFormats,
  useNames, PEOPLE_NAMES_STEP,
  useSql, useSqlMutation, SQL_STEPS, type SqlRows, type SqlStatement, type UseSqlOptions, type UseSqlMutation,
  useAssistant, assistantJobs, ASSISTANT_WORKFLOW,
  useJobUpdates, useGraphChanges, GRAPH_CHANGES_STEP, FEED_WAIT_MS,
  useTask, useWorker, useWorkerLive, useTaskHistory, useOpenTasks, useKept, useKeptTask, useWithdraw, useTaskFile, useTaskFileUrl, FILE_LINK_FRESH_MS, taskErrorCode, TASK_WAIT_S, useWorkerSteps,
  type WorkerTask, type OpenTask, type TaskAttachmentRule, type TestPhase, type PracticeFeedback, type SubmitTaskResult, type WorkerHistoryFeedback, type WorkerTypeLocked, type WorkerInfo, type WorkerType, type WorkerHistoryItem, type WorkerTaskGroup, type TaskReply, type TaskReplyFile, type WorkerBalance, type WorkerPayout, type WorkerPayoutOut, type WithdrawResult, type UseWithdraw, type UseTask, type UseTaskOptions, type TaskHookStatus, type UseKept, type KeptChange, type KeptSaved, type KeptFile, type FileMark, type ReviewMark,
  useAppState, APP_STATE_STEP, APP_STATE_WRITE_MS, reloadAppState,
  type JobUpdate, type GraphChange, type UseJobUpdates, type UseJobUpdatesOptions, type UseGraphChanges, type UseGraphChangesOptions,
  type AssistantMessage, type AssistantJob, type UseAssistant, type UseAssistantOptions,
  type RunSummary, type RunEvent, type RunTranscript, type RunFile, type UseRunFileOptions, type UseRunFileUrl, type WorkflowInfo, type LaunchResult, type UploadResult, type FileData,
  type UseRunsOptions, type UseRunOptions, type UseRunEventsOptions, type UseWorkProducts, type UseTranscriptOptions, type UseLaunch, type UseLaunchOptions, type UseUpload, type UseJobFileUrl, type UseCancel, type UseStep, type UseHost,
} from "./hooks.js";
export {
  ErrorBoundary, createErrorReporter, installWindowErrorReporting, toErrorReport,
  type ErrorBoundaryProps, type ErrorReport, type ErrorReporter,
} from "./error-boundary.js";
export { appLink, shareLink, PAGE_CONTEXT, UI_CONTEXT, type AppLinkInput, type AppLinkOptions } from "./links.js";
export { appFileUrl } from "./files.js";
export { applyHostContext } from "./apply-host-context.js";
export * from "./folds/index.js";
export * from "./folds/run-graph/layout.js";
