"use client";

import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  rectSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  Archive,
  ArrowLeft,
  Check,
  Copy,
  Crop,
  Download,
  GripVertical,
  Loader2,
  Redo2,
  RotateCw,
  Save,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { useDropzone } from "react-dropzone";
import { MAX_PDF_FILE_BYTES, MAX_PDF_JOB_FILES, MAX_PDF_MANIFEST_PAGES } from "@/lib/pdf/constants";
import { isAbortError, PdfWorkspaceError } from "@/components/pdf/pdf-job-polling";
import { PdfVisualCropEditor } from "@/components/pdf/pdf-visual-crop-editor";
import { cropWorkspacePages } from "./pdf-organizer-crop";
import { finishPdfEditingJob, savePdfEditingDraft } from "./pdf-editing-jobs";
import { createEditorPersistenceQueue } from "./pdf-editor-persistence";
import { PdfWorkspaceResetBoundary, type PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import {
  combinePageRotation,
  sourceMarginsToDisplay,
} from "@/lib/pdf/geometry";
import { disposePdfPreviewDocument, loadPdfPreviewDocument } from "@/lib/pdf/pdfjs-client";
import {
  type WorkspacePage,
  type UploadState,
  type ApiError,
  type PdfOutput,
  type PdfJobResult,
  type RecoverableJob,
  type ProcessingState,
  type StructuralPdfOperation,
  WORKSPACE_COPY,
  readApiError,
  triggerDownload,
  createOrganizerJob,
  rotateWorkspacePage,
  SortablePage
} from "./pdf-organizer-workspace-model";
export * from "./pdf-organizer-workspace-model";
import { PdfOrganizerWorkspaceView } from "./pdf-organizer-workspace-view";
import { discardPdfDraft, uploadPdfInput } from "./pdf-upload-abort";

const pageLimitMessage = `O documento pode ter até ${MAX_PDF_MANIFEST_PAGES.toLocaleString("pt-BR")} páginas. Remova páginas ou divida o PDF antes de continuar.`;

function serializePages(pages: WorkspacePage[], jpg?: { dpi: number; quality: number }) {
  return JSON.stringify({
    jpg,
    manifest: {
      version: 1,
      pages: pages.map(({ id, artifactId, sourcePage, rotation, crop }) => ({
        id, artifactId, sourcePage, rotation, crop,
      })),
    },
  });
}

export function usePdfOrganizerWorkspaceController({
  operation = "ORGANIZE",
}: {
  operation?: StructuralPdfOperation;
}) {
  const copy = WORKSPACE_COPY[operation];
  const documents = useRef(new Map<string, PDFDocumentProxy>());
  const recoveryStarted = useRef(false);
  const processingAbort = useRef<AbortController | null>(null);
  const lifetime = useRef(new AbortController());
  const manifestSave = useRef(createEditorPersistenceQueue());
  const blockedDraft = useRef<string | null>(null);
  const lastManifestAttempt = useRef<{ jobId: string; body: string } | null>(null);
  const saveVersion = useRef(0);
  const lastSelectedId = useRef<string | null>(null);
  const [{ pages, past, future }, setHistory] = useState<{
    pages: WorkspacePage[];
    past: WorkspacePage[][];
    future: WorkspacePage[][];
  }>({ pages: [], past: [], future: [] });
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [menuPageId, setMenuPageId] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [upload, setUpload] = useState<UploadState>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastSave, setLastSave] = useState<{
    jobId: string;
    body: string;
    status: "saving" | "saved" | "error";
  } | null>(null);
  const [processing, setProcessing] = useState<ProcessingState>({
    status: "IDLE",
    progress: 0,
    outputs: [],
  });
  const [cropMargins, setCropMargins] = useState({
    bottom: 0,
    left: 0,
    right: 0,
    top: 0,
  });
  const [cropPending, setCropPending] = useState(false);
  const [applyingCrop, setApplyingCrop] = useState(false);
  const [jpgOptions, setJpgOptions] = useState({ dpi: 200, quality: 90 });
  const encodeManifest = useCallback((pagesToSave: WorkspacePage[]) =>
    serializePages(pagesToSave, operation === "PDF_TO_JPG" ? jpgOptions : undefined), [operation, jpgOptions]);
  const currentManifest = useMemo(() => encodeManifest(pages), [encodeManifest, pages]);
  const saveState = lastSave?.jobId === jobId && lastSave.body === currentManifest
    ? lastSave.status : jobId && pages.length ? "pending" : "idle";
  const processingLocked =
    Boolean(upload) ||
    applyingCrop ||
    processing.status === "QUEUED" ||
    processing.status === "RUNNING" ||
    processing.status === "SUCCEEDED";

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
    if (lifetime.current.signal.aborted) lifetime.current = new AbortController();
    return () => {
      lifetime.current.abort();
      processingAbort.current?.abort();
      for (const document of documents.current.values()) disposePdfPreviewDocument(document);
      documents.current.clear();
    };
  }, []);

  const commitPages = useCallback(
    (update: (current: WorkspacePage[]) => WorkspacePage[]) => {
      setHistory((current) => {
        const next = update(current.pages);
        if (next === current.pages) return current;
        return { pages: next, past: [...current.past.slice(-39), current.pages], future: [] };
      });
    },
    [],
  );

  useEffect(() => {
    if (recoveryStarted.current) return;
    recoveryStarted.current = true;
    const recoveredJobId = new URLSearchParams(window.location.search).get(
      "job",
    );
    if (!recoveredJobId) return;
    const signal = lifetime.current.signal;

    async function recoverDraft() {
      setUpload({ fileName: "Reabrindo organização", progress: 0 });
      setError(null);
      try {
        const response = await fetch(`/api/pdf/jobs/${recoveredJobId}`, {
          cache: "no-store",
          signal,
        });
        const body = (await response.json()) as
          { job: RecoverableJob } | ApiError;
        if (!response.ok || !("job" in body)) {
          throw new PdfWorkspaceError(
            readApiError(body, "Não foi possível reabrir esta organização."),
          );
        }
        if (body.job.status !== "DRAFT" || body.job.operation !== operation) {
          throw new PdfWorkspaceError(
            "Esta organização expirou. Adicione os PDFs novamente para continuar.",
          );
        }

        const options =
          body.job.options && typeof body.job.options === "object"
            ? (body.job.options as {
                jpg?: { dpi: number; quality: number };
                manifest?: {
                  version: 1;
                  pages: Array<Omit<WorkspacePage, "cropMargins" | "fileName">>;
                };
              })
            : {};
        const savedPages = options.manifest?.pages ?? [];
        const artifactIds = new Set(savedPages.map((page) => page.artifactId));
        const inputs = body.job.artifacts.filter(
          (artifact) => artifact.kind === "INPUT" && artifactIds.has(artifact.id),
        );
        if (!savedPages.length) {
          throw new PdfWorkspaceError("Rascunho não possui páginas salvas.");
        }
        if (inputs.length !== artifactIds.size) {
          throw new PdfWorkspaceError("Falta um arquivo deste rascunho. Adicione novamente os PDFs originais.");
        }
        if (savedPages.length > MAX_PDF_MANIFEST_PAGES || new Set(savedPages.map(p => p.id)).size !== savedPages.length) {
          throw new PdfWorkspaceError("A lista de páginas está inconsistente. Adicione novamente os PDFs originais.");
        }

        const inputNames = new Map(
          inputs.map((artifact) => [artifact.id, artifact.originalName]),
        );
        for (const [index, input] of inputs.entries()) {
          setUpload({
            fileName: input.originalName,
            progress: Math.round((index / inputs.length) * 100),
          });
          const document = await loadPdfPreviewDocument(
            `/api/pdf/jobs/${body.job.id}/inputs/${input.id}`,
            signal,
          );
          if (signal.aborted) {
            disposePdfPreviewDocument(document);
            return;
          }
          documents.current.set(input.id, document);
        }

        const recoveredPages = await Promise.all(
          savedPages.map(async (page) => {
            const document = documents.current.get(page.artifactId);
            if (!document || !Number.isInteger(page.sourcePage) || page.sourcePage < 1 || page.sourcePage > document.numPages) {
              throw new PdfWorkspaceError("Uma página não existe no arquivo de origem. Adicione novamente os PDFs originais.");
            }
            const sourcePage = page.crop
              ? await document.getPage(page.sourcePage)
              : null;
            let cropMargins: WorkspacePage["cropMargins"];
            if (page.crop && sourcePage) {
              const sourceWidth = sourcePage.view[2] - sourcePage.view[0];
              const sourceHeight = sourcePage.view[3] - sourcePage.view[1];
              cropMargins = sourceMarginsToDisplay(
                combinePageRotation(sourcePage.rotate, page.rotation),
                {
                  left: (page.crop.x / sourceWidth) * 100,
                  right:
                    ((sourceWidth - page.crop.x - page.crop.width) /
                      sourceWidth) *
                    100,
                  bottom: (page.crop.y / sourceHeight) * 100,
                  top:
                    ((sourceHeight - page.crop.y - page.crop.height) /
                      sourceHeight) *
                    100,
                },
              );
            }
            return {
              ...page,
              cropMargins,
              fileName: inputNames.get(page.artifactId) ?? "documento.pdf",
            };
          }),
        );
        if (signal.aborted) return;
        if (options.jpg && Number.isInteger(options.jpg.dpi) && options.jpg.dpi >= 96 && options.jpg.dpi <= 300
          && Number.isInteger(options.jpg.quality) && options.jpg.quality >= 40 && options.jpg.quality <= 100) {
          setJpgOptions(options.jpg);
        }
        const snapshot = { jobId: body.job.id, body: serializePages(recoveredPages, operation === "PDF_TO_JPG" ? options.jpg : undefined) };
        lastManifestAttempt.current = snapshot;
        setLastSave({ ...snapshot, status: "saved" });
        setJobId(body.job.id);
        setHistory({ pages: recoveredPages, past: [], future: [] });
        setSelectedIds(new Set());
        setProcessing({ outputs: [], progress: 0, status: "IDLE" });
      } catch (caught) {
        if (signal.aborted) return;
        for (const document of documents.current.values()) disposePdfPreviewDocument(document);
        documents.current.clear();
        setError(
          caught instanceof PdfWorkspaceError
            ? caught.message
            : "Não foi possível reabrir esta organização.",
        );
      } finally {
        if (!signal.aborted) setUpload(null);
      }
    }

    void recoverDraft();
    return () => { recoveryStarted.current = false; };
  }, [operation]);

  const onDrop = useCallback(
    async (acceptedFiles: File[]) => {
      if (!acceptedFiles.length) return;
      const signal = lifetime.current.signal;
      setError(null);
      setUpload({ fileName: acceptedFiles[0].name, progress: 0 });

      let createdJobId: string | null = null;
      try {
        let currentJobId = jobId;
        let count = pages.length;
        for (const file of acceptedFiles) {
          setUpload({ fileName: file.name, progress: 0 });
          const document = await loadPdfPreviewDocument(file, signal);
          let artifactId: string;
          try {
            signal.throwIfAborted();
            count += document.numPages;
            if (count > MAX_PDF_MANIFEST_PAGES) throw new PdfWorkspaceError(pageLimitMessage);
            if (!currentJobId) {
              currentJobId = await createOrganizerJob(operation, signal);
              createdJobId = currentJobId;
              signal.throwIfAborted();
              setJobId(currentJobId);
            }
            artifactId = await uploadPdfInput({
              claimedArtifactIds: new Set(documents.current.keys()),
              contentType: "application/pdf",
              file,
              jobId: currentJobId,
              onProgress: (progress) => setUpload({ fileName: file.name, progress }),
              signal,
            });
            signal.throwIfAborted();
          } catch (cause) {
            disposePdfPreviewDocument(document);
            throw cause;
          }
          documents.current.set(artifactId, document);

          const importedPages = Array.from(
            { length: document.numPages },
            (_, index): WorkspacePage => ({
              id: crypto.randomUUID(),
              artifactId,
              fileName: file.name,
              sourcePage: index + 1,
              rotation: 0,
            }),
          );

          commitPages((current) => [...current, ...importedPages]);
        }
      } catch (caught) {
        const unusedDraft = documents.current.size === 0 ? createdJobId : null;
        if (unusedDraft) void discardPdfDraft(unusedDraft);
        if (signal.aborted) return;
        if (unusedDraft) setJobId(null);
        if (caught instanceof PdfWorkspaceError) setError(caught.message);
        else if (caught instanceof Error && caught.name === "PasswordException") {
          setError("Este PDF exige senha. Adicione uma cópia sem proteção para editar as páginas.");
        } else {
          setError("Não foi possível abrir o PDF. Confira se o arquivo abre normalmente e tente de novo.");
        }
      } finally {
        if (!signal.aborted) setUpload(null);
      }
    },
    [commitPages, jobId, operation, pages.length],
  );

  const { getInputProps, getRootProps, isDragActive, fileRejections, open } =
    useDropzone({
      onDrop,
      accept: { "application/pdf": [".pdf"] },
      maxFiles: MAX_PDF_JOB_FILES,
      maxSize: MAX_PDF_FILE_BYTES,
      disabled: Boolean(upload) || processingLocked,
      noClick: true,
      noKeyboard: true,
    });

  useEffect(() => {
    if (!fileRejections.length) return;
    const firstError = fileRejections[0]?.errors[0];
    setError(
      firstError?.code === "file-too-large"
        ? "Cada PDF pode ter no máximo 100 MB."
        : "Selecione arquivos PDF válidos.",
    );
  }, [fileRejections]);

  const persistManifest = useCallback(async (pagesToSave = pages) => {
    if (!jobId || !pagesToSave.length) {
      throw new PdfWorkspaceError("Adicione ao menos uma página ao documento.");
    }
    const body = encodeManifest(pagesToSave);
    const snapshot = { body, jobId };
    lastManifestAttempt.current = snapshot;
    const version = ++saveVersion.current;
    const signal = lifetime.current.signal;
    setLastSave({ ...snapshot, status: "saving" });
    try {
      await manifestSave.current(() => savePdfEditingDraft(jobId, body, signal));
      if (!signal.aborted && version === saveVersion.current) {
        setLastSave({ ...snapshot, status: "saved" });
      }
    } catch (caught) {
      if (!signal.aborted && version === saveVersion.current) {
        setLastSave({ ...snapshot, status: "error" });
      }
      throw caught;
    }
  }, [encodeManifest, jobId, pages]);

  useEffect(() => {
    if (!jobId || !pages.length || processingLocked) return;

    const timer = window.setTimeout(() => {
      if (processingAbort.current || lifetime.current.signal.aborted || blockedDraft.current === jobId) return;
      if (lastManifestAttempt.current?.jobId === jobId && lastManifestAttempt.current.body === currentManifest) return;
      void persistManifest().catch(() => undefined);
    }, 700);

    return () => window.clearTimeout(timer);
  }, [currentManifest, jobId, pages, persistManifest, processingLocked]);

  function retrySave() {
    if (!jobId || upload || processingAbort.current || processingLocked || blockedDraft.current === jobId) return;
    void persistManifest().catch(() => undefined);
  }

  function clearSelection() {
    lastSelectedId.current = null;
    setSelectedIds(new Set());
    setMenuPageId(null);
  }

  function handleSelect(event: MouseEvent, id: string) {
    const index = pages.findIndex((page) => page.id === id);
    if (index < 0) return;
    const additive = event.ctrlKey || event.metaKey;
    const previousIndex = event.shiftKey ? pages.findIndex(page => page.id === lastSelectedId.current) : -1;

    setSelectedIds((current) => {
      if (previousIndex >= 0) {
        const start = Math.min(previousIndex, index);
        const end = Math.max(previousIndex, index);
        return new Set(pages.slice(start, end + 1).map((page) => page.id));
      }

      if (additive) {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }

      return new Set([id]);
    });

    lastSelectedId.current = additive && selectedIds.has(id) ? null : id;
    setMenuPageId(null);
    if (operation === "CROP") {
      setCropPending(false);
      setCropMargins(
        pages[index]?.cropMargins ?? { bottom: 0, left: 0, right: 0, top: 0 },
      );
    }
  }

  function rotate(ids: Set<string>) {
    if (!ids.size) return;
    commitPages((current) =>
      current.map((page) => (ids.has(page.id) ? rotateWorkspacePage(page) : page)),
    );
    if (cropPreviewPage && ids.has(cropPreviewPage.id)) {
      setCropMargins((current) => sourceMarginsToDisplay(90, current));
    }
    setMenuPageId(null);
  }

  function remove(ids: Set<string>) {
    if (!ids.size) return;
    commitPages((current) => current.filter((page) => !ids.has(page.id)));
    clearSelection();
  }

  function duplicate(ids: Set<string>) {
    if (!ids.size || processingLocked) return;
    if (pages.length + ids.size > MAX_PDF_MANIFEST_PAGES) {
      setMenuPageId(null);
      setError(pageLimitMessage);
      return;
    }
    setError(current => current === pageLimitMessage ? null : current);
    const copies = new Map([...ids].map(id => [id, crypto.randomUUID()]));
    commitPages((current) => {
      const next: WorkspacePage[] = [];
      for (const page of current) {
        next.push(page);
        const copyId = copies.get(page.id);
        if (copyId) next.push({ ...page, id: copyId });
      }
      return next;
    });
    setMenuPageId(null);
  }

  async function applyCrop(ids: Set<string>) {
    setApplyingCrop(true);
    try {
      const cropped = await cropWorkspacePages(pages, ids, cropMargins, documents.current);
      if (lifetime.current.signal.aborted) return;
      commitPages(() => cropped);
      setCropPending(false);
      setError(null);
    } catch (caught) {
      setError(
        caught instanceof PdfWorkspaceError
          ? caught.message
          : "Não foi possível aplicar o recorte. Tente novamente.",
      );
    } finally {
      setApplyingCrop(false);
    }
  }

  const canUndo = past.length > 0 && !processingLocked && !upload;
  const canRedo = future.length > 0 && !processingLocked && !upload;
  function restoreHistory(direction: "undo" | "redo") {
    const back = direction === "undo";
    const next = back ? past.at(-1) : future[0];
    if (!next || !(back ? canUndo : canRedo)) return;
    setCropPending(false);
    setCropMargins(next[0]?.cropMargins ?? { bottom: 0, left: 0, right: 0, top: 0 });
    setHistory({
      pages: next,
      past: back ? past.slice(0, -1) : [...past.slice(-39), pages],
      future: back ? [pages, ...future.slice(0, 39)] : future.slice(1),
    });
    clearSelection();
  }

  const showReverse = operation === "ORGANIZE" || operation === "MERGE";
  const canReverse = showReverse && pages.length > 1 && !processingLocked && !upload && !activeId;
  function reversePages() {
    if (!canReverse) return;
    commitPages(current => [...current].reverse());
    setMenuPageId(null);
  }

  function handleDragStart(event: DragStartEvent) {
    setActiveId(String(event.active.id));
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveId(null);
    if (!event.over || event.active.id === event.over.id) return;

    movePage(String(event.active.id), String(event.over.id));
  }

  function movePage(id: string, destination: string | number) {
    if (processingLocked) return;
    commitPages((current) => {
      const from = current.findIndex((page) => page.id === id);
      const to = typeof destination === "number"
        ? destination - 1
        : current.findIndex((page) => page.id === destination);
      return from < 0 || !Number.isInteger(to) || to < 0 || to >= current.length || from === to
        ? current
        : arrayMove(current, from, to);
    });
  }

  async function finalizePdf() {
    if (!jobId || !pages.length || processingLocked || upload || processingAbort.current) return;

    const controller = new AbortController();
    processingAbort.current = controller;
    setError(null);
    setProcessing({ status: "QUEUED", progress: 0, outputs: [] });

    try {
      const prepareDraft = async () => {
        const finalPages = operation === "CROP" && cropPending
        ? await cropWorkspacePages(pages,
            selectedIds.size ? selectedIds : new Set([pages[0].id]),
            cropMargins, documents.current)
        : pages;
        if (operation === "CROP" && !finalPages.some((page) => page.crop)) {
          throw new PdfWorkspaceError("Ajuste a área de recorte antes de salvar o PDF.");
        }
        controller.signal.throwIfAborted();
        if (finalPages !== pages) {
          commitPages(() => finalPages);
          setCropPending(false);
        }
        await persistManifest(finalPages);
      };
      const outputs = await finishPdfEditingJob<
        PdfJobResult["artifacts"][number],
        PdfOutput
      >({
        jobId,
        signal: controller.signal,
        prepareDraft,
        onCanWriteDraft(canWrite) {
          blockedDraft.current = canWrite ? null : jobId;
        },
        isOutput: (artifact): artifact is PdfOutput =>
          artifact?.kind === "OUTPUT" && typeof artifact.id === "string" && artifact.id.length > 0,
        onConnectionIssue(message) {
          setError(
            (current) =>
              message ??
              (current?.startsWith("Conexão com o servidor interrompida")
                ? null
                : current),
          );
        },
        onUpdate(job, validOutputs) {
          setProcessing({
            status: job.status,
            progress: job.progress,
            outputs: validOutputs,
          });
        },
      });
      const firstOutput = outputs[0];

      if (!firstOutput) {
        throw new PdfWorkspaceError(
          "Não conseguimos gerar o arquivo. Confira se os PDFs abrem normalmente e tente novamente.",
        );
      }

      const downloadUrl =
        outputs.length > 1
          ? `/api/pdf/jobs/${jobId}/outputs/zip`
          : `/api/pdf/jobs/${jobId}/outputs/${firstOutput.id}`;
      controller.signal.throwIfAborted();
      triggerDownload(downloadUrl);
    } catch (caught) {
      if (isAbortError(caught) || controller.signal.aborted) return;
      setProcessing((current) => ({
        ...current,
        status: "FAILED",
      }));
      setError(
        caught instanceof PdfWorkspaceError
          ? caught.message
          : "Não foi possível concluir o PDF.",
      );
    } finally {
      if (processingAbort.current === controller) {
        processingAbort.current = null;
      }
    }
  }

  const selected = useMemo(
    () => pages.filter((page) => selectedIds.has(page.id)),
    [pages, selectedIds],
  );
  const activePage = pages.find((page) => page.id === activeId);
  const cropPreviewPage = selected[0] ?? pages[0];

  function updateCropMargins(margins: typeof cropMargins) {
    setCropMargins(margins);
    setCropPending(true);
  }

  return { canReverse, showReverse, reversePages, canUndo, canRedo, clearSelection,
    undo: () => restoreHistory("undo"), redo: () => restoreHistory("redo"),
    jpgOptions, setJpgOptions, Archive, ArrowLeft, Check, Copy, Crop, DndContext, Download, DragOverlay, GripVertical, Link, Loader2, PdfVisualCropEditor, Redo2, RotateCw, Save, SortableContext, SortablePage, Trash2, Undo2, Upload, X, activePage, applyCrop, closestCenter, copy, cropMargins, cropPending, cropPreviewPage, documents, duplicate, error, finalizePdf, getInputProps, getRootProps, open, handleDragEnd, handleDragStart, handleSelect, isDragActive, jobId, menuPageId, movePage, operation, pages, processing, processingLocked, rectSortingStrategy, remove, retrySave, rotate, saveState, selected, selectedIds, sensors, setActiveId, setCropMargins: updateCropMargins, setError, setMenuPageId, upload };
}

function OrganizerContent({
  reportActivity,
  ...props
}: Parameters<typeof usePdfOrganizerWorkspaceController>[0] & {
  reportActivity: PdfWorkspaceActivityReporter;
}) {
  const model = usePdfOrganizerWorkspaceController(props);
  const hasWork = Boolean(model.jobId || model.upload || model.pages.length);
  const processing = Boolean(model.upload || model.saveState === "saving" ||
    (model.processingLocked && model.processing.status !== "SUCCEEDED"));
  useEffect(() => reportActivity({ hasWork, processing }), [hasWork, processing, reportActivity]);
  return <PdfOrganizerWorkspaceView model={model} />;
}

export function PdfOrganizerWorkspace(props: Parameters<typeof usePdfOrganizerWorkspaceController>[0]) {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => <OrganizerContent key={key} {...props} reportActivity={reportActivity} />}
    </PdfWorkspaceResetBoundary>
  );
}
