import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { PDFDocument, PDFName, PDFNumber } from "pdf-lib";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateStructuralCandidate } from "./compression-visual";
import { validateSemanticCandidate } from "./compression-semantic";
import { runWithPdfAbortSignal } from "./execution-abort";

const mocks = vi.hoisted(() => ({
  mkdtemp: vi.fn(),
  readFile: vi.fn(),
  rm: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  mkdtemp: mocks.mkdtemp,
  readFile: mocks.readFile,
  rm: mocks.rm,
}));

const inputPath = "/synthetic/source.pdf";
const candidatePath = "/synthetic/candidate.pdf";

async function pdfBytes({ secondPageCrop = 100, userUnit = 1 } = {}) {
  const document = await PDFDocument.create();
  for (let index = 0; index < 7; index += 1) {
    const page = document.addPage([100, 150]);
    if (index === 1) page.setCropBox(0, 0, secondPageCrop, 150);
    page.node.set(PDFName.of("UserUnit"), PDFNumber.of(userUnit));
  }
  return Buffer.from(await document.save());
}

async function pngBytes(background: string) {
  return sharp({ create: { width: 32, height: 32, channels: 3, background } })
    .png()
    .toBuffer();
}

describe("structural candidate validation with Poppler", () => {
  const fixtures = new Map<string, Buffer>();
  const renderOutputs = new Map<string, Buffer>();
  const activeDirectories = new Set<string>();
  let peakDirectories: number;
  let nextDirectory: number;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv("PDF_RENDERER", "poppler");
    vi.stubEnv("PDF_POPPLER_PATH", "fixture-pdftoppm");
    fixtures.clear();
    renderOutputs.clear();
    activeDirectories.clear();
    peakDirectories = 0;
    nextDirectory = 0;
    const pdf = await pdfBytes();
    const png = await pngBytes("#000000");
    fixtures.set(inputPath, pdf);
    fixtures.set(candidatePath, pdf);
    renderOutputs.set(inputPath, png);
    renderOutputs.set(candidatePath, png);
    mocks.mkdtemp.mockImplementation(async (prefix: string) => {
      const directory = `${prefix}${++nextDirectory}`;
      activeDirectories.add(directory);
      peakDirectories = Math.max(peakDirectories, activeDirectories.size);
      return directory;
    });
    mocks.rm.mockImplementation(async (directory: string) => {
      activeDirectories.delete(directory);
      fixtures.delete(path.join(directory, "page.png"));
    });
    mocks.readFile.mockImplementation(async (file: string) => {
      const bytes = fixtures.get(file);
      if (!bytes) throw new Error(`Unexpected fixture read: ${file}`);
      return bytes;
    });
    mocks.spawn.mockImplementation((_program: string, args: string[]) => {
      const input = args.at(-2);
      const output = args.at(-1);
      const bytes = input && renderOutputs.get(input);
      if (!output || !bytes) throw new Error("Missing Poppler render fixture");
      fixtures.set(`${output}.png`, bytes);
      const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
      queueMicrotask(() => child.emit("close", 0));
      return child;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("reuses the geometry documents for every Poppler sample and reads each fingerprint once", async () => {
    await validateSemanticCandidate(inputPath, candidatePath);
    const reads = mocks.readFile.mock.calls.map(([file]) => file).filter((file) => file.endsWith(".pdf"));
    expect(reads).toEqual([inputPath, candidatePath, inputPath, candidatePath]);
    expect(mocks.spawn).toHaveBeenCalledTimes(10);
    expect(activeDirectories.size).toBe(0);
  });

  it("loads each PDF once and compares only one sampled pair at a time", async () => {
    const load = vi.spyOn(PDFDocument, "load");

    await expect(validateStructuralCandidate(inputPath, candidatePath)).resolves.toBeUndefined();

    const readsOfPdf = mocks.readFile.mock.calls
      .map(([file]) => file)
      .filter((file) => file.endsWith(".pdf"));
    expect(readsOfPdf).toEqual([inputPath, candidatePath]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(mocks.spawn.mock.calls.map(([program, args]) => [
      program, args[1], args[3], args.at(-2),
    ])).toEqual([1, 3, 4, 6, 7].flatMap((page) =>
      [inputPath, candidatePath].map((file) => [
        "fixture-pdftoppm", String(page), String(page), file,
      ]),
    ));
    expect(peakDirectories).toBe(2);
    expect(activeDirectories.size).toBe(0);

    // Change the same path between comparisons. The non-sampled page still gets its boxes checked.
    fixtures.set(candidatePath, await pdfBytes({ secondPageCrop: 95 }));
    mocks.spawn.mockClear();
    await expect(validateStructuralCandidate(inputPath, candidatePath))
      .rejects.toMatchObject({ code: "PDF_STRUCTURAL_INTEGRITY_FAILED" });
    expect(load).toHaveBeenCalledTimes(4);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each([
    { unit: 100, width: 100, height: 150 },
    { unit: 1, width: 6_500, height: 6_500 },
  ])("rejects unsafe Poppler dimensions before spawning: %o", async ({ unit, width, height }) => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([width, height]);
    page.node.set(PDFName.of("UserUnit"), PDFNumber.of(unit));
    const bytes = Buffer.from(await pdf.save());
    fixtures.set(inputPath, bytes);
    fixtures.set(candidatePath, bytes);

    await expect(validateStructuralCandidate(inputPath, candidatePath))
      .rejects.toMatchObject({ code: "PDF_IMAGE_TOO_LARGE" });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("rejects a physical scale change before rendering", async () => {
    fixtures.set(candidatePath, await pdfBytes({ userUnit: 2 }));
    await expect(validateStructuralCandidate(inputPath, candidatePath))
      .rejects.toMatchObject({ code: "PDF_STRUCTURAL_INTEGRITY_FAILED" });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("still rejects a visually different sampled page and cleans up both renders", async () => {
    renderOutputs.set(candidatePath, await pngBytes("#FFFFFF"));

    await expect(validateStructuralCandidate(inputPath, candidatePath))
      .rejects.toMatchObject({ code: "PDF_STRUCTURAL_INTEGRITY_FAILED" });
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(activeDirectories.size).toBe(0);
  });

  it("propagates cancellation without starting a sample", async () => {
    const reason = new Error("synthetic cancellation");
    const controller = new AbortController();
    controller.abort(reason);

    await expect(runWithPdfAbortSignal(
      controller.signal,
      () => validateStructuralCandidate(inputPath, candidatePath),
    )).rejects.toBe(reason);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("keeps the PDF.js backend available without starting Poppler", async () => {
    vi.stubEnv("PDF_RENDERER", "pdfjs");

    await expect(validateStructuralCandidate(inputPath, candidatePath)).resolves.toBeUndefined();

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
  });
});
