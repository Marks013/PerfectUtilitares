"use client";

import { useQuery } from "@tanstack/react-query";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type FileRejection, useDropzone } from "react-dropzone";
import { useForm, useWatch } from "react-hook-form";
import { isAbortError, PdfWorkspaceError } from "@/components/pdf/pdf-job-polling";
import { disposePdfPreviewDocument, loadPdfPreviewDocument } from "@/lib/pdf/pdfjs-client";
import type { PdfAnnotation } from "@/lib/pdf/schema";
import { triggerDownload } from "../download-blob";
import { finishPdfEditingJob } from "./pdf-editing-jobs";
import { commitHistory, redoHistory, startHistory, undoHistory } from "./pdf-history";
import {
  type EditorOperation,
  type EditorTool,
  type EditorPage,
  type OutputArtifact,
  type PdfJobResult,
  createJob,
  newEditorPages,
  recoverEditorDraft,
} from "./pdf-editor-workspace-model";
import { PdfEditorWorkspaceView } from "./pdf-editor-workspace-view";
import { discardPdfDraft, uploadPdfInput } from "./pdf-upload-abort";
import { PdfWorkspaceResetBoundary, type PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { usePdfDraftSave } from "./use-pdf-draft-save";
import { usePdfRun } from "./use-pdf-run";

const NO_PAGES: EditorPage[] = [];
const HISTORY_LIMIT = 50;

type OpenedDocument = {
  document: PDFDocumentProxy;
  jobId: string;
  fileName: string;
  pages: EditorPage[];
};

type EditorForm = {
  tool: EditorTool;
  color: string;
  text: string;
  fontSize: number;
  opacity: number;
  lineWidth: number;
};

export function usePdfEditorWorkspaceController({ operation }: { operation: EditorOperation }) {
  const importRun = usePdfRun();
  const finishRun = usePdfRun();
  const { save, status: saveStatus } = usePdfDraftSave();
  const blockedDraft = useRef<string | null>(null);
  const documentRef = useRef<PDFDocumentProxy | null>(null);
  const form = useForm<EditorForm>({
    defaultValues: {
      tool: operation === "ANNOTATE" ? "HIGHLIGHT" : "TEXT",
      color: operation === "ANNOTATE" ? "#facc15" : "#2563eb",
      text: "Digite o texto",
      fontSize: 18,
      opacity: 0.35,
      lineWidth: 3,
    },
  });
  const values = useWatch({ control: form.control }) as EditorForm;
  const [opened, setOpened] = useState<OpenedDocument | null>(null);
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [history, setHistory] = useState(() => startHistory<PdfAnnotation[]>([]));
  const [recovered, setRecovered] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [processing, setProcessing] = useState<{
    output: OutputArtifact | null;
    progress: number;
    status: PdfJobResult["status"] | "IDLE";
  }>({ output: null, progress: 0, status: "IDLE" });
  const [error, setError] = useState<string | null>(null);
  const [resumeId, setResumeId] = useState<string | null>(null);

  const jobId = opened?.jobId ?? null;
  const pages = opened?.pages ?? NO_PAGES;
  const annotations = history.present;
  const saveState =
    saveStatus === "pending" ? "saving" : saveStatus === "success" ? "saved" : saveStatus === "error" ? "error" : recovered ? "saved" : "idle";
  const locked = finishing || processing.status === "QUEUED" || processing.status === "RUNNING" || processing.status === "SUCCEEDED";
  const selectedPage = pages.find((page) => page.id === selectedPageId) ?? pages[0];
  const pageAnnotations = useMemo(
    () => (selectedPage ? annotations.filter((annotation) => annotation.pageId === selectedPage.id) : []),
    [annotations, selectedPage],
  );

  useEffect(() => {
    setResumeId(new URLSearchParams(window.location.search).get("job"));
    return () => {
      disposePdfPreviewDocument(documentRef.current);
      documentRef.current = null;
    };
  }, []);

  // The result holds an open document, so it is never reused from the cache.
  const recovery = useQuery({
    queryKey: ["pdf-editor-draft", operation, resumeId],
    queryFn: ({ signal }) => recoverEditorDraft(resumeId ?? "", operation, signal),
    enabled: Boolean(resumeId),
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const recovering = Boolean(resumeId) && !opened && !recovery.isError;

  useEffect(() => {
    if (!recovery.data) return;
    const { annotations: saved, ...draft } = recovery.data;
    documentRef.current = draft.document;
    setOpened(draft);
    setSelectedPageId(draft.pages[0]?.id ?? null);
    setHistory(startHistory(saved));
    setRecovered(true);
  }, [recovery.data]);

  useEffect(() => {
    if (!recovery.error) return;
    setError(recovery.error instanceof PdfWorkspaceError ? recovery.error.message : "Não foi possível reabrir esta edição.");
  }, [recovery.error]);

  const commitAnnotations = useCallback(
    (update: (current: PdfAnnotation[]) => PdfAnnotation[]) => {
      if (locked || finishRun.isRunning()) return;
      setHistory((current) => commitHistory(current, update(current.present), HISTORY_LIMIT));
    },
    [finishRun.isRunning, locked],
  );

  async function importPdf(file: File, signal: AbortSignal) {
    let unusedDraft: string | null = null;
    let loadedDocument: PDFDocumentProxy | null = null;

    try {
      // Opened first: a protected or damaged file never creates a draft.
      loadedDocument = await loadPdfPreviewDocument(file, signal);
      signal.throwIfAborted();
      const currentJobId = await createJob(operation, signal);
      unusedDraft = currentJobId;
      signal.throwIfAborted();
      const artifactId = await uploadPdfInput({
        contentType: "application/pdf",
        file,
        jobId: currentJobId,
        onProgress: setUploadProgress,
        signal,
      });
      signal.throwIfAborted();
      unusedDraft = null;
      disposePdfPreviewDocument(documentRef.current);
      documentRef.current = loadedDocument;
      const importedPages = newEditorPages(artifactId, loadedDocument.numPages);

      setOpened({ document: loadedDocument, jobId: currentJobId, fileName: file.name, pages: importedPages });
      setSelectedPageId(importedPages[0]?.id ?? null);
      setHistory(startHistory([]));
      setProcessing({ output: null, progress: 0, status: "IDLE" });
    } catch (caught) {
      if (loadedDocument && documentRef.current !== loadedDocument) {
        disposePdfPreviewDocument(loadedDocument);
      }
      if (unusedDraft) void discardPdfDraft(unusedDraft);
      if (signal.aborted) return;
      if (caught instanceof PdfWorkspaceError) setError(caught.message);
      else if (caught instanceof Error && caught.name === "PasswordException") {
        setError("Este PDF exige senha. Use uma cópia sem proteção para editar.");
      } else {
        setError("Não foi possível abrir o arquivo selecionado.");
      }
    } finally {
      setUploadProgress(null);
    }
  }

  function onDrop(files: File[], rejections: FileRejection[]) {
    const file = files[0];
    if (file && !importRun.isRunning()) {
      setError(null);
      setUploadProgress(0);
      importRun.start(({ signal }) => importPdf(file, signal));
    }
    const code = rejections[0]?.errors[0]?.code;
    if (!code) return;
    setError(
      code === "too-many-files"
        ? "Abra um PDF por vez. Só o primeiro foi aberto."
        : code === "file-too-large"
          ? "O PDF pode ter no máximo 100 MB."
          : "Selecione um arquivo PDF válido.",
    );
  }

  const { getInputProps, getRootProps, isDragActive } = useDropzone({
    accept: { "application/pdf": [".pdf"] },
    disabled: uploadProgress !== null || recovering || locked,
    maxFiles: 1,
    maxSize: 100 * 1024 * 1024,
    multiple: false,
    onDrop,
  });

  const persist = useCallback(async () => {
    if (!jobId || !pages.length) {
      throw new PdfWorkspaceError("Adicione um PDF antes de salvar.");
    }
    await save(jobId, JSON.stringify({ annotations, manifest: { pages, version: 1 } }));
  }, [annotations, jobId, pages, save]);

  useEffect(() => {
    if (!jobId || !pages.length || locked) return;
    const timer = window.setTimeout(() => {
      if (finishRun.isRunning() || blockedDraft.current === jobId) return;
      void persist().catch(() => undefined);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [finishRun.isRunning, jobId, locked, pages, persist]);

  async function finishDraft(currentJobId: string, controller: AbortController) {
    try {
      const outputs = await finishPdfEditingJob<PdfJobResult["artifacts"][number], OutputArtifact>({
        jobId: currentJobId,
        signal: controller.signal,
        prepareDraft: persist,
        onCanWriteDraft(canWrite) {
          blockedDraft.current = canWrite ? null : currentJobId;
        },
        isOutput: (artifact): artifact is OutputArtifact => artifact?.kind === "OUTPUT" && typeof artifact.id === "string" && artifact.id.length > 0,
        onConnectionIssue(message) {
          setError((current) => message ?? (current?.startsWith("Conexão com o servidor interrompida") ? null : current));
        },
        onUpdate(job, validOutputs) {
          setProcessing({
            output: validOutputs[0] ?? null,
            progress: job.progress,
            status: job.status,
          });
        },
      });
      const firstOutput = outputs[0];

      if (!firstOutput) {
        throw new PdfWorkspaceError("Não conseguimos gerar o arquivo. Confira se o PDF abre normalmente e tente novamente.");
      }

      controller.signal.throwIfAborted();
      triggerDownload(`/api/pdf/jobs/${currentJobId}/outputs/${firstOutput.id}`);
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(caught instanceof PdfWorkspaceError ? caught.message : "Não foi possível concluir o trabalho.");
      setProcessing((current) => ({ ...current, status: "FAILED" }));
    } finally {
      setFinishing(false);
    }
  }

  function finish() {
    if (!jobId || locked || finishRun.isRunning()) return;
    setFinishing(true);
    setError(null);
    finishRun.start((controller) => finishDraft(jobId, controller));
  }

  function undo() {
    if (locked || finishRun.isRunning()) return;
    setHistory((current) => undoHistory(current, HISTORY_LIMIT));
  }

  function redo() {
    if (locked || finishRun.isRunning()) return;
    setHistory((current) => redoHistory(current, HISTORY_LIMIT));
  }

  return {
    ...values,
    annotations,
    canRedo: history.future.length > 0 && !locked,
    canUndo: history.past.length > 0 && !locked,
    commitAnnotations,
    document: opened?.document ?? null,
    error,
    fileName: opened?.fileName ?? "",
    finish,
    getInputProps,
    getRootProps,
    isDragActive,
    jobId,
    locked,
    operation,
    pageAnnotations,
    pages,
    processing,
    recovering,
    redo,
    register: form.register,
    saveState,
    selectedPage,
    setSelectedPageId,
    setTool: (tool: EditorTool) => form.setValue("tool", tool),
    undo,
    uploadProgress,
  };
}

function PdfEditorWorkspaceSession({
  reportActivity,
  ...props
}: Parameters<typeof usePdfEditorWorkspaceController>[0] & {
  reportActivity: PdfWorkspaceActivityReporter;
}) {
  const model = usePdfEditorWorkspaceController(props);
  const hasWork = Boolean(model.jobId || model.recovering || model.uploadProgress !== null);
  const processing =
    model.recovering || model.uploadProgress !== null || model.saveState === "saving" || (model.locked && model.processing.status !== "SUCCEEDED");
  useEffect(() => reportActivity({ hasWork, processing }), [hasWork, processing, reportActivity]);
  return <PdfEditorWorkspaceView model={model} />;
}

export function PdfEditorWorkspace(props: Parameters<typeof usePdfEditorWorkspaceController>[0]) {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => <PdfEditorWorkspaceSession key={key} {...props} reportActivity={reportActivity} />}
    </PdfWorkspaceResetBoundary>
  );
}
