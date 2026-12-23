import sharp, { type Metadata } from "sharp";
import {
  enforceSharedRateLimit,
  jsonError,
  methodNotAllowed,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { requireResourceCapacity } from "@/lib/api/resource-capacity";
import { getPdfOwnerContext } from "@/lib/pdf/access";
import { MAX_PDF_IMAGE_BYTES, MAX_PDF_JOB_FILES } from "@/lib/pdf/constants";
import { receivePdfInput } from "@/lib/pdf/input-upload";
import {
  PdfStorageError,
  readPdfStorageFile,
  sanitizeImageFileName,
  writeImageUpload,
} from "@/lib/pdf/storage";
import { getRequestContentLength } from "@/lib/system/resource-capacity";

export const runtime = "nodejs";

type ImageMimeType = "image/jpeg" | "image/png" | "image/webp";
type RouteContext = { params: Promise<{ id: string }> };

const EXPECTED_FORMATS = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
} as const;

async function verifyStoredImage(storageKey: string, mimeType: ImageMimeType) {
  let metadata: Metadata | null = null;
  try {
    metadata = await sharp(await readPdfStorageFile(storageKey), {
      limitInputPixels: 100_000_000,
    }).metadata();
  } catch {
    // Reported below, together with a file whose content is another format.
  }
  if (
    metadata?.format !== EXPECTED_FORMATS[mimeType] ||
    !metadata.width ||
    !metadata.height
  ) {
    throw new PdfStorageError(
      "INVALID_IMAGE",
      "A imagem está corrompida ou usa um formato incompatível.",
    );
  }
}

export async function POST(request: Request, context: RouteContext) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const contentTypeError = requireContentType(request, [
    "image/jpeg",
    "image/png",
    "image/webp",
  ]);
  if (contentTypeError) return contentTypeError;

  const lengthError = requireMaxContentLength(request, MAX_PDF_IMAGE_BYTES);
  if (lengthError) return lengthError;

  const requestBytes = getRequestContentLength(request);
  const capacityError = await requireResourceCapacity({
    inputBytes: requestBytes,
    multiplier: 6,
  });
  if (capacityError) return capacityError;

  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 30,
    windowMs: 60_000,
    keyPrefix: "pdf-image-upload",
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const { id } = await context.params;
  const mimeType = request.headers
    .get("content-type")
    ?.split(";", 1)[0] as ImageMimeType;

  return receivePdfInput({
    jobId: id,
    mimeType,
    owner,
    jobTooLargeMessage: "O conjunto de imagens ultrapassa o limite de 500 MB.",
    unexpectedFailureMessage:
      "O servidor não conseguiu receber esta imagem. Tente novamente em instantes; se repetir, avise o suporte.",
    refuse(job) {
      if (job.operation !== "JPG_TO_PDF" || job.status !== "DRAFT") {
        return jsonError(
          409,
          "PDF_JOB_LOCKED",
          "Este trabalho não aceita novas imagens.",
        );
      }
      return job._count.artifacts >= MAX_PDF_JOB_FILES
        ? jsonError(
            409,
            "PDF_FILE_LIMIT",
            `Este trabalho aceita até ${MAX_PDF_JOB_FILES} imagens.`,
          )
        : null;
    },
    readOriginalName: () =>
      sanitizeImageFileName(request.headers.get("x-file-name"), mimeType),
    write: (jobId) =>
      writeImageUpload(request.body, jobId, mimeType, requestBytes),
    verify: (storageKey) => verifyStoredImage(storageKey, mimeType),
  });
}

export function GET() {
  return methodNotAllowed(["POST"]);
}

export function DELETE() {
  return methodNotAllowed(["POST"]);
}
