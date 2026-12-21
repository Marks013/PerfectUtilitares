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
