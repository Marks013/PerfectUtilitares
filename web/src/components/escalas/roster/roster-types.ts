import type { EscalaDisplayOrder } from "@/lib/escalas/presentation/order";
import type { buildEscalaSchedule, EscalaExportMode } from "@/lib/escalas/presentation/presentation";
import type { ClosedHolidayRestCommand } from "@/lib/escalas/holidays/holiday-rest-approval";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaValidation } from "@/lib/escalas/types";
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

/** O que a sessão pode mudar na grade aberta. */
export type RosterPermissions = {
  canUnlock: boolean;
  canSetFixedRest?: boolean;
  managedTeam?: boolean;
  published?: boolean;
  workforceSyncRequired?: boolean;
};
/** O que a grade mostra e a ordem, controlados por quem a abriu. */
export type RosterDisplay = {
  mode?: EscalaExportMode;
  onModeChange?: (mode: EscalaExportMode) => void;
  order?: EscalaDisplayOrder;
  onOrderChange?: (order: EscalaDisplayOrder) => void;
  hoursDate?: string;
  onHoursDateChange?: (date: string) => void;
  review?: EscalaRecoveryRequest;
};
export type RosterAbsences = {
  openEnded?: readonly string[];
  legacyDays?: readonly [employeeId: string, date: string][];
  change?: (command: AbsenceCommand) => Promise<boolean>;
  editDisabled?: boolean;
  onGlobalChanged?: () => void;
};
export type RosterHolidays = {
  workspaceId?: string;
  revision?: number;
  hoursEditDisabled?: boolean;
  changeClosedRest?: (command: ClosedHolidayRestCommand) => void;
};
export type RosterShifts = {
  onSwap?: (employee: EscalaEmployee, effectiveFrom: string) => void;
  swapDisabled?: boolean;
};

export type RosterProps = {
  input: EscalaInput;
  validation: EscalaValidation | null;
  disabled: boolean;
  onChange: (input: EscalaInput) => void;
  active?: boolean;
  permissions: RosterPermissions;
  display?: RosterDisplay;
  absences?: RosterAbsences;
  holidays?: RosterHolidays;
  shifts?: RosterShifts;
  onReviewEmployee?: (employeeId: string) => void;
  onUndo?: (previous: EscalaInput, applied: EscalaInput) => Promise<boolean>;
};

/** Índices da grade usados pela tabela de folgas e pela de horários. */
export type RosterIndexes = {
  assignments: ReadonlyMap<string, EscalaAssignment>;
  trainingDays: TrainingDays;
  scheduleByEmployee: ReadonlyMap<string, ReturnType<typeof buildEscalaSchedule>["people"][number]>;
  dateIndexes: ReadonlyMap<string, number>;
};

export type TrainingDays = ReadonlyMap<
  string,
  { readonly day: NonNullable<EscalaInput["trainingTransfers"]>[number]["days"][number]; readonly branchCode: string }
>;
