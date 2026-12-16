import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument, PDFHexString, PDFName } from "pdf-lib";
import { expect, it, vi } from "vitest";
import { compressPdfFile } from "./compression";
import { hasPdfDigitalSignature } from "./compression-signature";
import type { PdfCompressionOptions } from "./compression-types";
import { pdfCompressionOptionsSchema } from "./schema";
import { commitPdfOutput, reservePdfOutput, resolvePdfStorageKey } from "./storage";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("./storage", () => ({
  reservePdfOutput: vi.fn(),
  resolvePdfStorageKey: vi.fn(),
  commitPdfOutput: vi.fn().mockResolvedValue({}),
  discardPdfOutput: vi.fn(),
}));

async function pdfWithSignatureField(kind: "empty" | "signature" | "timestamp") {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  page.drawText("Synthetic document with a signature field");
  const field = pdf.context.obj({ FT: "Sig", T: PDFHexString.fromText("Field") });
  const form = pdf.context.obj({ Fields: [pdf.context.register(field)] });
  pdf.catalog.set(PDFName.of("AcroForm"), pdf.context.register(form));
  if (kind !== "empty") {
    const signature = pdf.context.obj({
      ByteRange: [0, 100, 200, 300],
      Contents: PDFHexString.of("ABCD"),
      ...(kind === "timestamp" ? { Type: "DocTimeStamp" } : {}),
    });
    field.set(PDFName.of("V"), kind === "timestamp" ? signature : pdf.context.register(signature));
  }
  return pdf.save();
}

it.each(["signature", "timestamp"] as const)("recognizes a %s dictionary without validating its cryptographic value", async (kind) => {
  const pdf = await PDFDocument.load(await pdfWithSignatureField(kind));
  expect(hasPdfDigitalSignature(pdf)).toBe(true);
});

it("does not block an empty signature field", async () => {
  const pdf = await PDFDocument.load(await pdfWithSignatureField("empty"));
  expect(hasPdfDigitalSignature(pdf)).toBe(false);
});

const modes: Array<Partial<PdfCompressionOptions>> = [
  { quality: "SCREEN" },
  { quality: "BALANCED" },
  { quality: "PRINT" },
  { quality: "AUTOMATIC" },
  { quality: "CUSTOM", method: "LOSSLESS" },
  { quality: "CUSTOM", method: "RASTER", preserveTextLayer: false, allowSemanticLoss: true },
];

it.each(modes)("preserves the original bytes without invoking a candidate engine (%j)", async (options) => {
  const directory = await mkdtemp(path.join(tmpdir(), "pdf-signature-test-"));
  try {
    const input = path.join(directory, "signed.pdf");
    const output = path.join(directory, "out.pdf");
    const fixture = Buffer.from(await pdfWithSignatureField("signature"));
    await writeFile(input, fixture);
    vi.mocked(resolvePdfStorageKey).mockReturnValue(input);
    vi.mocked(reservePdfOutput).mockResolvedValue({ temporaryPath: output } as Awaited<ReturnType<typeof reservePdfOutput>>);

    const result = await compressPdfFile({
      inputStorageKey: "fixture.pdf",
      jobId: "synthetic",
      options: pdfCompressionOptionsSchema.parse(options.quality === "CUSTOM"
        ? { dpi: 150, colorMode: "KEEP_DETECTED", imageQuality: 72, monochromeThreshold: 160, ...options }
        : options),
      outputName: "out.pdf",
    });

    expect(result).toMatchObject({ outcome: "UNCHANGED", strategy: "SKIP", appliedOptions: null, selectedCandidate: null });
    expect(result.planReason).toContain("assinatura digital");
    expect(await readFile(output)).toEqual(fixture);
    expect(spawn).not.toHaveBeenCalled();
    expect(commitPdfOutput).toHaveBeenCalledWith(expect.objectContaining({ temporaryPath: output }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
