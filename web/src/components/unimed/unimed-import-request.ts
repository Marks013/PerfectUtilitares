import { errorMessagesFromBody } from "@/components/unimed/form-utils";
import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from "./unimed-import-workspace-model";

export type ImportForm = {
  competency: string;
  beneficiaryFiles: File[];
  invoiceFiles: File[];
  addressFiles: File[];
  payrollLoanFiles: File[];
};

function competencyParts(competency: string) {
  const match = /^(\d{4})-(\d{2})$/.exec(competency);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  if (!match || year < 2020 || year > 2100 || month < 1 || month > 12) return null;
  return { year: match[1] as string, month: String(month) };
}

export function baseSelectionIssues({ competency, beneficiaryFiles, invoiceFiles, addressFiles }: ImportForm) {
  const files = [...beneficiaryFiles, ...invoiceFiles, ...addressFiles];
  const messages: string[] = [];
  if (!competencyParts(competency)) messages.push("Informe uma competência válida.");
  if (files.length === 0) messages.push("Selecione ao menos uma fonte para importar.");
  if (addressFiles.length > 1) messages.push("Selecione no máximo uma planilha XLSX de endereços.");
  if ([...beneficiaryFiles, ...invoiceFiles].some((file) => !file.name.toLowerCase().endsWith(".csv"))) {
    messages.push("Beneficiários e faturas aceitam somente arquivos CSV.");
  }
  if (addressFiles.some((file) => !file.name.toLowerCase().endsWith(".xlsx"))) {
    messages.push("Endereços aceitam somente uma planilha XLSX.");
  }
  if (beneficiaryFiles.length + invoiceFiles.length > MAX_FILES) {
    messages.push(`Use no máximo ${MAX_FILES} arquivos CSV por importação.`);
  }
  if (files.some((file) => file.size > MAX_FILE_BYTES)) messages.push("Cada arquivo deve ter no máximo 10 MB.");
  if (files.reduce((total, file) => total + file.size, 0) > MAX_TOTAL_BYTES) {
    messages.push("O conjunto de arquivos deve ter no máximo 20 MB.");
  }
  return messages;
}

export function payrollLoanSelectionIssues({ competency, payrollLoanFiles }: ImportForm) {
  const messages: string[] = [];
  if (!competencyParts(competency)) messages.push("Informe uma competência válida.");
  if (payrollLoanFiles.length !== 1) messages.push("Selecione uma planilha XLSX de empréstimo consignado.");
  if (payrollLoanFiles.some((file) => !file.name.toLowerCase().endsWith(".xlsx"))) {
    messages.push("Empréstimo consignado aceita somente planilha XLSX.");
  }
  if (payrollLoanFiles.some((file) => file.size > MAX_FILE_BYTES)) {
    messages.push("A planilha de empréstimo deve ter no máximo 10 MB.");
  }
  return messages;
}

function competencyData(competency: string) {
  const data = new FormData();
  const parts = competencyParts(competency);
  if (!parts) return data;
  data.append("year", parts.year);
  data.append("month", parts.month);
  return data;
}

export function baseImportData({ competency, beneficiaryFiles, invoiceFiles, addressFiles }: ImportForm) {
  const data = competencyData(competency);
  for (const file of beneficiaryFiles) data.append("beneficiaryFiles", file, file.name);
  for (const file of invoiceFiles) data.append("invoiceFiles", file, file.name);
  if (addressFiles[0]) data.append("addressFile", addressFiles[0], addressFiles[0].name);
  return data;
}

export function payrollLoanImportData({ competency, payrollLoanFiles }: ImportForm) {
  const data = competencyData(competency);
  if (payrollLoanFiles[0]) data.append("payrollLoanFile", payrollLoanFiles[0], payrollLoanFiles[0].name);
  return data;
}

export class UploadError extends Error {
  constructor(readonly messages: string[]) {
    super(messages[0]);
  }
}

type UploadOptions = {
  signal: AbortSignal;
  /** 0 to 99 while the file is being sent; 100 once the server is validating it. */
  onProgress: (progress: number) => void;
  rejected: string;
  disconnected: string;
};

/** XMLHttpRequest instead of fetch: fetch does not report upload progress. */
export function uploadImport<Result>(url: string, data: FormData, { signal, onProgress, rejected, disconnected }: UploadOptions) {
  return new Promise<Result>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", url);
    request.responseType = "json";
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
    });
    request.upload.addEventListener("load", () => onProgress(100));
    request.addEventListener("load", () => {
      const body = request.response as { import?: Result; error?: { message?: string; details?: unknown } } | null;
      if (request.status >= 200 && request.status < 300 && body?.import) resolve(body.import);
      else reject(new UploadError(errorMessagesFromBody(body?.error ? body : null, rejected)));
    });
    request.addEventListener("error", () => reject(new UploadError([disconnected])));
    request.addEventListener("abort", () => reject(new UploadError([disconnected])));
    signal.addEventListener("abort", () => request.abort(), { once: true });
    request.send(data);
  });
}
