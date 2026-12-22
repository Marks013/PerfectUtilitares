"use client";

import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  ArrowLeft,
  Check,
  Download,
  Eraser,
  Loader2,
  Redo2,
  Save,
  Trash2,
  Undo2,
  Upload,
} from "lucide-react";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDropzone } from "react-dropzone";
import { PdfPageThumbnail } from "@/components/pdf/pdf-page-thumbnail";
import { isAbortError, PdfWorkspaceError } from "@/components/pdf/pdf-job-polling";
import { disposePdfPreviewDocument, loadPdfPreviewDocument } from "@/lib/pdf/pdfjs-client";
import type { PdfAnnotation, PdfManifest } from "@/lib/pdf/schema";
import {
  type EditorOperation,
  type EditorTool,
  type EditorPage,
  type ApiError,
  type OutputArtifact,
  type PdfJobResult,
  type RecoverableJob,
  TOOL_OPTIONS,
  readApiError,
  triggerDownload,
  createJob,
  EditorCanvas
} from "./pdf-editor-workspace-model";
export * from "./pdf-editor-workspace-model";
import { PdfEditorWorkspaceView } from "./pdf-editor-workspace-view";
import { PdfWorkspaceResetBoundary, type PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { createEditorPersistenceQueue } from "./pdf-editor-persistence";
import { finishPdfEditingJob, savePdfEditingDraft } from "./pdf-editing-jobs";
import { discardPdfDraft, uploadPdfInput } from "./pdf-upload-abort";

export function usePdfEditorWorkspaceController({
  operation,
}: {
  operation: EditorOperation;
}) {
  const recoveryStarted = useRef(false);
  const saveQueue = useRef(createEditorPersistenceQueue());
  const saveVersion = useRef(0);
  const blockedDraft = useRef<string | null>(null);
  const finishingRef = useRef(false);
  const [finishing, setFinishing] = useState(false);
  const processingAbort = useRef<AbortController | null>(null);
  const lifetimeAbort = useRef<AbortController | null>(null);
  const documentRef = useRef<PDFDocumentProxy | null>(null);
  const past = useRef<PdfAnnotation[][]>([]);
  const future = useRef<PdfAnnotation[][]>([]);
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [pages, setPages] = useState<EditorPage[]>([]);
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<PdfAnnotation[]>([]);
  const [tool, setTool] = useState<EditorTool>(
    operation === "ANNOTATE" ? "HIGHLIGHT" : "TEXT",
  );
  const [jobId, setJobId] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [processing, setProcessing] = useState<{
    output: OutputArtifact | null;
    progress: number;
    status: PdfJobResult["status"] | "IDLE";
  }>({ output: null, progress: 0, status: "IDLE" });
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [error, setError] = useState<string | null>(null);
  const [color, setColor] = useState(
    operation === "ANNOTATE" ? "#facc15" : "#2563eb",
  );
  const [text, setText] = useState("Digite o texto");
  const [fontSize, setFontSize] = useState(18);
  const [opacity, setOpacity] = useState(0.35);
  const [lineWidth, setLineWidth] = useState(3);
  const [historyVersion, setHistoryVersion] = useState(0);

  const locked =
    finishing ||
    processing.status === "QUEUED" ||
    processing.status === "RUNNING" ||
    processing.status === "SUCCEEDED";
  const selectedPage =
    pages.find((page) => page.id === selectedPageId) ?? pages[0];
  const pageAnnotations = useMemo(
    () =>
      selectedPage
        ? annotations.filter(
            (annotation) => annotation.pageId === selectedPage.id,
          )
        : [],
    [annotations, selectedPage],
  );

  useEffect(() => {
    lifetimeAbort.current = new AbortController();
    return () => {
      lifetimeAbort.current?.abort();
      processingAbort.current?.abort();
      disposePdfPreviewDocument(documentRef.current);
      documentRef.current = null;
      recoveryStarted.current = false;
    };
  }, []);

  const commitAnnotations = useCallback(
    (update: (current: PdfAnnotation[]) => PdfAnnotation[]) => {
      if (locked || finishingRef.current) return;
      setAnnotations((current) => {
        const next = update(current);
        if (next === current) return current;
        past.current = [...past.current.slice(-49), current];
        future.current = [];
        setHistoryVersion((version) => version + 1);
        return next;
      });
    },
    [locked],
  );

  useEffect(() => {
    if (recoveryStarted.current) return;
    recoveryStarted.current = true;
    const recoveredJobId = new URLSearchParams(window.location.search).get(
      "job",
    );
    if (!recoveredJobId) return;

    async function recoverDraft() {
      const signal = lifetimeAbort.current?.signal;
      setRecovering(true);
      setError(null);
      try {
        const response = await fetch(`/api/pdf/jobs/${recoveredJobId}`, {
          signal,
          cache: "no-store",
        });
        const body = (await response.json()) as
          { job: RecoverableJob } | ApiError;
        if (!response.ok || !("job" in body)) {
          throw new PdfWorkspaceError(
            readApiError(body, "Não foi possível reabrir esta edição."),
          );
        }
        if (body.job.status !== "DRAFT" || body.job.operation !== operation) {
          throw new PdfWorkspaceError(
            "Esta edição expirou. Abra o PDF novamente para continuar.",
          );
        }
        const input = body.job.artifacts.find(
          (artifact) => artifact.kind === "INPUT",
        );
        if (!input)
          throw new PdfWorkspaceError(
            "O PDF original não está mais disponível. Adicione o arquivo novamente.",
          );

        const loadedDocument = await loadPdfPreviewDocument(
          `/api/pdf/jobs/${body.job.id}/inputs/${input.id}`,
          signal,
        );
        if (signal?.aborted) { disposePdfPreviewDocument(loadedDocument); return; }
        documentRef.current = loadedDocument;
        const savedOptions =
          body.job.options && typeof body.job.options === "object"
            ? (body.job.options as {
                annotations?: PdfAnnotation[];
                manifest?: PdfManifest;
              })
            : {};
        const savedPages =
          savedOptions.manifest?.pages.filter(
            (page) => page.artifactId === input.id,
          ) ?? [];
        const recoveredPages =
          savedPages.length === loadedDocument.numPages
            ? savedPages
            : Array.from(
                { length: loadedDocument.numPages },
                (_, index): EditorPage => ({
                  id: crypto.randomUUID(),
                  artifactId: input.id,
                  sourcePage: index + 1,
                  rotation: 0,
                }),
              );

        setDocument(loadedDocument);
        setJobId(body.job.id);
        setFileName(input.originalName);
        setPages(recoveredPages);
        setSelectedPageId(recoveredPages[0]?.id ?? null);
        setAnnotations(savedOptions.annotations ?? []);
        setSaveState("saved");
      } catch (caught) {
        if (signal?.aborted) return;
        setError(
          caught instanceof PdfWorkspaceError
            ? caught.message
            : "Não foi possível reabrir esta edição.",
        );
      } finally {
        setRecovering(false);
      }
    }

    void recoverDraft();
  }, [operation]);

  const onDrop = useCallback(
    async (files: File[]) => {
      const signal = lifetimeAbort.current?.signal;
      const file = files[0];
      if (!file) return;
      setError(null);
      setUploadProgress(0);
      let unusedDraft: string | null = null;
      let loadedDocument: PDFDocumentProxy | null = null;

      try {
        // Opened first: a protected or damaged file never creates a draft.
        loadedDocument = await loadPdfPreviewDocument(file, signal);
        signal?.throwIfAborted();
        const currentJobId = await createJob(operation, signal);
        unusedDraft = currentJobId;
        signal?.throwIfAborted();
        const artifactId = await uploadPdfInput({
          contentType: "application/pdf",
          file,
          jobId: currentJobId,
          onProgress: setUploadProgress,
          signal,
        });
        signal?.throwIfAborted();
        unusedDraft = null;
        disposePdfPreviewDocument(documentRef.current);
        documentRef.current = loadedDocument;
        const importedPages = Array.from(
          { length: loadedDocument.numPages },
          (_, index): EditorPage => ({
            id: crypto.randomUUID(),
            artifactId,
            sourcePage: index + 1,
            rotation: 0,
          }),
        );

        setDocument(loadedDocument);
        setJobId(currentJobId);
        setFileName(file.name);
        setPages(importedPages);
        setSelectedPageId(importedPages[0]?.id ?? null);
        setAnnotations([]);
        past.current = [];
        future.current = [];
        setProcessing({ output: null, progress: 0, status: "IDLE" });
      } catch (caught) {
        if (loadedDocument && documentRef.current !== loadedDocument) {
          disposePdfPreviewDocument(loadedDocument);
        }
        if (unusedDraft) void discardPdfDraft(unusedDraft);
        if (signal?.aborted) return;
        if (caught instanceof PdfWorkspaceError) setError(caught.message);
        else if (caught instanceof Error && caught.name === "PasswordException") {
          setError("Este PDF exige senha. Use uma cópia sem proteção para editar.");
        } else {
          setError("Não foi possível abrir o arquivo selecionado.");
        }
      } finally {
        setUploadProgress(null);
      }
    },
    [operation],
  );

  const { fileRejections, getInputProps, getRootProps, isDragActive } =
    useDropzone({
      accept: { "application/pdf": [".pdf"] },
      disabled: uploadProgress !== null || recovering || locked,
      maxFiles: 1,
      maxSize: 100 * 1024 * 1024,
      multiple: false,
      onDrop,
    });

  useEffect(() => {
    if (!fileRejections.length) return;
    setError(
      fileRejections[0]?.errors[0]?.code === "file-too-large"
        ? "O PDF pode ter no máximo 100 MB."
        : "Selecione um arquivo PDF válido.",
    );
  }, [fileRejections]);

  const persist = useCallback(async () => {
    if (!jobId || !pages.length) {
      throw new PdfWorkspaceError("Adicione um PDF antes de salvar.");
    }
    const version = ++saveVersion.current;
    const body = JSON.stringify({
        annotations,
        manifest: { pages, version: 1 },
      });
    const signal = lifetimeAbort.current?.signal;
    setSaveState("saving");
    try {
      await saveQueue.current(() => savePdfEditingDraft(jobId, body, signal));
      if (!signal?.aborted && version === saveVersion.current) {
        setSaveState("saved");
      }
    } catch (caught) {
      if (!signal?.aborted && version === saveVersion.current) {
        setSaveState("error");
      }
      throw caught;
    }
  }, [annotations, jobId, pages]);

  useEffect(() => {
    if (!jobId || !pages.length || locked) return;
    const timer = window.setTimeout(() => {
      if (finishingRef.current || blockedDraft.current === jobId) return;
      void persist().catch(() => undefined);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [jobId, locked, pages, persist]);

  async function finish() {
    if (!jobId || locked || finishingRef.current) return;
    finishingRef.current = true;
    setFinishing(true);
    processingAbort.current?.abort();
    const controller = new AbortController();
    processingAbort.current = controller;
    setError(null);
    try {
      const outputs = await finishPdfEditingJob<
        PdfJobResult["artifacts"][number],
        OutputArtifact
      >({
        jobId,
        signal: controller.signal,
        prepareDraft: persist,
        onCanWriteDraft(canWrite) {
          blockedDraft.current = canWrite ? null : jobId;
        },
        isOutput: (artifact): artifact is OutputArtifact =>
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
            output: validOutputs[0] ?? null,
            progress: job.progress,
            status: job.status,
          });
        },
      });
      const firstOutput = outputs[0];

      if (!firstOutput) {
        throw new PdfWorkspaceError(
          "Não conseguimos gerar o arquivo. Confira se o PDF abre normalmente e tente novamente.",
        );
      }

      controller.signal.throwIfAborted();
      triggerDownload(`/api/pdf/jobs/${jobId}/outputs/${firstOutput.id}`);
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(
        caught instanceof PdfWorkspaceError
          ? caught.message
          : "Não foi possível concluir o trabalho.",
      );
      setProcessing((current) => ({ ...current, status: "FAILED" }));
    } finally {
      finishingRef.current = false;
      setFinishing(false);
      if (processingAbort.current === controller) {
        processingAbort.current = null;
      }
    }
  }

  function undo() {
    if (locked || finishingRef.current) return;
    const previous = past.current.at(-1);
    if (!previous) return;
    setAnnotations((current) => {
      future.current = [current, ...future.current].slice(0, 50);
      return previous;
    });
    past.current = past.current.slice(0, -1);
    setHistoryVersion((version) => version + 1);
  }

  function redo() {
    if (locked || finishingRef.current) return;
    const next = future.current[0];
    if (!next) return;
    setAnnotations((current) => {
      past.current = [...past.current.slice(-49), current];
      return next;
    });
    future.current = future.current.slice(1);
    setHistoryVersion((version) => version + 1);
  }

    return { ArrowLeft, Check, Download, EditorCanvas, Eraser, Link, Loader2, PdfPageThumbnail, Redo2, Save, TOOL_OPTIONS, Trash2, Undo2, Upload, annotations, color, commitAnnotations, document, error, fileName, finish, fontSize, future, getInputProps, getRootProps, historyVersion, isDragActive, jobId, lineWidth, locked, opacity, operation, pageAnnotations, pages, past, processing, recovering, redo, saveState, selectedPage, setColor, setFontSize, setLineWidth, setOpacity, setSelectedPageId, setText, setTool, text, tool, triggerDownload, undo, uploadProgress };
}

function PdfEditorWorkspaceSession({
  reportActivity,
  ...props
}: Parameters<typeof usePdfEditorWorkspaceController>[0] & {
  reportActivity: PdfWorkspaceActivityReporter;
}) {
  const model = usePdfEditorWorkspaceController(props);
  const hasWork = Boolean(model.jobId || model.recovering || model.uploadProgress !== null);
  const processing = model.recovering || model.uploadProgress !== null ||
    model.saveState === "saving" || (model.locked && model.processing.status !== "SUCCEEDED");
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
