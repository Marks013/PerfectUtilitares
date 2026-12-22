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
import { getPdfInputFileLimit, MAX_PDF_FILE_BYTES } from "@/lib/pdf/constants";
import { receivePdfInput } from "@/lib/pdf/input-upload";
import { sanitizePdfFileName, writePdfUpload } from "@/lib/pdf/storage";
import { getRequestContentLength } from "@/lib/system/resource-capacity";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{ id: string }>;
};

const PDF_INPUT_OPERATIONS = new Set([
  "COMPRESS",
  "MERGE",
  "SPLIT",
  "ROTATE",
  "DELETE_PAGES",
  "EXTRACT_PAGES",
  "ORGANIZE",
  "EDIT",
  "ANNOTATE",
  "CROP",
  "PDF_TO_JPG",
  "PDF_TO_WORD",
  "PDF_TO_EXCEL",
]);

export async function POST(request: Request, context: RouteContext) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const contentTypeError = requireContentType(request, ["application/pdf"]);
  if (contentTypeError) return contentTypeError;

  const lengthError = requireMaxContentLength(request, MAX_PDF_FILE_BYTES);
  if (lengthError) return lengthError;

  const requestBytes = getRequestContentLength(request);
  const capacityError = await requireResourceCapacity({
    inputBytes: requestBytes,
    multiplier: 3,
  });
  if (capacityError) return capacityError;

  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 30,
    windowMs: 60_000,
    keyPrefix: "pdf-file-upload",
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const { id } = await context.params;

  return receivePdfInput({
    jobId: id,
    mimeType: "application/pdf",
    owner,
    jobTooLargeMessage: "O conjunto de arquivos ultrapassa o limite de 500 MB.",
    unexpectedFailureMessage:
      "O servidor não conseguiu receber este PDF. Tente novamente em instantes; se repetir, avise o suporte.",
    refuse(job) {
      if (job.status !== "DRAFT" || !PDF_INPUT_OPERATIONS.has(job.operation)) {
        return jsonError(
          409,
          "PDF_JOB_LOCKED",
          "Este trabalho não aceita novos arquivos PDF.",
        );
      }
      const limit = getPdfInputFileLimit(job.operation);
      return job._count.artifacts >= limit
        ? jsonError(
            409,
            "PDF_FILE_LIMIT",
            `Este trabalho aceita até ${limit} arquivos.`,
          )
        : null;
    },
    readOriginalName: () =>
      sanitizePdfFileName(request.headers.get("x-file-name")),
    write: (jobId) => writePdfUpload(request.body, jobId, requestBytes),
  });
}

export function GET() {
  return methodNotAllowed(["POST"]);
}

export function DELETE() {
  return methodNotAllowed(["POST"]);
}
