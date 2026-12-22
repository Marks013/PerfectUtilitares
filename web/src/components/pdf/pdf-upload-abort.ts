import { PdfWorkspaceError } from "./pdf-job-polling";

function bindPdfUploadAbort(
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

function uploadFallbackMessage(fileName: string, status: number) {
  return status > 0
    ? `Não foi possível enviar “${fileName}” (erro ${status}).`
    : `O navegador não conseguiu ler ou enviar “${fileName}”. Confira se ele não foi movido, renomeado ou está só na nuvem, e selecione de novo.`;
}

// Statuses that mean "the proxy or connection cut this request", not "the
// server refused the file". 499 is nginx's client-closed code and has been
// seen reaching the browser on the second upload of a job.
const TRANSIENT_UPLOAD_STATUSES = new Set([0, 499, 502, 503, 504]);
const transientErrors = new WeakSet<object>();

type StoredUpload<T> = { value: T } | null;

type RetryOptions<T> = {
  retries?: number;
  delayMs?: number;
  /** Asks the server whether a "failed" upload was in fact stored. */
  reconcile?: () => Promise<StoredUpload<T>>;
};

async function retryTransientUpload<T>(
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

// The server drops control characters, normalizes the extension and cuts names
// at 170 to 176 characters, so names are compared without those parts.
const COMPARED_NAME_LENGTH = 170;

function comparableName(name: string) {
  const base = Array.from(name.split(/[\\/]/).pop() ?? name)
    .filter((character) => character > "\u001f" && character !== "\u007f")
    .join("")
    .trim()
    .replace(/\.(?:pdf|jpe?g|png|webp|docx|xlsx)$/i, "");
  return base.slice(0, COMPARED_NAME_LENGTH).trim().toLowerCase();
}

/**
 * Looks for an INPUT artifact of the job that matches the file (same size and
 * name) and that no other file of the page already claimed. Size alone is not
 * proof: scans from the same device often have files of equal size.
 */
function storedUploadReconciler(
  {
    file,
    jobId,
    claimedArtifactIds,
  }: { file: File; jobId: string; claimedArtifactIds: ReadonlySet<string> },
  signal: AbortSignal | undefined,
): () => Promise<StoredUpload<string>> {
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
      const expectedName = comparableName(file.name);
      const match = (body.job?.artifacts ?? []).find(
        (artifact) =>
          artifact.kind === "INPUT" &&
          typeof artifact.id === "string" &&
          !claimedArtifactIds.has(artifact.id) &&
          String(artifact.sizeBytes) === String(file.size) &&
          typeof artifact.originalName === "string" &&
          comparableName(artifact.originalName) === expectedName,
      );
      return match && typeof match.id === "string"
        ? { value: match.id }
        : null;
    } catch {
      return null;
    }
  };
}

type PdfInputUpload = {
  /** Artifacts already owned by another file of the same job. */
  claimedArtifactIds?: Set<string>;
  contentType: string;
  file: File;
  jobId: string;
  onProgress: (progress: number) => void;
  /** False stops at a dropped connection; proxy cuts are always retried. */
  retryDroppedConnection?: boolean;
  route?: "documents" | "files" | "images";
  signal?: AbortSignal;
};

/** Sends one input file and returns the id of the stored artifact. */
export async function uploadPdfInput(upload: PdfInputUpload) {
  const { claimedArtifactIds = new Set(), file, jobId, signal } = upload;
  const artifactId = await retryTransientUpload(
    () => sendPdfInput(upload),
    signal,
    { reconcile: storedUploadReconciler({ claimedArtifactIds, file, jobId }, signal) },
  );
  claimedArtifactIds.add(artifactId);
  return artifactId;
}

function parseUploadResponse(text: string) {
  try {
    return JSON.parse(text) as {
      artifactId?: unknown;
      error?: { message?: string };
    } | null;
  } catch {
    return null;
  }
}

function sendPdfInput({
  contentType,
  file,
  jobId,
  onProgress,
  retryDroppedConnection = true,
  route = "files",
  signal,
}: PdfInputUpload) {
  return new Promise<string>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api/pdf/jobs/${jobId}/${route}`);
    request.setRequestHeader("Content-Type", contentType);
    request.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    });
    request.addEventListener("load", () => {
      const body = parseUploadResponse(request.responseText);
      const succeeded = request.status >= 200 && request.status < 300;
      if (succeeded && typeof body?.artifactId === "string") {
        resolve(body.artifactId);
        return;
      }
      const message = body?.error?.message;
      const error = new PdfWorkspaceError(
        message ?? uploadFallbackMessage(file.name, request.status),
      );
      // An unreadable success is a response changed on the way: ask the job.
      if (!message && (succeeded || TRANSIENT_UPLOAD_STATUSES.has(request.status))) {
        transientErrors.add(error);
      }
      reject(error);
    });
    request.addEventListener("error", () => {
      const error = new PdfWorkspaceError(
        `A conexão foi interrompida ao enviar “${file.name}”.`,
      );
      if (retryDroppedConnection) transientErrors.add(error);
      reject(error);
    });
    bindPdfUploadAbort(request, signal, reject);
    request.send(file);
  });
}

/**
 * Deletes a draft that will not be used, so it stops counting against the
 * public limit of open jobs. Queued work already running is left alone by the
 * server, and an unreachable server lets the draft expire by itself.
 */
export async function discardPdfDraft(jobId: string) {
  try {
    await fetch(`/api/pdf/jobs/${jobId}`, { keepalive: true, method: "DELETE" });
  } catch {
    // The draft expires by itself.
  }
}
