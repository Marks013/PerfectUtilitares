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
import { MAX_PDF_FILE_BYTES, MAX_PDF_JOB_FILES } from "@/lib/pdf/constants";
import { receivePdfInput } from "@/lib/pdf/input-upload";
import {
  OFFICE_FORMATS,
  sanitizeOfficeFileName,
  writeOfficeUpload,
} from "@/lib/pdf/storage";
import { getRequestContentLength } from "@/lib/system/resource-capacity";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{ id: string }>;
};

const MIME_TYPES = Object.keys(OFFICE_FORMATS) as Array<
  keyof typeof OFFICE_FORMATS
>;

const OPERATION_MIME_TYPES: Partial<Record<string, string>> = {
  EXCEL_TO_PDF:
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  WORD_TO_PDF:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

export async function POST(request: Request, context: RouteContext) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const contentTypeError = requireContentType(request, MIME_TYPES);
  if (contentTypeError) return contentTypeError;

  const lengthError = requireMaxContentLength(request, MAX_PDF_FILE_BYTES);
  if (lengthError) return lengthError;

  const requestBytes = getRequestContentLength(request);
  const capacityError = await requireResourceCapacity({
    inputBytes: requestBytes,
    multiplier: 5,
  });
  if (capacityError) return capacityError;

  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 30,
    windowMs: 60_000,
    keyPrefix: "pdf-office-upload",
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const mimeType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim() as keyof typeof OFFICE_FORMATS;
  const { id } = await context.params;

  return receivePdfInput({
    jobId: id,
    mimeType,
    owner,
    jobTooLargeMessage: "O conjunto de arquivos ultrapassa o limite de 500 MB.",
    unexpectedFailureMessage:
      "O servidor não conseguiu receber este documento. Tente novamente em instantes; se repetir, avise o suporte.",
    refuse(job) {
      if (job.status !== "DRAFT") {
        return jsonError(
          409,
          "PDF_JOB_LOCKED",
          "Este trabalho já foi enviado para processamento.",
        );
      }
      if (mimeType !== OPERATION_MIME_TYPES[job.operation]) {
        return jsonError(
          400,
          "OFFICE_FORMAT_NOT_ALLOWED",
          "O formato enviado não corresponde à ferramenta selecionada.",
        );
      }
      return job._count.artifacts >= MAX_PDF_JOB_FILES
        ? jsonError(
            409,
            "PDF_FILE_LIMIT",
            `Este trabalho aceita até ${MAX_PDF_JOB_FILES} arquivos.`,
          )
        : null;
    },
    readOriginalName: () =>
      sanitizeOfficeFileName(request.headers.get("x-file-name"), mimeType),
    write: (jobId) =>
      writeOfficeUpload(request.body, jobId, mimeType, requestBytes),
  });
}

export function GET() {
  return methodNotAllowed(["POST"]);
}

export function DELETE() {
  return methodNotAllowed(["POST"]);
}
