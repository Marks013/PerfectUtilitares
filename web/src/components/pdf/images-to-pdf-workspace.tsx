"use client";

import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  rectSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowLeft,
  Check,
  Download,
  GripVertical,
  ImagePlus,
  Loader2,
  Upload,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { type FileRejection, useDropzone } from "react-dropzone";
import { useForm, useWatch } from "react-hook-form";
import { JPG_TO_PDF_PRINT_DPI, type JpgToPdfImageMode } from "@/lib/pdf/constants";
import { PdfWorkspaceResetBoundary } from "./pdf-workspace-reset-boundary";
import { PdfWorkspaceError, pollPdfJob } from "./pdf-job-polling";
import { discardPdfDraft, uploadPdfInput } from "./pdf-upload-abort";
import {
  getImageBatchCapacityError,
  MAX_JPG_TO_PDF_IMAGES,
} from "./images-to-pdf-workspace-model";
import type { PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { triggerDownload } from "../download-blob";
import { readApiError } from "./pdf-client";
import { usePdfRun } from "./use-pdf-run";

type ImageItem = {
  id: string;
  file: File;
  url: string;
};

type ImagesForm = {
  items: ImageItem[];
  pageSize: "A4" | "IMAGE";
  imageMode: JpgToPdfImageMode;
  margin: number;
};

const emptyForm: ImagesForm = { items: [], pageSize: "A4", imageMode: "PRESERVE", margin: 24 };

type ApiError = { error?: { message?: string } };
type JobOutput = { id: string; kind: "OUTPUT"; originalName: string };
type JobResponse = {
  errorMessage: string | null;
  progress: number;
  status: string;
  artifacts: Array<JobOutput | { id: string; kind: string }>;
};

function SortableImage({
  item,
  index,
  locked,
  onRemove,
}: {
  item: ImageItem;
  index: number;
  locked: boolean;
  onRemove: (id: string) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: item.id, disabled: locked });

  return (
    <article
      ref={setNodeRef}
      className="pdf-image-card"
      data-dragging={isDragging}
      style={{ transform: CSS.Transform.toString(transform), transition }}
    >
      <div className="pdf-image-card__toolbar">
        <button
          type="button"
          disabled={locked}
          title="Mover imagem"
          {...attributes}
          {...listeners}
        >
          <GripVertical className="size-4" aria-hidden="true" />
        </button>
        <span>Página {index + 1}</span>
        <button
          type="button"
          disabled={locked}
          title={`Remover ${item.file.name}`}
          onClick={() => onRemove(item.id)}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      {/* biome-ignore lint/performance/noImgElement: preview local criado com URL.createObjectURL */}
      <img src={item.url} alt="" />
      <footer title={item.file.name}>{item.file.name}</footer>
    </article>
  );
}

