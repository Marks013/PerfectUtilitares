"use client";

import {
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  Check,
  Copy,
  GripVertical,
  MoreVertical,
  RotateCw,
  Trash2,
} from "lucide-react";
import { type MouseEvent, useEffect, useId, useRef, useState } from "react";
import { PdfPageThumbnail } from "@/components/pdf/pdf-page-thumbnail";
import { PdfWorkspaceError } from "./pdf-job-polling";
import {
  bindPdfUploadAbort,
  markTransientUpload,
  retryTransientUpload,
  storedUploadReconciler,
  uploadFallbackMessage,
} from "./pdf-upload-abort";
export type PageRotation = 0 | 90 | 180 | 270;

export type WorkspacePage = {
  id: string;
  artifactId: string;
  fileName: string;
  sourcePage: number;
  rotation: PageRotation;
  crop?: {
    height: number;
    width: number;
    x: number;
    y: number;
  };
  cropMargins?: {
    bottom: number;
    left: number;
    right: number;
    top: number;
  };
};

export type UploadState = {
  fileName: string;
  progress: number;
} | null;

export type ApiError = {
  error?: { message?: string };
};

export type PdfOutput = {
  id: string;
  kind: "OUTPUT";
  mimeType: string;
  originalName: string;
  sizeBytes: string;
};

export type PdfJobResult = {
  id: string;
  errorMessage: string | null;
  progress: number;
  status:
    | "DRAFT"
    | "QUEUED"
    | "RUNNING"
    | "SUCCEEDED"
    | "FAILED"
    | "CANCELLED"
    | "EXPIRED";
  artifacts: Array<
    PdfOutput | { id: string; kind: string; originalName: string }
  >;
};

export type RecoverableJob = Omit<PdfJobResult, "artifacts"> & {
  operation: string;
  options: unknown;
  artifacts: Array<{
    id: string;
    kind: string;
    mimeType: string;
    originalName: string;
  }>;
};

export type ProcessingState = {
  status: PdfJobResult["status"] | "IDLE";
  progress: number;
  outputs: PdfOutput[];
};

export type StructuralPdfOperation =
  | "MERGE"
  | "SPLIT"
  | "ROTATE"
  | "DELETE_PAGES"
  | "EXTRACT_PAGES"
  | "CROP"
  | "PDF_TO_JPG"
  | "ORGANIZE";

export const WORKSPACE_COPY: Record<
  StructuralPdfOperation,
  {
    eyebrow: string;
    title: string;
    emptyTitle: string;
    emptyDescription: string;
    finishLabel: string;
  }
> = {
  MERGE: {
    eyebrow: "Juntar PDF",
    title: "Combine documentos na ordem certa",
    emptyTitle: "Adicione os PDFs que serão unidos",
    emptyDescription:
      "As páginas aparecerão juntas para você conferir e ordenar.",
    finishLabel: "Juntar PDFs",
  },
  SPLIT: {
    eyebrow: "Dividir PDF",
    title: "Separe cada página em um novo PDF",
    emptyTitle: "Adicione o PDF que será dividido",
    emptyDescription:
      "Organize ou exclua páginas antes de gerar os arquivos individuais.",
    finishLabel: "Dividir PDF",
  },
  ROTATE: {
    eyebrow: "Girar PDF",
    title: "Corrija a orientação das páginas",
    emptyTitle: "Adicione o PDF que será girado",
    emptyDescription: "Selecione uma ou várias páginas e ajuste a orientação.",
    finishLabel: "Salvar PDF girado",
  },
  DELETE_PAGES: {
    eyebrow: "Excluir páginas",
    title: "Remova páginas antes de salvar",
    emptyTitle: "Adicione o PDF que será ajustado",
    emptyDescription:
      "Selecione as páginas desnecessárias e use o botão Excluir.",
    finishLabel: "Salvar sem as páginas",
  },
  EXTRACT_PAGES: {
    eyebrow: "Extrair páginas",
    title: "Monte um PDF apenas com as páginas necessárias",
    emptyTitle: "Adicione o PDF de origem",
    emptyDescription:
      "Exclua o que não será extraído e organize as páginas restantes.",
    finishLabel: "Extrair páginas",
  },
  CROP: {
    eyebrow: "Recortar PDF",
    title: "Ajuste a área visível das páginas",
    emptyTitle: "Adicione o PDF que será recortado",
    emptyDescription:
      "Selecione páginas, ajuste as margens e confira a área preservada.",
    finishLabel: "Salvar PDF recortado",
  },
  PDF_TO_JPG: {
    eyebrow: "PDF para JPG",
    title: "Transforme páginas em imagens JPG",
    emptyTitle: "Adicione o PDF que será convertido",
    emptyDescription:
      "Organize ou exclua páginas antes de gerar as imagens individuais.",
    finishLabel: "Converter para JPG",
  },
  ORGANIZE: {
    eyebrow: "Organizar PDF",
    title: "Organizar páginas",
    emptyTitle: "Adicione o primeiro PDF",
    emptyDescription:
      "Mova páginas ou inverta a ordem de todas de uma vez. Confira a prévia antes de finalizar.",
    finishLabel: "Finalizar PDF",
  },
};

