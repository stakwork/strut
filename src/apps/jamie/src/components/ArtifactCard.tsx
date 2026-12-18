// A deliverable in the thread (plans/jamie-app.md §4, §5): a card that
// opens in place to what `strut/views` draws better there — an image, a
// table, a recording, a Google Sheet, a document's rendition, words the entry
// carries, a Requirements card (open, its Go the job's next turn) — and
// hands the rest to the HOST (`ui/open-link` to `?artifact=` or `?app=`),
// which opens it beside the app, or in its own page: a page, markdown or text
// file opens there on the first click, whole. The whole card is the click:
// open (or fold) in place, or hand over. A served file drawn in place also
// opens beside the chat from under it.
import { useRef, useState, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import { AppWindow, Check, ChevronDown, ChevronRight, Download, ExternalLink, FileCode, FileText, Film, Folder, GitPullRequest, Globe, Image as ImageIcon, ListChecks, Music, Share2, Table2, TriangleAlert, Video } from "lucide-react";
import { artifactKind, useHost, useStrutClient, useUiBase } from "@strut/kit";
import { ArtifactView, ConceptNodeIcon, DocumentView, SheetView, WalkthroughPlayer } from "strut/views";
import { cn } from "@/lib/utils";
import { appKey, artifactDownloadLink, artifactLink, artifactShareUrl, cardWord, downloadableFile, placeArtifact, servedFile, type ArtifactPlace, type FileRun } from "../lib/artifacts";
import type { ArtifactRef, JobView } from "../lib/types";
import { CaptchaCard } from "./CaptchaCard";
import { RequirementsCard } from "./RequirementsCard";
import { AppClaims } from "./AppClaims";
import { PullRequestCard } from "./PullRequestCard";
import { prOf } from "../lib/pr";
import { copyText, Notice, reveal } from "./bits";

export interface TurnRuns {
  byJob: ReadonlyMap<string, FileRun>;
  byRun: ReadonlyMap<string, FileRun>;
}

/** A job's newest run, for its files (`run/files` reads a job run's files
 *  from the job's directory, whichever run it names). */
export function useJobRun(job: string | undefined, url?: string) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["assistant", "job", job],
    enabled: !!job,
    staleTime: 10_000,
    queryFn: () => client.run<JobView>("job/get", { job }),
    select: (v): FileRun | undefined => {
      const path = url?.split(/[?#]/, 1)[0];
      const own = path ? v.artifacts?.find((a) => a.url?.split(/[?#]/, 1)[0] === path && a.runId) : undefined;
      const run = own ? v.runs.find((r) => r.runId === own.runId) : v.runs.find((r) => !r.parentRunId);
      return run ? { workflow: run.workflow, runId: run.runId } : undefined;
    },
  });
}

/** Icon button that copies an artifact's standalone URL and briefly shows a check. */
export function ShareArtifactButton({ url, title, className, iconClassName = "size-3.5" }: { url: string; title: string; className?: string; iconClassName?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void copyText(url).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <button
      type="button"
      onClick={copy}
      title={copied ? "Link copied" : `Copy link to ${title}`}
      aria-label={copied ? "Link copied" : `Share ${title}`}
      data-testid="artifact-share"
      className={className}
    >
      {copied ? <Check className={iconClassName} /> : <Share2 className={iconClassName} />}
    </button>
  );
}

/** `job`: the job it came from, when known (a pull request's Fix asks it).
 *  `bare`: what draws inline, drawn alone with no card around it (the
 *  artifacts panel, whose bar already names it); the rest is its card. */
export function ArtifactCard({ artifact, runs, conversation, job, defaultOpen = false, bare = false }: { artifact: ArtifactRef; runs: TurnRuns; conversation?: string; job?: string; defaultOpen?: boolean; bare?: boolean }) {
  const place = placeArtifact(artifact, runs);
  const host = useHost();
  const uiBase = useUiBase();
  const served = artifact.url && servedFile(artifact.url) ? artifact.url.split(/[?#]/, 1)[0]! : undefined;
  const [open, setOpen] = useState(defaultOpen || place.show === "captcha");
  const box = useRef<HTMLDivElement>(null);
  const pr = prOf(artifact);
  if (pr) return <PullRequestCard pr={pr} title={artifact.title} {...(job ?? artifact.job ? { job: job ?? artifact.job } : {})} {...(conversation ? { conversation } : {})} />;
  if (place.show === "captcha") return <CaptchaCard title={artifact.title} job={place.job} path={place.path} {...(place.run ? { run: place.run } : {})} {...(conversation ? { conversation } : {})} />;
  if (place.show === "prd") return <RequirementsCard artifact={artifact} job={place.job} path={place.path} {...(place.run ? { run: place.run } : {})} {...(conversation ? { conversation } : {})} />;
  const inline = place.show === "file" || place.show === "content" || place.show === "sheet" || place.show === "claims";
  const Icon = iconOf(artifact, place);
  const word = wordOf(artifact, place);
  const downloadPath = downloadableFile(artifact);
  const shareUrl = artifactShareUrl(artifact, uiBase);
  const hasActions = !!(shareUrl || downloadPath);
  // A served file drawn in place in the thread also opens beside the chat,
  // whole; inside the artifacts panel (`bare`) it is already beside the chat.
  const beside = !bare && inline && served ? artifactLink(served, artifact.title) : undefined;
  const body = (
    <>
      <Inline place={place} url={artifact.url} />
      {(beside || (bare && downloadPath)) && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {beside && (
            <button
              type="button"
              onClick={() => void host.openLink(beside)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <ExternalLink className="size-3" />
              Open beside the chat
            </button>
          )}
          {bare && downloadPath && (
            <button
              type="button"
              onClick={() => void host.openLink(artifactDownloadLink(downloadPath))}
              data-testid="artifact-download"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Download className="size-3" />
              Download
            </button>
          )}
        </div>
      )}
    </>
  );
  if (bare && inline) return <div data-testid="artifact-body" data-show={place.show}>{body}</div>;
  const toggle = inline
    ? () => {
        if (!open) requestAnimationFrame(() => reveal(box.current));
        setOpen(!open);
      }
    : place.show === "link" ? () => void host.openLink(place.href) : undefined;
  const head = (
    <>
      <span className="flex items-center gap-2">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        {inline && (open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />)}
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{artifact.title}</span>
        {word && <span className="shrink-0 text-xs text-muted-foreground">{word}</span>}
        {place.show === "link" && place.external && <ExternalLink className="size-3 shrink-0 text-muted-foreground" />}
      </span>
      {artifact.summary && !open && <span className="mt-1 block text-xs text-muted-foreground">{artifact.summary}</span>}
      {place.show === "missing" && <span className="mt-1 block text-xs text-muted-foreground">{place.text}</span>}
    </>
  );
  return (
    <div ref={box} className="rounded-lg border bg-card text-card-foreground" data-testid="artifact-card" data-show={place.show}>
      <div className="flex items-center">
        {toggle ? (
          <button
            type="button"
            onClick={toggle}
            {...(inline ? { "aria-expanded": open } : {})}
            title={place.show === "link" ? (place.external ? "Open in a new tab" : "Open beside the chat") : undefined}
            className={cn(
              "block min-w-0 flex-1 cursor-pointer px-3 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              open ? (hasActions ? "rounded-tl-lg" : "rounded-t-lg") : (hasActions ? "rounded-l-lg" : "rounded-lg"),
            )}
          >
            {head}
          </button>
        ) : (
          <div className="min-w-0 flex-1 px-3 py-2">{head}</div>
        )}
        {shareUrl && (
          <ShareArtifactButton
            url={shareUrl}
            title={artifact.title}
            className={cn(
              "flex shrink-0 cursor-pointer items-center self-stretch px-2.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !downloadPath && (open ? "rounded-tr-lg" : "rounded-r-lg"),
            )}
          />
        )}
        {downloadPath && (
          <button
            type="button"
            onClick={() => void host.openLink(artifactDownloadLink(downloadPath))}
            title={`Download ${artifact.title}`}
            aria-label={`Download ${artifact.title}`}
            data-testid="artifact-download"
            className={cn(
              "flex shrink-0 cursor-pointer items-center self-stretch px-2.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              open ? "rounded-tr-lg" : "rounded-r-lg",
            )}
          >
            <Download className="size-3.5" />
          </button>
        )}
      </div>
      {open && inline && (
        <div className="border-t px-3 py-2">{body}</div>
      )}
    </div>
  );
}

export type ArtifactIcon = ComponentType<{ className?: string }>;

/** How an entry reads in a list (the artifacts panel's index and switcher):
 *  the card's icon, its word on the right, and `href` when a click hands it
 *  to the host (beside the chat, or a tab) as its card's does, rather than
 *  drawing it in the list's place. A pull request keeps its card. */
export function artifactLook(artifact: ArtifactRef, runs: TurnRuns): { Icon: ArtifactIcon; word: string; href?: string; external?: boolean } {
  if (prOf(artifact)) return { Icon: GitPullRequest, word: "Pull request" };
  const place = placeArtifact(artifact, runs);
  return {
    Icon: iconOf(artifact, place),
    word: wordOf(artifact, place),
    ...(place.show === "link" ? { href: place.href, ...(place.external ? { external: true } : {}) } : {}),
  };
}

/** Its word on the right: where a link goes, else the agent's label or the kind's. */
function wordOf(artifact: ArtifactRef, place: ArtifactPlace): string {
  return place.show === "link" ? place.what : place.show === "missing" ? "" : cardWord(artifact, place.show === "file" ? place.path : "");
}

/** The card's icon, by what the entry is. */
function iconOf(artifact: ArtifactRef, place: ArtifactPlace): ArtifactIcon {
  if (place.show === "missing") return TriangleAlert;
  if (place.show === "claims" || place.show === "prd") return ListChecks;
  if (place.show === "link" && (artifact.kind === "app" || artifact.app)) {
    const key = appKey(artifact)?.split("@", 1)[0];
    if (key === "strut/knowledge" || key?.endsWith("/strut/knowledge")) return ConceptNodeIcon;
    return AppWindow;
  }
  if (place.show === "sheet" || (place.show === "file" && place.kind === "table") || artifact.kind === "table") return Table2;
  if (place.show === "link" && place.external) return Globe;
  // The declared kind says more than how the file draws (a log is drawn as text).
  const servedPath = artifact.url ? servedFile(artifact.url)?.rel : undefined;
  const kind = artifact.kind && artifact.kind !== "url" ? artifact.kind : place.show === "file" ? place.kind : servedPath ? (artifactKind(servedPath) ?? "") : "";
  switch (kind) {
    case "concept":
      return ConceptNodeIcon;
    case "image":
      return ImageIcon;
    case "walkthrough":
      return Film;
    case "video":
      return Video;
    case "audio":
      return Music;
    case "code":
    case "diff":
    case "json":
    case "log":
      return FileCode;
    case "html":
      return Globe;
    default:
      return place.show === "link" && place.what === "folder" ? Folder : FileText;
  }
}

function Inline({ place, url, title, compactWalkthrough = false }: { place: ArtifactPlace; url?: string; title?: string; compactWalkthrough?: boolean }) {
  const needsRun = place.show === "file" && !place.run;
  const found = useJobRun(needsRun ? place.job : undefined, url);
  if (place.show === "content") return <DocumentView text={place.text} kind={place.kind} className="max-h-[60vh] overflow-auto text-sm" />;
  if (place.show === "sheet") return <SheetView spreadsheet={place.spreadsheet} maxHeight="60vh" />;
  if (place.show === "claims") return "node" in place ? <AppClaims node={place.node} /> : <AppClaims app={place.app} />;
  if (place.show !== "file") return null;
  const run = place.run ?? found.data;
  if (!run) return found.isPending ? <p className="text-xs text-muted-foreground">Reading…</p> : <Notice>This file's job is not on file here.</Notice>;
  if (place.kind === "table") return <SheetView workflow={run.workflow} runId={run.runId} path={place.path} maxHeight="60vh" />;
  if (place.kind === "walkthrough" && compactWalkthrough) return <WalkthroughPlayer workflow={run.workflow} runId={run.runId} path={place.path} mode="compact" />;
  return <ArtifactView workflow={run.workflow} runId={run.runId} path={place.path} title={title} className="max-h-[70vh] overflow-auto" />;
}

const EMPTY_RUNS: TurnRuns = { byJob: new Map(), byRun: new Map() };

/**
 * Generic inline preview for ANY artifact (served file — HTML, image,
 * walkthrough, video, audio, markdown, table, PDF, code, diff, JSON — Google
 * Sheet, published app, peer artifact, external URL, Requirements card,
 * Captcha, or Claims). Reuses `placeArtifact`, `useJobRun`, and `strut/views`,
 * and always attaches a direct link (open beside / open in new tab + copy
 * link + download when applicable) whenever the artifact has an address.
 */
export function ArtifactPreview({
  artifact,
  runs = EMPTY_RUNS,
  job,
  conversation,
  compactWalkthrough = true,
  className,
}: {
  artifact: ArtifactRef;
  runs?: TurnRuns;
  job?: string;
  conversation?: string;
  compactWalkthrough?: boolean;
  className?: string;
}) {
  const host = useHost();
  const uiBase = useUiBase();
  const place = placeArtifact(artifact, runs);
  const served = artifact.url ? servedFile(artifact.url) : null;
  const jobId = job ?? artifact.job ?? (served && "job" in served ? served.job : undefined);
  const foundRun = useJobRun(served ? jobId : undefined, artifact.url);
  const relPath =
    served && artifact.kind === "walkthrough" && !served.rel.endsWith("walkthrough.json")
      ? `${served.rel.replace(/\/+$/, "")}/walkthrough.json`
      : served?.rel;
  const run = (served && ("job" in served ? runs.byJob.get(served.job) : runs.byRun.get(served.runId))) ?? foundRun.data;
  const Icon = iconOf(artifact, place);
  const word = wordOf(artifact, place);
  const shareUrl = artifactShareUrl(artifact, uiBase);
  const downloadPath = downloadableFile(artifact);

  // Direct link for every artifact that has an address:
  // - `besideHref`: opens in strut's side viewer (served file, app, peer file)
  // - `tabHref`: opens in a new browser tab (`open=tab` for strut links, direct URL for external links)
  const besideHref =
    place.show === "link" && !place.external
      ? place.href
      : served
        ? artifactLink(artifact.url!.split(/[?#]/, 1)[0]!, artifact.title)
        : undefined;
  const tabHref =
    place.show === "link" && place.external
      ? place.href
      : artifact.url && /^https?:\/\//i.test(artifact.url)
        ? artifact.url
        : besideHref
          ? `${besideHref}${besideHref.includes("?") ? "&" : "?"}open=tab`
          : undefined;
  const linkHrefAttr = shareUrl ?? (tabHref && /^https?:\/\//i.test(tabHref) ? tabHref : tabHref);

  const fileKind = relPath ? (artifact.kind && artifact.kind !== "url" ? artifact.kind : artifactKind(relPath)) : undefined;
  const isScrollableDoc =
    place.show === "content" ||
    (!!served && (fileKind === "html" || fileKind === "markdown" || fileKind === "text" || fileKind === "code" || fileKind === "diff" || fileKind === "json" || fileKind === "log"));
  const subLabel = relPath ?? (place.show === "link" ? place.what : undefined);

  const headerBar = (besideHref || tabHref || shareUrl || downloadPath || subLabel) && (
    <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/35 px-3 py-2 text-[11.5px] text-muted-foreground">
      <span className="flex min-w-0 items-center gap-1.5">
        <Icon className="size-3.5 shrink-0" />
        <span className="truncate font-medium text-foreground/85">{word ? `${word[0]!.toUpperCase()}${word.slice(1)}` : "Artifact"}</span>
        {subLabel && (
          <>
            <span className="opacity-50">·</span>
            <span className="truncate font-mono text-[11px]">{subLabel}</span>
          </>
        )}
      </span>
      <div className="flex shrink-0 items-center gap-2">
        {besideHref && (
          <button
            type="button"
            onClick={() => void host.openLink(besideHref)}
            data-testid="artifact-preview-open-full"
            className="text-[11.5px] font-medium text-muted-foreground hover:text-foreground hover:underline"
          >
            Open full
          </button>
        )}
        {tabHref && (
          <a
            href={linkHrefAttr}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              e.preventDefault();
              void host.openLink(tabHref);
            }}
            title={`Open ${artifact.title} in a new tab`}
            aria-label={`Open ${artifact.title} in a new tab`}
            data-testid="artifact-preview-link"
            className="inline-flex items-center gap-1 text-[11.5px] font-medium text-muted-foreground no-underline hover:text-foreground hover:underline"
          >
            <ExternalLink className="size-3" />
            New tab
          </a>
        )}
        {shareUrl && (
          <ShareArtifactButton
            url={shareUrl}
            title={artifact.title}
            className="inline-flex items-center text-muted-foreground hover:text-foreground"
            iconClassName="size-3"
          />
        )}
        {downloadPath && (
          <button
            type="button"
            onClick={() => void host.openLink(artifactDownloadLink(downloadPath))}
            title={`Download ${artifact.title}`}
            aria-label={`Download ${artifact.title}`}
            data-testid="artifact-preview-download"
            className="inline-flex items-center text-muted-foreground hover:text-foreground"
          >
            <Download className="size-3" />
          </button>
        )}
      </div>
    </div>
  );

  // Specialized interactive artifacts (Requirements card, Captcha)
  if (place.show === "prd") {
    return (
      <div className={cn("jamie-triage-embed", className)} data-testid="triage-artifact-preview" data-kind={artifact.kind}>
        {headerBar}
        <div className="p-3">
          <RequirementsCard artifact={artifact} job={place.job} path={place.path} {...(place.run ? { run: place.run } : {})} {...(conversation ? { conversation } : {})} />
        </div>
      </div>
    );
  }
  if (place.show === "captcha") {
    return (
      <div className={cn("jamie-triage-embed", className)} data-testid="triage-artifact-preview" data-kind={artifact.kind}>
        {headerBar}
        <div className="p-3">
          <CaptchaCard title={artifact.title} job={place.job} path={place.path} {...(place.run ? { run: place.run } : {})} {...(conversation ? { conversation } : {})} />
        </div>
      </div>
    );
  }

  // Inline content, Google Sheet, or Claims
  if (place.show === "content" || place.show === "sheet" || place.show === "claims") {
    return (
      <div className={cn("jamie-triage-embed", className)} data-testid="triage-artifact-preview" data-kind={artifact.kind}>
        {headerBar}
        <div className={cn("p-3", isScrollableDoc && "max-h-[44vh] overflow-y-auto")}>
          <Inline place={place} url={artifact.url} title={artifact.title} compactWalkthrough={compactWalkthrough} />
        </div>
      </div>
    );
  }

  // Any served file (HTML, image, walkthrough, video, audio, markdown, table, PDF, code, diff, JSON, text)
  if (served && relPath) {
    const isTable = fileKind === "table" || /\.(csv|tsv)$/i.test(relPath);
    const isWalkthrough = fileKind === "walkthrough" || artifactKind(relPath) === "walkthrough";
    return (
      <div className={cn("jamie-triage-embed", className)} data-testid="triage-artifact-preview" data-kind={fileKind ?? artifact.kind}>
        {headerBar}
        <div className={cn("p-3", isScrollableDoc && "max-h-[44vh] overflow-y-auto")}>
          {!run ? (
            foundRun.isPending ? (
              <div className="py-6 text-center text-xs text-muted-foreground">Loading preview…</div>
            ) : (
              <Notice>Preview unavailable inline — open the link above to view it.</Notice>
            )
          ) : isWalkthrough ? (
            <WalkthroughPlayer workflow={run.workflow} runId={run.runId} path={relPath} mode={compactWalkthrough ? "compact" : "full"} />
          ) : isTable ? (
            <SheetView workflow={run.workflow} runId={run.runId} path={relPath} maxHeight="44vh" />
          ) : (
            <ArtifactView workflow={run.workflow} runId={run.runId} path={relPath} title={artifact.title} />
          )}
        </div>
      </div>
    );
  }

  // Published app, peer file, or external URL — clean link box with direct address
  if (place.show === "link") {
    return (
      <div className={cn("jamie-triage-embed", className)} data-testid="triage-artifact-preview" data-kind={artifact.kind}>
        {headerBar}
        <div className="flex items-center gap-3 p-3.5">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-sky-500/12 text-sky-600 dark:text-sky-400">
            <Icon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-foreground">{artifact.title}</div>
            <div className="truncate text-xs text-muted-foreground">
              {artifact.app?.name ?? (place.external ? place.href : place.what)}
            </div>
          </div>
          {(besideHref || tabHref) && (
            <a
              href={linkHrefAttr}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                void host.openLink((besideHref ?? tabHref)!);
              }}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-medium text-foreground no-underline hover:bg-muted"
            >
              <ExternalLink className="size-3" />
              {artifact.app?.name ? "Open app" : "Open"}
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={cn("jamie-triage-embed p-3.5", className)} data-testid="triage-artifact-preview" data-kind={artifact.kind}>
      {place.show === "file" ? (
        <Inline place={place} url={artifact.url} title={artifact.title} compactWalkthrough={compactWalkthrough} />
      ) : (
        <Notice>{place.text}</Notice>
      )}
    </div>
  );
}
