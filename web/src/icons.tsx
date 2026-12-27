import type { ComponentChildren, JSX } from "preact";

type IconProps = JSX.SVGAttributes<SVGSVGElement> & { size?: number };

export function CloseIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <line x1="6" y1="6" x2="18" y2="18" />
      <line x1="18" y1="6" x2="6" y2="18" />
    </svg>
  );
}

export function StopIcon({ size = 10, ...rest }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true" {...rest}>
      <rect x="4" y="4" width="16" height="16" rx="3" />
    </svg>
  );
}

export function CopyIcon({ size = 13, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function HistoryIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="21" y2="12" />
      <line x1="3" y1="18" x2="21" y2="18" />
    </svg>
  );
}

export function CheckIcon({ size = 13, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function GearIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </svg>
  );
}

export function MicIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0" />
      <line x1="12" y1="17" x2="12" y2="21" />
      <line x1="8" y1="21" x2="16" y2="21" />
    </svg>
  );
}

export function ClockIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15.5 14" />
    </svg>
  );
}

export function EyeIcon({ size = 13, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export function UserIcon({ size = 13, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}

export function ArrowLeftIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <line x1="19" y1="12" x2="5" y2="12" />
      <polyline points="12 19 5 12 12 5" />
    </svg>
  );
}

export function PaperclipIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

export function FileIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}

export function ConceptNodeIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <circle cx="12" cy="11.5" r="3.25" />
      <circle cx="19" cy="5" r="2" />
      <circle cx="4.5" cy="7.5" r="2" />
      <circle cx="11.5" cy="20" r="2" />
      <path d="M14.38 9.29 17.53 6.36" />
      <path d="M9.13 9.97 6.26 8.44" />
      <path d="M11.81 14.74 11.62 18" />
    </svg>
  );
}

// ── Run overview: the kinds of work in a run's timeline, and artifact kinds ──

function Outline({ size, rest, children }: { size: number; rest: JSX.SVGAttributes<SVGSVGElement>; children: ComponentChildren }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

export function AgentIcon({ size = 12, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <rect x="5" y="8" width="14" height="11" rx="2" />
      <line x1="12" y1="4" x2="12" y2="8" />
      <circle cx="9.5" cy="13.5" r="1" />
      <circle cx="14.5" cy="13.5" r="1" />
    </Outline>
  );
}

export function SparkIcon({ size = 12, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M12 3l2 7 7 2-7 2-2 7-2-7-7-2 7-2z" /></Outline>;
}

export function SubflowIcon({ size = 12, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <rect x="9" y="3" width="6" height="5" rx="1" />
      <rect x="3" y="16" width="6" height="5" rx="1" />
      <rect x="15" y="16" width="6" height="5" rx="1" />
      <path d="M12 8v4M6 16v-4h12v4" />
    </Outline>
  );
}

export function LoopIcon({ size = 12, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M4 11V9a3 3 0 0 1 3-3h13l-3-3M20 13v2a3 3 0 0 1-3 3H4l3 3" /></Outline>;
}

export function RunLinkIcon({ size = 12, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M7 17L17 7M8 7h9v9" /></Outline>;
}

export function StepIcon({ size = 12, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><rect x="6" y="6" width="12" height="12" rx="2" /></Outline>;
}

export function ExternalIcon({ size = 13, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></Outline>;
}

export function DownloadIcon({ size = 13, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M12 4v11M7 10l5 5 5-5M5 20h14" /></Outline>;
}

/** A document with a downward arrow: download as PDF. */
export function FileDownIcon({ size = 13, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <path d="M12 18v-6" />
      <path d="M9 15l3 3 3-3" />
    </Outline>
  );
}

export function ImageIcon({ size = 14, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="M21 16l-5-5-9 8" />
    </Outline>
  );
}

/** An app (plans/apps.md): a window with a sidebar — the Apps section's glyph. */
export function AppGlyph({ size = 12, ...rest }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" {...rest}>
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d="M1.5 6h13M6 6v7.5" />
    </svg>
  );
}

/** Four squares: every app (the rail's All apps). */
export function GridIcon({ size = 16, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="14" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
    </Outline>
  );
}

/** A pushpin: an app pinned to the rail. */
export function PinIcon({ size = 14, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </Outline>
  );
}

/** A window with its left panel: the sidebar's collapse / expand button. */
export function SidebarIcon({ size = 16, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="9" y1="4" x2="9" y2="20" />
    </Outline>
  );
}

export function SearchIcon({ size = 14, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></Outline>;
}

export function ChevronLeftIcon({ size = 14, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M15 6l-6 6 6 6" /></Outline>;
}

export function ChevronRightIcon({ size = 14, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M9 6l6 6-6 6" /></Outline>;
}

export function ArrowRightIcon({ size = 14, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M5 12h14M13 6l6 6-6 6" /></Outline>;
}

/** A padlock, closed: an edit that stays (a team's package, Packages). */
export function LockIcon({ size = 12, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></Outline>;
}

/** A padlock, open: an edit that can be locked. */
export function UnlockIcon({ size = 12, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 7.6-1.7" /></Outline>;
}

/** Three connected nodes: share a standalone link. */
export function ShareIcon({ size = 13, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
      <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
    </Outline>
  );
}

/** A circular arrow: load the page again (the hold panel's Reload). */
export function ReloadIcon({ size = 13, ...rest }: IconProps) {
  return <Outline size={size} rest={rest}><path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5" /></Outline>;
}

export function PlayIcon({ size = 12, ...rest }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true" {...rest}>
      <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" />
    </svg>
  );
}

export function PauseIcon({ size = 12, ...rest }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true" {...rest}>
      <rect x="6" y="4" width="4" height="16" rx="1" />
      <rect x="14" y="4" width="4" height="16" rx="1" />
    </svg>
  );
}

export function TrashIcon({ size = 14, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </Outline>
  );
}

export function EditIcon({ size = 13, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </Outline>
  );
}

export function CrosshairIcon({ size = 13, ...rest }: IconProps) {
  return (
    <Outline size={size} rest={rest}>
      <circle cx="12" cy="12" r="7" />
      <line x1="12" y1="2" x2="12" y2="6" />
      <line x1="12" y1="18" x2="12" y2="22" />
      <line x1="2" y1="12" x2="6" y2="12" />
      <line x1="18" y1="12" x2="22" y2="12" />
    </Outline>
  );
}
