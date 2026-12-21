export function bindPdfUploadAbort(
  request: XMLHttpRequest,
  signal: AbortSignal | undefined,
  reject: (reason: unknown) => void,
) {
  signal?.throwIfAborted();
  const abort = () => {
    request.abort();
    reject(new DOMException("Envio cancelado.", "AbortError"));
  };
  signal?.addEventListener("abort", abort, { once: true });
  request.addEventListener("loadend", () => {
    signal?.removeEventListener("abort", abort);
  }, { once: true });
}

export function uploadFallbackMessage(status: number) {
  return status > 0
    ? `Não foi possível enviar o arquivo selecionado (erro ${status}).`
    : "O navegador não conseguiu ler ou enviar o arquivo. Confira se ele não foi movido, renomeado ou está só na nuvem, e selecione de novo.";
}

// Statuses that mean "the proxy or connection cut this request", not "the
// server refused the file". 499 is nginx's client-closed code and has been
// seen reaching the browser on the second upload of a job.
const TRANSIENT_UPLOAD_STATUSES = new Set([0, 499, 502, 503, 504]);
const transientErrors = new WeakSet<object>();

export function markTransientUpload<T extends Error>(
  error: T,
  status: number,
  hasApiError: boolean,
) {
  if (!hasApiError && TRANSIENT_UPLOAD_STATUSES.has(status)) {
    transientErrors.add(error);
  }
  return error;
}

export async function retryTransientUpload<T>(
  attempt: () => Promise<T>,
  signal?: AbortSignal,
  retries = 2,
  delayMs = 700,
): Promise<T> {
  for (let remaining = retries; ; remaining -= 1) {
    try {
      return await attempt();
    } catch (error) {
      if (
        remaining <= 0 ||
        signal?.aborted ||
        !(error instanceof Error) ||
        !transientErrors.has(error)
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      signal?.throwIfAborted();
    }
  }
}
