/** API contract shared by the Escalas backend and the turn catalog UI. */
export type TurnoClockMarks = readonly [string, string, string, string];

export type TurnoCatalogEntryDto = {
  code: number;
  markings: TurnoClockMarks;
  name: string;
  archived?: true;
  fromValidator?: true;
  validatorCodeText?: string;
  payrollLinkOnly?: true;
};

export type TurnoCatalogPageDto = {
  entries: TurnoCatalogEntryDto[];
  nextCursor: string | null;
  pageSize: number;
};

export type TurnoCatalogOptionDto = TurnoCatalogEntryDto & { unavailableReason?: string };

export type TurnoCatalogSyncSource = {
  workspaceId: string;
  expectedRevision: number;
  localShiftIds: string[];
};

export type TurnoCatalogSyncRequest = {
  action: "SYNC";
  sources: TurnoCatalogSyncSource[];
  /** Explicit confirmation for registering the selected references in the company catalog. */
  confirm: true;
};

export type TurnoCatalogSyncResult = {
  entries: TurnoCatalogEntryDto[];
  createdCount: number;
  unchangedCount: number;
};

export type TurnoSwapRequest = {
  workspaceId: string;
  expectedRevision: number;
  employeeId: string;
  catalogCode?: number;
  branchShiftId?: string;
  /** Remove exactly one saved manual period and recover its admitted base clock. */
  restoreReference?: true;
  effectiveFrom: string;
  /** Omit to keep the new clock in force until another change. */
  effectiveUntil?: string;
};

export type TurnoSwapPreviewRequest = TurnoSwapRequest & { action: "PREVIEW_SWAP" };

export type TurnoSwapApplyRequest = TurnoSwapRequest & {
  action: "APPLY_SWAP";
  previewId: string;
  confirm: true;
};

export type TurnoSwapAffectedDayDto = {
  date: string;
  previousShiftId: string | null;
  previousCatalogCode: number | null;
  nextShiftId: string;
  nextCatalogCode: number | null;
};

export type TurnoSwapPreservedDayDto = {
  date: string;
  reason: "LOCKED" | "MANUAL" | "ABSENCE" | "OFF" | "HOLIDAY" | "NO_SHIFT";
};

export type TurnoSwapPreviewDto = {
  previewId: string;
  workspaceId: string;
  expectedRevision: number;
  employeeId: string;
  registration: string;
  target: Omit<TurnoCatalogEntryDto, "code"> & { code: number | null };
  restoresReference?: true;
  effectiveFrom?: string;
  effectiveUntil?: string;
  continues?: boolean;
  affected: TurnoSwapAffectedDayDto[];
  preserved: TurnoSwapPreservedDayDto[];
  validationIssues: { code: string; message: string; date?: string }[];
  hasRemainingPlanErrors?: boolean;
  validationLevel: "FULL_SCHEDULE" | "NO_SCHEDULE";
  canApply: boolean;
};

/** A code an administrator can correct: payroll (1 to 1499) or Escalas catalog (1500 on). */
export type TurnoCatalogEditableEntry = {
  code: number;
  markings: TurnoClockMarks;
  source: "PAYROLL" | "CATALOG";
  archived?: true;
};

export type TurnoCatalogEditRequest = {
  code: number;
  nextCode: number;
  /** The clock the administrator was looking at; a concurrent change is rejected. */
  expectedMarkings: TurnoClockMarks;
  markings: TurnoClockMarks;
};

export type TurnoCatalogDeleteRequest = {
  code: number;
  /** The clock the administrator was looking at; a concurrent change is rejected. */
  expectedMarkings: TurnoClockMarks;
};

export type TurnoRegistryFilter = "ALL" | "PAYROLL" | "CATALOG" | "ARCHIVED";

export type TurnoRegistryPageDto = {
  entries: TurnoCatalogEditableEntry[];
  total: number;
  nextCursor: string | null;
};
