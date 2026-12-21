"use client";
// PERFECT_PDF_FULL32_V2_2
// PERFECT_PDF_REVALIDATION_V1_2
// PERFECT_PDF_ADAPTIVE_V4_2

import type {
  CompressionColorMode,
  CompressionMethod,
  PdfCompressionAnalysis,
} from "@/lib/pdf/client-compression-analysis";
import { PDF_COMPRESSION_PRESETS } from "@/lib/pdf/compression-policy";
import {
  bindPdfUploadAbort,
  markTransientUpload,
  retryTransientUpload,
  storedUploadReconciler,
} from "./pdf-upload-abort";

export type CompressionQuality = "AUTOMATIC" | "SCREEN" | "BALANCED" | "PRINT";
export type CompressionColorPolicy = "KEEP_DETECTED" | CompressionColorMode;

export type CompressionOverrides = {
  method: boolean;
  dpi: boolean;
  colorMode: boolean;
  imageQuality: boolean;
  monochromeThreshold: boolean;
};

export const NO_OVERRIDES: CompressionOverrides = {
  method: false,
  dpi: false,
  colorMode: false,
  imageQuality: false,
  monochromeThreshold: false,
};

export type CompressionSettings = {
  preset: CompressionQuality | null;
  method: CompressionMethod;
  dpi: number;
  colorMode: CompressionColorPolicy;
  imageQuality: number;
  monochromeThreshold: number;
  userOverrides: CompressionOverrides;
};

export type CompressionSettingsPatch = Partial<
  Pick<CompressionSettings, keyof CompressionOverrides>
>;

export function applyCompressionSettingsPatch(
  current: CompressionSettings,
  next: CompressionSettingsPatch,
): CompressionSettings {
  return {
    ...current,
    ...next,
    // Automatic remains per document for fields the user did not override.
    preset: current.preset === "AUTOMATIC" ? "AUTOMATIC" : null,
    userOverrides: {
      method: current.userOverrides.method || next.method !== undefined,
      dpi: current.userOverrides.dpi || next.dpi !== undefined,
      colorMode: current.userOverrides.colorMode || next.colorMode !== undefined,
      imageQuality: current.userOverrides.imageQuality || next.imageQuality !== undefined,
      monochromeThreshold: current.userOverrides.monochromeThreshold || next.monochromeThreshold !== undefined,
    },
  };
}

export type ApiError = {
  error?: { message?: string };
};

export type PdfOutput = {
  id: string;
  kind: "OUTPUT";
  originalName: string;
  sizeBytes: string;
  metadata?: {
    compression?: {
      sourceArtifactId?: string;
      sourceName?: string;
      sourceSizeBytes?: string;
      outcome?: "COMPRESSED" | "UNCHANGED";
      strategy?: "SKIP" | "STRUCTURAL" | "IMAGE_RECOMPRESSION" | "RASTER";
      planReason?: string;
      analysis?: {
        contentKind?: string;
        sourceDpi?: number | null;
        colorMode?: CompressionColorMode;
        hasSelectableText?: boolean;
        hasOcrLayer?: boolean;
        predominantImageEncoding?: string | null;
        optimizationClass?: string;
      } | null;
      requested?: {
        quality?: CompressionQuality | "CUSTOM";
        method?: CompressionMethod;
        dpi?: number;
        colorMode?: CompressionColorPolicy;
        imageQuality?: number;
        monochromeThreshold?: number;
      };
      applied?: {
        quality?: CompressionQuality | "CUSTOM";
        method?: CompressionMethod;
        dpi?: number;
        colorMode?: CompressionColorMode;
        imageQuality?: number;
        monochromeThreshold?: number;
      } | null;
      selectedCandidate?: {
        kind?: string;
        engine?: string;
        description?: string;
        visualTransform?: boolean;
        lossy?: boolean;
        encoding?: string | null;
        dpi?: number | null;
        colorMode?: CompressionColorMode | null;
      } | null;
      notApplied?: string[];
      preservation?: {
        textLayer?: boolean;
        annotations?: boolean;
        forms?: boolean;
        bookmarks?: boolean;
        metadata?: boolean;
        semanticValidated?: boolean;
      };
      textLayerPreserved?: boolean;
    };
  } | null;
};

export type PdfJob = {
  errorCode?: string | null;
  errorMessage: string | null;
  progress: number;
  status: string;
  artifacts: Array<PdfOutput | { id: string; kind: string }>;
};

export type WorkState = {
  phase:
    | "IDLE"
    | "UPLOADING"
    | "QUEUED"
    | "RUNNING"
    | "SUCCEEDED"
    | "UNCHANGED"
    | "PARTIAL";
  progress: number;
  detail: string;
};

type PdfCompressionCompletion = {
  phase: Extract<WorkState["phase"], "SUCCEEDED" | "UNCHANGED" | "PARTIAL">;
  detail: string;
  autoDownload: boolean;
};