export function readApiError(value: unknown, fallback: string) {
  const body = value as ApiError | null;
  return body?.error?.message ?? fallback;
}

export function triggerDownload(url: string) {
  const link = document.createElement("a");
  link.href = url;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function createOrganizerJob(operation: StructuralPdfOperation, signal?: AbortSignal) {
  const response = await fetch("/api/pdf/jobs", {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation }),
  });
  const body = (await response.json()) as { job: { id: string } } | ApiError;

  if (!response.ok || !("job" in body)) {
    throw new PdfWorkspaceError(readApiError(body, "Não foi possível iniciar o trabalho."));
  }

  return body.job.id;
}

export async function discardEmptyDraft(jobId: string) {
  try {
    await fetch(`/api/pdf/jobs/${jobId}`, { method: "DELETE" });
  } catch {
    // The draft expires by itself in 30 minutes.
  }
}

export function uploadPdf(
  jobId: string,
  file: File,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
  knownArtifactIds?: ReadonlySet<string>,
) {
  return retryTransientUpload(
    () => uploadPdfOnce(jobId, file, onProgress, signal),
    signal,
    {
      reconcile: storedUploadReconciler(
        { file, jobId, knownArtifactIds },
        signal,
        (artifactId) => artifactId,
      ),
    },
  );
}

function uploadPdfOnce(
  jobId: string,
  file: File,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
) {
  return new Promise<string>((resolve, reject) => {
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
      let body: { artifactId?: unknown; error?: { message?: string } } | null =
        null;
      try {
        body = JSON.parse(request.responseText) as {
          artifactId?: unknown;
          error?: { message?: string };
        };
      } catch {
        body = null;
      }

      if (
        request.status >= 200 &&
        request.status < 300 &&
        typeof body?.artifactId === "string"
      ) {
        resolve(body.artifactId);
        return;
      }

      reject(
        markTransientUpload(
          new PdfWorkspaceError(
            readApiError(body, uploadFallbackMessage(request.status)),
          ),
          request.status,
          Boolean(body?.error?.message),
        ),
      );
    });

    request.addEventListener("error", () => {
      reject(
        markTransientUpload(
          new PdfWorkspaceError("A conexão foi interrompida durante o envio."),
          0,
          false,
        ),
      );
    });

    bindPdfUploadAbort(request, signal, reject);
    request.send(file);
  });
}

export function nextRotation(rotation: PageRotation): PageRotation {
  return ((rotation + 90) % 360) as PageRotation;
}

