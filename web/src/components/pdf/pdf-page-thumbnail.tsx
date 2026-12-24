"use client";

import type { PDFDocumentProxy } from "pdfjs-dist";
import { memo, useEffect, useRef, useState } from "react";
import { combinePageRotation } from "@/lib/pdf/geometry";
import { queuePdfThumbnail } from "./pdf-thumbnail-render-queue";
import thumbnailStyles from "./styles/page-thumbnail.module.css";

const visibilityListeners = new Map<Element, (visible: boolean) => void>();
let thumbnailObserver: IntersectionObserver | undefined;

function observeThumbnail(element: Element, listener: (visible: boolean) => void) {
  thumbnailObserver ??= new IntersectionObserver(
    entries => {
      for (const entry of entries) {
        visibilityListeners.get(entry.target)?.(entry.isIntersecting);
      }
    },
    { rootMargin: "200px" },
  );
  thumbnailObserver.observe(element);
  visibilityListeners.set(element, listener);
  return () => {
    thumbnailObserver?.unobserve(element);
    visibilityListeners.delete(element);
    if (!visibilityListeners.size) {
      thumbnailObserver?.disconnect();
      thumbnailObserver = undefined;
    }
  };
}

type PdfPageThumbnailProps = {
  document: PDFDocumentProxy | undefined;
  pageNumber: number;
  rotation: 0 | 90 | 180 | 270;
  cropMargins?: {
    bottom: number;
    left: number;
    right: number;
    top: number;
  };
  /** Classe extra do cartão que hospeda a miniatura. */
  className?: string;
};

export const PdfPageThumbnail = memo(function PdfPageThumbnail({ document, pageNumber, rotation, cropMargins, className }: PdfPageThumbnailProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [preview, setPreview] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    return observeThumbnail(container, setVisible);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!visible || !document || !canvas) return;

    const pdfDocument = document;
    setPreview("loading");
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | undefined;

    const render = async () => {
      try {
        const page = await pdfDocument.getPage(pageNumber);
        if (cancelled) return;

        const displayRotation = combinePageRotation(page.rotate, rotation);
        const baseViewport = page.getViewport({
          scale: 1,
          rotation: displayRotation,
        });
        const scale = Math.min(window.devicePixelRatio || 1, 420 / baseViewport.width, 560 / baseViewport.height);
        const viewport = page.getViewport({ scale, rotation: displayRotation });
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("Canvas indisponível");

        canvas.width = Math.max(1, Math.ceil(viewport.width));
        canvas.height = Math.max(1, Math.ceil(viewport.height));
        canvas.style.aspectRatio = `${viewport.width} / ${viewport.height}`;

        renderTask = page.render({
          canvas,
          canvasContext: context,
          viewport,
        });
        await renderTask.promise;
        if (!cancelled) setPreview("ready");
      } catch (error) {
        if (!cancelled && !(error instanceof Error && error.name === "RenderingCancelledException")) {
          setPreview("failed");
        }
      }
    };

    const removeFromQueue = queuePdfThumbnail(render);

    return () => {
      cancelled = true;
      removeFromQueue();
      renderTask?.cancel();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [document, pageNumber, rotation, visible]);

  return (
    <div
      ref={containerRef}
      className={className ? `${thumbnailStyles.pageThumbnail} ${className}` : thumbnailStyles.pageThumbnail}
      data-testid="pdf-page-thumbnail"
      data-preview={visible && document ? preview : "idle"}
    >
      {visible && (!document || preview === "loading") ? <span className={thumbnailStyles.pageThumbnailLoading}>Carregando página</span> : null}
      {visible && preview === "failed" ? <span className={thumbnailStyles.pageThumbnailError}>Pré-visualização indisponível</span> : null}
      {visible && document ? (
        <span className={thumbnailStyles.pageThumbnailPage}>
          <canvas ref={canvasRef} aria-label={`Página ${pageNumber}`} width={0} height={0} />
          {cropMargins ? (
            <span
              className={thumbnailStyles.pageThumbnailCrop}
              data-testid="pdf-page-thumbnail__crop"
              aria-hidden="true"
              style={{
                bottom: `${cropMargins.bottom}%`,
                left: `${cropMargins.left}%`,
                right: `${cropMargins.right}%`,
                top: `${cropMargins.top}%`,
              }}
            />
          ) : null}
        </span>
      ) : null}
    </div>
  );
});
