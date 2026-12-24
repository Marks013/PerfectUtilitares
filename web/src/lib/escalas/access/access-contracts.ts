import type { EscalaClientAccess } from "./access-view";
import { canonicalBranchCode } from "../branch/branch-code";
import type { EscalaOperatorAdminCommand } from "./operator-admin-input";
import type { EscalaCapability } from "./permissions";
import type { EscalaEmployee, EscalaGenerationConflict, EscalaInput } from "../types";

/** Stable HTTP v1 contract. This module is safe for type-only frontend imports. */
export type EscalaSessionResponse = {
  access: { role: "ACCOUNT" | "OPERATIONAL"; expiresAt?: string };
  context: EscalaClientAccess;
};
export type EscalaOperatorView = {
  id: string;
  username: string;
  displayName: string;
  active: boolean;
  permissionVersion: number;
  branchGrants: { branchCode: string; active: boolean; capabilities: readonly EscalaCapability[] }[];
};
export type EscalaAdministrationView = {
  policy: { mode: "ADMIN_ONLY" | "SCOPED"; version: number };
  operators: EscalaOperatorView[];
};
// HTTP uses username, not the parser's internal usernameNormalized field.
export type EscalaOperatorAdminHttpCommand =
  | { action: "CREATE_OPERATOR"; username: string; displayName: string; active: boolean; branchGrants: EscalaOperatorView["branchGrants"] }
  | { action: "UPDATE_OPERATOR"; operatorId: string; expectedPermissionVersion: number; username: string; displayName: string; active: boolean }
  | Extract<EscalaOperatorAdminCommand, { action: "REPLACE_BRANCH_GRANTS" | "REVOKE_SESSIONS" }>
  | { action: "SET_ACCESS_MODE"; mode: "ADMIN_ONLY" | "SCOPED"; expectedVersion: number };
export type EscalaApprovedPolicyView = {
  id: string;
  branchCode: string;
  startDate: string;
  endDate: string;
  visibleMonth: string | null;
  version: number;
  approvedAt: string;
  revokedAt: string | null;
  regimeModels: { id: string; label: string }[];
};
export type EscalaApprovePolicyCommand = {
  action: "APPROVE";
  input: EscalaInput;
  origin: null | { workspaceId: string; revision: number };
  selectedSeedAssignments: { employeeId: string; date: string; kind: "ABSENCE" | "HOLIDAY" }[];
  regimeModelSelections: { id: string; label: string; employeeId: string }[];
};
export type EscalaPolicyCommand = EscalaApprovePolicyCommand | { action: "REVOKE"; id: string };
type EscalaVersionTarget = { id: string; expectedRevision: number };
export type EscalaEmployeeEnrollment = { regimeModelId: string; name: string; registration: string } & Partial<Pick<EscalaEmployee, "sex" | "activeFrom">>;
type EscalaAbsencePeriod = { employeeId: string; startDate: string; endDate: string };
export type EscalaAbsenceCommand =
  | (EscalaAbsencePeriod & { action: "ADD_ABSENCE" | "REMOVE_ABSENCE" })
  | (EscalaAbsencePeriod & { action: "UPDATE_ABSENCE"; previousStartDate: string; previousEndDate: string });
export type EscalaOperationalCommand =
  | { action: "CREATE_APPROVED"; approvedPolicyVersionId: string }
  | {
      action: "CREATE_MONTH";
      branchCode: string;
      month: string;
      periodMode?: import("../calendar/planning-calendar").EscalaPeriodMode;
      branchName?: string;
      approvedPolicyVersionId?: string;
    }
  | ({ action: "APPLY_PROPOSAL"; input: EscalaInput; proposalProof: string } & EscalaVersionTarget)
  | ({ action: "ADD_EMPLOYEE" } & EscalaEmployeeEnrollment & EscalaVersionTarget)
  | ({ action: "REMOVE_EMPLOYEE"; employeeId: string } & EscalaVersionTarget)
  | (EscalaAbsenceCommand & EscalaVersionTarget)
  | ({ action: "ADMIN_REBASE"; approvedPolicyVersionId: string } & EscalaVersionTarget)
  | ({ action: "VALIDATE" | "SAVE"; input: EscalaInput } & EscalaVersionTarget);
export type EscalaWorkspaceAccessMetadata = { approvedPolicyVersionId: string | null; approvedPolicyRevoked?: true };
/** Clock used by a new planning: the Base Global (default) or the previous planning of the branch. */
export type EscalaClockOrigin = "BASE" | "PREVIOUS";
/** A clock of the previous month that was not carried over; the person keeps the default and needs a manual choice. */
export type EscalaNotInheritedClock = {
  registration: string;
  name: string;
  reason: "VALIDATOR_CHANGED" | "VALIDATOR_CONTINUITY" | "LOCAL_ID_CONFLICT" | "CATALOG_CHANGED" | "NOT_CONFIRMED" | "NOT_APPROVED" | "SHIFT_LIMIT" | "RULES";
};
export type EscalaMonthlyInheritance = {
  sourceMonth: string;
  sourceStatus: "DRAFT" | "PUBLISHED";
  clocks: number;
  fixedRest: number;
  restPreferences: number;
  status?: "READY" | "REVIEW";
  reviewReason?: "UNPUBLISHED" | "ACCESS" | "HOURS_ONLY" | "RATE_LIMIT" | "INTERRUPTED" | "CONFLICT" | "INCOMPLETE" | "TECHNICAL";
  retryAfterSeconds?: number;
  continuityConflicts?: EscalaGenerationConflict[];
  notInherited?: EscalaNotInheritedClock[];
};
export type EscalaApprovedCreationMetadata = {
  teamSeed?: "LATEST_IMPORT" | "APPROVED_CONFIGURATION";
  monthlyInheritance?: EscalaMonthlyInheritance;
};

/** UI distinction only; the server independently authorizes definition and assignment. */
export function escalaCatalogActions(context: EscalaClientAccess, branchCode: string) {
  const administrator = context.channel === "ACCOUNT" && context.administrator && context.allBranches;
  const code = canonicalBranchCode(branchCode);
  const grants = context.branches.filter(branch => canonicalBranchCode(branch.code) === code);
  return {
    canDefine: administrator,
    canAssign: administrator || (Boolean(code) && grants.length === 1 && grants[0].capabilities.includes("shift.manage")),
  };
}