type SortablePageProps = {
  page: WorkspacePage;
  document: PDFDocumentProxy | undefined;
  index: number;
  pageCount: number;
  selected: boolean;
  menuOpen: boolean;
  locked: boolean;
  onSelect: (event: MouseEvent, id: string) => void;
  onMenu: (id: string | null) => void;
  onMove: (id: string, position: number) => void;
  onRotate: (id: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
};

export function SortablePage({
  page,
  document,
  index,
  pageCount,
  selected,
  menuOpen,
  locked,
  onSelect,
  onMenu,
  onMove,
  onRotate,
  onDuplicate,
  onDelete,
}: SortablePageProps) {
  const actionsButton = useRef<HTMLButtonElement>(null);
  const positionInput = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const positionId = useId();
  const [choosingPosition, setChoosingPosition] = useState(false);
  useEffect(() => {
    if (choosingPosition && menuOpen && !locked) positionInput.current?.focus();
  }, [choosingPosition, menuOpen, locked]);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: page.id, disabled: locked });

  return (
    <article
      ref={setNodeRef}
      className="pdf-page-card"
      data-selected={selected}
      data-dragging={isDragging}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
    >
      <div className="pdf-page-card__toolbar">
        <button
          type="button"
          className="pdf-page-card__drag"
          title="Arrastar página"
          aria-label={`Mover página ${index + 1}`}
          disabled={locked}
          {...attributes}
          {...listeners}
        >
          <GripVertical className="size-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="pdf-page-card__menu-button"
          ref={actionsButton}
          title="Ações da página"
          aria-label={`Ações da página ${index + 1}`}
          aria-expanded={menuOpen}
          aria-controls={menuOpen && !locked ? menuId : undefined}
          disabled={locked}
          onClick={(event) => {
            event.stopPropagation();
            setChoosingPosition(false);
            onMenu(menuOpen ? null : page.id);
          }}
        >
          <MoreVertical className="size-4" aria-hidden="true" />
        </button>
      </div>

      <button
        type="button"
        className="pdf-page-card__select"
        aria-label={`Selecionar página ${index + 1}: ${page.fileName}`}
        aria-description={`Página original ${page.sourcePage}`}
        aria-pressed={selected}
        disabled={locked}
        onClick={(event) => onSelect(event, page.id)}
      >
        <span className="pdf-page-card__check" aria-hidden="true">
          {selected ? <Check className="size-4" /> : null}
        </span>
      </button>
      <PdfPageThumbnail
        document={document}
        pageNumber={page.sourcePage}
        rotation={page.rotation}
        cropMargins={page.cropMargins}
      />

      <footer className="pdf-page-card__footer">
        <strong>Página {index + 1}</strong>
        {page.sourcePage !== index + 1 ? <small>Original: {page.sourcePage}</small> : null}
        <span title={page.fileName}>{page.fileName}</span>
        {page.rotation ? <small>{page.rotation}°</small> : null}
      </footer>

      {menuOpen && !locked ? (
        <div
          id={menuId}
          className="pdf-page-menu"
        >
          {choosingPosition ? (
            <form className="grid gap-1 p-1 text-sm" onSubmit={(event) => {
              event.preventDefault();
              const position = positionInput.current?.valueAsNumber;
              if (position === undefined) return;
              onMove(page.id, position);
              onMenu(null);
              requestAnimationFrame(() => actionsButton.current?.focus());
            }}>
              <label htmlFor={positionId}>Posição (1 a {pageCount})</label>
              <input id={positionId} ref={positionInput} type="number" inputMode="numeric" min={1} max={pageCount} step={1} defaultValue={index + 1} required className="min-h-11 w-full rounded border app-border app-bg-card px-2" />
              <button type="submit" className="min-h-11">Mover</button>
              <button type="button" className="min-h-11" onClick={() => { onMenu(null); actionsButton.current?.focus(); }}>Cancelar</button>
            </form>
          ) : <>
          {pageCount > 1 && <button type="button" className="min-h-11" onClick={() => setChoosingPosition(true)}>Mover para posição</button>}
          <button type="button" onClick={() => onRotate(page.id)}>
            <RotateCw className="size-4" aria-hidden="true" />
            Girar
          </button>
          <button type="button" onClick={() => onDuplicate(page.id)}>
            <Copy className="size-4" aria-hidden="true" />
            Duplicar
          </button>
          <button
            type="button"
            className="pdf-page-menu__danger"
            onClick={() => onDelete(page.id)}
          >
            <Trash2 className="size-4" aria-hidden="true" />
            Excluir
          </button>
          </>}
        </div>
      ) : null}
    </article>
  );
}
