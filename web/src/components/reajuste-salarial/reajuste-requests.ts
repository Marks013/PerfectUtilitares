import type { EventAdjustmentReport } from "@/lib/reajuste-salarial/event-adjustment-types";
import type { SalaryRevisionAnalysis } from "@/lib/reajuste-salarial/salary-revision-types";

const SESSION_URL = "/api/reajuste-salarial/access/session";
const EVENTS_URL = "/api/reajuste-salarial/eventos/analisar";

type ErrorBody = { error?: { message?: string; details?: Array<{ message?: string }> } };

/** A refused or failed call, with the lines to show. */
class ReajusteFailure extends Error {
  constructor(readonly messages: string[]) {
    super(messages.join(" "));
  }
}

export const failureMessages = (error: unknown, fallback: string) =>
  error instanceof ReajusteFailure ? error.messages : [fallback];

function serverMessages(body: ErrorBody, missing: string) {
  const details = body.error?.details?.map((item) => item.message).filter((item): item is string => Boolean(item)) ?? [];
  return [body.error?.message ?? missing, ...details];
}

export async function unlockReajuste(password: string) {
  const offline = "Falha de conexão. Verifique sua internet e tente novamente.";
  const response = await fetch(SESSION_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  }).catch(() => {
    throw new ReajusteFailure([offline]);
  });
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as ErrorBody | null;
  throw new ReajusteFailure([
    response.status >= 500
      ? "O acesso está indisponível. Tente novamente em instantes ou fale com o administrador."
      : (body?.error?.message ?? "Não foi possível liberar o módulo. Confira a senha e tente novamente."),
  ]);
}

export async function lockReajuste() {
  const response = await fetch(SESSION_URL, { method: "DELETE" }).catch(() => {
    throw new ReajusteFailure(["Falha de conexão. Verifique sua internet antes de tentar bloquear o módulo novamente."]);
  });
  if (!response.ok) throw new ReajusteFailure(["Não foi possível bloquear o módulo. Tente novamente."]);
}

export async function analyzeSalaryEvents({ data, signal }: { data: FormData; signal: AbortSignal }) {
  const response = await fetch(EVENTS_URL, { method: "POST", body: data, signal });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as ErrorBody;
    throw new ReajusteFailure(serverMessages(body, "Não foi possível apurar os eventos."));
  }
  return ((await response.json()) as { report: EventAdjustmentReport }).report;
}

export async function analyzeSalaryRevision({ file, signal }: { file: File; signal: AbortSignal }) {
  const data = new FormData();
  data.set("file", file, file.name);
  const response = await fetch("/api/reajuste-salarial/reajuste/analisar", { method: "POST", body: data, signal });
  if (!response.ok) {
    throw new ReajusteFailure(readFailure(await response.text(), "Falha no processamento.", "Falha no processamento. Tente novamente."));
  }
  return ((await response.json()) as { analysis: SalaryRevisionAnalysis }).analysis;
}

function readFailure(text: string, missing: string, unreadable: string) {
  try {
    return serverMessages(JSON.parse(text) as ErrorBody, missing);
  } catch {
    return [unreadable];
  }
}

function downloadName(header: string | null, fallback: string) {
  const encoded = header?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) return decodeURIComponent(encoded);
  return header?.match(/filename="?([^";]+)"?/i)?.[1] ?? fallback;
}

export type PdfUpload = {
  url: string;
  data: FormData;
  signal: AbortSignal;
  fallbackName: string;
  messages: { missing: string; unreadable: string; offline: string };
  /** Percentage of the upload already sent. */
  onProgress: (progress: number) => void;
  onSent: () => void;
};

/** Sends the files and waits for the report. XHR because fetch has no upload progress. */
export function uploadForPdf({ url, data, signal, fallbackName, messages, onProgress, onSent }: PdfUpload) {
  return new Promise<{ blob: Blob; fileName: string }>((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    request.open("POST", url);
    request.responseType = "blob";
    request.upload.addEventListener("progress", (event) => {
      if (!signal.aborted && event.lengthComputable) onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
    });
    request.upload.addEventListener("load", () => {
      if (!signal.aborted) onSent();
    });
    request.addEventListener("load", async () => {
      const blob = request.response as Blob;
      const contentType = request.getResponseHeader("content-type") ?? "";
      if (request.status >= 200 && request.status < 300 && contentType.includes("application/pdf")) {
        resolve({ blob, fileName: downloadName(request.getResponseHeader("content-disposition"), fallbackName) });
        return;
      }
      reject(new ReajusteFailure(readFailure(await blob.text().catch(() => ""), messages.missing, messages.unreadable)));
    });
    request.addEventListener("error", () => reject(new ReajusteFailure([messages.offline])));
    request.addEventListener("abort", () => reject(new DOMException("Cancelado", "AbortError")));
    request.addEventListener("loadend", () => signal.removeEventListener("abort", abort));
    signal.addEventListener("abort", abort);
    request.send(data);
  });
}
