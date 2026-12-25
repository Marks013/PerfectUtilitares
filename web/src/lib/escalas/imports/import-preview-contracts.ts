import type { EscalaEmployee, EscalaShift, WeeklyHours } from "../types";
import type { ImportSyncMissingRegistration } from "./import-sync-contracts";

export type ImportOptions = {
  startDate: string;
  defaultWeeklyHours: WeeklyHours;
  branchCode?: string;
  registrationCorrections?: ReadonlyMap<number, string>;
  sourceLines?: readonly number[];
  allowMissingEmployeeDetails?: boolean;
  fpre136WorkforceEmployeeLimit?: number;
  onLayoutRecognized?: (layout: "ESCALA_TEMPLATE" | "FPRE136") => void;
};
export type EscalaImportPreview = {
  employees: EscalaEmployee[];
  shifts: EscalaShift[];
  issues: { line: number; message: string; rejected?: true }[];
  totalRows: number;
  replacement?: {
    rejectedRows: number;
    invalidIdentityRows: number;
    fieldsById: Record<string, string[]>;
    missingRegistrations?: ImportSyncMissingRegistration[];
    paginationIssues?: { line: number; code: "PAGE_SEQUENCE" | "PAGE_HEADER" | "PAGE_CONTEXT"; message: string }[];
  };
  report?: { format: "FPRE136"; branchCode: string; branchName: string; sourceEmployees: number; otherBranchesExcluded: number; missingSchedule: number };
};
