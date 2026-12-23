"use client";

import { KeyboardSensor, PointerSensor, TouchSensor, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { arrayMove, sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useQuery } from "@tanstack/react-query";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { type FileRejection, useDropzone } from "react-dropzone";
import { useForm, useWatch } from "react-hook-form";
import { isAbortError, PdfWorkspaceError } from "@/components/pdf/pdf-job-polling";
import { MAX_PDF_FILE_BYTES, MAX_PDF_JOB_FILES, MAX_PDF_MANIFEST_PAGES } from "@/lib/pdf/constants";
import { sourceMarginsToDisplay } from "@/lib/pdf/geometry";
import { disposePdfPreviewDocument, loadPdfPreviewDocument } from "@/lib/pdf/pdfjs-client";
import { triggerDownload } from "../download-blob";
import { finishPdfEditingJob } from "./pdf-editing-jobs";
import { commitHistory, redoHistory, startHistory, undoHistory } from "./pdf-history";
import { cropWorkspacePages } from "./pdf-organizer-crop";
import { recoverOrganizerDraft } from "./pdf-organizer-recovery";
import {
  type WorkspacePage,
  type UploadState,
  type PdfOutput,
  type PdfJobResult,
  type ProcessingState,
  type StructuralPdfOperation,
  type JpgOptions,
  WORKSPACE_COPY,
  createOrganizerJob,
  rotateWorkspacePage,
  serializePages,
} from "./pdf-organizer-workspace-model";
import { PdfOrganizerWorkspaceView } from "./pdf-organizer-workspace-view";
import { discardPdfDraft, uploadPdfInput } from "./pdf-upload-abort";
import { PdfWorkspaceResetBoundary, type PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { usePdfDraftSave } from "./use-pdf-draft-save";
import { usePdfRun } from "./use-pdf-run";

const pageLimitMessage = `O documento pode ter até ${MAX_PDF_MANIFEST_PAGES.toLocaleString("pt-BR")} páginas. Remova páginas ou divida o PDF antes de continuar.`;
const HISTORY_LIMIT = 40;
const NO_CROP = { bottom: 0, left: 0, right: 0, top: 0 };

type OrganizerForm = { jpg: JpgOptions; cropMargins: typeof NO_CROP };

export function usePdfOrganizerWorkspaceController({ operation = "ORGANIZE" }: { operation?: StructuralPdfOperation }) {
  const copy = WORKSPACE_COPY[operation];
  const documents = useRef(new Map<string, PDFDocumentProxy>());
  const importRun = usePdfRun();
  const finishRun = usePdfRun();
  const { save, status: saveStatus, attempt: saveAttempt } = usePdfDraftSave();
  const blockedDraft = useRef<string | null>(null);
  const lastManifestAttempt = useRef<{ jobId: string; body: string } | null>(null);
  const lastSelectedId = useRef<string | null>(null);
  const form = useForm<OrganizerForm>({ defaultValues: { jpg: { dpi: 200, quality: 90 }, cropMargins: NO_CROP } });
  const dpi = useWatch({ control: form.control, name: "jpg.dpi" });
  const quality = useWatch({ control: form.control, name: "jpg.quality" });
  const cropMargins = useWatch({ control: form.control, name: "cropMargins" });
  const [history, setHistory] = useState(() => startHistory<WorkspacePage[]>([]));
  const pages = history.present;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [menuPageId, setMenuPageId] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [upload, setUpload] = useState<UploadState>(null);
  const [error, setError] = useState<string | null>(null);
  const [processing, setProcessing] = useState<ProcessingState>({
    status: "IDLE",
    progress: 0,
    outputs: [],
  });
  const [cropPending, setCropPending] = useState(false);
  const [applyingCrop, setApplyingCrop] = useState(false);
  const [resumeId, setResumeId] = useState<string | null>(null);
  const [restoredSave, setRestoredSave] = useState<{ jobId: string; body: string } | null>(null);
  const encodeManifest = useCallback(
    (pagesToSave: WorkspacePage[]) => serializePages(pagesToSave, operation === "PDF_TO_JPG" ? { dpi, quality } : undefined),
    [operation, dpi, quality],
  );
  const currentManifest = useMemo(() => encodeManifest(pages), [encodeManifest, pages]);
  // The newest write of this screen, or what the reopened draft already had.
  const lastSave = saveAttempt
    ? { ...saveAttempt, status: saveStatus === "success" ? "saved" : saveStatus === "error" ? "error" : "saving" }
    : restoredSave && { ...restoredSave, status: "saved" };
  const saveState = lastSave?.jobId === jobId && lastSave.body === currentManifest ? lastSave.status : jobId && pages.length ? "pending" : "idle";
  const processingLocked =
    Boolean(upload) || applyingCrop || processing.status === "QUEUED" || processing.status === "RUNNING" || processing.status === "SUCCEEDED";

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
    const id = new URLSearchParams(window.location.search).get("job");
    if (id) {
      setResumeId(id);
      setUpload({ fileName: "Reabrindo organização", progress: 0 });
    }
    return () => {
      for (const document of documents.current.values()) disposePdfPreviewDocument(document);
      documents.current.clear();
    };
  }, []);

  // The result holds open documents, so it is never reused from the cache.
  const recovery = useQuery({
    queryKey: ["pdf-organizer-draft", operation, resumeId],
    queryFn: ({ signal }) => recoverOrganizerDraft(resumeId ?? "", operation, signal, setUpload),
    enabled: Boolean(resumeId),
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  useEffect(() => {
    const draft = recovery.data;
    if (!draft) return;
    for (const [id, document] of draft.documents) documents.current.set(id, document);
    if (draft.jpg) form.setValue("jpg", draft.jpg);
    const snapshot = { jobId: draft.jobId, body: draft.savedBody };
    lastManifestAttempt.current = snapshot;
    setRestoredSave(snapshot);
    setJobId(draft.jobId);
    setHistory(startHistory(draft.pages));
    setUpload(null);
  }, [recovery.data, form]);

  useEffect(() => {
    if (!recovery.error) return;
    setError(recovery.error instanceof PdfWorkspaceError ? recovery.error.message : "Não foi possível reabrir esta organização.");
    setUpload(null);
  }, [recovery.error]);

  const commitPages = useCallback((update: (current: WorkspacePage[]) => WorkspacePage[]) => {
    setHistory((current) => commitHistory(current, update(current.present), HISTORY_LIMIT));
  }, []);

  async function addFiles(acceptedFiles: File[], signal: AbortSignal) {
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
  }

  function onDrop(acceptedFiles: File[], rejections: FileRejection[]) {
    const [first] = acceptedFiles;
    if (first && !importRun.isRunning()) {
      setError(null);
      setUpload({ fileName: first.name, progress: 0 });
      importRun.start(({ signal }) => addFiles(acceptedFiles, signal));
    }
    const code = rejections[0]?.errors[0]?.code;
    if (!code) return;
    setError(
      code === "too-many-files"
        ? `Envie até ${MAX_PDF_JOB_FILES} PDFs por vez. Os excedentes não foram adicionados.`
        : code === "file-too-large"
          ? "Cada PDF pode ter no máximo 100 MB."
          : "Selecione arquivos PDF válidos.",
    );
  }

  const { getInputProps, getRootProps, isDragActive, open } = useDropzone({
    onDrop,
    accept: { "application/pdf": [".pdf"] },
    maxFiles: MAX_PDF_JOB_FILES,
    maxSize: MAX_PDF_FILE_BYTES,
    disabled: Boolean(upload) || processingLocked,
    noClick: true,
    noKeyboard: true,
  });

  const persistManifest = useCallback(
    async (pagesToSave = pages) => {
      if (!jobId || !pagesToSave.length) {
        throw new PdfWorkspaceError("Adicione ao menos uma página ao documento.");
      }
      const body = encodeManifest(pagesToSave);
      lastManifestAttempt.current = { body, jobId };
      await save(jobId, body);
    },
    [encodeManifest, jobId, pages, save],
  );

  useEffect(() => {
    if (!jobId || !pages.length || processingLocked) return;

    const timer = window.setTimeout(() => {
      if (finishRun.isRunning() || blockedDraft.current === jobId) return;
      if (lastManifestAttempt.current?.jobId === jobId && lastManifestAttempt.current.body === currentManifest) return;
      void persistManifest().catch(() => undefined);
    }, 700);

    return () => window.clearTimeout(timer);
  }, [currentManifest, finishRun.isRunning, jobId, pages, persistManifest, processingLocked]);

  function retrySave() {
    if (!jobId || upload || finishRun.isRunning() || processingLocked || blockedDraft.current === jobId) return;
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
    const previousIndex = event.shiftKey ? pages.findIndex((page) => page.id === lastSelectedId.current) : -1;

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
      form.setValue("cropMargins", pages[index]?.cropMargins ?? NO_CROP);
    }
  }

  function rotate(ids: Set<string>) {
    if (!ids.size) return;
    commitPages((current) => current.map((page) => (ids.has(page.id) ? rotateWorkspacePage(page) : page)));
    if (cropPreviewPage && ids.has(cropPreviewPage.id)) {
      form.setValue("cropMargins", sourceMarginsToDisplay(90, form.getValues("cropMargins")));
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
    setError((current) => (current === pageLimitMessage ? null : current));
    const copies = new Map([...ids].map((id) => [id, crypto.randomUUID()]));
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
      commitPages(() => cropped);
      setCropPending(false);
      setError(null);
    } catch (caught) {
      setError(caught instanceof PdfWorkspaceError ? caught.message : "Não foi possível aplicar o recorte. Tente novamente.");
    } finally {
      setApplyingCrop(false);
    }
  }

  const canUndo = history.past.length > 0 && !processingLocked && !upload;
  const canRedo = history.future.length > 0 && !processingLocked && !upload;
  function restoreHistory(direction: "undo" | "redo") {
    const back = direction === "undo";
    if (!(back ? canUndo : canRedo)) return;
    const next = (back ? undoHistory : redoHistory)(history, HISTORY_LIMIT);
    setCropPending(false);
    form.setValue("cropMargins", next.present[0]?.cropMargins ?? NO_CROP);
    setHistory(next);
    clearSelection();
  }

  const showReverse = operation === "ORGANIZE" || operation === "MERGE";
  const canReverse = showReverse && pages.length > 1 && !processingLocked && !upload && !activeId;
  function reversePages() {
    if (!canReverse) return;
    commitPages((current) => [...current].reverse());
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
      const to = typeof destination === "number" ? destination - 1 : current.findIndex((page) => page.id === destination);
      return from < 0 || !Number.isInteger(to) || to < 0 || to >= current.length || from === to ? current : arrayMove(current, from, to);
    });
  }

  async function finishDraft(currentJobId: string, controller: AbortController) {
    try {
      const prepareDraft = async () => {
        const finalPages =
          operation === "CROP" && cropPending
            ? await cropWorkspacePages(pages, selectedIds.size ? selectedIds : new Set([pages[0].id]), cropMargins, documents.current)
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
      const outputs = await finishPdfEditingJob<PdfJobResult["artifacts"][number], PdfOutput>({
        jobId: currentJobId,
        signal: controller.signal,
        prepareDraft,
        onCanWriteDraft(canWrite) {
          blockedDraft.current = canWrite ? null : currentJobId;
        },
        isOutput: (artifact): artifact is PdfOutput => artifact?.kind === "OUTPUT" && typeof artifact.id === "string" && artifact.id.length > 0,
        onConnectionIssue(message) {
          setError((current) => message ?? (current?.startsWith("Conexão com o servidor interrompida") ? null : current));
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
        throw new PdfWorkspaceError("Não conseguimos gerar o arquivo. Confira se os PDFs abrem normalmente e tente novamente.");
      }

      const downloadUrl = outputs.length > 1 ? `/api/pdf/jobs/${currentJobId}/outputs/zip` : `/api/pdf/jobs/${currentJobId}/outputs/${firstOutput.id}`;
      controller.signal.throwIfAborted();
      triggerDownload(downloadUrl);
    } catch (caught) {
      if (isAbortError(caught) || controller.signal.aborted) return;
      setProcessing((current) => ({
        ...current,
        status: "FAILED",
      }));
      setError(caught instanceof PdfWorkspaceError ? caught.message : "Não foi possível concluir o PDF.");
    }
  }

  function finalizePdf() {
    if (!jobId || !pages.length || processingLocked || upload || finishRun.isRunning()) return;
    setError(null);
    setProcessing({ status: "QUEUED", progress: 0, outputs: [] });
    finishRun.start((controller) => finishDraft(jobId, controller));
  }

  const selected = useMemo(() => pages.filter((page) => selectedIds.has(page.id)), [pages, selectedIds]);
  const activePage = pages.find((page) => page.id === activeId);
  const cropPreviewPage = selected[0] ?? pages[0];

  function updateCropMargins(margins: typeof NO_CROP) {
    form.setValue("cropMargins", margins);
    setCropPending(true);
  }

  return {
    activePage,
    applyCrop,
    canRedo,
    canReverse,
    canUndo,
    clearSelection,
    copy,
    cropMargins,
    cropPreviewPage,
    documents,
    duplicate,
    error,
    finalizePdf,
    getInputProps,
    getRootProps,
    handleDragEnd,
    handleDragStart,
    handleSelect,
    isDragActive,
    jobId,
    jpgOptions: { dpi, quality },
    menuPageId,
    movePage,
    open,
    operation,
    pages,
    processing,
    processingLocked,
    redo: () => restoreHistory("redo"),
    remove,
    retrySave,
    reversePages,
    rotate,
    saveState,
    selected,
    selectedIds,
    sensors,
    setActiveId,
    setCropMargins: updateCropMargins,
    setError,
    setJpgDpi: (value: number) => form.setValue("jpg.dpi", value),
    setJpgQuality: (value: number) => form.setValue("jpg.quality", value),
    setMenuPageId,
    showReverse,
    undo: () => restoreHistory("undo"),
    upload,
  };
}

function OrganizerContent({
  reportActivity,
  ...props
}: Parameters<typeof usePdfOrganizerWorkspaceController>[0] & {
  reportActivity: PdfWorkspaceActivityReporter;
}) {
  const model = usePdfOrganizerWorkspaceController(props);
  const hasWork = Boolean(model.jobId || model.upload || model.pages.length);
  const processing = Boolean(model.upload || model.saveState === "saving" || (model.processingLocked && model.processing.status !== "SUCCEEDED"));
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
