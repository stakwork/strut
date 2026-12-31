// A deliverable in the thread or For you triage (plans/jamie-app.md §4, §5):
// one generic card for every artifact kind (pull requests, requirements,
// captchas, claims, sheets, apps, peer files, external URLs, and served files).
// In threads, images/tables/recordings/sheets/content open in place while
// pages/docs/videos hand off to the host side viewer. With `preview` (triage
// panel), served files also preview inline and every addressable artifact
// carries direct Open full & New tab links alongside Share and Download.
import { useEffect, useRef, useState, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import { AppWindow, Check, ChevronDown, ChevronRight, Download, ExternalLink, FileCode, FileText, Film, FlaskConical, Folder, GitPullRequest, Globe, Image as ImageIcon, ListChecks, Music, Share2, Table2, TriangleAlert, Video } from "lucide-react";
import { artifactKind, useHost, useStrutClient, useUiBase } from "@strut/kit";
import { ArtifactView, ConceptNodeIcon, DocumentView, SheetView, WalkthroughPlayer, type ImageNavigation } from "strut/views";
import { cn } from "@/lib/utils";
import { appKey, artifactDownloadLink, artifactLink, artifactShareUrl, cardWord, downloadableFile, placeArtifact, servedFile, type ArtifactPlace, type FileRun, type GalleryLinkItem } from "../lib/artifacts";
import type { ArtifactRef, JobView } from "../lib/types";
import { CaptchaCard } from "./CaptchaCard";
import { RequirementsCard } from "./RequirementsCard";
import { ActionRequiredArtifact } from "./ActionRequiredArtifact";
import { AppClaims } from "./AppClaims";
import { TestCard } from "./TestCard";
import { PullRequestCard } from "./PullRequestCard";
import { prOf } from "../lib/pr";
import { copyText, Notice, reveal } from "./bits";

export interface TurnRuns {
  byJob: ReadonlyMap<string, FileRun>;
  byRun: ReadonlyMap<string, FileRun>;
}

export const EMPTY_RUNS: TurnRuns = { byJob: new Map(), byRun: new Map() };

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

export interface ArtifactGallery extends ImageNavigation {
  /** Served paths + titles for the group, carried when opening beside the chat. */
  links?: readonly GalleryLinkItem[];
}

/** Icon button that copies an artifact's standalone URL and briefly shows a check. */
export function ShareArtifactButton({ url, title, className, iconClassName = "size-3.5" }: { url: string; title: string; className?: string; iconClassName?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setCopied(false);
  }, [url]);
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
 *  artifacts panel, whose bar already names it); the rest is its card.
 *  `preview`: open inline preview for served files too (For you triage) with
 *  direct Open full + New tab links on every addressable artifact. */
