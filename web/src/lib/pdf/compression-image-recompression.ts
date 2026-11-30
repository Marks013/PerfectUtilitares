// PERFECT_PDF_FULL32_V2_2
// PERFECT_PDF_ADAPTIVE_V4_2
import {
  COMPRESSION_REFINEMENT_TIMEOUT_MS,
  compressionToolTimeoutMs,
  runCompressionTool as runTool,
} from "./compression-process";
import { readFile, rm, stat } from "node:fs/promises";
import { PDFDocument, PDFName } from "pdf-lib";
import type { PdfCompressionProfile } from "./compression-analyzer";
import { hasEarlyJpegSavings } from "./compression-policy";
import type {
  PdfCompressionColorMode,
  PdfCompressionEffectiveOptions,
} from "./compression-types";
import { PdfToolError } from "./compression-types";
import { validateSemanticCandidate } from "./compression-semantic";
import { throwIfPdfExecutionAborted } from "./execution-abort";

type PdfCompressionCandidateKind =
  | "STRUCTURAL"
  | "QPDF_IMAGE_OPTIMIZE"
  | "GS_IMAGE_RECOMPRESSION"
  | "GS_OCRMYPDF_DEEP"
  | "MONO_JBIG2"
  | "MONO_XOBJECT_JBIG2"
  | "JPEG_XOBJECT_RECOMPRESSION"
  | "OCRMYPDF_LOSSLESS"
  | "RASTER";

export type PdfCompressionCandidate = {
  path: string;
  kind: PdfCompressionCandidateKind;
  engine: string;
  description: string;
  // true somente quando o candidato aplica de fato DPI/tonalidade do plano.
  visualTransform: boolean;
  // true se algum estágio puder alterar amostras de imagem.
  lossy: boolean;
  appliedMonochromeThreshold?: number;
  visualOptionsScopedToImages?: boolean;
  notApplied: string[];
};

export function hasRequiredPdfSavings(
  inputBytes: number,
  candidateBytes: number,
  minimumSavingsRatio: number,
) {
  if (
    !Number.isFinite(inputBytes) ||
    !Number.isFinite(candidateBytes) ||
    !Number.isFinite(minimumSavingsRatio) ||
    inputBytes <= 0 ||
    candidateBytes <= 0 ||
    minimumSavingsRatio < 0 ||
    minimumSavingsRatio >= 1
  ) {
    return false;
  }
  return (
    candidateBytes < Math.floor(inputBytes * (1 - minimumSavingsRatio))
  );
}

async function validateVisualCandidate(inputPath: string, outputPath: string, changesColor: boolean) {
  if (changesColor) await validateSemanticCandidate(inputPath, outputPath, { visualColor: "LUMINANCE" });
  else await validateSemanticCandidate(inputPath, outputPath);
}

async function validateSmallerCandidate(inputPath: string, outputPath: string, changesColor = false) {
  const [input, output] = await Promise.all([stat(inputPath), stat(outputPath)]);
  // A candidate that is not smaller can never win. Avoid expensive rendering
  // and semantic extraction, but never bypass them for a possible winner.
  if (!hasRequiredPdfSavings(input.size, output.size, 0)) {
    throw new PdfToolError(
      "PDF_COMPRESSION_NO_GAIN",
      "Este candidato não reduziu o arquivo; outras alternativas serão avaliadas.",
    );
  }
  await validateVisualCandidate(inputPath, outputPath, changesColor);
}


function candidate(
  value: Omit<PdfCompressionCandidate, "notApplied"> & {
    notApplied?: string[];
  },
): PdfCompressionCandidate {
  return { ...value, notApplied: value.notApplied ?? [] };
}

