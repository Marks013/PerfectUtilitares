import { SalaryAdjustmentError, type SalaryAdjustmentErrorCode } from "@/lib/reajuste-salarial/errors";
import type { SalaryAdjustmentDiagnostic } from "@/lib/reajuste-salarial/types";
import { XlsxSecurityError } from "@/lib/spreadsheets/xlsx-security";
import { UnimedImportValidationError } from "@/lib/unimed/importer";

/** Falha da própria thread (fila, prazo, memória ou queda), nunca do arquivo enviado. */
export class ProcessingWorkerError extends Error {
  constructor(
    readonly reason: "busy" | "timeout" | "memory" | "crashed",
    cause?: unknown,
  ) {
    super(`Processamento em segundo plano não concluído: ${reason}.`, { cause });
    this.name = "ProcessingWorkerError";
  }
}

type DomainDetails =
  | { kind: "salary"; code: SalaryAdjustmentErrorCode; diagnostics: SalaryAdjustmentDiagnostic[]; status: 400 | 413 }
  | { kind: "xlsx"; reason: string }
  | { kind: "unimed"; code: UnimedImportValidationError["code"] };

/** Erro da tarefa em formato que atravessa a thread: a classe se perde na cópia. */
export type TaskFailure = { name: string; message: string; stack?: string; stage: string; domain?: DomainDetails };
export type TaskReply = { ok: true; value: unknown } | { ok: false; failure: TaskFailure };

const stages = new WeakMap<object, string>();

/** Etapa em que a tarefa falhou, para os registros de monitoramento. */
export function processingStageOf(error: unknown) {
  return typeof error === "object" && error !== null ? stages.get(error) : undefined;
}

function domainDetails(error: unknown): DomainDetails | undefined {
  if (error instanceof SalaryAdjustmentError) return { kind: "salary", code: error.code, diagnostics: error.diagnostics, status: error.status };
  if (error instanceof XlsxSecurityError) return { kind: "xlsx", reason: error.reason };
  if (error instanceof UnimedImportValidationError) return { kind: "unimed", code: error.code };
  return undefined;
}

export function describeTaskFailure(error: unknown, stage: string): TaskFailure {
  const known = error instanceof Error ? error : new Error(String(error));
  return { name: known.name, message: known.message, stack: known.stack, stage, domain: domainDetails(error) };
}

function rebuild({ name, message, stack, domain }: TaskFailure): Error {
  if (domain?.kind === "salary") return new SalaryAdjustmentError(domain.code, message, domain.diagnostics, domain.status);
  if (domain?.kind === "xlsx") return new XlsxSecurityError(domain.reason);
  if (domain?.kind === "unimed") return new UnimedImportValidationError(domain.code, message);
  const error = new Error(message);
  error.name = name;
  error.stack = stack;
  return error;
}

export function reviveTaskFailure(failure: TaskFailure) {
  const error = rebuild(failure);
  stages.set(error, failure.stage);
  return error;
}
