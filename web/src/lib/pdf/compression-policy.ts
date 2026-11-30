// PERFECT_PDF_FULL32_V2_2
import type {
  PdfCompressionColorPolicy,
  PdfCompressionMethod,
  PdfCompressionQuality,
} from "./compression-types";

export type PdfCompressionPreset = {
  method: PdfCompressionMethod;
  dpi: number;
  colorMode: PdfCompressionColorPolicy;
  imageQuality: number;
  monochromeThreshold: number;
};

/**
 * Política única compartilhada por UI e schema.
 * Presets definem intensidade, nunca forçam a tonalidade do documento.
 */
export const PDF_COMPRESSION_PRESETS: Record<
  Exclude<PdfCompressionQuality, "SOURCE" | "AUTOMATIC" | "CUSTOM">,
  PdfCompressionPreset
> = {
  SCREEN: {
    method: "AUTO",
    dpi: 120,
    colorMode: "KEEP_DETECTED",
    imageQuality: 60,
    monochromeThreshold: 160,
  },
  BALANCED: {
    method: "AUTO",
    dpi: 150,
    colorMode: "KEEP_DETECTED",
    imageQuality: 72,
    monochromeThreshold: 160,
  },
  PRINT: {
    method: "AUTO",
    dpi: 220,
    colorMode: "KEEP_DETECTED",
    imageQuality: 86,
    monochromeThreshold: 160,
  },
};

export function hasEarlyJpegSavings(
  inputBytes: number,
  outputBytes: number,
  quality: PdfCompressionQuality,
) {
  const maximumRatio = quality === "SCREEN" ? 0.7 :
    quality === "BALANCED" || quality === "AUTOMATIC" ? 0.8 : 0.85;
  return outputBytes > 0 && outputBytes <= Math.floor(inputBytes * maximumRatio);
}