async function qpdfImageCandidate(
  inputPath: string,
  outputPath: string,
  options: PdfCompressionEffectiveOptions,
  timeoutMs?: number,
) {
  const baseArgs = [
    "--object-streams=generate",
    "--compress-streams=y",
    "--decode-level=generalized",
    "--recompress-flate",
    "--compression-level=9",
    "--optimize-images",
  ];
  try {
    await runTool("qpdf", [
      ...baseArgs,
      `--jpeg-quality=${options.imageQuality}`,
      "--",
      inputPath,
      outputPath,
    ], timeoutMs);
  } catch (error) {
    throwIfPdfExecutionAborted();
    if (timeoutMs !== undefined) throw error;
    await runTool("qpdf", [...baseArgs, "--", inputPath, outputPath], timeoutMs);
  }
  await validateSmallerCandidate(inputPath, outputPath);
}

export function resolveSafeGhostscriptColorMode(
  options: PdfCompressionEffectiveOptions,
  profile: PdfCompressionProfile,
): PdfCompressionColorMode {
  // pdfwrite consegue converter cor para cinza, mas não fornece um threshold
  // preservador confiável de 8-bit -> 1-bit. AUTO nunca deve fingir que fez
  // MONOCHROME em um documento que não era bilevel. O threshold verdadeiro
  // continua reservado ao método RASTER, que exige opt-in para perda semântica.
  if (
    options.colorMode === "MONOCHROME" &&
    profile.colorMode !== "MONOCHROME"
  ) {
    return "GRAYSCALE";
  }
  return options.colorMode;
}

export function buildGhostscriptImageArgs({
  inputPath,
  outputPath,
  options,
  profile,
  preserveDetectedColor = false,
}: {
  inputPath: string;
  outputPath: string;
  options: PdfCompressionEffectiveOptions;
  profile: PdfCompressionProfile;
  preserveDetectedColor?: boolean;
}) {
  const colorMode = resolveSafeGhostscriptColorMode(options, profile);
  const args = [
    "-q",
    "-dNOPAUSE",
    "-dBATCH",
    "-dSAFER",
    "-sDEVICE=pdfwrite",
    "-dCompatibilityLevel=1.7",
    "-dAutoRotatePages=/None",
    "-dPreserveAnnots=true",
    "-dPreserveMarkedContent=true",
    "-dDetectDuplicateImages=true",
    "-dCompressFonts=true",
    "-dSubsetFonts=true",
    "-dDownsampleColorImages=true",
    "-dDownsampleGrayImages=true",
    "-dDownsampleMonoImages=true",
    "-dColorImageDownsampleType=/Bicubic",
    "-dGrayImageDownsampleType=/Bicubic",
    "-dMonoImageDownsampleType=/Subsample",
    // O default do pdfwrite é conservador demais para 250 -> 150/220 DPI.
    "-dColorImageDownsampleThreshold=1.05",
    "-dGrayImageDownsampleThreshold=1.05",
    "-dMonoImageDownsampleThreshold=1.05",
    `-dColorImageResolution=${options.dpi}`,
    `-dGrayImageResolution=${options.dpi}`,
    `-dMonoImageResolution=${options.dpi}`,
    "-dAutoFilterColorImages=false",
    "-dAutoFilterGrayImages=false",
    "-dColorImageFilter=/DCTEncode",
    "-dGrayImageFilter=/DCTEncode",
    "-dPassThroughJPEGImages=false",
    "-dPassThroughJPXImages=false",
    `-dJPEGQ=${options.imageQuality}`,
  ];

  if (preserveDetectedColor) {
    args.push("-sColorConversionStrategy=LeaveColorUnchanged");
    if (colorMode === "MONOCHROME") args.push("-dMonoImageFilter=/CCITTFaxEncode");
  } else if (colorMode === "GRAYSCALE") {
    args.push(
      "-sColorConversionStrategy=Gray",
      "-dProcessColorModel=/DeviceGray",
    );
  } else if (colorMode === "MONOCHROME") {
    // Ghostscript não possui encoder JBIG2. CCITT é apenas o estágio
    // intermediário; o candidato MONO_JBIG2 abaixo reencoda lossless.
    args.push(
      "-sColorConversionStrategy=Gray",
      "-dProcessColorModel=/DeviceGray",
      "-dMonoImageFilter=/CCITTFaxEncode",
    );
  } else {
    args.push("-sColorConversionStrategy=LeaveColorUnchanged");
  }

  args.push(`-sOutputFile=${outputPath}`, inputPath);
  return args;
}

