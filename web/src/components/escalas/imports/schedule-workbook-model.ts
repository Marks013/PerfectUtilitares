import type { ScheduleWorkbookAbsenceRequest, ScheduleWorkbookDiagnostics } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import type { AbsenceDraft } from "./schedule-workbook-absence-review";

export type ImportError = { message: string; diagnostics?: ScheduleWorkbookDiagnostics; fileProblem?: boolean; focusAlert?: boolean; rateLimited?: boolean };
export type AbsenceReview = {
  requests: ScheduleWorkbookAbsenceRequest[];
  warnings?: ScheduleWorkbookDiagnostics;
  missingPeople?: ScheduleWorkbookDiagnostics;
};

export type WorkbookFields = {
  file: File | undefined;
  replaceManualClockLines: number[];
  clockChangeFrom: string;
  removeSavedClocks: boolean;
  partial: boolean;
  confirmed: boolean;
  identityFor: string | undefined;
  absenceDrafts: Record<string, AbsenceDraft>;
};
export const emptyWorkbookFields: WorkbookFields = {
  file: undefined,
  replaceManualClockLines: [],
  clockChangeFrom: "",
  removeSavedClocks: false,
  partial: false,
  confirmed: false,
  identityFor: undefined,
  absenceDrafts: {},
};

export function workbookFailureMessage(action: "PREVIEW" | "APPLY", status?: number): string {
  if (status === 401) return "Entre novamente para continuar.";
  if (status === 403) return "Você não pode importar neste rascunho. Peça acesso à administração.";
  if (status === 409) return "Não foi possível confirmar esta versão do rascunho. Reabra-o e confira a planilha de novo.";
  if (status === 413) return "A planilha passa de 512 KB. Salve um arquivo menor e selecione-o novamente.";
  return action === "APPLY"
    ? "Não foi possível confirmar a importação. Reabra o rascunho e confira se as mudanças foram salvas."
    : "Não foi possível conferir a planilha. Tente novamente.";
}
