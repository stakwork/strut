/**
 * Task answer photo PDF & ZIP builder.
 *
 * Builds a minimal, spec-compliant PDF 1.4 containing one full-bleed page per
 * photo in sequence order (no extra answer fields or metadata), using `sharp`
 * to normalize orientation (EXIF rotate), colorspace (sRGB), and baseline JPEG
 * encoding (`/DCTDecode`). Multiple tasks are bundled into a ZIP archive with
 * one PDF per task via `writeZip`.
 */
import sharp from "sharp";
import { writeZip, type ZipEntry } from "../steps/lib/docx/_zip.js";
import type { RunAttachment } from "../core.js";
import type { Lease, TaskRecord } from "./task-store.js";

/** Max page box in PDF points (US Letter: 612 × 792 pt at 72 dpi).
 *  Large phone photos scale into this box while keeping their exact aspect
 *  ratio and full-resolution embedded JPEG bytes; smaller images stay 1 px = 1 pt. */
const MAX_PORTRAIT_W = 612;
const MAX_PORTRAIT_H = 792;

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|tiff?|heic|heif)$/i;

/** Whether an attachment is a photo/image we can embed in a PDF. */
export function isPhotoAttachment(a: Pick<RunAttachment, "path" | "mediaType">): boolean {
  return a.mediaType ? a.mediaType.startsWith("image/") : IMAGE_EXT.test(a.path);
}

/** Answer photos for a completed task, in the exact sequence order the worker submitted them. */
export function answerPhotos(task: Pick<TaskRecord, "by">, leases: readonly Lease[]): RunAttachment[] {
  const lease =
    (task.by ? leases.find((l) => l.worker === task.by && l.status === "submitted") : undefined) ??
    leases.find((l) => l.status === "submitted");
  return (lease?.attachments ?? []).filter(isPhotoAttachment);
}

/** Sanitize a string into a safe ASCII filename stem. */
export function safeFileSlug(raw: string, fallback: string, maxLen = 60): string {
  const cleaned = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, maxLen)
    .replace(/[-._]+$/g, "");
  return cleaned || fallback;
}

/** Short human-friendly caption extracted from a task's `show` or `group`, if any. */
function taskCaption(task: Pick<TaskRecord, "group" | "show">): string {
  if (task.group?.trim()) return task.group.trim();
  if (task.show && typeof task.show === "object" && !Array.isArray(task.show)) {
    const s = task.show as Record<string, unknown>;
    for (const k of ["title", "name", "label", "prompt", "question"]) {
      if (typeof s[k] === "string" && s[k].trim()) return s[k].trim();
    }
  }
  return "";
}

/** Filename for a single task's PDF, guaranteed unique within `used` when provided. */
export function taskPdfFilename(task: Pick<TaskRecord, "id" | "type" | "group" | "show">, used?: Set<string>): string {
  const shortId = safeFileSlug(task.id.slice(0, 12), "task", 16);
  const caption = taskCaption(task);
  const stem = caption ? `${safeFileSlug(caption, "task", 44)}-${shortId}` : `${safeFileSlug(task.type, "task", 32)}-${shortId}`;
  let name = `${stem}.pdf`;
  if (used) {
    let n = 2;
    while (used.has(name.toLowerCase())) {
      name = `${stem}-${n}.pdf`;
      n++;
    }
    used.add(name.toLowerCase());
  }
  return name;
}

function fmtPt(n: number): string {
  return n.toFixed(2).replace(/\.?0+$/, "");
}

function pageDimensions(width: number, height: number): { pageW: number; pageH: number } {
  const maxW = width > height ? MAX_PORTRAIT_H : MAX_PORTRAIT_W;
  const maxH = width > height ? MAX_PORTRAIT_W : MAX_PORTRAIT_H;
  const scale = Math.min(1, maxW / width, maxH / height);
  return { pageW: Math.max(1, width * scale), pageH: Math.max(1, height * scale) };
}

/** Build a PDF 1.4 buffer containing one page per photo, in sequence order. */
export async function imagesToPdf(images: readonly Uint8Array[]): Promise<Buffer> {
  if (images.length === 0) throw new Error("imagesToPdf requires at least one image");

  // Normalize every photo to baseline sRGB JPEG with EXIF rotation applied.
  const prepared: Array<{ jpeg: Buffer; width: number; height: number }> = [];
  for (const raw of images) {
    const { data, info } = await sharp(raw)
      .rotate()
      .flatten({ background: "#ffffff" })
      .toColorspace("srgb")
      .jpeg({ quality: 88, progressive: false })
      .toBuffer({ resolveWithObject: true });
    if (!info.width || !info.height) throw new Error("image has zero dimensions");
    prepared.push({ jpeg: data, width: info.width, height: info.height });
  }

  // PDF objects:
  // 1: Catalog
  // 2: Pages
  // For each image i (0..n-1):
  //   base = 3 + i * 3
  //   base + 0: Image XObject (/Im0)
  //   base + 1: Page content stream
  //   base + 2: Page dictionary
  const n = prepared.length;
  const pageIds: number[] = [];
  for (let i = 0; i < n; i++) pageIds.push(3 + i * 3 + 2);

  const chunks: Buffer[] = [];
  const offsets: number[] = [0]; // 1-indexed; entry 0 is the free head
  let offset = 0;

  const push = (buf: Buffer | string) => {
    const b = typeof buf === "string" ? Buffer.from(buf, "latin1") : buf;
    chunks.push(b);
    offset += b.length;
  };

  // Header + binary comment
  push(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Object 1: Catalog
  offsets.push(offset);
  push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  // Object 2: Pages
  offsets.push(offset);
  push(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${n} >>\nendobj\n`);

  // Image + content + page objects
  for (let i = 0; i < n; i++) {
    const { jpeg, width, height } = prepared[i]!;
    const imgId = 3 + i * 3;
    const contentId = imgId + 1;
    const pageId = imgId + 2;
    const { pageW, pageH } = pageDimensions(width, height);
    const wPt = fmtPt(pageW);
    const hPt = fmtPt(pageH);

    // Image XObject
    offsets.push(offset);
    push(
      `${imgId} 0 obj\n` +
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\n` +
        `stream\n`,
    );
    push(jpeg);
    push("\nendstream\nendobj\n");

    // Content stream
    const stream = `q\n${wPt} 0 0 ${hPt} 0 0 cm\n/Im0 Do\nQ\n`;
    offsets.push(offset);
    push(`${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`);

    // Page
    offsets.push(offset);
    push(
      `${pageId} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] ` +
        `/Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\n` +
        `endobj\n`,
    );
  }

  // Cross-reference table
  const xrefOffset = offset;
  const totalObjects = offsets.length;
  push(`xref\n0 ${totalObjects}\n`);
  push("0000000000 65535 f \n");
  for (let id = 1; id < totalObjects; id++) {
    push(`${String(offsets[id]!).padStart(10, "0")} 00000 n \n`);
  }

  // Trailer
  push(`trailer\n<< /Size ${totalObjects} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

/** Bundle per-task PDFs into a single ZIP archive. */
export function tasksToZip(entries: readonly ZipEntry[]): Buffer {
  return writeZip([...entries]);
}