async function ghostscriptCandidate(
  inputPath: string,
  outputPath: string,
  options: PdfCompressionEffectiveOptions,
  profile: PdfCompressionProfile,
  timeoutMs: number | undefined,
  preserveDetectedColor: boolean,
) {
  throwIfPdfExecutionAborted();
  const hasSourceXmp = (await PDFDocument.load(
    await readFile(inputPath), { updateMetadata: false },
  )).catalog.has(PDFName.of("Metadata"));
  throwIfPdfExecutionAborted();
  const args = buildGhostscriptImageArgs({ inputPath, outputPath, options, profile, preserveDetectedColor });
  // Preserve the original catalog shape; never discard XMP already in the source.
  if (!hasSourceXmp) args.unshift("-dOmitXMP=true");
  await runTool("gs", args, timeoutMs);
  // This can also feed the OCRmyPDF optimizer. A larger intermediate may still
  // produce a smaller final candidate; do not prune the pipeline at this stage.
  await validateVisualCandidate(
    inputPath, outputPath,
    !preserveDetectedColor && resolveSafeGhostscriptColorMode(options, profile) !== "COLOR",
  );
}

function deepOptimizationEnabled() {
  return process.env.PDF_COMPRESSION_DEEP_OPTIMIZATION !== "false";
}

export function ocrMyPdfOptimizationLevel(
  options: PdfCompressionEffectiveOptions,
  colorMode: PdfCompressionColorMode,
) {
  // JBIG2 sempre lossless. Evita substituição de símbolos/dígitos.
  if (colorMode === "MONOCHROME") return 1;
  if (options.quality === "SCREEN") return 3;
  if (options.quality === "PRINT") return 1;
  if (options.quality === "BALANCED") return 2;
  return options.imageQuality <= 65 ? 3 : options.imageQuality <= 82 ? 2 : 1;
}

export function buildOcrMyPdfOptimizerArgs({
  inputPath,
  outputPath,
  options,
  colorMode,
}: {
  inputPath: string;
  outputPath: string;
  options: PdfCompressionEffectiveOptions;
  colorMode: PdfCompressionColorMode;
}) {
  const level = ocrMyPdfOptimizationLevel(options, colorMode);
  const args = [
    "--skip-text",
    "--language",
    "por+eng",
    "--tesseract-timeout",
    "0",
    "--output-type",
    "pdf",
    "--optimize",
    String(level),
    "--fast-web-view",
    "999999",
    "--jobs",
    "1",
  ];
  if (colorMode !== "MONOCHROME" && level >= 2) {
    args.push("--jpeg-quality", String(options.imageQuality));
  }
  args.push(inputPath, outputPath);
  return args;
}

async function ocrMyPdfOptimizeCandidate({
  originalPath,
  inputPath,
  outputPath,
  options,
  colorMode,
  changesColor = false,
}: {
  originalPath: string;
  inputPath: string;
  outputPath: string;
  options: PdfCompressionEffectiveOptions;
  colorMode: PdfCompressionColorMode;
  changesColor?: boolean;
}) {
  await runTool(
    "ocrmypdf",
    buildOcrMyPdfOptimizerArgs({
      inputPath,
      outputPath,
      options,
      colorMode,
    }),
    // This is an optional refinement. Never spend the full tool budget
    // repeating image optimization after a preserving candidate is available.
    Math.min(compressionToolTimeoutMs(), 30_000),
  );
  // Validação sempre contra o original, não contra o intermediário.
  await validateSmallerCandidate(originalPath, outputPath, changesColor);
}

