import type { ImportSyncCommand, ImportSyncPreview } from "@/lib/escalas/imports/import-sync-contracts";
import { isDate } from "@/lib/escalas/dates";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { ReplaceImport } from "./import-replacement-client";

export type ImportReplacementProps = {
  workspace: EscalaWorkspace;
  disabled: boolean;
  operationPending?: boolean;
  pendingSave?: boolean;
  onSave?: () => void;
  replaceImport: ReplaceImport;
};
export const layouts = {
  ESCALA_TEMPLATE: "Modelo de equipe",
  FPRE136: "Relatório de equipe FPRE136",
  FPHI105: "Relatório de afastamentos FPHI105",
  UNRECOGNIZED: "Formato não reconhecido",
};
export const dateLabel = (value: string) => value.split("-").reverse().join("/");
export const quantity = (value: number, singular: string, plural: string) => `${value} ${value === 1 ? singular : plural}`;
export const kindLabels = { WORK: "Trabalho", DUTY: "Presença", OFF: "Folga", ABSENCE: "Afastamento", HOLIDAY: "Feriado" };
export const fieldLabels: Record<string, string> = {
  name: "nome",
  sector: "setor",
  role: "cargo",
  registration: "matrícula",
  shiftIds: "referências de horário",
  activeFrom: "data de admissão",
  sex: "sexo cadastral",
  activeUntil: "fim do vínculo",
  weeklyHours: "carga semanal",
  maxConsecutiveSundays: "regra de domingos",
  sourceSchedule: "horário informado no relatório",
  scheduleMode: "tipo de horário",
  weeklyHoursMode: "origem da carga semanal",
};

export type RegistrationRows = NonNullable<ImportSyncPreview["missingRegistrations"]>;
export type RegistrationCorrections = NonNullable<ImportSyncCommand["registrationCorrections"]>;
export type EmployeeDetailRows = NonNullable<ImportSyncPreview["missingEmployeeDetails"]>;
export type EmployeeDetails = NonNullable<ImportSyncCommand["employeeDetails"]>;
export type DetailFields = Omit<EmployeeDetails[number], "registration">;

export function replacementDateErrors(start: string, end: string, bounds: { startDate: string; endDate: string }) {
  const check = (date: string, label: string) =>
    !date
      ? `Informe a data ${label}.`
      : !isDate(date)
        ? `Informe uma data ${label} real.`
        : date < bounds.startDate || date > bounds.endDate
          ? `Escolha a data ${label} entre ${dateLabel(bounds.startDate)} e ${dateLabel(bounds.endDate)}.`
          : undefined;
  const errors = { start: check(start, "inicial"), end: check(end, "final") };
  if (!errors.start && !errors.end) {
    if (end < start) errors.end = "A data final precisa ser igual ou posterior à data inicial.";
    else if (Date.parse(end) - Date.parse(start) > 41 * 86_400_000) errors.end = "Escolha uma data final que complete um intervalo de até 42 dias.";
  }
  return errors;
}

export type ReplacementFields = {
  file: File | null;
  coverage: boolean;
  confirmed: boolean;
  start: string;
  end: string;
  registrations: Record<number, string>;
  details: Record<string, DetailFields>;
};
