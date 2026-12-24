import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { buildPdfFromImages } from "@/lib/pdf/images-to-pdf";
import { runWithPdfAbortSignal } from "@/lib/pdf/execution-abort";

const originalStorageDirectory = process.env.PDF_STORAGE_DIR;
let temporaryDirectory: string | null = null;

afterEach(async () => {
  process.env.PDF_STORAGE_DIR = originalStorageDirectory;
  if (temporaryDirectory) {
    await rm(temporaryDirectory, { force: true, recursive: true });
    temporaryDirectory = null;
  }
});

async function createImage(storageKey: string, width: number, height: number) {
  if (!temporaryDirectory) {
    throw new Error("O diretório temporário do teste não foi inicializado.");
  }

  const filePath = path.join(temporaryDirectory, storageKey);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    await sharp({
      create: {
        background: "#35b7a5",
        channels: 3,
        height,
        width,
      },
    })
      .png()
      .toBuffer(),
  );
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("images to PDF", { timeout: 30_000 }, () => {
  it("embeds identical images only once while preserving page order and count", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    await createImage("a.png", 160, 90);
    await createImage("b.png", 90, 160);
    await createImage("c.png", 160, 90);
    const bytes = await buildPdfFromImages({
      inputs: ["a.png", "b.png", "c.png"].map(storageKey => ({ storageKey, originalName: storageKey })),
      margin: 0,
      pageSize: "IMAGE",
    });
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPages().map(page => page.getWidth())).toEqual([120, 67.5, 120]);
    const images = pdf.context
      .enumerateIndirectObjects()
      .filter(([, object]) => object instanceof PDFRawStream && object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"));
    expect(images).toHaveLength(2);
  });

  it("stops processing an image batch immediately after cancellation", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    await createImage("a.png", 160, 90);
    const controller = new AbortController();
    const progress: number[] = [];
    const image = { storageKey: "a.png", originalName: "a.png" };
    await expect(
      runWithPdfAbortSignal(controller.signal, () =>
        buildPdfFromImages({
          inputs: [image, image],
          margin: 0,
          pageSize: "IMAGE",
          onProgress(value) {
            progress.push(value);
            controller.abort(new Error("cancelled"));
          },
        }),
      ),
    ).rejects.toThrow("cancelled");
    expect(progress).toHaveLength(1);
  });

  it("creates one A4 page per ordered image", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    await createImage("job/input/portrait.png", 200, 400);
    await createImage("job/input/landscape.png", 400, 200);

    const bytes = await buildPdfFromImages({
      inputs: [
        {
          originalName: "portrait.png",
          storageKey: "job/input/portrait.png",
        },
        {
          originalName: "landscape.png",
          storageKey: "job/input/landscape.png",
        },
      ],
      margin: 24,
      pageSize: "A4",
    });
    const document = await PDFDocument.load(bytes);

    expect(document.getPageCount()).toBe(2);
    expect(document.getPage(0).getWidth()).toBeLessThan(document.getPage(0).getHeight());
    expect(document.getPage(1).getWidth()).toBeGreaterThan(document.getPage(1).getHeight());
  });

  it("retains A4 geometry while reducing print pixels and leaving small files at native resolution", async () => {
    temporaryDirectory = await mkdtemp(path.join(process.env.PERFECT_PDF_TEST_TEMP ?? tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    await createImage("job/input/large.png", 2800, 4200);
    await createImage("job/input/small.png", 160, 90);
    const inputs = [
      { originalName: "large.png", storageKey: "job/input/large.png" },
      { originalName: "small.png", storageKey: "job/input/small.png" },
    ];
    const settings = { inputs, margin: 24, pageSize: "A4" as const };
    const original = await buildPdfFromImages(settings);
    const optimized = await buildPdfFromImages({ ...settings, imageMode: "PRINT" });

    const readDimensions = async (bytes: Uint8Array) => {
      const pdf = await PDFDocument.load(bytes);
      return {
        pages: pdf.getPages().map(page => page.getSize()),
        images: pdf.context.enumerateIndirectObjects().flatMap(([, object]) => {
          if (!(object instanceof PDFRawStream) || object.dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) {
            return [];
          }
          return [[object.dict.lookup(PDFName.of("Width"), PDFNumber).asNumber(), object.dict.lookup(PDFName.of("Height"), PDFNumber).asNumber()]];
        }),
      };
    };
    const preserved = await readDimensions(original);
    const print = await readDimensions(optimized);

    expect(preserved.images).toEqual([
      [2800, 4200],
      [160, 90],
    ]);
    expect(print.pages).toEqual(preserved.pages);
    expect(print.images).toEqual([
      [1323, 1984],
      [160, 90],
    ]);
    expect(optimized.byteLength).toBeLessThan(original.byteLength);
  });

  it("rejects a batch above the decoded-pixel budget before processing its first image", async () => {
    temporaryDirectory = await mkdtemp(path.join(process.env.PERFECT_PDF_TEST_TEMP ?? tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    const storageKey = "job/input/scan.png";
    await createImage(storageKey, 4000, 5000);
    const processed: number[] = [];

    await expect(
      buildPdfFromImages({
        inputs: Array.from({ length: 17 }, (_, index) => ({ originalName: `scan-${index}.png`, storageKey })),
        imageMode: "PRINT",
        margin: 24,
        onProgress: value => {
          processed.push(value);
        },
        pageSize: "A4",
      }),
    ).rejects.toMatchObject({ code: "PDF_IMAGE_PIXEL_LIMIT" });
    expect(processed).toEqual([]);
  });
});
