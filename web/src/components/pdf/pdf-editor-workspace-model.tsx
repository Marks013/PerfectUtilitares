"use client";

import type { PDFDocumentProxy } from "pdfjs-dist";
import { Highlighter, MousePointer2, Pencil, Square, Type } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { combinePageRotation } from "@/lib/pdf/geometry";
import { disposePdfPreviewDocument, loadPdfPreviewDocument } from "@/lib/pdf/pdfjs-client";
import type { PdfAnnotation, PdfManifest } from "@/lib/pdf/schema";
import { PdfWorkspaceError } from "./pdf-job-polling";
import { readApiError } from "./pdf-client";
import editorStyles from "./styles/editor.module.css";

export type EditorOperation = "EDIT" | "ANNOTATE";
export type EditorTool = "SELECT" | "TEXT" | "HIGHLIGHT" | "RECTANGLE" | "DRAW";

const AREA_ANNOTATION_CLASS: Partial<Record<EditorTool, string>> = {
  HIGHLIGHT: editorStyles.editorAnnotationHighlight,
  RECTANGLE: editorStyles.editorAnnotationRectangle,
};
export type Point = { x: number; y: number };

export type EditorPage = PdfManifest["pages"][number];
type ApiError = { error?: { message?: string } };
export type OutputArtifact = {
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
  status: "DRAFT" | "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "EXPIRED";
  artifacts: Array<OutputArtifact | { id: string; kind: string }>;
};

type RecoverableJob = Omit<PdfJobResult, "artifacts"> & {
  operation: string;
  options: unknown;
  artifacts: Array<{
    id: string;
    kind: string;
    mimeType: string;
    originalName: string;
  }>;
};

export const TOOL_OPTIONS: Array<{
  icon: typeof MousePointer2;
  label: string;
  value: EditorTool;
}> = [
  { icon: MousePointer2, label: "Selecionar", value: "SELECT" },
  { icon: Type, label: "Texto", value: "TEXT" },
  { icon: Highlighter, label: "Destacar", value: "HIGHLIGHT" },
  { icon: Square, label: "Retângulo", value: "RECTANGLE" },
  { icon: Pencil, label: "Desenhar", value: "DRAW" },
];

export async function createJob(operation: EditorOperation, signal?: AbortSignal) {
  const response = await fetch("/api/pdf/jobs", {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation }),
  });
  const body = (await response.json()) as { job: { id: string } } | ApiError;
  if (!response.ok || !("job" in body)) {
    throw new PdfWorkspaceError(readApiError(body, "Não foi possível iniciar a edição."));
  }
  return body.job.id;
}

export function newEditorPages(artifactId: string, count: number): EditorPage[] {
  return Array.from(
    { length: count },
    (_, index): EditorPage => ({
      id: crypto.randomUUID(),
      artifactId,
      sourcePage: index + 1,
      rotation: 0,
    }),
  );
}

/** Loads a saved draft with its original PDF; the caller owns the document. */
export async function recoverEditorDraft(jobId: string, operation: EditorOperation, signal: AbortSignal) {
  const response = await fetch(`/api/pdf/jobs/${jobId}`, { signal, cache: "no-store" });
  const body = (await response.json()) as { job: RecoverableJob } | ApiError;
  if (!response.ok || !("job" in body)) {
    throw new PdfWorkspaceError(readApiError(body, "Não foi possível reabrir esta edição."));
  }
  if (body.job.status !== "DRAFT" || body.job.operation !== operation) {
    throw new PdfWorkspaceError("Esta edição expirou. Abra o PDF novamente para continuar.");
  }
  const input = body.job.artifacts.find(artifact => artifact.kind === "INPUT");
  if (!input) throw new PdfWorkspaceError("O PDF original não está mais disponível. Adicione o arquivo novamente.");

  const document = await loadPdfPreviewDocument(`/api/pdf/jobs/${body.job.id}/inputs/${input.id}`, signal);
  if (signal.aborted) {
    disposePdfPreviewDocument(document);
    signal.throwIfAborted();
  }
  const options =
    body.job.options && typeof body.job.options === "object" ? (body.job.options as { annotations?: PdfAnnotation[]; manifest?: PdfManifest }) : {};
  const savedPages = options.manifest?.pages.filter(page => page.artifactId === input.id) ?? [];
  return {
    jobId: body.job.id,
    document,
    fileName: input.originalName,
    pages: savedPages.length === document.numPages ? savedPages : newEditorPages(input.id, document.numPages),
    annotations: options.annotations ?? [],
  };
}

function clampPoint(point: Point): Point {
  return {
    x: Math.max(0, Math.min(1, point.x)),
    y: Math.max(0, Math.min(1, point.y)),
  };
}

