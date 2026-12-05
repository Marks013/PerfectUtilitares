export type PollablePdfJob<TArtifact> = {
  artifacts: TArtifact[];
  errorCode: string | null;
  errorMessage: string | null;
  operation?: string;
  progress: number;
  status:
    | "DRAFT"
    | "QUEUED"
    | "RUNNING"
    | "SUCCEEDED"
    | "FAILED"
    | "CANCELLED"
    | "EXPIRED";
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

async function readJobStatus<TArtifact>(jobId: string, signal: AbortSignal) {
  const deadline = new AbortController();
  const timer = globalThis.setTimeout(() => deadline.abort(), STATUS_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`/api/pdf/jobs/${jobId}`, {
      cache: "no-store",
      signal: AbortSignal.any([signal, deadline.signal]),
    });
    if (response.status === 404 || response.status === 410) throw new PdfJobUnavailableError();
    const body = (await response.json()) as { job: PollablePdfJob<TArtifact> } | ApiError;
    return { response, body };
  } catch (error) {
    if (deadline.signal.aborted && !signal.aborted) {
      throw new TypeError("A consulta de status demorou demais.");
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
    try {
      const { response, body } = await readJobStatus<TArtifact>(jobId, signal);
      if (signal.aborted) throw abortError();
      if (!response.ok || !("job" in body)) {
        const message =
          (body as ApiError).error?.message ??
          "Não foi possível consultar o processamento.";
        if (response.status < 500 && response.status !== 408 && response.status !== 429) {
          throw new PdfWorkspaceError(message);
        }
        throw new TypeError(message);
      }

      consecutiveFailures = 0;
      onConnectionIssue(null);
      const outputs = body.job.artifacts.filter(isOutput);
      if (body.job.status === "SUCCEEDED") {
        if (!outputs.length) throw new PdfOutputMissingError();
        onUpdate(body.job, outputs);
        return outputs;
      }
      onUpdate(body.job, outputs);
      if (
        body.job.status === "FAILED" ||
        body.job.status === "CANCELLED" ||
        body.job.status === "EXPIRED"
      ) {
        throw new PdfWorkspaceError(
          body.job.errorMessage ??
            "Não foi possível concluir o processamento. Confira o arquivo e tente novamente.",
        );
      }
      if (body.job.status === "DRAFT") await onDraft?.();
      await wait(pollIntervalMs, signal);
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw abortError();
      if (!(error instanceof TypeError) && !(error instanceof SyntaxError)) {
        throw error;
      }

      consecutiveFailures += 1;
      if (consecutiveFailures >= 2) {
        onConnectionIssue(
          "Conexão com o servidor interrompida. Tentando reconectar sem cancelar o processamento…",
        );
      }
      await wait(Math.min(10_000, 1_000 * 2 ** (consecutiveFailures - 1)), signal);
    }
  }

  throw abortError();
}