export function resolveAdaptiveMonoXObjectTargetDpi(
  profile: PdfCompressionProfile,
  options: PdfCompressionEffectiveOptions,
) {
  if (
    profile.optimizationClass !== "OPTIMIZED_MONO" ||
    profile.predominantImageEncoding !== "JBIG2" ||
    profile.bitsPerComponent !== 1 ||
    profile.colorMode !== "MONOCHROME" ||
    options.colorMode !== "MONOCHROME" ||
    profile.sourceDpi === null ||
    profile.sourceDpi <= options.dpi
  ) {
    return null;
  }

  const targetDpi = Math.max(72, options.dpi);

  return targetDpi < profile.sourceDpi ? targetDpi : null;
}

export function resolveAdaptiveMonoXObjectThreshold(
  options: PdfCompressionEffectiveOptions,
) {
  return options.monochromeThreshold;
}

async function monoXObjectJbig2Candidate({
  inputPath,
  outputPath,
  sourceDpi,
  targetDpi,
  threshold,
}: {
  inputPath: string;
  outputPath: string;
  sourceDpi: number;
  targetDpi: number;
  threshold: number;
}) {
  await runTool("python3", [
    process.env.PDF_MONO_XOBJECT_RESAMPLER ??
      "/app/mono-xobject-resample.py",
    inputPath,
    outputPath,
    "--source-dpi",
    String(sourceDpi),
    "--target-dpi",
    String(targetDpi),
    "--threshold",
    String(threshold),
  ]);
}

