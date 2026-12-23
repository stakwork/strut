import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isPdf, MAX_PIXELS, openPdf, pageName, pageScale } from "./pdf.js";

/**
 * `@strut/kit/pdf`: what a page is drawn at and named, and opening a PDF
 * with pdf.js on this thread. Drawing needs a browser's canvas, so it is not
 * here: the app build's test checks what an app's document carries.
 */

/** A PDF of empty pages of these sizes, in points, its xref exact. */
function pdfOf(sizes: Array<[number, number]>): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${sizes.map((_, i) => `${i + 3} 0 R`).join(" ")}] /Count ${sizes.length} >>`,
    ...sizes.map(([w, h]) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] >>`),
  ];
  let text = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(text.length);
    text += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) text += `${String(at).padStart(10, "0")} 00000 n \n`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(text);
}

const fileOf = (bytes: Uint8Array, name: string, type = "application/pdf") => new File([bytes as BlobPart], name, { type });

describe("a PDF's pages", () => {
  it("is a PDF by its type, or by its name where the picker gave no type", () => {
    assert.equal(isPdf(new File([], "scan.pdf", { type: "application/pdf" })), true);
    assert.equal(isPdf(new File([], "SCAN.PDF")), true);
    assert.equal(isPdf(new File([], "scan", { type: "application/pdf" })), true);
    assert.equal(isPdf(new File([], "page.jpg", { type: "image/jpeg" })), false);
    assert.equal(isPdf(new Blob([])), false);
  });

  it("draws a page with its long side at maxSide, and never past what an iPhone's canvas holds", () => {
    assert.equal(pageScale(595, 842) * 842, 1600, "A4 portrait: 1600 px tall");
    assert.equal(pageScale(842, 595, 1000) * 842, 1000, "landscape: its width");
    const big = pageScale(595, 842, 20_000);
    assert.ok(595 * 842 * big * big <= MAX_PIXELS * 1.0001, "a very large maxSide is held to the canvas limit");
  });

  it("names each page after the PDF, its number padded to sort", () => {
    assert.equal(pageName("Thesis 1998.pdf", 7, 240), "Thesis 1998-p007.jpg");
    assert.equal(pageName("scan.PDF", 12, 1200), "scan-p0012.jpg");
    assert.equal(pageName(undefined, 1, 2), "page-p001.jpg");
    assert.equal(pageName(".pdf", 1, 2), "page-p001.jpg");
  });

  it("opens a PDF on this thread and counts its pages; a page it does not have is refused", async () => {
    const pdf = await openPdf(fileOf(pdfOf([[595, 842], [842, 595], [595, 842]]), "three.pdf"));
    try {
      assert.equal(pdf.count, 3);
      await assert.rejects(pdf.page(0), RangeError);
      await assert.rejects(pdf.page(4), /page 4: the PDF has 3/);
    } finally {
      await pdf.close();
    }
  });

  it("a file that is not a PDF throws pdf.js's InvalidPDFException", async () => {
    await assert.rejects(openPdf(fileOf(new TextEncoder().encode("not a pdf at all"), "notes.pdf")), (e: Error) => e.name === "InvalidPDFException");
  });
});
