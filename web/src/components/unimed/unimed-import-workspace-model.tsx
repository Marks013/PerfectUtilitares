"use client";

export const MAX_FILES = 50;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

export type PublishResult = {
  idempotent: boolean;
  competencyId: string;
  batchId: string;
  ready: boolean;
  missingSources: string[];
  summary: {
    beneficiaries: number;
    invoiceItems: number;
    addresses: number;
    branches: number;
    skippedRows: number;
    warnings: {
      unmatchedInvoiceItems: number;
      unmatchedDependents: number;
      ambiguousPlanCodes: number;
    };
    warningDetails?: {
      unmatchedInvoiceItems: Array<{
        sourceKey: string;
        branchCode: string;
        beneficiaryName: string;
        category: "HOLDER" | "DEPENDENT";
        itemDescription: string;
        reason: string;
      }>;
      unmatchedDependents: Array<{
        sourceKey: string;
        branchCode: string;
        fullName: string;
        reason: string;
      }>;
      ambiguousPlanCodes: Array<{
        sourceKey: string;
        branchCode: string;
        fullName: string;
        planCodes: string[];
      }>;
    };
    information: {
      addressOnlyRows: number;
    };
  };
};

export type PayrollLoanResult = {
  idempotent: boolean;
  competencyId: string;
  batchId: string;
  summary: {
    payrollLoans: number;
    totalInstallmentAmount: number;
    matchedByCpf: number;
    matchedByRegistration: number;
    unmatched: number;
    warnings: number;
    sourceSheet: string;
  };
};

export type RequestState<Result> =
  | { status: "idle"; progress: 0 }
  | { status: "uploading"; progress: number }
  | { status: "processing"; progress: 100 }
  | { status: "success"; progress: 100; result: Result }
  | { status: "error"; progress: 0; messages: string[] };

export type ImportState = RequestState<PublishResult>;
export type ConfirmationTarget = "base" | "payrollLoan";

export function fileKey(file: File) {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

export function mergeFiles(current: File[], incoming: File[]) {
  const files = new Map(current.map((file) => [fileKey(file), file]));
  incoming.forEach((file) => {
    files.set(fileKey(file), file);
  });
  return [...files.values()];
}

export function selectedMonthLabel(value: string) {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return "não informada";
  return `${match[2]}/${match[1]}`;
}