export async function buildPreservingImageCandidates({
  preserveDetectedColor = false,
  inputPath,
  baseOutputPath,
  options,
  profile,
  minimumAdaptiveMonoSavingsRatio = 0.03,
  onIntegrityRejection,
  onInsufficientSavings,
}: {
  inputPath: string;
  baseOutputPath: string;
  preserveDetectedColor?: boolean;
  options: PdfCompressionEffectiveOptions;
  profile: PdfCompressionProfile;
  minimumAdaptiveMonoSavingsRatio?: number;
  onIntegrityRejection?: () => void;
  onInsufficientSavings?: () => void;
}) {
  const candidates: PdfCompressionCandidate[] = [];
  const reportIntegrityRejection = (error: unknown) => {
    if (
      error instanceof PdfToolError &&
      [
        "PDF_SEMANTIC_INTEGRITY_FAILED",
        "PDF_VISUAL_INTEGRITY_FAILED",
        "PDF_STRUCTURAL_INTEGRITY_FAILED",
      ].includes(error.code)
    ) {
      onIntegrityRejection?.();
    }
  };

  const prioritizeJpegSavings =
    options.quality === "BALANCED" &&
    preserveDetectedColor &&
    process.env.PDF_BALANCED_JPEG_PRIORITY === "1";
  const extendedJpegBudget =
    prioritizeJpegSavings && profile.pageCount > 300 && profile.pageCount <= 900;

  const mixedWithHeavyImages = profile.optimizationClass === "MIXED_WITH_HEAVY_IMAGES";
  const sourceDpi = preserveDetectedColor && mixedWithHeavyImages
    ? profile.maximumDpi ?? profile.sourceDpi
    : profile.sourceDpi;
  const needsDownsample = sourceDpi !== null && options.dpi < sourceDpi;

  if (
    (profile.contentKind === "SCANNED" ||
      profile.contentKind === "SCANNED_OCR" ||
      (preserveDetectedColor && mixedWithHeavyImages)) &&
    (!prioritizeJpegSavings || profile.pageCount <= 900) &&
    profile.predominantImageEncoding === "JPEG" &&
    profile.bitsPerComponent === 8 &&
    options.colorMode !== "MONOCHROME" &&
    (options.colorMode !== "COLOR" || profile.colorMode === "COLOR") &&
    (needsDownsample ||
      (!preserveDetectedColor && options.colorMode === "GRAYSCALE" && profile.colorMode === "COLOR") ||
      options.userOverrides.imageQuality)
  ) {
    const jpegPath = `${baseOutputPath}.jpeg-xobjects.pdf`;
    try {
      await runTool(
        "python3",
        [
          process.env.PDF_JPEG_XOBJECT_RESAMPLER ??
            "/app/jpeg-xobject-resample.py",
          inputPath,
          jpegPath,
          "--target-dpi",
          String(options.dpi),
          "--quality",
          String(options.imageQuality),
          "--mode",
          !preserveDetectedColor && options.colorMode === "GRAYSCALE" ? "grayscale" : "preserve",
          ...(preserveDetectedColor ? ["--allow-partial"] : []),
          ...(prioritizeJpegSavings ? ["--prioritize-savings"] : []),
          ...(extendedJpegBudget ? ["--extended-budget"] : []),
        ],
        Math.min(compressionToolTimeoutMs(), extendedJpegBudget ? 120_000 : 30_000),
      );
      const [input, output] = await Promise.all([
        stat(inputPath),
        stat(jpegPath),
      ]);
      if (
        output.size > 0 &&
        hasRequiredPdfSavings(
          input.size,
          output.size,
          minimumAdaptiveMonoSavingsRatio,
        )
      ) {
        await validateVisualCandidate(
          inputPath, jpegPath, !preserveDetectedColor && options.colorMode === "GRAYSCALE",
        );
        candidates.push(
          candidate({
            path: jpegPath,
            kind: "JPEG_XOBJECT_RECOMPRESSION",
            engine: "pikepdf + Pillow",
            description: preserveDetectedColor
              ? "Imagens JPEG elegíveis recomprimidas dentro do limite de processamento. DPI e qualidade são alvos apenas para as imagens tratadas. Texto e OCR preservados."
              : "Imagens JPEG recomprimidas sem reescrever as páginas; texto e OCR preservados.",
            visualOptionsScopedToImages: preserveDetectedColor,
            visualTransform: true,
            lossy: true,
          }),
        );
        if (hasEarlyJpegSavings(input.size, output.size, options.quality)) return candidates;
      } else if (output.size > 0 && output.size < input.size) {
        onInsufficientSavings?.();
      }
    } catch (error) {
      throwIfPdfExecutionAborted();
      reportIntegrityRejection(error);
    }
    if (!candidates.length) {
      await rm(jpegPath, { force: true }).catch(() => undefined);
    }
  }

  const adaptiveMonoTargetDpi = resolveAdaptiveMonoXObjectTargetDpi(
    profile,
    options,
  );
  if (adaptiveMonoTargetDpi !== null && profile.sourceDpi !== null) {
    const monoXObjectPath = `${baseOutputPath}.mono-xobject-jbig2.pdf`;
    const adaptiveThreshold = resolveAdaptiveMonoXObjectThreshold(options);
    try {
      await monoXObjectJbig2Candidate({
        inputPath,
        outputPath: monoXObjectPath,
        sourceDpi: profile.sourceDpi,
        targetDpi: adaptiveMonoTargetDpi,
        threshold: adaptiveThreshold,
      });
      const [input, output] = await Promise.all([
        stat(inputPath),
        stat(monoXObjectPath),
      ]);
      if (
        hasRequiredPdfSavings(
          input.size,
          output.size,
          minimumAdaptiveMonoSavingsRatio,
        )
      ) {
        await validateSemanticCandidate(inputPath, monoXObjectPath);
        return [
          ...candidates,
          candidate({
            path: monoXObjectPath,
            kind: "MONO_XOBJECT_JBIG2",
            engine: "pikepdf + Pillow + jbig2enc",
            description:
              `XObjects monocromáticos reamostrados de forma adaptativa para ${adaptiveMonoTargetDpi} DPI e reencodados em JBIG2 generic lossless; páginas e camada OCR originais foram preservadas.`,
            visualTransform: true,
            lossy: true,
            appliedMonochromeThreshold: adaptiveThreshold,
            notApplied: ["imageQuality"],
          }),
        ];
      }
      if (output.size > 0 && output.size < input.size) onInsufficientSavings?.();
    } catch (error) {
      throwIfPdfExecutionAborted();
      reportIntegrityRejection(error);
    }
    await rm(monoXObjectPath, { force: true }).catch(() => undefined);
  }

  const optionalSearch = candidates.length > 0;
  const optionalTimeout = optionalSearch ? COMPRESSION_REFINEMENT_TIMEOUT_MS : undefined;
  const qpdfPath = `${baseOutputPath}.qpdf-images.pdf`;
  try {
    await qpdfImageCandidate(inputPath, qpdfPath, options, optionalTimeout);
    candidates.push(
      candidate({
        path: qpdfPath,
        kind: "QPDF_IMAGE_OPTIMIZE",
        engine: "qpdf",
        description:
          "Otimização de streams/imagens com qpdf; DPI e tonalidade só são declarados quando efetivamente aplicados.",
        visualTransform: false,
        // qpdf --optimize-images pode transcoder amostras para JPEG.
        lossy: true,
      }),
    );
  } catch (error) {
    throwIfPdfExecutionAborted();
    reportIntegrityRejection(error);
    await rm(qpdfPath, { force: true }).catch(() => undefined);
  }

  const needsColor = !preserveDetectedColor && options.colorMode !== profile.colorMode;
  const imageWork =
    needsDownsample ||
    needsColor ||
    options.userOverrides.imageQuality ||
    options.userOverrides.monochromeThreshold ||
    profile.predominantImageEncoding === "FLATE" ||
    profile.predominantImageEncoding === "OTHER";

  // A useful adaptive result already returned; a rejected attempt is not a reason
  // to skip the preserving fallback.
  if (imageWork) {
    const safeColorMode = resolveSafeGhostscriptColorMode(options, profile);
    const notApplied =
      options.colorMode === "MONOCHROME" && safeColorMode !== "MONOCHROME"
        ? ["colorMode", "monochromeThreshold"]
        : [];
    const gsPath = `${baseOutputPath}.gs-images.pdf`;
    try {
      const fallbackTimeout = optionalTimeout ?? (adaptiveMonoTargetDpi === null ? undefined : Math.min(compressionToolTimeoutMs(), 30_000));
      await ghostscriptCandidate(inputPath, gsPath, options, profile, fallbackTimeout, preserveDetectedColor);
      candidates.push(
        candidate({
          path: gsPath,
          kind: "GS_IMAGE_RECOMPRESSION",
          engine: "ghostscript",
          description:
            preserveDetectedColor
              ? "Imagens reamostradas sem pedir conversão global de cor."
              : safeColorMode === "MONOCHROME"
                ? "Reamostragem bilevel preservadora; CCITT foi usado como estágio/fallback seguro."
                : safeColorMode === "GRAYSCALE"
                  ? "Reamostragem em tons de cinza com DCT/JPEG controlado e DPI efetivo."
                  : "Reamostragem colorida com DCT/JPEG controlado e DPI efetivo.",
          visualTransform: true,
          lossy: needsDownsample || needsColor || safeColorMode !== "MONOCHROME",
          notApplied,
        }),
      );

      const [input, gsOutput] = await Promise.all([stat(inputPath), stat(gsPath)]);
      // Color/grayscale already uses the requested JPEG quality. Further lossy
      // optimization adds latency with little value after a meaningful reduction.
      // Keep bilevel refinement: lossless JBIG2 can still provide a large gain.
      const needsDeepRefinement = safeColorMode === "MONOCHROME" ||
        !hasEarlyJpegSavings(input.size, gsOutput.size, options.quality);
      if (!optionalSearch && deepOptimizationEnabled() && profile.hasSelectableText && needsDeepRefinement) {
        const deepPath =
          safeColorMode === "MONOCHROME"
            ? `${baseOutputPath}.mono-jbig2.pdf`
            : `${baseOutputPath}.deep-opt.pdf`;
        try {
          await ocrMyPdfOptimizeCandidate({
            originalPath: inputPath,
            inputPath: gsPath,
            outputPath: deepPath,
            options,
            colorMode: safeColorMode,
            changesColor: !preserveDetectedColor && safeColorMode !== "COLOR",
          });
          candidates.push(
            candidate({
              path: deepPath,
              kind:
                safeColorMode === "MONOCHROME"
                  ? "MONO_JBIG2"
                  : "GS_OCRMYPDF_DEEP",
              engine:
                safeColorMode === "MONOCHROME"
                  ? "ghostscript + ocrmypdf/jbig2enc"
                  : "ghostscript + ocrmypdf",
              description:
                safeColorMode === "MONOCHROME"
                  ? "Imagem bilevel reamostrada e reencodada em JBIG2 lossless; a camada OCR original foi preservada."
                  : "Reamostragem DCT seguida do otimizador de imagens OCRmyPDF; o candidato só é aceito após validação semântica/visual.",
              visualTransform: true,
              lossy: needsDownsample || needsColor || safeColorMode !== "MONOCHROME",
              notApplied,
            }),
          );
        } catch (error) {
          throwIfPdfExecutionAborted();
          reportIntegrityRejection(error);
          await rm(deepPath, { force: true }).catch(() => undefined);
        }
      }
    } catch (error) {
      throwIfPdfExecutionAborted();
      reportIntegrityRejection(error);
      await rm(gsPath, { force: true }).catch(() => undefined);
    }
  } else if (
    deepOptimizationEnabled() &&
    profile.colorMode === "MONOCHROME" &&
    profile.hasSelectableText &&
    profile.predominantImageEncoding !== "JBIG2"
  ) {
    // Sem downsample: CCITT/Flate -> JBIG2 lossless quando trouxer ganho.
    const optimizedPath = `${baseOutputPath}.ocr-opt.pdf`;
    try {
      await ocrMyPdfOptimizeCandidate({
        originalPath: inputPath,
        inputPath,
        outputPath: optimizedPath,
        options,
        colorMode: "MONOCHROME",
      });
      candidates.push(
        candidate({
          path: optimizedPath,
          kind: "OCRMYPDF_LOSSLESS",
          engine: "ocrmypdf/jbig2enc",
          description:
            "Transcodificação lossless de imagem monocromática para JBIG2 quando mais eficiente.",
          visualTransform: false,
          lossy: false,
        }),
      );
    } catch (error) {
      throwIfPdfExecutionAborted();
      reportIntegrityRejection(error);
      await rm(optimizedPath, { force: true }).catch(() => undefined);
    }
  }

  return candidates;
}

export async function optimizeMonochromeRasterCandidate({
  inputPath,
  outputPath,
  options,
}: {
  inputPath: string;
  outputPath: string;
  options: PdfCompressionEffectiveOptions;
}) {
  if (options.colorMode !== "MONOCHROME") return false;
  try {
    await runTool("gs", [
      "-q",
      "-dNOPAUSE",
      "-dBATCH",
      "-dSAFER",
      "-sDEVICE=pdfwrite",
      "-dCompatibilityLevel=1.7",
      "-dMonoImageFilter=/CCITTFaxEncode",
      "-dDownsampleMonoImages=false",
      `-sOutputFile=${outputPath}`,
      inputPath,
    ]);
    return (await stat(outputPath)).size > 0;
  } catch {
    throwIfPdfExecutionAborted();
    return false;
  }
}
