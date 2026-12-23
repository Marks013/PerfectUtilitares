import type { WorkforceEmployeeDetails, WorkforceImportPreview, WorkforceImportPurpose, WorkforceRegistrationCorrection } from "./workforce-panel-client";

export type ImportReview = {
  sequence: number;
  file: File;
  purpose: WorkforceImportPurpose;
  corrections: WorkforceRegistrationCorrection[];
  employeeDetails: WorkforceEmployeeDetails[];
  sourceCompanyCode?: string;
  preview: WorkforceImportPreview;
};

export const reportHint: Record<WorkforceImportPurpose, string> = {
  EMPLOYEES: "Relatório FPRE136 em CSV, até 512 KB.",
  ABSENCES: "FPHI105 em CSV, até 512 KB. Inclua as filiais no mesmo arquivo, mantendo o código oficial da empresa vinculada.",
  DEMOGRAPHICS: "FPRE129 em CSV, até 512 KB. Atualiza o sexo cadastral de colaboradores encontrados na mesma filial.",
};
export const employeeDetailsKey = ({ branchCode, registration }: Pick<WorkforceEmployeeDetails, "branchCode" | "registration">) =>
  JSON.stringify([branchCode, registration]);

export type ImportFields = {
  file: File | undefined;
  typedCompanyCode: string;
  corrections: Record<number, string>;
  employeeDetails: Record<string, WorkforceEmployeeDetails>;
  confirmed: boolean;
  confirmedRemovals: boolean;
  dismissalDays: Record<string, string>;
};
export const emptyImport: ImportFields = {
  file: undefined,
  typedCompanyCode: "",
  corrections: {},
  employeeDetails: {},
  confirmed: false,
  confirmedRemovals: false,
  dismissalDays: {},
};
