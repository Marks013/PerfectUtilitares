// PERFECT_PDF_FULL32_V2_2
// PERFECT_PDF_ADAPTIVE_V4_2
import { readFile } from "node:fs/promises";
import {
  PDFDocument,
  PDFName,
  type PDFPage,
} from "pdf-lib";
import sharp from "sharp";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { openPdfPageRenderer } from "@/lib/pdf/render";
import { PdfToolError } from "./compression-types";
import { throwIfPdfExecutionAborted } from "./execution-abort";
import { pageUserUnit } from "./page-units";

type SemanticFingerprint = {
  text: string;
  outline: unknown;
  metadata: Record<string, string>;
  catalog: Record<string, boolean>;
  annotations: unknown[][];
  formFields: string[];
};

type PageBox = ReturnType<PDFPage["getMediaBox"]>;

type PdfJsDestinationResolver = {
  getDestination(name: string): Promise<unknown>;
  getPageIndex(reference: unknown): Promise<number>;
};

function normalized(value: string) {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function pdfName(value: string) {
  return PDFName.of(value);
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function simpleValue(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) return value.map(simpleValue);
  const object = record(value);
  if (!object) return null;
  if (typeof object.name === "string") return object.name;
  return null;
}

async function normalizeDestination(
  resolver: PdfJsDestinationResolver,
  value: unknown,
) {
  let destination = value;
  if (typeof destination === "string") {
    try {
      destination = await resolver.getDestination(destination);
    } catch {
      return { named: destination, unresolved: true };
    }
  }
  if (!Array.isArray(destination) || destination.length === 0) return null;

  const pageReference = destination[0];
  let pageIndex: number | null = null;
  if (typeof pageReference === "number") {
    pageIndex = pageReference;
  } else if (pageReference && typeof pageReference === "object") {
    try {
      pageIndex = await resolver.getPageIndex(pageReference);
    } catch {
      pageIndex = null;
    }
  }

  return {
    pageIndex,
    kind: simpleValue(destination[1]),
    parameters: destination.slice(2).map(simpleValue),
  };
}

async function normalizeOutline(
  resolver: PdfJsDestinationResolver,
  value: unknown,
): Promise<unknown[]> {
  if (!Array.isArray(value)) return [];
  const result: unknown[] = [];
  for (const rawEntry of value) {
    const entry = record(rawEntry);
    if (!entry) continue;
    result.push({
      title:
        typeof entry.title === "string" ? normalized(entry.title) : "",
      url: typeof entry.url === "string" ? entry.url : null,
      unsafeUrl:
        typeof entry.unsafeUrl === "string" ? entry.unsafeUrl : null,
      destination: await normalizeDestination(resolver, entry.dest),
      items: await normalizeOutline(resolver, entry.items),
    });
  }
  return result;
}

function normalizedRect(value: unknown) {
  if (!Array.isArray(value)) return null;
  return value.map((item) =>
    typeof item === "number" ? Math.round(item * 1000) / 1000 : simpleValue(item),
  );
}

async function normalizeAnnotations(
  resolver: PdfJsDestinationResolver,
  annotations: unknown,
) {
  if (!Array.isArray(annotations)) return [];
  const normalizedAnnotations: unknown[] = [];
  for (const rawAnnotation of annotations) {
    const annotation = record(rawAnnotation);
    if (!annotation) continue;
    normalizedAnnotations.push({
      subtype:
        typeof annotation.subtype === "string" ? annotation.subtype : "",
      annotationType:
        typeof annotation.annotationType === "number"
          ? annotation.annotationType
          : null,
      url: typeof annotation.url === "string" ? annotation.url : null,
      unsafeUrl:
        typeof annotation.unsafeUrl === "string"
          ? annotation.unsafeUrl
          : null,
      contents:
        typeof annotation.contents === "string"
          ? normalized(annotation.contents)
          : "",
      fieldName:
        typeof annotation.fieldName === "string"
          ? annotation.fieldName
          : null,
      fieldValue: simpleValue(annotation.fieldValue),
      buttonValue: simpleValue(annotation.buttonValue),
      checkBox: simpleValue(annotation.checkBox),
      radioButton: simpleValue(annotation.radioButton),
      rect: normalizedRect(annotation.rect),
      destination: await normalizeDestination(
        resolver,
        annotation.dest ?? annotation.destination,
      ),
    });
  }
  return normalizedAnnotations.sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right)),
  );
}

