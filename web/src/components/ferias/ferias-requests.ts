import { analysisSchema, type FeriasAnalysis, type FeriasChoice, readResponseError } from "./ferias-contract";

export type FeriasOperation = "analisar" | "exportar";
export type FeriasRequest = {
  operation: FeriasOperation;
  file: File;
  choices: FeriasChoice[];
  revision?: string;
  signal: AbortSignal;
};

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** The server said no, with the text to show. */
export class FeriasRefusal extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function requestFerias({
  operation,
  file,
  choices,
  revision,
  signal,
}: FeriasRequest): Promise<{ operation: "analisar"; analysis: FeriasAnalysis } | { operation: "exportar"; blob: Blob }> {
  const body = new FormData();
  body.set("file", file);
  body.set("choices", JSON.stringify(choices));
  if (operation === "exportar" && revision) body.set("revision", revision);
  const response = await fetch(`/api/admin/ferias/${operation}`, { method: "POST", body, signal, cache: "no-store" });
  if (!response.ok) throw new FeriasRefusal(await readResponseError(response), response.status);
  if (operation === "analisar") {
    const parsed = analysisSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error("invalid-response");
    return { operation, analysis: parsed.data };
  }
  if (!response.headers.get("content-type")?.includes(XLSX_TYPE)) throw new Error("invalid-download");
  const blob = await response.blob();
  if (!blob.size) throw new Error("empty-download");
  return { operation, blob };
}
