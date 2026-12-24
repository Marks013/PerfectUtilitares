import type { EscalaDisplayOrder } from "@/lib/escalas/presentation/order";
import type { EscalaExportMode } from "@/lib/escalas/presentation/presentation";
import type { ClosedHolidayRestCommand } from "@/lib/escalas/holidays/holiday-rest-approval";
import type { EscalaEmployee, EscalaInput, EscalaValidation } from "@/lib/escalas/types";
import type { EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import type { AbsenceCommand } from "../workspace/workspace-team-actions";
import type { prepareRosterBulkWork, RosterBulkMode } from "./roster-bulk-model";

export type BulkSelection = {
  source: EscalaInput;
  mode: RosterBulkMode;
  employeeId?: string;
  dates: string[];
  review?: boolean;
  work?: ReturnType<typeof prepareRosterBulkWork>;
  error?: string;
};

export type RosterProps = {
  input: EscalaInput;
  validation: EscalaValidation | null;
  disabled: boolean;
  canUnlock: boolean;
  onChange: (input: EscalaInput) => void;
  canSetFixedRest?: boolean;
  managedTeam?: boolean;
  published?: boolean;
  workforceSyncRequired?: boolean;
  openEndedAbsenceEmployeeIds?: readonly string[];
  order?: EscalaDisplayOrder;
  onOrderChange?: (order: EscalaDisplayOrder) => void;
  review?: EscalaRecoveryRequest;
  mode?: EscalaExportMode;
  onModeChange?: (mode: EscalaExportMode) => void;
  onReviewEmployee?: (employeeId: string) => void;
  onUndo?: (previous: EscalaInput, applied: EscalaInput) => Promise<boolean>;
  active?: boolean;
  onSwap?: (employee: EscalaEmployee, effectiveFrom: string) => void;
  swapDisabled?: boolean;
  hoursDate?: string;
  onHoursDateChange?: (date: string) => void;
  changeAbsence?: (command: AbsenceCommand) => Promise<boolean>;
  legacyAbsenceDays?: readonly [employeeId: string, date: string][];
  absenceEditDisabled?: boolean;
  onGlobalAbsenceChanged?: () => void;
  workspaceId?: string;
  revision?: number;
  holidayHoursEditDisabled?: boolean;
  changeClosedHolidayRest?: (command: ClosedHolidayRestCommand) => void;
};

export type TrainingDays = ReadonlyMap<
  string,
  { readonly day: NonNullable<EscalaInput["trainingTransfers"]>[number]["days"][number]; readonly branchCode: string }
>;