function ImagesToPdfWorkspaceSession({
  reportActivity,
}: {
  reportActivity: PdfWorkspaceActivityReporter;
}) {
  const run = usePdfRun();
  const form = useForm<ImagesForm>({ defaultValues: emptyForm });
  const { items, pageSize, imageMode, margin } = useWatch({ control: form.control }) as ImagesForm;
  const [jobId, setJobId] = useState<string | null>(null);
  const [output, setOutput] = useState<JobOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<
    "IDLE" | "UPLOADING" | "QUEUED" | "RUNNING" | "SUCCEEDED"
  >("IDLE");
  const [progress, setProgress] = useState(0);
  const [detail, setDetail] = useState("");
  const busy =
    phase === "UPLOADING" || phase === "QUEUED" || phase === "RUNNING";
  const locked = busy || phase === "SUCCEEDED";
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 180, tolerance: 8 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  useEffect(() => {
    reportActivity({
      hasWork: Boolean(items.length || jobId || output),
      processing: busy,
    });
  }, [busy, items.length, jobId, output, reportActivity]);

  useEffect(
    () => () => {
      form.getValues("items").forEach((item) => {
        URL.revokeObjectURL(item.url);
      });
    },
    [form],
  );

  function onDrop(files: File[], rejections: FileRejection[]) {
    const current = form.getValues("items");
    const capacityError = getImageBatchCapacityError(current.length, files.length);
    if (!capacityError) {
      setOutput(null);
      setJobId(null);
      setPhase("IDLE");
      form.setValue("items", [
        ...current,
        ...files.map((file) => ({
          file,
          id: crypto.randomUUID(),
          url: URL.createObjectURL(file),
        })),
      ]);
    }
    const rejection = rejections[0]?.errors[0]?.code;
    if (!rejection) setError(capacityError);
    else {
      setError(
        rejection === "file-too-large"
          ? "Cada imagem pode ter no máximo 25 MB."
          : "Selecione imagens JPG, PNG ou WEBP válidas.",
      );
    }
  }

  const { getInputProps, getRootProps, isDragActive } =
    useDropzone({
      accept: {
        "image/jpeg": [".jpg", ".jpeg"],
        "image/png": [".png"],
        "image/webp": [".webp"],
      },
      disabled: locked,
      maxSize: 25 * 1024 * 1024,
      onDrop,
    });

  function removeItem(id: string) {
    const current = form.getValues("items");
    const removed = current.find((item) => item.id === id);
    if (removed) URL.revokeObjectURL(removed.url);
    form.setValue("items", current.filter((item) => item.id !== id));
  }

  function handleDragEnd(event: DragEndEvent) {
    const overId = event.over?.id;
    if (overId === undefined || event.active.id === overId) return;

    const current = form.getValues("items");
    const from = current.findIndex((item) => item.id === event.active.id);
    const to = current.findIndex((item) => item.id === overId);
    if (from >= 0 && to >= 0) form.setValue("items", arrayMove(current, from, to));
  }

  async function sendImages({ items, pageSize, imageMode, margin }: ImagesForm, signal: AbortSignal) {
    let unusedDraft: string | null = null;

    try {
      const createResponse = await fetch("/api/pdf/jobs", {
        signal,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "JPG_TO_PDF",
          options: { imageMode, margin, pageSize },
        }),
      });
      const createBody = (await createResponse.json()) as
        | { job: { id: string } }
        | ApiError;
      if (!createResponse.ok || !("job" in createBody)) {
        throw new PdfWorkspaceError(
          readApiError(createBody, "Não foi possível iniciar o trabalho."),
        );
      }
      const currentJobId = createBody.job.id;
      unusedDraft = currentJobId;
      signal.throwIfAborted();
      setJobId(currentJobId);

      const claimedArtifactIds = new Set<string>();
      for (const [index, item] of items.entries()) {
        setDetail(`Enviando ${item.file.name}`);
        await uploadPdfInput({
          claimedArtifactIds,
          contentType: item.file.type,
          file: item.file,
          jobId: currentJobId,
          onProgress: (fileProgress) =>
            setProgress(
              Math.round(((index + fileProgress / 100) / items.length) * 100),
            ),
          route: "images",
          signal,
        });
      }

      const queueResponse = await fetch(
        `/api/pdf/jobs/${currentJobId}/queue`,
        { method: "POST", signal },
      );
      const queueBody = (await queueResponse.json()) as
        | { job: JobResponse }
        | ApiError;
      if (!queueResponse.ok || !("job" in queueBody)) {
        throw new PdfWorkspaceError(
          readApiError(queueBody, "Não foi possível criar o PDF."),
        );
      }
      unusedDraft = null;
      setPhase("QUEUED");
      setDetail("Aguardando processamento");
      setProgress(0);

      const artifacts = await pollPdfJob<JobOutput | { id: string; kind: string }, JobOutput>({
        jobId: currentJobId,
        signal,
        isOutput: (artifact): artifact is JobOutput => artifact.kind === "OUTPUT",
        onConnectionIssue: (message) => {
          if (message) setDetail(message);
        },
        onUpdate: (job, outputs) => {
          setPhase(job.status === "RUNNING" ? "RUNNING" : "QUEUED");
          setProgress(job.progress);
          setDetail(
            job.status === "RUNNING"
              ? "Montando páginas"
              : "Aguardando para criar o PDF",
          );
          if (job.status === "SUCCEEDED") {
            const result = outputs[0];
            if (result) {
              setOutput(result);
              setPhase("SUCCEEDED");
              setProgress(100);
              setDetail("PDF concluído");
            }
          }
        },
      });
      const result = artifacts[0];
      if (!result) throw new PdfWorkspaceError("A criação terminou sem gerar um PDF.");
      signal.throwIfAborted();
      triggerDownload(`/api/pdf/jobs/${currentJobId}/outputs/${result.id}`);
      return;
    } catch (caught) {
      if (unusedDraft) void discardPdfDraft(unusedDraft);
      if (signal.aborted) return;
      if (unusedDraft) setJobId(null);
      setPhase("IDLE");
      setProgress(0);
      setError(
        caught instanceof PdfWorkspaceError
          ? caught.message
          : "Não foi possível criar o PDF.",
      );
    }
  }

  function createPdf() {
    const values = form.getValues();
    // React state alone cannot stop two clicks before the next render.
    if (!values.items.length || run.isRunning()) return;
    // Locked from the click: a later change would not reach the job being created.
    setError(null);
    setPhase("UPLOADING");
    setProgress(0);
    setDetail("Preparando o envio das imagens");
    run.start(({ signal }) => sendImages(values, signal));
  }

  return (
    <div className="pdf-workspace">
      <header className="pdf-workspace__header">
        <div className="pdf-workspace__title">
          <Link href="/pdf" className="pdf-icon-button" title="Voltar">
            <ArrowLeft className="size-5" aria-hidden="true" />
            <span className="sr-only">Voltar às ferramentas</span>
          </Link>
          <div>
            <p className="pdf-eyebrow">JPG para PDF</p>
            <h1>Monte um documento com suas imagens</h1>
          </div>
        </div>
      </header>

      <section className="pdf-image-settings">
        <div className="pdf-image-settings__group">
          <strong>Tamanho da página</strong>
          <div className="pdf-segmented-control">
            <button
              type="button"
              data-active={pageSize === "A4"}
              aria-pressed={pageSize === "A4"}
              disabled={locked}
              onClick={() => form.setValue("pageSize", "A4")}
            >
              A4
            </button>
            <button
              type="button"
              data-active={pageSize === "IMAGE"}
              aria-pressed={pageSize === "IMAGE"}
              disabled={locked}
              onClick={() => form.setValue("pageSize", "IMAGE")}
            >
              Ajustar à imagem
            </button>
          </div>
        </div>
        <div className="pdf-image-settings__group">
          <strong>Resolução das imagens</strong>
          <div className="pdf-segmented-control">
            <button type="button" data-active={imageMode === "PRESERVE"}
              aria-pressed={imageMode === "PRESERVE"} disabled={locked}
              onClick={() => form.setValue("imageMode", "PRESERVE")}>
              Original
            </button>
            <button type="button" data-active={imageMode === "PRINT"}
              aria-pressed={imageMode === "PRINT"} disabled={locked}
              onClick={() => form.setValue("imageMode", "PRINT")}>
              Otimizar para impressão
            </button>
          </div>
          {imageMode === "PRINT" && pageSize === "A4" ? <small>Até {JPG_TO_PDF_PRINT_DPI} DPI em A4</small> : null}
        </div>
        <label>
          <span>
            Margem <b>{margin} pt</b>
          </span>
          <input
            type="range"
            min={0}
            max={72}
            step={4}
            defaultValue={emptyForm.margin}
            disabled={locked}
            {...form.register("margin", { valueAsNumber: true })}
          />
        </label>
      </section>

      <div
        {...getRootProps({
          className: "pdf-dropzone pdf-dropzone--large",
          "data-active": isDragActive,
        })}
      >
        <input {...getInputProps({ "aria-label": "Selecionar imagens para o PDF" })} />
        <Upload className="size-6" aria-hidden="true" />
        <span>
          Arraste imagens ou <strong>selecione arquivos</strong>
        </span>
        <small>JPG, PNG ou WEBP · até {MAX_JPG_TO_PDF_IMAGES} imagens no total</small>
      </div>

      {error ? (
        <div className="pdf-alert pdf-alert--danger" role="alert">
          {error}
          <button type="button" onClick={() => setError(null)} title="Fechar">
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {items.length ? (
        <>
          <div className="pdf-image-actions">
            <span>
              {items.length} página{items.length === 1 ? "" : "s"}
            </span>
            <button
              type="button"
              className="pdf-primary-button"
              disabled={locked}
              onClick={createPdf}
            >
              {busy ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <ImagePlus className="size-4" aria-hidden="true" />
              )}
              {busy ? "Criando PDF" : "Criar PDF"}
            </button>
          </div>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={items.map((item) => item.id)}
              strategy={rectSortingStrategy}
            >
              <section className="pdf-image-grid">
                {items.map((item, index) => (
                  <SortableImage
                    key={item.id}
                    item={item}
                    index={index}
                    locked={locked}
                    onRemove={removeItem}
                  />
                ))}
              </section>
            </SortableContext>
          </DndContext>
        </>
      ) : null}

      {busy ? (
        <section className="pdf-processing-panel" aria-live="polite">
          <div>
            <Loader2 className="size-5 animate-spin" aria-hidden="true" />
            <span>
              <strong>{detail}</strong>
              <small>Mantenha esta página aberta até concluir.</small>
            </span>
          </div>
          <div className="pdf-progress-track">
            <span style={{ width: `${progress}%` }} />
          </div>
          <b>{progress}%</b>
        </section>
      ) : null}

      {output && jobId ? (
        <section className="pdf-output-panel">
          <div className="pdf-output-panel__heading">
            <span>
              <Check className="size-5" aria-hidden="true" />
            </span>
            <div>
              <strong>PDF pronto</strong>
              <small>{output.originalName}</small>
            </div>
          </div>
          <a
            href={`/api/pdf/jobs/${jobId}/outputs/${output.id}`}
            className="pdf-secondary-button"
          >
            <Download className="size-4" aria-hidden="true" />
            Baixar novamente
          </a>
        </section>
      ) : null}
    </div>
  );
}

export function ImagesToPdfWorkspace() {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => (
        <ImagesToPdfWorkspaceSession key={key} reportActivity={reportActivity} />
      )}
    </PdfWorkspaceResetBoundary>
  );
}