async function pdfJsFingerprint(source: Buffer) {
  throwIfPdfExecutionAborted();
  const bytes = new Uint8Array(source);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  throwIfPdfExecutionAborted();
  const loadingTask = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
  try {
    const document = await loadingTask.promise;
    const resolver = document as unknown as PdfJsDestinationResolver;
    const text: string[] = [];
    const annotations: unknown[][] = [];
    for (let index = 1; index <= document.numPages; index += 1) {
      throwIfPdfExecutionAborted();
      const page = await document.getPage(index);
      try {
        throwIfPdfExecutionAborted();
        const [content, pageAnnotations] = await Promise.all([
          page.getTextContent(),
          page.getAnnotations({ intent: "display" }),
        ]);
        throwIfPdfExecutionAborted();
        text.push(
          normalized(
            content.items
              .map((item) =>
                "str" in item && typeof item.str === "string" ? item.str : "",
              )
              .join(" "),
          ),
        );
        annotations.push(
          await normalizeAnnotations(resolver, pageAnnotations),
        );
      } finally {
        page.cleanup();
      }
    }
    throwIfPdfExecutionAborted();
    const outline = await document.getOutline();
    throwIfPdfExecutionAborted();
    return {
      text: text.join("\n"),
      outline: await normalizeOutline(resolver, outline),
      annotations,
    };
  } finally {
    try {
      await loadingTask.destroy();
    } finally {
      // A falha de encerramento não deve substituir a causa do cancelamento.
      throwIfPdfExecutionAborted();
    }
  }
}

function metadataFingerprint(pdf: PDFDocument) {
  return {
    title: pdf.getTitle() ?? "",
    author: pdf.getAuthor() ?? "",
    subject: pdf.getSubject() ?? "",
    keywords: pdf.getKeywords() ?? "",
  };
}

function catalogFingerprint(pdf: PDFDocument) {
  const keys = [
    "Outlines",
    "Names",
    "AcroForm",
    "StructTreeRoot",
    "Metadata",
    "PageLabels",
  ];
  return Object.fromEntries(
    keys.map((key) => [key, pdf.catalog.has(pdfName(key))]),
  );
}

function formFieldFingerprint(pdf: PDFDocument) {
  try {
    return pdf
      .getForm()
      .getFields()
      .map((field) => `${field.getName()}:${field.constructor.name}`)
      .sort();
  } catch {
    return [];
  }
}

function box(
  page: PDFPage,
  kind: "media" | "crop" | "bleed" | "trim" | "art",
) {
  if (kind === "media") return page.getMediaBox();
  if (kind === "crop") return page.getCropBox();
  if (kind === "bleed") return page.getBleedBox();
  if (kind === "trim") return page.getTrimBox();
  return page.getArtBox();
}

function sameBox(left: PageBox, right: PageBox) {
  return (["x", "y", "width", "height"] as const).every(
    (key) => Math.abs(left[key] - right[key]) < 0.01,
  );
}

async function validatePages(inputPath: string, candidatePath: string, color: VisualColorComparison | false) {
  const [sourceRenderer, candidateRenderer] = await Promise.all([
    openPdfPageRenderer(inputPath),
    openPdfPageRenderer(candidatePath),
  ]);
  const source = sourceRenderer.document;
  const candidate = candidateRenderer.document;
  if (source.getPageCount() !== candidate.getPageCount()) {
    throw new PdfToolError(
      "PDF_SEMANTIC_INTEGRITY_FAILED",
      "A compactação alterou a quantidade de páginas.",
    );
  }
  const kinds = ["media", "crop", "bleed", "trim", "art"] as const;
  for (let index = 0; index < source.getPageCount(); index += 1) {
    const sourcePage = source.getPage(index);
    const candidatePage = candidate.getPage(index);
    if (
      pageUserUnit(sourcePage) !== pageUserUnit(candidatePage) ||
      sourcePage.getRotation().angle !== candidatePage.getRotation().angle ||
      !kinds.every((kind) =>
        sameBox(box(sourcePage, kind), box(candidatePage, kind)),
      )
    ) {
      throw new PdfToolError(
        "PDF_SEMANTIC_INTEGRITY_FAILED",
        "A compactação alterou geometria/rotação das páginas.",
      );
    }
  }
  if (color) await validateLossyVisual(sourceRenderer, candidateRenderer, color);
}

