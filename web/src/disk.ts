// Words for the disk guard's UI (components/DiskBanner.tsx, DiskDialog.tsx).

export const fmtBytes = (n: number): string => {
  if (n < 1e6) return `${Math.round(n / 1e3)} KB`;
  if (n < 1e9) return `${Math.round(n / 1e6)} MB`;
  return `${(n / 1e9).toFixed(1)} GB`;
};

/** What a refused real sweep means, in the person's words. */
export const sweepOffNote = (message: string): string | null =>
  message.startsWith("sweep_off")
    ? "Sweeping is off: the guard only alerts. To let it delete old data, set the mode to “Sweep, then alert”, save, and sweep again."
    : null;

export const alertLine = (a: { freePct: number; freeGB: number }): string =>
  `Disk space is low: ${a.freePct.toFixed(1)}% free (${a.freeGB.toFixed(1)} GB).`;

export const GROW_VOLUME_STEPS = [
  "In the AWS console, open EC2 → Volumes, select this server's volume and choose Modify volume to a larger size.",
  "Wait until the volume is “in-use – optimizing”, then extend the partition and filesystem on the server (growpart, then resize2fs or xfs_growfs).",
];
