import {
  isAbortError,
  PdfOutputMissingError,
  PdfWorkspaceError,
  pollPdfJob,
  type PollablePdfJob,
} from "./pdf-job-polling";

const REQUEST_TIMEOUT_MS = 15_000;
const STATUSES = new Set(["DRAFT", "QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"]);

function readErrorMessage(body: unknown, fallback: string) {
  const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === "string" && message.trim() ? message : fallback;
}

function containsSubmittedOptions(saved: unknown, submitted: unknown): boolean {
  if (Object.is(saved, submitted)) return true;
  if (Array.isArray(submitted)) {
    return Array.isArray(saved) && saved.length === submitted.length &&
      submitted.every((value, index) => containsSubmittedOptions(saved[index], value));
  }
  if (!submitted || typeof submitted !== "object" || !saved || typeof saved !== "object" || Array.isArray(saved)) {
    return false;
  }
  const fields = saved as Record<string, unknown>;
  return Object.entries(submitted).every(([key, value]) => Object.hasOwn(fields, key) &&
    containsSubmittedOptions(fields[key], value));
}

async function requestEditingJob<TArtifact>(
  jobId: string,
  method: "GET" | "PATCH" | "POST",
  signal: AbortSignal | undefined,
  body?: string,
) {
  const deadline = new AbortController();
  const timer = globalThis.setTimeout(() => deadline.abort(), REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const fallback = method === "PATCH"
    ? "Não foi possível confirmar o salvamento. Suas alterações continuam nesta página. Tente novamente."
    : "Não foi possível confirmar o processamento. Tente novamente para consultar o mesmo trabalho.";
  try {
    requestSignal.throwIfAborted();
    const response = await fetch(`/api/pdf/jobs/${jobId}${method === "POST" ? "/queue" : ""}`, {
      method,
      ...(method === "GET" ? { cache: "no-store" } : {}),
      ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } }),
      signal: requestSignal,
    });
    const payload = await response.json().catch(() => null) as
      { job?: PollablePdfJob<TArtifact> & { id: string; options?: unknown } } | null;
    requestSignal.throwIfAborted();
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new PdfWorkspaceError("Não foi possível acessar este trabalho. Confira sua sessão e seu acesso.");
      }
      if (response.status === 410) throw new PdfWorkspaceError("Este trabalho expirou. Abra os arquivos novamente.");
      if (response.status === 404) throw new PdfWorkspaceError("Este trabalho não está disponível. Confira o acesso ou abra os arquivos novamente.");
      throw new PdfWorkspaceError(response.status >= 500 ? fallback : readErrorMessage(payload, fallback));
    }
    const job = payload?.job;
    if (job?.id !== jobId || !STATUSES.has(job.status) || !Number.isFinite(job.progress) || !Array.isArray(job.artifacts)) {
      throw new PdfWorkspaceError(fallback);
    }
    if (method === "PATCH" && (job.status !== "DRAFT" ||
      body === undefined || !containsSubmittedOptions(job.options, JSON.parse(body)))) {
      throw new PdfWorkspaceError(fallback);
    }
    return job;
  } catch (error) {
    signal?.throwIfAborted();
    throw error instanceof PdfWorkspaceError ? error : new PdfWorkspaceError(fallback);
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function savePdfEditingDraft(jobId: string, body: string, signal?: AbortSignal) {
  await requestEditingJob(jobId, "PATCH", signal, body);
}

export async function finishPdfEditingJob<TArtifact, TOutput extends TArtifact>({
  jobId,
  signal,
  prepareDraft,
  onCanWriteDraft,
  isOutput,
  onUpdate,
  onConnectionIssue,
}: {
  jobId: string;
  signal: AbortSignal;
  prepareDraft: () => Promise<void>;
  onCanWriteDraft: (canWrite: boolean) => void;
  isOutput: (artifact: TArtifact) => artifact is TOutput;
  onUpdate: (job: PollablePdfJob<TArtifact>, outputs: TOutput[]) => void;
  onConnectionIssue: (message: string | null) => void;
}) {
  let job = await requestEditingJob<TArtifact>(jobId, "GET", signal);
  // Decided only after the read: a failed one says nothing new and must not block saving.
  onCanWriteDraft(job.status === "DRAFT");
  if (job.status === "DRAFT") {
    await prepareDraft();
    onCanWriteDraft(false);
    try {
      job = await requestEditingJob<TArtifact>(jobId, "POST", signal);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error;
      // The server might have accepted the POST even if its response was lost.
      // A read can recover that job; never automatically retry the write.
      job = await requestEditingJob<TArtifact>(jobId, "GET", signal);
      if (job.status === "DRAFT") {
        onCanWriteDraft(true);
        throw error;
      }
    }
  }
  signal.throwIfAborted();
  if (job.status === "SUCCEEDED") {
    const outputs = job.artifacts.filter(isOutput);
    if (!outputs.length) throw new PdfOutputMissingError();
    onUpdate(job, outputs);
    return outputs;
  }
  if (job.status !== "QUEUED" && job.status !== "RUNNING") {
    if (job.status === "DRAFT") onCanWriteDraft(true);
    throw new PdfWorkspaceError(
      job.status === "EXPIRED"
        ? "Este trabalho expirou. Abra os arquivos novamente."
        : job.errorMessage ?? (job.status === "DRAFT"
          ? "O processamento não começou. Tente novamente sem sair da página."
          : "Este processamento terminou sem um arquivo. Abra os arquivos novamente para tentar de novo."),
    );
  }
  onUpdate(job, []);
  return pollPdfJob<TArtifact, TOutput>({
    jobId,
    signal,
    isOutput,
    onUpdate,
    onConnectionIssue,
    onDraft: async () => {
      onCanWriteDraft(true);
      throw new PdfWorkspaceError("O processamento voltou ao rascunho. Tente novamente sem sair da página.");
    },
  });
}
