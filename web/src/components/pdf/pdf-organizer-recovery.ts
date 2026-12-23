import type { PDFDocumentProxy } from "pdfjs-dist";
import { MAX_PDF_MANIFEST_PAGES } from "@/lib/pdf/constants";
import { combinePageRotation, sourceMarginsToDisplay } from "@/lib/pdf/geometry";
import { disposePdfPreviewDocument, loadPdfPreviewDocument } from "@/lib/pdf/pdfjs-client";
import { readApiError } from "./pdf-client";
import { PdfWorkspaceError } from "./pdf-job-polling";
import {
  type ApiError,
  type JpgOptions,
  type RecoverableJob,
  serializePages,
  type StructuralPdfOperation,
  type UploadState,
  type WorkspacePage,
} from "./pdf-organizer-workspace-model";

function isValidJpg(jpg: JpgOptions) {
  return (
    Number.isInteger(jpg.dpi) && jpg.dpi >= 96 && jpg.dpi <= 300 &&
    Number.isInteger(jpg.quality) && jpg.quality >= 40 && jpg.quality <= 100
  );
}

/**
 * Loads a saved draft and the PDFs its pages still use. The caller owns the
 * returned documents; nothing stays open when this fails or is aborted.
 */
export async function recoverOrganizerDraft(
  jobId: string,
  operation: StructuralPdfOperation,
  signal: AbortSignal,
  onProgress: (upload: UploadState) => void,
) {
  const documents = new Map<string, PDFDocumentProxy>();
  try {
    const response = await fetch(`/api/pdf/jobs/${jobId}`, { cache: "no-store", signal });
    const body = (await response.json()) as { job: RecoverableJob } | ApiError;
    if (!response.ok || !("job" in body)) {
      throw new PdfWorkspaceError(readApiError(body, "Não foi possível reabrir esta organização."));
    }
    if (body.job.status !== "DRAFT" || body.job.operation !== operation) {
      throw new PdfWorkspaceError("Esta organização expirou. Adicione os PDFs novamente para continuar.");
    }

    const options =
      body.job.options && typeof body.job.options === "object"
        ? (body.job.options as {
            jpg?: JpgOptions;
            manifest?: { version: 1; pages: Array<Omit<WorkspacePage, "cropMargins" | "fileName">> };
          })
        : {};
    const savedPages = options.manifest?.pages ?? [];
    const artifactIds = new Set(savedPages.map((page) => page.artifactId));
    const inputs = body.job.artifacts.filter((artifact) => artifact.kind === "INPUT" && artifactIds.has(artifact.id));
    if (!savedPages.length) {
      throw new PdfWorkspaceError("Rascunho não possui páginas salvas.");
    }
    if (inputs.length !== artifactIds.size) {
      throw new PdfWorkspaceError("Falta um arquivo deste rascunho. Adicione novamente os PDFs originais.");
    }
    if (savedPages.length > MAX_PDF_MANIFEST_PAGES || new Set(savedPages.map((p) => p.id)).size !== savedPages.length) {
      throw new PdfWorkspaceError("A lista de páginas está inconsistente. Adicione novamente os PDFs originais.");
    }

    const inputNames = new Map(inputs.map((artifact) => [artifact.id, artifact.originalName]));
    for (const [index, input] of inputs.entries()) {
      onProgress({ fileName: input.originalName, progress: Math.round((index / inputs.length) * 100) });
      documents.set(input.id, await loadPdfPreviewDocument(`/api/pdf/jobs/${body.job.id}/inputs/${input.id}`, signal));
      signal.throwIfAborted();
    }

    const pages = await Promise.all(
      savedPages.map(async (page) => {
        const document = documents.get(page.artifactId);
        if (!document || !Number.isInteger(page.sourcePage) || page.sourcePage < 1 || page.sourcePage > document.numPages) {
          throw new PdfWorkspaceError("Uma página não existe no arquivo de origem. Adicione novamente os PDFs originais.");
        }
        const sourcePage = page.crop ? await document.getPage(page.sourcePage) : null;
        let cropMargins: WorkspacePage["cropMargins"];
        if (page.crop && sourcePage) {
          const sourceWidth = sourcePage.view[2] - sourcePage.view[0];
          const sourceHeight = sourcePage.view[3] - sourcePage.view[1];
          cropMargins = sourceMarginsToDisplay(combinePageRotation(sourcePage.rotate, page.rotation), {
            left: (page.crop.x / sourceWidth) * 100,
            right: ((sourceWidth - page.crop.x - page.crop.width) / sourceWidth) * 100,
            bottom: (page.crop.y / sourceHeight) * 100,
            top: ((sourceHeight - page.crop.y - page.crop.height) / sourceHeight) * 100,
          });
        }
        return { ...page, cropMargins, fileName: inputNames.get(page.artifactId) ?? "documento.pdf" };
      }),
    );
    signal.throwIfAborted();
    return {
      jobId: body.job.id,
      documents,
      pages,
      jpg: options.jpg && isValidJpg(options.jpg) ? options.jpg : undefined,
      savedBody: serializePages(pages, operation === "PDF_TO_JPG" ? options.jpg : undefined),
    };
  } catch (caught) {
    for (const document of documents.values()) disposePdfPreviewDocument(document);
    throw caught;
  }
}
