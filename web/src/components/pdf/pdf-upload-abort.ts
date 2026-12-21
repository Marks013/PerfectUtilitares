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

type StoredUpload<T> = { value: T } | null;

type RetryOptions<T> = {
  retries?: number;
  delayMs?: number;
  /** Asks the server whether a "failed" upload was in fact stored. */
  reconcile?: () => Promise<StoredUpload<T>>;
};

export async function retryTransientUpload<T>(
  attempt: () => Promise<T>,
  signal?: AbortSignal,
  { retries = 2, delayMs = 700, reconcile }: RetryOptions<T> = {},
): Promise<T> {
  for (let remaining = retries; ; remaining -= 1) {
    try {
      return await attempt();
    } catch (error) {
      if (
        signal?.aborted ||
        !(error instanceof Error) ||
        !transientErrors.has(error)
      ) {
        throw error;
      }
      // The response can be rewritten on the way to the browser (a 499 was
      // seen for uploads the server logged as 201), so the job is the source
      // of truth before the same file is sent again.
      const stored = await reconcile?.();
      if (stored) return stored.value;
      if (remaining <= 0) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      signal?.throwIfAborted();
    }
  }
}

type StoredArtifact = {
  id?: unknown;
  kind?: unknown;
  originalName?: unknown;
  sizeBytes?: unknown;
};

function fileBaseName(name: string) {
  return (name.split(/[\\/]/).pop() ?? name).trim().toLowerCase();
}

/**
 * Looks for an INPUT artifact of the job that matches the file (same size,
 * same name when the server kept it) and that the page does not know yet.
 */
export function storedUploadReconciler<T>(
  {
    file,
    jobId,
    knownArtifactIds,
  }: { file: File; jobId: string; knownArtifactIds?: ReadonlySet<string> },
  signal: AbortSignal | undefined,
  toValue: (artifactId: string) => T,
): () => Promise<StoredUpload<T>> {
  return async () => {
    try {
      const response = await fetch(`/api/pdf/jobs/${jobId}`, {
        cache: "no-store",
        signal,
      });
      if (!response.ok) return null;
      const body = (await response.json()) as {
        job?: { artifacts?: StoredArtifact[] };
      };
      const expectedName = fileBaseName(file.name);
      const candidates = (body.job?.artifacts ?? []).filter(
        (artifact) =>
          artifact.kind === "INPUT" &&
          typeof artifact.id === "string" &&
          !knownArtifactIds?.has(artifact.id) &&
          String(artifact.sizeBytes) === String(file.size),
      );
      const match =
        candidates.find(
          (artifact) =>
            typeof artifact.originalName === "string" &&
            fileBaseName(artifact.originalName) === expectedName,
        ) ?? candidates[0];
      return match && typeof match.id === "string"
        ? { value: toValue(match.id) }
        : null;
    } catch {
      return null;
    }
  };
}
