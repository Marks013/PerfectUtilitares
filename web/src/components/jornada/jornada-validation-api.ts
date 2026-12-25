import { readResponseErrorMessage } from "@/lib/api/response-error-message";
import { downloadBlob } from "../shared/download-blob";
import type { AuthorizedJornadaException, BatchOptions, BatchReport, HistoryRecord, PdfExportEntry } from "./jornada-validation-form-model";

export async function getErrorMessage(response: Response) {
  if (response.status === 429) return "Aguarde alguns instantes antes de tentar novamente.";
  if (response.status >= 500) return "O serviço está indisponível. Tente novamente em instantes.";
  return readResponseErrorMessage(response, "Não foi possível concluir a operação. Tente novamente.");
}

export async function fetchHistory() {
  const response = await fetch("/api/jornada/historico");
  if (!response.ok) {
    throw new Error(await getErrorMessage(response));
  }
  return (await response.json()) as HistoryRecord[];
}

export async function fetchOwnJornadaExceptions() {
  const response = await fetch("/api/jornada/excecoes?scope=mine");
  if (!response.ok) {
    throw new Error(await getErrorMessage(response));
  }
  return (await response.json()) as AuthorizedJornadaException[];
}

export async function downloadPdf(entries: PdfExportEntry[], signal?: AbortSignal) {
  const response = await fetch("/api/jornada/historico/exportar", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entries }),
    signal,
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response));
  }

  const blob = await response.blob();
  signal?.throwIfAborted();
  downloadBlob(blob, "alteracao-de-jornada.pdf");
}

export async function clearOwnHistory() {
  const response = await fetch("/api/jornada/historico?scope=mine", {
    method: "DELETE",
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response));
  }

  return (await response.json()) as { deletedCount: number };
}

export async function deleteSelectedHistory(ids: string[]) {
  const response = await fetch("/api/jornada/historico?scope=selected", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response));
  }

  return (await response.json()) as { deletedCount: number };
}

export async function validateBatchSpreadsheet(options: BatchOptions, signal?: AbortSignal) {
  const formData = createBatchFormData(options);

  const response = await fetch("/api/jornada/validar-lote", {
    method: "POST",
    body: formData,
    signal,
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response));
  }

  return (await response.json()) as BatchReport;
}

function createBatchFormData({ file, validarPeriodos, validarJornada, validarIntervalos, usarHorariosAgrupados }: BatchOptions) {
  const formData = new FormData();
  formData.set("file", file);
  formData.set("validarPeriodos", String(validarPeriodos));
  formData.set("validarJornada", String(validarJornada));
  formData.set("validarIntervalos", String(validarIntervalos));
  formData.set("usarHorariosAgrupados", String(usarHorariosAgrupados));
  return formData;
}

export async function downloadBatchReportPdf({ pdfDetalhado, ...options }: BatchOptions & { pdfDetalhado: boolean }, signal?: AbortSignal) {
  const formData = createBatchFormData(options);
  formData.set("formato", "pdf");
  formData.set("pdfDetalhado", String(pdfDetalhado));

  const response = await fetch("/api/jornada/validar-lote", {
    method: "POST",
    body: formData,
    signal,
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response));
  }

  const blob = await response.blob();
  signal?.throwIfAborted();
  downloadBlob(blob, "relatorio-validacao-jornada.pdf");
}
