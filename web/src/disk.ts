// Words for the disk banner and page (components/DiskBanner.tsx, DiskDialog.tsx).

import type { DiskArea } from "./api";

export const fmtBytes = (n: number): string => {
  if (n < 1e6) return `${Math.round(n / 1e3)} KB`;
  if (n < 1e9) return `${Math.round(n / 1e6)} MB`;
  return `${(n / 1e9).toFixed(1)} GB`;
};

export const lowLine = (u: { freePct: number; freeGB: number }): string =>
  `Disk space is low: ${u.freePct.toFixed(1)}% free (${u.freeGB.toFixed(1)} GB).`;

/** Each folder the page sizes, by what a person calls it. */
export const AREA_LABELS: Record<DiskArea, string> = {
  jobs: "Jobs",
  workflows: "Workflow runs",
  artifacts: "Run files",
  steps: "Steps",
  repos: "Repository copies",
  sessions: "Agent threads",
  chats: "Chats",
};