function pointFromEvent(event: ReactPointerEvent<HTMLDivElement>): Point {
  const bounds = event.currentTarget.getBoundingClientRect();
  return clampPoint({
    x: (event.clientX - bounds.left) / bounds.width,
    y: (event.clientY - bounds.top) / bounds.height,
  });
}

export function EditorCanvas({
  annotations,
  color,
  document,
  fontSize,
  lineWidth,
  locked = false,
  onAdd,
  opacity,
  page,
  text,
  tool,
}: {
  annotations: PdfAnnotation[];
  color: string;
  document: PDFDocumentProxy;
  fontSize: number;
  lineWidth: number;
  locked?: boolean;
  onAdd: (annotation: PdfAnnotation) => void;
  opacity: number;
  page: EditorPage;
  text: string;
  tool: EditorTool;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [displayWidth, setDisplayWidth] = useState(600);
  const [pageSize, setPageSize] = useState({ width: 600, height: 800 });
  const startRef = useRef<Point | null>(null);
  const pointsRef = useRef<Point[]>([]);
  const [aspectRatio, setAspectRatio] = useState(Math.SQRT1_2);
  const [preview, setPreview] = useState<"loading" | "ready" | "failed">("loading");
  const [areaPreview, setAreaPreview] = useState<{
    height: number;
    width: number;
    x: number;
    y: number;
  } | null>(null);
  const [drawPreview, setDrawPreview] = useState<Point[]>([]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setDisplayWidth(entry.contentRect.width);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: changing page, tool or lock must cancel an unfinished gesture.
  useEffect(() => {
    startRef.current = null;
    pointsRef.current = [];
    setAreaPreview(null);
    setDrawPreview([]);
  }, [locked, page.id, tool]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | undefined;
    setPreview("loading");

    const render = async () => {
      try {
        const sourcePage = await document.getPage(page.sourcePage);
        if (cancelled) return;

        const displayRotation = combinePageRotation(sourcePage.rotate, page.rotation);
        const base = sourcePage.getViewport({ scale: 1, rotation: displayRotation });
        const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
        const scale = Math.min(2 * pixelRatio, (1_400 * pixelRatio) / base.width, 2_240 / base.width, 2_240 / base.height);
        const viewport = sourcePage.getViewport({ scale, rotation: displayRotation });
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("Canvas indisponível");

        canvas.width = Math.max(1, Math.ceil(viewport.width));
        canvas.height = Math.max(1, Math.ceil(viewport.height));
        setAspectRatio(base.width / base.height);
        setPageSize({ width: base.width / sourcePage.userUnit, height: base.height / sourcePage.userUnit });
        renderTask = sourcePage.render({ canvas, canvasContext: context, viewport });
        await renderTask.promise;
        if (!cancelled) setPreview("ready");
      } catch {
        if (!cancelled) setPreview("failed");
      }
    };

    void render();
    return () => {
      cancelled = true;
      renderTask?.cancel();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [document, page.rotation, page.sourcePage]);

  function finishPointer(event: ReactPointerEvent<HTMLDivElement>) {
    if (locked) return;
    if (!startRef.current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    if (tool === "DRAW") {
      if (pointsRef.current.length >= 2) {
        onAdd({
          id: crypto.randomUUID(),
          pageId: page.id,
          type: "DRAW",
          color,
          opacity,
          points: pointsRef.current,
          width: lineWidth,
        });
      }
      pointsRef.current = [];
      setDrawPreview([]);
    } else if (areaPreview && areaPreview.width > 0.005 && areaPreview.height > 0.005) {
      onAdd({
        id: crypto.randomUUID(),
        pageId: page.id,
        type: tool === "HIGHLIGHT" ? "HIGHLIGHT" : "RECTANGLE",
        color,
        opacity,
        ...areaPreview,
      });
      setAreaPreview(null);
    }
    startRef.current = null;
  }

  return (
    <div
      ref={containerRef}
      className={editorStyles.editorCanvas}
      data-testid="pdf-editor-canvas"
      data-tool={tool}
      data-locked={locked}
      data-preview={preview}
      aria-busy={preview === "loading"}
      style={{ aspectRatio }}
    >
      <canvas ref={canvasRef} aria-label={`Página ${page.sourcePage}`} width={0} height={0} />
      {preview !== "ready" ? (
        <span className={editorStyles.editorCanvasStatus} role="status">
          {preview === "loading" ? "Carregando página" : "Não foi possível exibir esta página."}
        </span>
      ) : null}
      <div
        className={editorStyles.editorCanvasOverlay}
        data-testid="pdf-editor-canvas__overlay"
        onPointerDown={event => {
          if (locked || preview !== "ready" || tool === "SELECT") return;
          const point = pointFromEvent(event);

          if (tool === "TEXT") {
            if (!text.trim()) return;
            onAdd({
              id: crypto.randomUUID(),
              pageId: page.id,
              type: "TEXT",
              color,
              fontSize,
              text: text.trim(),
              ...point,
            });
            return;
          }

          event.currentTarget.setPointerCapture(event.pointerId);
          startRef.current = point;
          if (tool === "DRAW") {
            pointsRef.current = [point];
            setDrawPreview([point]);
          } else {
            setAreaPreview({ ...point, height: 0, width: 0 });
          }
        }}
        onPointerMove={event => {
          if (locked || !startRef.current) return;
          const point = pointFromEvent(event);
          if (tool === "DRAW") {
            const previous = pointsRef.current.at(-1);
            if (pointsRef.current.length < 2_000 && (!previous || Math.hypot(point.x - previous.x, point.y - previous.y) > 0.003)) {
              pointsRef.current = [...pointsRef.current, point];
              setDrawPreview(pointsRef.current);
            }
            return;
          }

          const start = startRef.current;
          setAreaPreview({
            height: Math.abs(point.y - start.y),
            width: Math.abs(point.x - start.x),
            x: Math.min(start.x, point.x),
            y: Math.min(start.y, point.y),
          });
        }}
        onPointerUp={finishPointer}
        onPointerCancel={() => {
          startRef.current = null;
          pointsRef.current = [];
          setAreaPreview(null);
          setDrawPreview([]);
        }}
      >
        {annotations.map(annotation => {
          if (annotation.type === "TEXT") {
            return (
              <span
                key={annotation.id}
                className={`${editorStyles.editorAnnotation} ${editorStyles.editorAnnotationText}`}
                data-testid="pdf-editor-annotation--text"
                style={{
                  color: annotation.color,
                  fontSize: `${(annotation.fontSize * displayWidth) / pageSize.width}px`,
                  left: `${annotation.x * 100}%`,
                  maxWidth: `${(1 - annotation.x) * 100}%`,
                  top: `${annotation.y * 100}%`,
                }}
              >
                {annotation.text}
              </span>
            );
          }
          if (annotation.type === "DRAW") {
            return (
              <svg
                key={annotation.id}
                aria-hidden="true"
                className={`${editorStyles.editorAnnotation} ${editorStyles.editorAnnotationDraw}`}
                viewBox={`0 0 ${pageSize.width} ${pageSize.height}`}
                preserveAspectRatio="none"
              >
                <polyline
                  fill="none"
                  opacity={annotation.opacity}
                  points={annotation.points.map(point => `${point.x * pageSize.width},${point.y * pageSize.height}`).join(" ")}
                  stroke={annotation.color}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={annotation.width}
                />
              </svg>
            );
          }
          return (
            <span
              key={annotation.id}
              className={`${editorStyles.editorAnnotation} ${AREA_ANNOTATION_CLASS[annotation.type]}`}
              style={{
                borderColor: annotation.color,
                borderWidth: `${(2 * displayWidth) / pageSize.width}px`,
                backgroundColor: annotation.type === "HIGHLIGHT" ? annotation.color : "transparent",
                height: `${annotation.height * 100}%`,
                left: `${annotation.x * 100}%`,
                opacity: annotation.opacity,
                top: `${annotation.y * 100}%`,
                width: `${annotation.width * 100}%`,
              }}
            />
          );
        })}
        {areaPreview ? (
          <span
            className={`${editorStyles.editorAnnotation} ${editorStyles.editorAnnotationPreview} ${AREA_ANNOTATION_CLASS[tool] ?? ""}`}
            style={{
              borderColor: color,
              borderWidth: `${(2 * displayWidth) / pageSize.width}px`,
              backgroundColor: tool === "HIGHLIGHT" ? color : "transparent",
              height: `${areaPreview.height * 100}%`,
              left: `${areaPreview.x * 100}%`,
              opacity,
              top: `${areaPreview.y * 100}%`,
              width: `${areaPreview.width * 100}%`,
            }}
          />
        ) : null}
        {drawPreview.length ? (
          <svg
            aria-hidden="true"
            className={`${editorStyles.editorAnnotation} ${editorStyles.editorAnnotationDraw}`}
            viewBox={`0 0 ${pageSize.width} ${pageSize.height}`}
            preserveAspectRatio="none"
          >
            <polyline
              fill="none"
              opacity={opacity}
              points={drawPreview.map(point => `${point.x * pageSize.width},${point.y * pageSize.height}`).join(" ")}
              stroke={color}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={lineWidth}
            />
          </svg>
        ) : null}
      </div>
    </div>
  );
}
