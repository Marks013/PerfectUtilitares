import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import {
  JPG_TO_PDF_PRINT_DPI,
  MAX_PDF_IMAGE_BATCH_PIXELS,
  MAX_PDF_IMAGE_PIXELS,
  type JpgToPdfImageMode,
} from "@/lib/pdf/constants";
import { resolvePdfStorageKey } from "@/lib/pdf/storage";

type ImageInput = {
  originalName: string;
  storageKey: string;
};

const A4 = {
  portrait: [595.28, 841.89] as [number, number],
  landscape: [841.89, 595.28] as [number, number],
};
const PRINT_PIXELS_PER_POINT = JPG_TO_PDF_PRINT_DPI / 72;
const PRINT_MAX_EDGE = Math.floor(A4.portrait[1] * PRINT_PIXELS_PER_POINT);
const IMAGE_INPUT_OPTIONS = { limitInputPixels: MAX_PDF_IMAGE_PIXELS, pages: 1 };

export async function buildPdfFromImages({
  imageMode = "PRESERVE",
  inputs,
  margin,
  onProgress,
  pageSize,
}: {
  imageMode?: JpgToPdfImageMode;
  inputs: ImageInput[];
  margin: number;
  pageSize: "A4" | "IMAGE";
  onProgress?: (progress: number) => Promise<void> | void;
}) {
  const images = [];
  let batchPixels = 0;
  for (const input of inputs) {
    const path = resolvePdfStorageKey(input.storageKey);
    const metadata = await sharp(path, IMAGE_INPUT_OPTIONS).metadata();
    const width = metadata.width;
    const height = metadata.pageHeight ?? metadata.height;
    const pixels = width * height;
    batchPixels += pixels;
    if (pixels > MAX_PDF_IMAGE_PIXELS || batchPixels > MAX_PDF_IMAGE_BATCH_PIXELS) {
      throw Object.assign(
        new Error("A resolução das imagens excede o limite. Reduza as dimensões ou divida o lote."),
        { code: "PDF_IMAGE_PIXEL_LIMIT" },
      );
    }
    const rotated = (metadata.orientation ?? 0) >= 5;
    images.push({ path, width: rotated ? height : width, height: rotated ? width : height });
  }

  const document = await PDFDocument.create();
  for (const [index, { path, width: imageWidth, height: imageHeight }] of images.entries()) {
    const dimensions =
      pageSize === "IMAGE"
        ? ([
            Math.max(1, imageWidth * 0.75 + margin * 2),
            Math.max(1, imageHeight * 0.75 + margin * 2),
          ] as [number, number])
        : imageWidth > imageHeight
          ? A4.landscape
          : A4.portrait;
    const page = document.addPage(dimensions);
    const availableWidth = page.getWidth() - margin * 2;
    const availableHeight = page.getHeight() - margin * 2;
    const pipeline = sharp(path, IMAGE_INPUT_OPTIONS).rotate().flatten({ background: "#ffffff" });
    if (imageMode === "PRINT") {
      pipeline.resize({
        width: Math.max(1, Math.min(PRINT_MAX_EDGE, Math.floor(availableWidth * PRINT_PIXELS_PER_POINT))),
        height: Math.max(1, Math.min(PRINT_MAX_EDGE, Math.floor(availableHeight * PRINT_PIXELS_PER_POINT))),
        fit: "inside",
        withoutEnlargement: true,
      });
    }
    const image = await document.embedJpg(await pipeline
      .jpeg({ chromaSubsampling: "4:4:4", mozjpeg: true, quality: imageMode === "PRINT" ? 88 : 92 })
      .toBuffer());
    const scale = Math.min(
      availableWidth / imageWidth,
      availableHeight / imageHeight,
    );
    const width = imageWidth * scale;
    const height = imageHeight * scale;

    page.drawImage(image, {
      height,
      width,
      x: (page.getWidth() - width) / 2,
      y: (page.getHeight() - height) / 2,
    });
    await onProgress?.(10 + ((index + 1) / inputs.length) * 78);
  }

  return document.save({
    addDefaultPage: false,
    useObjectStreams: true,
  });
}