export function ArtifactCard({
  artifact,
  runs = EMPTY_RUNS,
  conversation,
  job,
  defaultOpen = false,
  bare = false,
  preview = false,
  gallery,
}: {
  artifact: ArtifactRef;
  runs?: TurnRuns;
  conversation?: string;
  job?: string;
  defaultOpen?: boolean;
  bare?: boolean;
  preview?: boolean;
  gallery?: ArtifactGallery;
}) {
  const basePlace = placeArtifact(artifact, runs, conversation);
  const host = useHost();
  const uiBase = useUiBase();
  const parsedServed = artifact.url ? servedFile(artifact.url) : null;
  const served = parsedServed ? artifact.url!.split(/[?#]/, 1)[0]! : undefined;
  // In preview mode, served files that threads hand off as links (HTML, markdown,
  // video, audio, text, PDF) also render inline through `strut/views`.
  const place: ArtifactPlace =
    preview && basePlace.show === "link" && !basePlace.external && parsedServed
      ? {
          show: "file",
          kind:
            artifact.kind === "walkthrough" || artifactKind(parsedServed.rel) === "walkthrough"
              ? "walkthrough"
              : /\.(csv|tsv)$/i.test(parsedServed.rel)
                ? "table"
                : artifact.kind === "image" || artifactKind(parsedServed.rel) === "image"
                  ? "image"
                  : "html",
          path:
            artifact.kind === "walkthrough" && !parsedServed.rel.endsWith("walkthrough.json")
              ? `${parsedServed.rel.replace(/\/+$/, "")}/walkthrough.json`
              : parsedServed.rel,
          ...("job" in parsedServed
            ? { job: parsedServed.job, ...(runs.byJob.get(parsedServed.job) ? { run: runs.byJob.get(parsedServed.job) } : {}) }
            : runs.byRun.get(parsedServed.runId)
              ? { run: runs.byRun.get(parsedServed.runId) }
              : job
                ? { job }
                : {}),
        }
      : basePlace;
  // A test is its numbers: open from the start, as a captcha is.
  const [open, setOpen] = useState(defaultOpen || preview || place.show === "captcha" || place.show === "test");
  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [artifact.id, artifact.url, defaultOpen]);
  const box = useRef<HTMLDivElement>(null);
  const pr = prOf(artifact);
  if (pr) return <PullRequestCard pr={pr} title={artifact.title} {...(job ?? artifact.job ? { job: job ?? artifact.job } : {})} {...(conversation ? { conversation } : {})} />;
  if (place.show === "captcha") return <CaptchaCard title={artifact.title} job={place.job} path={place.path} {...(place.run ? { run: place.run } : {})} {...(conversation ? { conversation } : {})} />;
  if (place.show === "prd") return <RequirementsCard artifact={artifact} job={place.job} path={place.path} {...(place.run ? { run: place.run } : {})} {...(conversation ? { conversation } : {})} />;
  if (place.show === "action_required") {
    return (
      <ActionRequiredArtifact
        artifact={artifact}
        {...(place.job ?? job ?? artifact.job ? { job: place.job ?? job ?? artifact.job } : {})}
        {...(place.path ? { path: place.path } : {})}
        {...(place.run ? { run: place.run } : {})}
        {...(place.content !== undefined ? { content: place.content } : {})}
        {...(conversation ? { conversation } : {})}
      />
    );
  }

  const inline = place.show === "file" || place.show === "content" || place.show === "sheet" || place.show === "claims" || place.show === "test";
  const Icon = iconOf(artifact, place);
  const word = wordOf(artifact, basePlace);
  const downloadPath = downloadableFile(artifact);
  const shareUrl = artifactShareUrl(artifact, uiBase);
  const besideHref =
    basePlace.show === "link" && !basePlace.external
      ? basePlace.href
      : served
        ? artifactLink(served, artifact.title, gallery?.links, conversation)
        : undefined;
  const tabHref =
    basePlace.show === "link" && basePlace.external
      ? basePlace.href
      : artifact.url && /^https?:\/\//i.test(artifact.url)
        ? artifact.url
        : besideHref
          ? `${besideHref}${besideHref.includes("?") ? "&" : "?"}open=tab`
          : undefined;
  const hasActions = !!(shareUrl || downloadPath || (preview && tabHref));
  const beside = !bare && !preview && inline && served ? artifactLink(served, artifact.title, gallery?.links, conversation) : undefined;
  const isScrollableDoc =
    preview &&
    (place.show === "content" ||
      (place.show === "file" && place.kind === "html" && artifact.kind !== "video" && artifact.kind !== "audio" && artifactKind(place.path) !== "video" && artifactKind(place.path) !== "audio"));

  const body = (
    <>
      <Inline
        place={place}
        url={artifact.url}
        title={artifact.title}
        navigation={gallery}
        compactWalkthrough={preview}
        bounded={preview && !isScrollableDoc}
        {...(job ?? artifact.job ? { job: job ?? artifact.job } : {})}
        {...(conversation ? { conversation } : {})}
      />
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
  const toggle =
    preview && besideHref
      ? () => void host.openLink(besideHref)
      : inline
        ? () => {
            if (!open) requestAnimationFrame(() => reveal(box.current));
            setOpen(!open);
          }
        : place.show === "link"
          ? () => void host.openLink(place.href)
          : undefined;
  const head = (
    <>
      <span className="flex items-center gap-2">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        {!preview && inline && (open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />)}
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{artifact.title}</span>
        {word && <span className="shrink-0 text-xs text-muted-foreground">{word}</span>}
        {!preview && place.show === "link" && place.external && <ExternalLink className="size-3 shrink-0 text-muted-foreground" />}
      </span>
      {artifact.summary && (!open || preview) && <span className="mt-1 block text-xs text-muted-foreground">{artifact.summary}</span>}
      {place.show === "missing" && <span className="mt-1 block text-xs text-muted-foreground">{place.text}</span>}
    </>
  );
  return (
    <div ref={box} className="rounded-lg border bg-card text-card-foreground" data-testid="artifact-card" data-show={place.show} data-kind={artifact.kind}>
      <div className="flex items-center">
        {toggle ? (
          <button
            type="button"
            onClick={toggle}
            {...(!preview && inline ? { "aria-expanded": open } : {})}
            title={preview && besideHref ? "Open full" : place.show === "link" ? (place.external ? "Open in a new tab" : "Open beside the chat") : undefined}
            className={cn(
              "block min-w-0 flex-1 cursor-pointer px-3 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              open && inline ? (hasActions ? "rounded-tl-lg" : "rounded-t-lg") : (hasActions ? "rounded-l-lg" : "rounded-lg"),
            )}
          >
            {head}
          </button>
        ) : (
          <div className="min-w-0 flex-1 px-3 py-2">{head}</div>
        )}
        {preview && tabHref && (
          <a
            href={shareUrl ?? tabHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              e.preventDefault();
              void host.openLink(tabHref);
            }}
            title={`Open ${artifact.title} in a new tab`}
            aria-label={`Open ${artifact.title} in a new tab`}
            data-testid="artifact-open-tab"
            className={cn(
              "flex shrink-0 cursor-pointer items-center gap-1 self-stretch px-2.5 text-xs text-muted-foreground no-underline transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !shareUrl && !downloadPath && (open && inline ? "rounded-tr-lg" : "rounded-r-lg"),
            )}
          >
            <ExternalLink className="size-3.5" />
          </a>
        )}
        {shareUrl && (
          <ShareArtifactButton
            url={shareUrl}
            title={artifact.title}
            className={cn(
              "flex shrink-0 cursor-pointer items-center self-stretch px-2.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !downloadPath && (open && inline ? "rounded-tr-lg" : "rounded-r-lg"),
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
              open && inline ? "rounded-tr-lg" : "rounded-r-lg",
            )}
          >
            <Download className="size-3.5" />
          </button>
        )}
      </div>
      {open && inline && (
        <div className={cn("border-t px-3 py-2.5", isScrollableDoc && "max-h-[44vh] overflow-y-auto")}>{body}</div>
      )}
    </div>
  );
}

export type ArtifactIcon = ComponentType<{ className?: string }>;

/** How an entry reads in a list (the artifacts panel's index and switcher). */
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
  if (place.show === "claims" || place.show === "prd" || place.show === "action_required") return ListChecks;
  if (place.show === "test") return FlaskConical;
  if (place.show === "link" && (artifact.kind === "app" || artifact.app)) {
    const key = appKey(artifact)?.split("@", 1)[0];
    if (key === "strut/knowledge" || key?.endsWith("/strut/knowledge")) return ConceptNodeIcon;
    return AppWindow;
  }
  if (place.show === "sheet" || (place.show === "file" && place.kind === "table") || artifact.kind === "table") return Table2;
  if (place.show === "link" && place.external) return Globe;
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

function Inline({
  place,
  url,
  title,
  navigation,
  compactWalkthrough = false,
  bounded = false,
  job,
  conversation,
}: {
  place: ArtifactPlace;
  url?: string;
  title?: string;
  navigation?: ImageNavigation;
  compactWalkthrough?: boolean;
  bounded?: boolean;
  job?: string;
  conversation?: string;
}) {
  const needsRun = place.show === "file" && !place.run;
  const found = useJobRun(needsRun ? place.job : undefined, url);
  if (place.show === "content") return <DocumentView text={place.text} kind={place.kind} className={bounded ? "text-sm" : "max-h-[60vh] overflow-auto text-sm"} />;
  if (place.show === "sheet") return <SheetView spreadsheet={place.spreadsheet} maxHeight={bounded ? "44vh" : "60vh"} />;
  if (place.show === "claims") return "node" in place ? <AppClaims node={place.node} /> : <AppClaims app={place.app} />;
  if (place.show === "test") return <TestCard test={place.test} concept={place.concept} {...(job ? { job } : {})} {...(conversation ? { conversation } : {})} />;
  if (place.show !== "file") return null;
  const run = place.run ?? found.data;
  if (!run) return found.isPending ? <p className="text-xs text-muted-foreground">Reading…</p> : <Notice>This file's job is not on file here.</Notice>;
  if (place.kind === "table") return <SheetView workflow={run.workflow} runId={run.runId} path={place.path} maxHeight={bounded ? "44vh" : "60vh"} />;
  if (place.kind === "walkthrough" && compactWalkthrough) return <WalkthroughPlayer workflow={run.workflow} runId={run.runId} path={place.path} mode="compact" />;
  return <ArtifactView workflow={run.workflow} runId={run.runId} path={place.path} title={title} navigation={navigation} className={bounded ? undefined : "max-h-[70vh] overflow-auto"} />;
}