function samplePages(pageCount: number) {
  if (pageCount <= 5) {
    return Array.from({ length: pageCount }, (_, index) => index + 1);
  }
  return [
    1,
    Math.round(pageCount * 0.25),
    Math.round(pageCount * 0.5),
    Math.round(pageCount * 0.75),
    pageCount,
  ].filter((page, index, pages) => pages.indexOf(page) === index);
}

const VISUAL_SAMPLE_SIZE = 384;
const VISUAL_DARK_THRESHOLD = 248;
const VISUAL_POSITION_TOLERANCE_PX = 2;

type VisualColorComparison = "RGB" | "LUMINANCE";

async function normalizedVisual(bytes: Buffer, color: VisualColorComparison) {
  const flattened = sharp(bytes, { failOn: "error" })
    .flatten({ background: "#FFFFFF" })
    .resize(VISUAL_SAMPLE_SIZE, VISUAL_SAMPLE_SIZE, { fit: "fill" });
  return (color === "LUMINANCE" ? flattened.grayscale() : flattened.toColourspace("srgb"))
    .raw()
    .toBuffer();
}

function nearbyDarkMask(candidate: Uint8Array) {
  const mask = new Uint8Array(candidate.length);
  for (let index = 0; index < candidate.length; index += 1) {
    if ((candidate[index] ?? 255) > VISUAL_DARK_THRESHOLD) continue;
    const x = index % VISUAL_SAMPLE_SIZE;
    const y = Math.floor(index / VISUAL_SAMPLE_SIZE);
    for (
      let row = Math.max(0, y - VISUAL_POSITION_TOLERANCE_PX);
      row <= Math.min(VISUAL_SAMPLE_SIZE - 1, y + VISUAL_POSITION_TOLERANCE_PX);
      row += 1
    ) {
      for (
        let column = Math.max(0, x - VISUAL_POSITION_TOLERANCE_PX);
        column <= Math.min(
          VISUAL_SAMPLE_SIZE - 1,
          x + VISUAL_POSITION_TOLERANCE_PX,
        );
        column += 1
      ) {
        mask[row * VISUAL_SAMPLE_SIZE + column] = 1;
      }
    }
  }
  return mask;
}

function visualLuminance(bytes: Buffer, channels: number) {
  if (channels === 1) return bytes;
  const result = new Uint8Array(bytes.length / channels);
  for (let index = 0; index < result.length; index += 1) {
    const offset = index * channels;
    result[index] = Math.round(
      0.2126 * bytes[offset] + 0.7152 * bytes[offset + 1] + 0.0722 * bytes[offset + 2],
    );
  }
  return result;
}

function averageColorError(source: Buffer, candidate: Buffer) {
  let error = 0;
  let coloredPixels = 0;
  for (let offset = 0; offset < source.length; offset += 3) {
    const sr = source[offset] - source[offset + 1];
    const sb = source[offset + 2] - source[offset + 1];
    if (Math.max(Math.abs(sr), Math.abs(sb), Math.abs(sr - sb)) < 40) continue;
    const cr = candidate[offset] - candidate[offset + 1];
    const cb = candidate[offset + 2] - candidate[offset + 1];
    error += Math.max(Math.abs(sr - cr), Math.abs(sb - cb));
    coloredPixels += 1;
  }
  // Ignore a few isolated resampling artifacts, not a small colored chart key.
  return coloredPixels >= 32 ? error / coloredPixels : 0;
}

type PageRenderer = Awaited<ReturnType<typeof openPdfPageRenderer>>;

