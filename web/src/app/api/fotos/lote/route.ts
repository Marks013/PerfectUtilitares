import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import {
  enforceSharedRateLimit,
  getOptionalSession,
  jsonError,
  methodNotAllowed,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { requireResourceCapacity } from "@/lib/api/resource-capacity";
import { readMultipartBody } from "@/lib/api/multipart";
import { prisma } from "@/lib/prisma";
import { reservePhotoProcessing } from "@/lib/photos/processing-slots";
import {
  buildPhotoZip,
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  PhotoProcessingError,
  processPhoto,
  type ProcessedPhoto,
} from "@/lib/photos/processor";
import {
  isUploadedFile,
  parseBatchCropAreas,
  parseBatchEdits,
  parsePhotoSettings,
  readPhotoInput,
  zodIssues,
} from "@/lib/photos/request";
import { recordUserUsage } from "@/lib/usage/record";
import { getRequestContentLength } from "@/lib/system/resource-capacity";

export const runtime = "nodejs";

type BatchError = {
  fileName: string;
  position: number;
  message: string;
};

function describeBatchFailure(file: File, index: number, error: unknown): BatchError {
  const basename = file.name.split(/[\\/]/u).at(-1) ?? "";
  return {
    fileName: basename.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 120) || "Foto sem nome",
    position: index + 1,
    message: error instanceof PhotoProcessingError
      ? error.message
      : "Não foi possível processar esta foto. Confira o formato e tente novamente.",
  };
}

function batchErrorResponse(error: unknown) {
  if (error instanceof z.ZodError) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "Revise as configurações do lote de fotos.",
      zodIssues(error),
    );
  }

  if (error instanceof PhotoProcessingError) {
    return jsonError(400, error.code, error.message);
  }

  Sentry.captureException(error);
  return jsonError(
    500,
    "PHOTO_BATCH_FAILED",
    "Não foi possível processar o lote de fotos. Tente novamente em instantes.",
  );
}

export function GET() {
  return methodNotAllowed(["POST"]);
}

export async function POST(request: Request) {
  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const session = await getOptionalSession();
  const rateLimit = await enforceSharedRateLimit(request, {
    keyPrefix: "photos:batch",
    limit: 5,
    windowMs: 60_000,
    dailyLimit: 12,
    authenticated: Boolean(session),
    userQuota: { userId: session?.user.id, limit: 10, dailyLimit: 48 },
  });
  if (rateLimit) {
    return rateLimit;
  }

  const contentType = requireContentType(request, ["multipart/form-data"]);
  if (contentType) {
    return contentType;
  }

  const contentLength = requireMaxContentLength(request, MAX_BATCH_BYTES + 96_000);
  if (contentLength) {
    return contentLength;
  }

  const capacityError = await requireResourceCapacity({
    inputBytes: getRequestContentLength(request),
    multiplier: 5,
  });
  if (capacityError) return capacityError;

  const slot = reservePhotoProcessing("batch");
  if (!slot.ok) return slot.response;

  try {
    const parsedForm = await readMultipartBody(request, MAX_BATCH_BYTES + 96_000);
    if (!parsedForm.ok) return parsedForm.response;
    const formData = parsedForm.data;
    const files = formData.getAll("files").filter(isUploadedFile);

    if (files.length === 0) {
      return jsonError(
        400,
        "PHOTOS_REQUIRED",
        "Selecione ao menos uma foto JPG, PNG ou WEBP.",
      );
    }

    if (files.length > MAX_BATCH_FILES) {
      return jsonError(
        400,
        "TOO_MANY_FILES",
        `Selecione no máximo ${MAX_BATCH_FILES} fotos por lote.`,
      );
    }

    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_BATCH_BYTES) {
      return jsonError(
        413,
        "BATCH_TOO_LARGE",
        `O lote ultrapassa o limite de ${Math.floor(
          MAX_BATCH_BYTES / 1024 / 1024,
        )}MB. Remova algumas fotos ou reduza os arquivos.`,
      );
    }

    const settings = parsePhotoSettings(formData);
    const edits = parseBatchEdits(formData, files.length);
    const cropAreas = edits ? undefined : parseBatchCropAreas(formData);
    const processed: ProcessedPhoto[] = [];
    const errors: BatchError[] = [];

    for (const [index, file] of files.entries()) {
      const edit = edits?.[index];
      try {
        processed.push(
          await processPhoto(
            await readPhotoInput(file),
            edit ? { ...settings, brightness: edit.brightness, contrast: edit.contrast } : settings,
            edit?.crop ?? (cropAreas && Object.hasOwn(cropAreas, file.name) ? cropAreas[file.name] : undefined),
          ),
        );
      } catch (error) {
        errors.push(describeBatchFailure(file, index, error));
      }
    }

    if (processed.length === 0) {
      return jsonError(
        400,
        "NO_VALID_PHOTOS",
        "Nenhuma foto válida foi processada. Verifique o formato e o tamanho dos arquivos.",
        errors,
      );
    }

    const failureReport = errors.length
      ? ["Fotos não incluídas no ZIP (ordem da seleção original):", "",
        ...errors.map(({ position, fileName, message }) => `${position}. ${fileName}: ${message}`), ""].join("\n")
      : undefined;
    const zip = await buildPhotoZip(processed, failureReport);

    if (session) {
      await prisma.auditLog.create({
        data: {
          userId: session.user.id,
          action: "PHOTO_3X4_BATCH_PROCESSED",
          entity: "Foto3x4",
          metadata: {
            total: files.length,
            imported: processed.length,
            errors: errors.length,
            format: settings.format,
          },
        },
      });
    }
    await recordUserUsage({
      userId: session?.user.id,
      module: "FOTOS",
      operation: "PROCESSAR_LOTE",
      inputBytes: totalBytes,
      outputBytes: zip.byteLength,
    });

    return new Response(new Uint8Array(zip), {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": 'attachment; filename="fotos-3x4.zip"',
        "Content-Length": String(zip.byteLength),
        "Content-Type": "application/zip",
        "X-Content-Type-Options": "nosniff",
        "X-Error-Count": String(errors.length),
        "X-Processed-Count": String(processed.length),
        "X-Total-Count": String(files.length),
      },
    });
  } catch (error) {
    return batchErrorResponse(error);
  } finally {
    slot.release();
  }
}
