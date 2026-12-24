import { readUnimedEmailFailure, type UnimedEmailFeedbackError } from "@/lib/unimed/email-feedback";
import type { DocumentJobResponse, UnimedCalculationApiResponse, UnimedCalculationRequest } from "./unimed-calculation-types";
import { readApiError, readDocumentApiError, waitForDocumentPoll } from "./unimed-calculation-utils";

const post = (body: unknown, signal?: AbortSignal): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
  signal,
});

export async function requestUnimedCalculation(input: UnimedCalculationRequest, signal: AbortSignal) {
  const failed = "Não foi possível concluir o cálculo. Tente novamente.";
  const response = await fetch("/api/unimed/calculation", post(input, signal)).catch(() => {
    throw new Error(failed);
  });
  if (!response.ok) {
    throw new Error(await readApiError(response, response.status === 503 ? "Serviço indisponível. Tente calcular novamente." : undefined));
  }
  return (await response.json().catch(() => {
    throw new Error(failed);
  })) as UnimedCalculationApiResponse;
}

export class UnimedEmailFailure extends Error {
  constructor(readonly feedback: UnimedEmailFeedbackError) {
    super(feedback.message);
  }
}

export async function sendUnimedCoparticipationEmail(input: { beneficiaryId: string; idempotencyKey: string }) {
  try {
    const response = await fetch("/api/unimed/email", post({ ...input, confirmed: true }));
    if (!response.ok) throw new UnimedEmailFailure(await readUnimedEmailFailure(response));
    const { sent } = (await response.json()) as { sent: { recipients: number; rejectedRecipients: number } };
    return sent;
  } catch (error) {
    if (error instanceof UnimedEmailFailure) throw error;
    throw new UnimedEmailFailure({
      message:
        "Não foi possível receber a confirmação do envio. Confira sua conexão e peça ao administrador para verificar a entrega antes de iniciar outro envio.",
    });
  }
}

export type UnimedDocumentRequest = {
  beneficiaryId: string;
  dependentIds: string[];
  manualDependents: Array<{ clientId: string; fullName: string; cpf: string }>;
  reasonCode: number;
  confirmed: true;
};

/** Queues the PDF and waits for it, reporting the server's progress. */
export async function generateUnimedPdf(input: UnimedDocumentRequest, signal: AbortSignal, onProgress: (progress: number) => void) {
  const response = await fetch("/api/unimed/documents", post(input, signal));
  if (response.status !== 202) {
    throw new Error(await readDocumentApiError(response, "Não foi possível gerar o documento. Tente novamente."));
  }
  const queued = (await response.json().catch(() => null)) as DocumentJobResponse | null;
  if (!queued?.job?.id) throw new Error("O servidor não confirmou a fila de geração do PDF. Tente novamente.");
  onProgress(Math.max(1, queued.job.progress));

  for (let attempt = 0; attempt < 195; attempt += 1) {
    await waitForDocumentPoll(1_000, signal);
    const status = await fetch(`/api/unimed/documents/${queued.job.id}`, { cache: "no-store", signal });
    if (status.status === 200) {
      onProgress(96);
      const contentType = status.headers.get("Content-Type") ?? "";
      if (!contentType.toLowerCase().startsWith("application/pdf")) throw new Error("O servidor não devolveu um PDF válido.");
      const blob = await status.blob();
      if (blob.size < 5) throw new Error("O PDF gerado está vazio ou incompleto.");
      return blob;
    }
    if (status.status !== 202) throw new Error(await readDocumentApiError(status, "Não foi possível concluir a geração do PDF."));
    const pending = (await status.json().catch(() => null)) as DocumentJobResponse | null;
    onProgress(Math.max(1, Math.min(99, Number(pending?.job?.progress) || 0)));
  }
  throw new Error("A geração do PDF demorou mais do que o esperado.");
}