export function resolveCompressionCompletion(
  outputs: readonly PdfOutput[],
  errorCode?: string | null,
): PdfCompressionCompletion {
  const outcomes = outputs.map(
    (output) => output.metadata?.compression?.outcome,
  );
  const partial = errorCode === "PDF_COMPRESSION_PARTIAL";
  const allCompressed =
    !partial &&
    outcomes.length > 0 &&
    outcomes.every((outcome) => outcome === "COMPRESSED");
  const allUnchanged =
    !partial &&
    outcomes.length > 0 &&
    outcomes.every((outcome) => outcome === "UNCHANGED");

  if (partial) {
    return {
      phase: "PARTIAL",
      detail: "Alguns arquivos foram compactados",
      autoDownload: false,
    };
  }

  if (allUnchanged) {
    return {
      phase: "UNCHANGED",
      detail: "Nenhuma redução segura foi obtida",
      autoDownload: false,
    };
  }

  return {
    phase: "SUCCEEDED",
    detail: "Compactação concluída com sucesso",
    autoDownload: allCompressed,
  };
}

export const COMPRESSION_PRESETS = PDF_COMPRESSION_PRESETS;

export const QUALITY_OPTIONS: Array<{
  value: Exclude<CompressionQuality, "AUTOMATIC">;
  label: string;
  description: string;
}> = [
  { value: "SCREEN", label: "Compacto", description: "Para envio · imagens até 120 DPI" },
  { value: "BALANCED", label: "Equilibrado", description: "Para leitura · imagens até 150 DPI" },
  { value: "PRINT", label: "Impressão", description: "Para gráficos e detalhes · imagens até 220 DPI" },
];

export const METHOD_OPTIONS: Array<{
  value: CompressionMethod;
  label: string;
  description: string;
}> = [
  {
    value: "AUTO",
    label: "Automática",
    description: "Escolhe o melhor tratamento e preserva texto pesquisável",
  },
  {
    value: "LOSSLESS",
    label: "Sem perdas",
    description: "Mantém aparência e conteúdo originais",
  },
  {
    value: "RASTER",
    label: "Recompressão visual",
    description: "Prioriza redução mantendo a estrutura quando possível",
  },
];

export const COLOR_OPTIONS: Array<{
  value: CompressionColorPolicy;
  label: string;
  description: string;
}> = [
  {
    value: "KEEP_DETECTED",
    label: "Manter tons originais",
    description: "Não força conversão: texto preto, imagens em cinza e elementos coloridos podem coexistir",
  },
  { value: "COLOR", label: "Colorido", description: "Usa cor no processamento visual" },
  { value: "GRAYSCALE", label: "Tons de cinza", description: "Solicita conversão para cinza, mantendo gradações" },
  {
    value: "MONOCHROME",
    label: "Preto e branco",
    description: "Solicita apenas preto e branco; pode apagar gradações",
  },
];

export function readApiError(value: unknown, fallback: string) {
  return (value as ApiError | null)?.error?.message ?? fallback;
}

export function getFileKey(file: File) {
  return `${file.name}-${file.size}-${file.lastModified}`;
}

export function formatBytes(value: number) {
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}

export function getContentKindLabel(analysis: PdfCompressionAnalysis) {
  if (analysis.contentKind === "VECTOR") return "Texto e vetores";
  if (analysis.contentKind === "MIXED") return "Conteúdo misto";
  if (analysis.contentKind === "SCANNED_OCR") return "Digitalizado + OCR";
  return "Documento digitalizado";
}

export function getColorModeLabel(colorMode: CompressionColorPolicy) {
  return COLOR_OPTIONS.find((option) => option.value === colorMode)?.label;
}

export function getMedianRounded(values: number[]) {
  if (!values.length) return null;
  const middle = Math.floor(values.length / 2);
  const upper = values[middle];
  if (upper === undefined) return null;
  if (values.length % 2 !== 0) return upper;
  const lower = values[middle - 1];
  return lower === undefined ? upper : Math.round((lower + upper) / 2);
}

export function getDetectedDpiLabel(analysis: PdfCompressionAnalysis) {
  if (analysis.sourceDpi === null) return "Não se aplica";
  if (
    analysis.minimumDpi !== null &&
    analysis.maximumDpi !== null &&
    analysis.maximumDpi - analysis.minimumDpi >= 20
  ) {
    return `${analysis.minimumDpi}–${analysis.maximumDpi} DPI`;
  }
  return `${analysis.sourceDpi} DPI`;
}

export function triggerDownload(url: string) {
  const link = document.createElement("a");
  link.href = url;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function uploadPdf(
  jobId: string,
  file: File,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
) {
  return retryTransientUpload(
    () => uploadPdfOnce(jobId, file, onProgress, signal),
    signal,
    {
      reconcile: storedUploadReconciler({ file, jobId }, signal, () => undefined),
    },
  );
}

function uploadPdfOnce(
  jobId: string,
  file: File,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api/pdf/jobs/${jobId}/files`);
    request.setRequestHeader("Content-Type", "application/pdf");
    request.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    });
    request.addEventListener("load", () => {
      let body: ApiError | null = null;
      try {
        body = JSON.parse(request.responseText) as ApiError;
      } catch {
        body = null;
      }
      if (request.status >= 200 && request.status < 300) resolve();
      else {
        reject(
          markTransientUpload(
            new Error(
              readApiError(
                body,
                `Falha ao enviar ${file.name} (erro ${request.status || "de conexão"}).`,
              ),
            ),
            request.status,
            Boolean(body?.error?.message),
          ),
        );
      }
    });
    request.addEventListener("error", () => {
      // A dropped connection fails the whole batch at once; only HTTP-level
      // cuts (499/502/503/504) are retried here.
      reject(new Error(`A conexão foi interrompida ao enviar ${file.name}.`));
    });
    bindPdfUploadAbort(request, signal, reject);
    request.send(file);
  });
}