async function validateLossyVisual(original: PageRenderer, compressed: PageRenderer, color: VisualColorComparison) {
  for (const pageNumber of samplePages(original.document.getPageCount())) {
    throwIfPdfExecutionAborted();
    const options = { pageNumber, dpi: 96 };
    const [sourcePng, candidatePng] = await Promise.all([
      original.renderPage(options),
      compressed.renderPage(options),
    ]);
    const [source, candidate] = await Promise.all([
      normalizedVisual(sourcePng, color),
      normalizedVisual(candidatePng, color),
    ]);
    if (source.length !== candidate.length) {
      throw new PdfToolError(
        "PDF_VISUAL_INTEGRITY_FAILED",
        "O candidato alterou as dimensões visuais.",
      );
    }
    const sourceLuminance = visualLuminance(source, color === "RGB" ? 3 : 1);
    const candidateDarkNearby = nearbyDarkMask(visualLuminance(candidate, color === "RGB" ? 3 : 1));
    let absoluteError = 0;
    let darkSource = 0;
    let missingDark = 0;
    for (let index = 0; index < source.length; index += 1) {
      absoluteError += Math.abs(source[index] - candidate[index]);
    }
    for (let index = 0; index < sourceLuminance.length; index += 1) {
      if (sourceLuminance[index] < 220) {
        darkSource += 1;
        if (!candidateDarkNearby[index]) missingDark += 1;
      }
    }
    const meanError = absoluteError / Math.max(1, source.length);
    const missingRatio = darkSource > 0 ? missingDark / darkSource : 0;
    if (meanError > 24 || missingRatio > 0.025 ||
      (color === "RGB" && averageColorError(source, candidate) > 48)) {
      throw new PdfToolError(
        "PDF_VISUAL_INTEGRITY_FAILED",
        "A recompressão alterou excessivamente o conteúdo visual.",
      );
    }
  }
}

async function fingerprint(path: string): Promise<SemanticFingerprint> {
  const bytes = await readFile(path);
  throwIfPdfExecutionAborted();
  const pdf = await PDFDocument.load(bytes, {
    updateMetadata: false,
  });
  const pdfjs = await pdfJsFingerprint(bytes);
  return {
    text: pdfjs.text,
    outline: pdfjs.outline,
    metadata: metadataFingerprint(pdf),
    catalog: catalogFingerprint(pdf),
    annotations: pdfjs.annotations,
    formFields: formFieldFingerprint(pdf),
  };
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Validação para candidatos lossy preservadores.
 * Não exige pixels idênticos, mas exige geometria, conteúdo visual suficiente
 * e estruturas semânticas equivalentes.
 */
export async function validateSemanticCandidate(
  inputPath: string,
  candidatePath: string,
  options: { visual?: boolean; visualColor?: VisualColorComparison } = {},
) {
  throwIfPdfExecutionAborted();
  await validatePages(inputPath, candidatePath, options.visual === false ? false : options.visualColor ?? "RGB");
  throwIfPdfExecutionAborted();

  // Sequencial de propósito: PDFs podem ter até 100 MB e dois fingerprints
  // simultâneos elevam desnecessariamente o pico de memória do worker.
  const source = await fingerprint(inputPath);
  throwIfPdfExecutionAborted();
  const candidate = await fingerprint(candidatePath);
  throwIfPdfExecutionAborted();

  if (source.text && source.text !== candidate.text) {
    throw new PdfToolError(
      "PDF_SEMANTIC_INTEGRITY_FAILED",
      "A compactação alterou a camada textual/OCR e foi descartada.",
    );
  }
  if (!sameJson(source.outline, candidate.outline)) {
    throw new PdfToolError(
      "PDF_SEMANTIC_INTEGRITY_FAILED",
      "A compactação alterou bookmarks/destinos e foi descartada.",
    );
  }
  if (!sameJson(source.catalog, candidate.catalog)) {
    throw new PdfToolError(
      "PDF_SEMANTIC_INTEGRITY_FAILED",
      "A compactação alterou estruturas do catálogo e foi descartada.",
    );
  }
  if (!sameJson(source.annotations, candidate.annotations)) {
    throw new PdfToolError(
      "PDF_SEMANTIC_INTEGRITY_FAILED",
      "A compactação alterou links/anotações/widgets e foi descartada.",
    );
  }
  if (!sameJson(source.formFields, candidate.formFields)) {
    throw new PdfToolError(
      "PDF_SEMANTIC_INTEGRITY_FAILED",
      "A compactação alterou campos de formulário e foi descartada.",
    );
  }
  if (!sameJson(source.metadata, candidate.metadata)) {
    throw new PdfToolError(
      "PDF_SEMANTIC_INTEGRITY_FAILED",
      "A compactação alterou metadados documentais e foi descartada.",
    );
  }
}
