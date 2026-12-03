import type { PDFDocumentProxy } from "pdfjs-dist";

const PDFJS_PUBLIC_BASE = "/vendor/pdfjs";

type PdfJsClientModule = {
  GlobalWorkerOptions: { workerSrc: string };
};

export function configurePdfJsClient(pdfjs: PdfJsClientModule) {
  pdfjs.GlobalWorkerOptions.workerSrc = `${PDFJS_PUBLIC_BASE}/pdf.worker.min.mjs`;
}

export function pdfJsClientDocumentOptions(data: Uint8Array) {
  return {
    cMapPacked: true,
    cMapUrl: `${PDFJS_PUBLIC_BASE}/cmaps/`,
    data,
    standardFontDataUrl: `${PDFJS_PUBLIC_BASE}/standard_fonts/`,
    wasmUrl: `${PDFJS_PUBLIC_BASE}/wasm/`,
  };
}

function pdfJsClientUrlOptions(url: string) {
  return {
    cMapPacked: true,
    cMapUrl: `${PDFJS_PUBLIC_BASE}/cmaps/`,
    standardFontDataUrl: `${PDFJS_PUBLIC_BASE}/standard_fonts/`,
    url,
    wasmUrl: `${PDFJS_PUBLIC_BASE}/wasm/`,
  };
}

export async function loadPdfPreviewDocument(source: File | string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const pdfjs = await import("pdfjs-dist");
  signal?.throwIfAborted();
  const options = typeof source === "string"
    ? pdfJsClientUrlOptions(source)
    : pdfJsClientDocumentOptions(new Uint8Array(await source.arrayBuffer()));
  signal?.throwIfAborted();

  configurePdfJsClient(pdfjs);
  const task = pdfjs.getDocument(options);
  let abort: (() => void) | undefined;
  try {
    if (!signal) return await task.promise;

    const document = await new Promise<PDFDocumentProxy>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void task.promise.then(resolve, reject);
    });
    signal.throwIfAborted();
    return document;
  } catch (error) {
    void task.destroy().catch(() => undefined);
    throw error;
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

export function disposePdfPreviewDocument(document?: PDFDocumentProxy | null) {
  void document?.loadingTask.destroy().catch(() => undefined);
}
