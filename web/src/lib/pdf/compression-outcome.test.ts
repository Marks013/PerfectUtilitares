import { EventEmitter } from "node:events";
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compressPdfFile, PdfToolError } from "./compression";
import { NO_PDF_COMPRESSION_OVERRIDES, type PdfCompressionOptions } from "./compression-types";

const mocks = vi.hoisted(() => ({
  analyze: vi.fn(),
  commit: vi.fn(),
  copy: vi.fn(),
  discard: vi.fn(),
  read: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  signature: vi.fn(),
  spawn: vi.fn(),
  stat: vi.fn(),
  validateStructural: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs/promises", async original => ({
  ...(await original<typeof import("node:fs/promises")>()),
  copyFile: mocks.copy,
  readFile: mocks.read,
  rename: mocks.rename,
  rm: mocks.remove,
  stat: mocks.stat,
}));
vi.mock("./compression-analyzer", () => ({ analyzePdfCompressionProfile: mocks.analyze }));
vi.mock("./compression-semantic", () => ({ validateSemanticCandidate: vi.fn() }));
vi.mock("./compression-signature", () => ({ hasPdfDigitalSignature: mocks.signature }));
vi.mock("./compression-visual", () => ({
  optimizeMonochromeRasterCandidate: vi.fn(),
  rasterizePdfForCompression: vi.fn(),
  validateStructuralCandidate: mocks.validateStructural,
}));
vi.mock("./storage", () => ({
  commitPdfOutput: mocks.commit,
  discardPdfOutput: mocks.discard,
  reservePdfOutput: async () => ({ temporaryPath: "output.tmp" }),
  resolvePdfStorageKey: (key: string) => key,
}));

const options: PdfCompressionOptions = {
  colorMode: "KEEP_DETECTED",
  dpi: 144,
  imageQuality: 75,
  monochromeThreshold: 160,
  method: "AUTO",
  quality: "BALANCED",
  userOverrides: NO_PDF_COMPRESSION_OVERRIDES,
  allowSemanticLoss: false,
  preserveTextLayer: true,
};
const run = (method = options.method) =>
  compressPdfFile({
    inputStorageKey: "original.pdf",
    jobId: "job-1",
    outputName: "output.pdf",
    options: { ...options, method },
  });
const toolMock = () =>
  Object.assign(new EventEmitter(), {
    stderr: Object.assign(new EventEmitter(), { setEncoding: vi.fn() }),
    kill: vi.fn(),
  });

beforeEach(async () => {
  vi.resetAllMocks();
  const doc = await PDFDocument.create();
  doc.addPage();
  mocks.read.mockResolvedValue(await doc.save());
  mocks.analyze.mockResolvedValue({ contentKind: "VECTOR", imageCount: 0 });
  mocks.remove.mockResolvedValue(undefined);
  mocks.discard.mockResolvedValue(undefined);
  mocks.stat.mockResolvedValue({ size: 1_000 });
  mocks.commit.mockResolvedValue({ sizeBytes: 1_000n });
  mocks.spawn.mockImplementation(() => {
    const child = toolMock();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  });
});

afterEach(() => vi.useRealTimers());

describe("structural compression outcome", () => {
  it.each(["AUTO", "LOSSLESS"] as const)("keeps qpdf timeout retryable in %s", async method => {
    vi.useFakeTimers();
    const child = toolMock();
    mocks.spawn.mockReturnValue(child);
    const result = run(method).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await result).toMatchObject({ code: "PDF_TOOL_TIMEOUT" });

    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.discard).toHaveBeenCalledOnce();
  });

  it("keeps a validated candidate with insufficient savings separate from a tool failure", async () => {
    mocks.stat.mockResolvedValueOnce({ size: 1_000 }).mockResolvedValueOnce({ size: 997 });
    await expect(run()).resolves.toMatchObject({
      outcome: "UNCHANGED",
      planReason: expect.stringContaining("ganho mínimo"),
    });
    expect(mocks.validateStructural).toHaveBeenCalledOnce();
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("original.pdf", "output.tmp");
  });

  it("keeps the original and discloses structural rejection in automatic mode", async () => {
    mocks.validateStructural.mockRejectedValueOnce(new PdfToolError("PDF_STRUCTURAL_INTEGRITY_FAILED", "rejected"));
    await expect(run()).resolves.toMatchObject({
      outcome: "UNCHANGED",
      planReason: expect.stringContaining("verificação de integridade"),
    });
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("original.pdf", "output.tmp");
    expect(mocks.rename).not.toHaveBeenCalled();
  });

  it("preserves a signed PDF without running qpdf", async () => {
    mocks.signature.mockReturnValue(true);
    await expect(run()).resolves.toMatchObject({
      outcome: "UNCHANGED",
      planReason: expect.stringContaining("assinatura digital"),
    });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("original.pdf", "output.tmp");
  });
});
