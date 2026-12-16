const JOB_STATUSES = ["DRAFT", "QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"] as const;
const validJobStatuses = new Set<string>(JOB_STATUSES);
const MAX_RETRY_AFTER_MS = 60_000;

export type PollablePdfJob<TArtifact> = {
  artifacts: TArtifact[];
  errorCode: string | null;
  errorMessage: string | null;
  operation?: string;
  progress: number;
  status: (typeof JOB_STATUSES)[number];
};

type ApiError = { error?: { message?: string } };
const STATUS_REQUEST_TIMEOUT_MS = 15_000;

export class PdfWorkspaceError extends Error {}

export class PdfOutputMissingError extends PdfWorkspaceError {
  constructor() {
    super(
      "Não conseguimos concluir este arquivo. Abra-o novamente e tente outra vez. Se o problema continuar, fale com o suporte.",
    );
    this.name = "PdfOutputMissingError";
  }
}

export class PdfJobUnavailableError extends PdfWorkspaceError {
  constructor() {
    super("Este processamento não está mais disponível. Inicie outro com os arquivos desejados.");
    this.name = "PdfJobUnavailableError";
  }
}

class PdfPollingRetryError extends Error {
  constructor(readonly retryAfterMs = 0) {
    super("Resposta temporariamente indisponível.");
  }
}

function retryAfterMs(response: Response) {
  const header = response.headers.get("Retry-After");
  if (!header) return 0;
  const milliseconds = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isFinite(milliseconds) ? Math.max(0, Math.min(MAX_RETRY_AFTER_MS, milliseconds)) : 0;
}

async function fetchPdfJobResponse<TArtifact>(jobId: string, signal: AbortSignal) {
  const response = await fetch(`/api/pdf/jobs/${jobId}`, { cache: "no-store", signal }).catch(error => {
    if (signal.aborted || isAbortError(error)) throw abortError();
    if (error instanceof TypeError) throw new PdfPollingRetryError();
    throw error;
  });
  if (response.status === 404 || response.status === 410) throw new PdfJobUnavailableError();
  const body = await response.json().catch(() => null) as { job?: PollablePdfJob<TArtifact> } & ApiError | null;
  signal.throwIfAborted();
  if (!response.ok) {
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      throw new PdfPollingRetryError(retryAfterMs(response));
    }
    const fallback = response.status === 401 || response.status === 403
      ? "Não foi possível consultar este processamento. Confira sua sessão e seu acesso."
      : "Não foi possível consultar o processamento.";
    throw new PdfWorkspaceError(body?.error?.message ?? fallback);
  }
  const job = body?.job;
  if (!job || !validJobStatuses.has(job.status) || !Number.isFinite(job.progress) || !Array.isArray(job.artifacts)) {
    throw new PdfPollingRetryError();
  }
  return job;
}

function abortError() {
  return new DOMException("Operação cancelada.", "AbortError");
}

export function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(abortError());
    };
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchPdfJob<TArtifact>(jobId: string, signal: AbortSignal) {
  const deadline = new AbortController();
  const timer = globalThis.setTimeout(() => deadline.abort(), STATUS_REQUEST_TIMEOUT_MS);
  try {
    return await fetchPdfJobResponse<TArtifact>(jobId, AbortSignal.any([signal, deadline.signal]));
  } catch (error) {
    if (deadline.signal.aborted && !signal.aborted) {
      throw new PdfPollingRetryError();
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function pollPdfJob<TArtifact, TOutput extends TArtifact>({
  isOutput,
  jobId,
  onConnectionIssue,
  onDraft,
  onUpdate,
  pollIntervalMs = 1_000,
  signal,
}: {
  isOutput: (artifact: TArtifact) => artifact is TOutput;
  jobId: string;
  onConnectionIssue: (message: string | null) => void;
  onDraft?: () => Promise<void>;
  onUpdate: (job: PollablePdfJob<TArtifact>, outputs: TOutput[]) => void;
  pollIntervalMs?: number;
  signal: AbortSignal;
}) {
  let consecutiveFailures = 0;

  while (!signal.aborted) {
    let job: PollablePdfJob<TArtifact>;
    try {
      job = await fetchPdfJob<TArtifact>(jobId, signal);
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw abortError();
      if (!(error instanceof PdfPollingRetryError)) throw error;

      consecutiveFailures += 1;
      if (consecutiveFailures === 2) {
        onConnectionIssue(
          "Conexão com o servidor interrompida. Tentando reconectar sem cancelar o processamento…",
        );
      }
      const backoff = Math.min(10_000, 1_000 * 2 ** (consecutiveFailures - 1));
      await wait(Math.max(backoff, error.retryAfterMs), signal);
      continue;
    }

    if (consecutiveFailures >= 2) onConnectionIssue(null);
    consecutiveFailures = 0;
    const outputs = job.artifacts.filter(isOutput);
    if (job.status === "SUCCEEDED") {
      if (!outputs.length) throw new PdfOutputMissingError();
      onUpdate(job, outputs);
      return outputs;
    }
    onUpdate(job, outputs);
    if (job.status === "FAILED" || job.status === "CANCELLED" || job.status === "EXPIRED") {
      throw new PdfWorkspaceError(job.errorMessage ?? "Não foi possível concluir o processamento. Confira o arquivo e tente novamente.");
    }
    if (job.status === "DRAFT") await onDraft?.();
    await wait(pollIntervalMs, signal);
  }

  throw abortError();
}
