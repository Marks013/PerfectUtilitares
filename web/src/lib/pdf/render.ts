import { createCanvas } from "@napi-rs/canvas";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import type { PdfManifest } from "@/lib/pdf/schema";
import { ensureServerLocalStorage } from "@/lib/pdf/server-runtime";
import { buildStructuralPdf } from "@/lib/pdf/structural";
import { bindPdfProcessAbort, throwIfPdfExecutionAborted } from "./execution-abort";
import { pageUserUnit, USER_UNIT } from "./page-units";
import { toolProcessEnvironment } from "./office-process-environment";

const MAX_JPEG_PIXELS = 40_000_000;
const MAX_JPEG_DIMENSION = 8_192;

function assertJpegDimensions(width: number, height: number) {
  if (
    !Number.isFinite(width) || !Number.isFinite(height) ||
    width <= 0 || height <= 0 ||
    width > MAX_JPEG_DIMENSION || height > MAX_JPEG_DIMENSION ||
    width * height > MAX_JPEG_PIXELS
  ) {
    throw new PdfRenderError(
      "PDF_IMAGE_TOO_LARGE",
      "A página excede o limite de 40 megapixels ou 8192 pixels por lado. Reduza a resolução (DPI) ou recorte a página antes de converter.",
    );
  }
}

type RenderInput = {
  id: string;
  originalName: string;
  storageKey: string;
};

class PdfRenderError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    details?: string,
  ) {
    super(message, {
      cause: details ? new Error(details.slice(0, 4_000)) : undefined,
    });
    this.name = "PdfRenderError";
  }
}

