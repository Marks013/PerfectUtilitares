"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { generateUnimedPdf, type UnimedDocumentRequest } from "./unimed-calculation-requests";
import type { GeneratedDocument } from "./unimed-calculation-types";
import { showUnimedDocumentPreview } from "./unimed-document-preview";

const BLOCKED = "Documento pronto. A abertura automática foi bloqueada; use o botão abaixo para abrir.";

/** A tab opened during the click: browsers block one opened after the PDF arrives. */
function reserveDocumentPreviewWindow() {
  let previewWindow: Window | null = null;
  try {
    previewWindow = window.open("about:blank", "_blank");
    if (!previewWindow) return null;

    previewWindow.opener = null;
    previewWindow.document.title = "Preparando documento";
    previewWindow.document.body.style.cssText =
      "margin:0;min-height:100vh;display:grid;place-items:center;background:#111715;color:#f4f7f5;font-family:system-ui,sans-serif";
    const message = previewWindow.document.createElement("p");
    message.textContent = "Seu documento está sendo preparado…";
    message.style.cssText = "font-size:16px;font-weight:700";
    previewWindow.document.body.appendChild(message);
    return previewWindow;
  } catch {
    previewWindow?.close();
    return null;
  }
}

export function useUnimedDocument() {
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [generated, setGenerated] = useState<GeneratedDocument | null>(null);
  const abort = useRef<AbortController | null>(null);
  const previewUrl = useRef<string | null>(null);
  const mutation = useMutation({
    mutationFn: ({ request, signal }: { request: UnimedDocumentRequest; signal: AbortSignal }) =>
      generateUnimedPdf(request, signal, (value) => setProgress((current) => Math.max(current, value))),
  });

  function releasePreviewUrl() {
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = null;
  }

  useEffect(
    () => () => {
      abort.current?.abort();
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    },
    [],
  );

  function invalidate() {
    abort.current?.abort();
    abort.current = null;
    mutation.reset();
    releasePreviewUrl();
    setGenerated(null);
    setError(null);
    setNotice(null);
    setProgress(0);
  }

  async function generate(request: UnimedDocumentRequest, fileName: string) {
    if (abort.current) return;
    const controller = new AbortController();
    abort.current = controller;
    setNotice(null);
    setError(null);
    setGenerated(null);
    setProgress(1);
    const previewWindow = reserveDocumentPreviewWindow();
    const closePreview = () => previewWindow?.close();
    controller.signal.addEventListener("abort", closePreview);

    try {
      const blob = await mutation.mutateAsync({ request, signal: controller.signal });
      if (controller.signal.aborted) return;
      controller.signal.removeEventListener("abort", closePreview);
      releasePreviewUrl();
      previewUrl.current = URL.createObjectURL(blob);
      setProgress(100);
      setGenerated({
        beneficiaryId: request.beneficiaryId,
        blob,
        fileName,
        previewUrl: previewUrl.current,
        reasonCode: request.reasonCode,
      });
      if (!previewWindow || previewWindow.closed) {
        setNotice(BLOCKED);
        return;
      }
      try {
        showUnimedDocumentPreview(previewWindow, blob, fileName);
      } catch {
        previewWindow.close();
        setNotice(BLOCKED);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      closePreview();
      setError(clientErrorMessage(failure, "Não foi possível gerar o documento."));
    } finally {
      if (abort.current === controller) abort.current = null;
    }
  }

  function open() {
    if (!generated) return;
    setNotice(null);
    const previewWindow = reserveDocumentPreviewWindow();
    if (!previewWindow) {
      setNotice("Permita a abertura de uma nova aba para visualizar e baixar o PDF.");
      return;
    }
    showUnimedDocumentPreview(previewWindow, generated.blob, generated.fileName);
  }

  return { isGenerating: mutation.isPending, progress, error, notice, generated, generate, open, invalidate, fail: setError };
}