function runPoppler(args: string[], timeoutMs = 10 * 60 * 1_000) {
  return new Promise<void>((resolve, reject) => {
    const executable = process.env.PDF_POPPLER_PATH?.trim() || "pdftoppm";
    throwIfPdfExecutionAborted();
    const childProcess = spawn(executable, args, {
      env: toolProcessEnvironment(),
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const abortSignal = bindPdfProcessAbort(childProcess);
    let errorOutput = "";
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (abortSignal?.aborted) reject(abortSignal.reason);
      else callback();
    };
    const timeout = setTimeout(() => {
      if (abortSignal?.aborted) return;
      childProcess.kill("SIGKILL");
      finish(() =>
        reject(
          new PdfRenderError(
            "PDF_RENDER_TIMEOUT",
            "A renderização do PDF excedeu o tempo limite.",
          ),
        ),
      );
    }, timeoutMs);

    childProcess.stderr.setEncoding("utf8");
    childProcess.stderr.on("data", (chunk: string) => {
      if (errorOutput.length < 4_000) errorOutput += chunk;
    });
    childProcess.once("error", (error) => {
      finish(() =>
        reject(
          error && "code" in error && error.code === "ENOENT"
            ? new PdfRenderError(
                "PDF_RENDERER_UNAVAILABLE",
                "O renderizador seguro de PDF não está instalado no servidor.",
              )
            : error,
        ),
      );
    });
    childProcess.once("close", (code) => {
      finish(() => {
        if (code === 0) {
          resolve();
          return;
        }
        reject(
          new PdfRenderError(
            "PDF_RENDER_FAILED",
            "Não foi possível renderizar uma página do PDF.",
            errorOutput.trim(),
          ),
        );
      });
    });
  });
}

async function renderPdfPageWithPdfJs({
  dpi,
  inputPath,
  pageNumber,
}: RenderPdfPageOptions) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument(
    pdfJsServerDocumentOptions(
      new Uint8Array(await readFile(inputPath)),
    ),
  );
  const document = await loadingTask.promise;

  try {
    const page = await document.getPage(pageNumber);
    try {
      const viewport = page.getViewport({ scale: dpi / 72 });
      assertJpegDimensions(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const canvas = createCanvas(
        Math.max(1, Math.ceil(viewport.width)),
        Math.max(1, Math.ceil(viewport.height)),
      );
      const context = canvas.getContext("2d");
      await page.render({
        background: "#FFFFFF",
        canvas: canvas as unknown as HTMLCanvasElement,
        canvasContext: context as unknown as CanvasRenderingContext2D,
        viewport,
      }).promise;
      return canvas.toBuffer("image/png");
    } finally {
      page.cleanup();
    }
  } finally {
    await loadingTask.destroy();
  }
}

type RenderPdfPageOptions = {
  dpi: number;
  inputPath: string;
  pageNumber: number;
  cropBox?: boolean;
};

async function renderPageToPng(
  options: RenderPdfPageOptions,
  source?: PDFDocument,
  popplerDpi = options.dpi,
) {
  throwIfPdfExecutionAborted();
  assertRenderOptions(options.dpi, [options.pageNumber]);
  if (process.env.PDF_RENDERER === "pdfjs") {
    return renderPdfPageWithPdfJs(options);
  }

  const document = source ?? await loadPdfForRendering(options.inputPath);
  assertPopplerPageLimits(document, [options.pageNumber], popplerDpi, options.cropBox);
  const scale = options.cropBox ? pageUserUnit(document.getPage(options.pageNumber - 1)) : 1;
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "perfect-pdf-render-"),
  );
  const outputPrefix = path.join(temporaryDirectory, "page");

  try {
    await runPoppler([
      ...(options.cropBox ? ["-cropbox"] : []),
      "-f",
      String(options.pageNumber),
      "-l",
      String(options.pageNumber),
      "-singlefile",
      "-png",
      "-r",
      String(popplerDpi * scale),
      options.inputPath,
      outputPrefix,
    ]);
    const bytes = await readFile(`${outputPrefix}.png`);
    const metadata = await sharp(bytes, { failOn: "error" }).metadata();
    if (!metadata.width || !metadata.height) {
      throw new PdfRenderError(
        "PDF_RENDER_EMPTY",
        "O renderizador produziu uma página vazia.",
      );
    }
    return bytes;
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

export function renderPdfPageToPng(options: RenderPdfPageOptions) {
  return renderPageToPng(options);
}

async function loadPdfForRendering(inputPath: string) {
  return PDFDocument.load(await readFile(inputPath), { updateMetadata: false });
}

export async function openPdfPageRenderer(inputPath: string) {
  const document = await loadPdfForRendering(inputPath);
  return {
    document,
    renderPage: (options: Omit<RenderPdfPageOptions, "inputPath">) =>
      renderPageToPng({ ...options, inputPath }, document),
  };
}

function assertRenderOptions(dpi: number, pages: number[]) {
  if (!Number.isFinite(dpi) || dpi < 1 || dpi > 600 ||
      pages.some((page) => !Number.isSafeInteger(page) || page < 1)) {
    throw new PdfRenderError("INVALID_IMAGE_OPTIONS", "Informe páginas válidas e uma resolução entre 1 e 600 DPI.");
  }
}

function assertPopplerPageLimits(
  source: PDFDocument, pageNumbers: number[], dpi: number, cropBox = false,
) {
  let totalPixels = 0;
  for (const number of pageNumbers) {
    if (number > source.getPageCount()) {
      throw new PdfRenderError("PDF_PAGE_NOT_FOUND", "Uma das páginas solicitadas não existe no PDF.");
    }
    const page = source.getPage(number - 1);
    const box = cropBox ? page.getCropBox() : page.getMediaBox();
    const userUnit = pageUserUnit(page);
    const width = Math.ceil(box.width * dpi / 72 * userUnit);
    const height = Math.ceil(box.height * dpi / 72 * userUnit);
    assertJpegDimensions(width, height);
    totalPixels += width * height;
  }
  assertBatchPixels(totalPixels);
}

function assertBatchPixels(pixels: number) {
  if (pixels > 80_000_000) {
    throw new PdfRenderError("PDF_RENDER_BATCH_TOO_LARGE", "Há páginas demais neste lote. Reduza a resolução ou processe menos páginas por vez.");
  }
}

export async function renderPdfPagesToPng({
  cropBox = false,
  dpi,
  inputPath,
  pageNumbers,
  sourceDocument,
}: {
  cropBox?: boolean;
  dpi: number;
  inputPath: string;
  pageNumbers: number[];
  sourceDocument?: PDFDocument;
}) {
  const uniquePages = [...new Set(pageNumbers)].sort((a, b) => a - b);
  const result = new Map<number, Buffer>();
  if (!uniquePages.length) return result;
  assertRenderOptions(dpi, uniquePages);
  if (process.env.PDF_RENDERER === "pdfjs") {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument(
      pdfJsServerDocumentOptions(new Uint8Array(await readFile(inputPath))),
    );
    const document = await loadingTask.promise;
    try {
      let totalPixels = 0;
      for (const pageNumber of uniquePages) {
        throwIfPdfExecutionAborted();
        const page = await document.getPage(pageNumber);
        const viewport = page.getViewport({ scale: dpi / 72 });
        const width = Math.ceil(viewport.width);
        const height = Math.ceil(viewport.height);
        assertJpegDimensions(width, height);
        totalPixels += width * height;
        page.cleanup();
      }
      assertBatchPixels(totalPixels);
      for (const pageNumber of uniquePages) {
        throwIfPdfExecutionAborted();
        const page = await document.getPage(pageNumber);
        try {
          const viewport = page.getViewport({ scale: dpi / 72 });
          const canvas = createCanvas(
            Math.max(1, Math.ceil(viewport.width)),
            Math.max(1, Math.ceil(viewport.height)),
          );
          const context = canvas.getContext("2d");
          await page.render({
            background: "#FFFFFF",
            canvas: canvas as unknown as HTMLCanvasElement,
            canvasContext: context as unknown as CanvasRenderingContext2D,
            viewport,
          }).promise;
          result.set(pageNumber, canvas.toBuffer("image/png"));
        } finally {
          page.cleanup();
        }
      }
    } finally {
      await loadingTask.destroy();
    }
    return result;
  }
  const first = uniquePages[0];
  const last = uniquePages[uniquePages.length - 1];
  if (first === undefined || last === undefined) return result;
  const source = sourceDocument ?? await loadPdfForRendering(inputPath);
  assertPopplerPageLimits(source, uniquePages, dpi, cropBox);
  const contiguous = last - first + 1 === uniquePages.length;
  // pdftoppm takes one resolution for the entire range and ignores /UserUnit.
  const unit = cropBox ? pageUserUnit(source.getPage(first - 1)) : 1;
  const mixedUnits = cropBox && uniquePages.some((number) => pageUserUnit(source.getPage(number - 1)) !== unit);
  if (!contiguous || mixedUnits) {
    for (const pageNumber of uniquePages) {
      result.set(pageNumber, await renderPageToPng({ cropBox, dpi, inputPath, pageNumber }, source));
    }
    return result;
  }
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-render-batch-"));
  const outputPrefix = path.join(temporaryDirectory, "page");
  try {
    await runPoppler([
      ...(cropBox ? ["-cropbox"] : []),
      "-f",
      String(first),
      "-l",
      String(last),
      "-png",
      "-r",
      String(dpi * unit),
      inputPath,
      outputPrefix,
    ]);
    const files = await readdir(temporaryDirectory);
    for (const fileName of files) {
      const match = fileName.match(/-(\d+)\.png$/i);
      if (!match) continue;
      const pageNumber = Number(match[1]);
      if (!uniquePages.includes(pageNumber)) continue;
      const bytes = await readFile(path.join(temporaryDirectory, fileName));
      const metadata = await sharp(bytes, { failOn: "error" }).metadata();
      if (!metadata.width || !metadata.height) {
        throw new PdfRenderError(
          "PDF_RENDER_EMPTY",
          "O renderizador produziu uma página vazia.",
        );
      }
      result.set(pageNumber, bytes);
    }
    if (result.size !== uniquePages.length) {
      throw new PdfRenderError(
        "PDF_RENDER_MISSING_PAGE",
        "O renderizador não devolveu todas as páginas solicitadas.",
      );
    }
    return result;
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

export async function renderPdfPagesToJpeg({
  inputs,
  manifest,
  onOutput,
  onProgress,
  quality = 90,
  dpi = 200,
}: {
  inputs: Map<string, RenderInput>;
  manifest: PdfManifest;
  quality?: number;
  dpi?: number;
  onOutput: (
    instruction: PdfManifest["pages"][number],
    bytes: Uint8Array,
    index: number,
  ) => Promise<void> | void;
  onProgress?: (progress: number) => Promise<void> | void;
}) {
  ensureServerLocalStorage();
  if (!Number.isFinite(dpi) || dpi < 72 || dpi > 300 ||
      !Number.isInteger(quality) || quality < 1 || quality > 100) {
    throw new PdfRenderError("INVALID_IMAGE_OPTIONS", "Selecione uma resolução entre 72 e 300 DPI e uma qualidade entre 1 e 100.");
  }
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-jpeg-"));
  const inputPath = path.join(temporaryDirectory, "page.pdf");
  try {
    // Reuse the editor's crop/rotation contract, reading each source only once.
    let preparedBytes = await buildStructuralPdf({ inputs, manifest });
    const preparedDocument = await PDFDocument.load(preparedBytes);
    const usePoppler = process.env.PDF_RENDERER !== "pdfjs";
    let normalizeUnits = false;
    const pageDpis = preparedDocument.getPages().map((page) => {
      const box = page.getCropBox();
      const userUnit = pageUserUnit(page);
      const physicalDpi = dpi * userUnit;
      assertJpegDimensions(
        Math.ceil(box.width * physicalDpi / 72),
        Math.ceil(box.height * physicalDpi / 72),
      );
      if (usePoppler && userUnit !== 1) {
        // The supported pdftoppm ignores /UserUnit. Normalize only the scratch
        // PDF so the explicit sampling resolution cannot apply the scale twice.
        page.node.delete(USER_UNIT);
        normalizeUnits = true;
      }
      return usePoppler ? physicalDpi : dpi;
    });
    if (normalizeUnits) {
      preparedBytes = await preparedDocument.save({ addDefaultPage: false, useObjectStreams: true });
    }
    await writeFile(inputPath, preparedBytes);
    // Reuse the validated document for Poppler preflight; keep one raster page in memory.
    for (const [index, instruction] of manifest.pages.entries()) {
      const pngBytes = await renderPageToPng({
        dpi,
        inputPath,
        pageNumber: index + 1,
        cropBox: true,
      }, preparedDocument, pageDpis[index]);
      throwIfPdfExecutionAborted();
      const bytes = await sharp(pngBytes, { failOn: "error", limitInputPixels: MAX_JPEG_PIXELS })
        .flatten({ background: "#FFFFFF" })
        .withMetadata({ density: dpi })
        .jpeg({
          chromaSubsampling: "4:4:4",
          force: true,
          mozjpeg: true,
          optimiseCoding: true,
          quality,
        })
        .toBuffer();
      throwIfPdfExecutionAborted();
      await onOutput(instruction, bytes, index);
      throwIfPdfExecutionAborted();
      await onProgress?.(10 + ((index + 1) / manifest.pages.length) * 80);
    }
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}
