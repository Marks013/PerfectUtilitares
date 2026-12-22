import type { EscalaCapability, EscalaExportProjection } from "./permissions";
import { TURNO_EXPORT_FORMATS } from "./shift-catalog/domain";

export const ESCALA_POLICY_ROUTES = Object.freeze([
  "/api/escalas", "/api/escalas/access/session", "/api/escalas/import", "/api/escalas/turnos",
  "/api/escalas/export", "/api/escalas/operational-report", "/api/escalas/vacation-report", "/api/escalas/period-report",
  "/api/escalas/turnos/export/manifest", "/api/escalas/turnos/export", "/api/escalas/turnos/opcoes",
  "/api/escalas/access/admin", "/api/escalas/approved-policy",
  "/api/escalas/workforce", "/api/escalas/workforce/training-preview", "/api/escalas/feriados", "/api/escalas/feriados/rascunho", "/api/escalas/filiais/perfil", "/api/escalas/holiday-work-hours",
  "/api/escalas/fixed-rest-changes", "/api/escalas/revisoes",
] as const);

type Scope = "branch-collection" | "workspace" | "approved-configuration" | "operation"
  | "global-catalog" | "workspace-selection" | "own-manifest" | "tenant" | "branch-context" | "input-baseline";
type Check = "administrator" | "current-session" | "active-operator" | "scoped-mode" | "own-session"
  | "filtered-branches" | "canonical-resource" | "current-revision" | "approved-period-policy"
  | "protected-input-diff" | "diff-capabilities" | "canonical-input-baseline" | "owned-operation"
  | "optional-owned-operation" | "authorization-recheck" | "shift-policy-and-locks"
  | "preview-hash" | "selection-revisions" | "upload-boundary"
  | "export-projection-before-cache" | "hours-only-state" | "owned-manifest" | "omission-consent" | "active-shifts-only"
  | "unsealed-catalog" | "sealed-catalog" | "locked-global-references" | "atomic-transaction";

export type EscalaRouteRequest = Readonly<{
  route: string; method: string; action?: unknown; purpose?: unknown; format?: unknown;
  projection?: unknown; workspaceId?: unknown; branchCode?: unknown;
}>;
type EscalaResourcePolicy = Readonly<{
  kind: "resource"; operation: string; allOf: readonly EscalaCapability[];
  scope: Scope; requiredChecks: readonly Check[]; projection?: EscalaExportProjection;
}>;
export type EscalaRoutePolicy = EscalaResourcePolicy | Readonly<{
  kind: "session"; operation: "inspect" | "enter" | "revoke-own"; requiredChecks: readonly Check[];
}> | Readonly<{ kind: "denied"; reason: "UNKNOWN_ROUTE" | "UNKNOWN_METHOD" | "UNKNOWN_ACTION" | "INVALID_SELECTOR" }>;

const denied = (reason: Extract<EscalaRoutePolicy, { kind: "denied" }>["reason"]): EscalaRoutePolicy =>
  Object.freeze({ kind: "denied", reason });
const resource = (operation: string, allOf: readonly EscalaCapability[], scope: Scope,
  requiredChecks: readonly Check[], projection?: EscalaExportProjection): EscalaResourcePolicy => Object.freeze({
    kind: "resource", operation, allOf: Object.freeze([...allOf]), scope,
    requiredChecks: Object.freeze([...requiredChecks]), ...(projection ? { projection } : {}),
  });
const session = (operation: "inspect" | "enter" | "revoke-own", checks: readonly Check[]): EscalaRoutePolicy =>
  Object.freeze({ kind: "session", operation, requiredChecks: Object.freeze([...checks]) });

const workspaceCommands = new Map<string, EscalaResourcePolicy>([
  ["CREATE", resource("workspace.create", ["workspace.create", "settings.manage"], "approved-configuration",
    ["canonical-resource", "approved-period-policy", "protected-input-diff", "diff-capabilities"])],
  ["CREATE_APPROVED", resource("workspace.create-approved", ["workspace.create", "workspace.read"], "approved-configuration",
    ["canonical-resource", "approved-period-policy", "protected-input-diff", "authorization-recheck"])],
  ["CREATE_MONTH", resource("workspace.create-month", ["workspace.create", "workspace.read"], "branch-context",
    ["canonical-resource", "authorization-recheck"])],
  ["APPLY_PROPOSAL", resource("workspace.apply-proposal", ["workspace.save", "schedule.apply"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "protected-input-diff", "authorization-recheck"])],
  ["ADD_EMPLOYEE", resource("workspace.add-employee", ["workspace.save", "employee.manage"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "authorization-recheck"])],
  ["REMOVE_EMPLOYEE", resource("workspace.remove-employee", ["workspace.save", "employee.manage"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "protected-input-diff", "authorization-recheck"])],
  ["ADD_ABSENCE", resource("workspace.add-absence", ["workspace.save", "employee.manage"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "protected-input-diff", "authorization-recheck"])],
  ["REMOVE_ABSENCE", resource("workspace.remove-absence", ["workspace.save", "employee.manage"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "protected-input-diff", "authorization-recheck"])],
  ["UPDATE_ABSENCE", resource("workspace.update-absence", ["workspace.save", "employee.manage"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "authorization-recheck"])],
  ["SET_CLOSED_HOLIDAY_REST", resource("workspace.set-closed-holiday-rest", ["workspace.save", "settings.manage"], "workspace",
    ["administrator", "canonical-resource", "current-revision", "approved-period-policy", "protected-input-diff", "authorization-recheck"])],
  ["SET_STANDING_HOLIDAY_REST", resource("workspace.set-standing-holiday-rest", ["workspace.save", "settings.manage"], "workspace",
    ["administrator", "canonical-resource", "current-revision", "approved-period-policy", "protected-input-diff", "authorization-recheck"])],
  ["SET_STANDING_HOLIDAY_REST_ALL", resource("workspace.set-standing-holiday-rest-all", ["workspace.save", "settings.manage"], "workspace",
    ["administrator", "canonical-resource", "current-revision", "approved-period-policy", "protected-input-diff", "authorization-recheck"])],
  ["ADMIN_REBASE", resource("workspace.admin-rebase", ["settings.manage", "workspace.save"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "authorization-recheck"])],
  ["UPGRADE_CALENDAR", resource("workspace.upgrade-calendar", ["workspace.read", "workspace.save", "workspace.create", "settings.manage"], "workspace",
    ["administrator", "canonical-resource", "current-revision", "authorization-recheck"])],
  ["SAVE", resource("workspace.save", ["workspace.save"], "workspace",
    ["canonical-resource", "current-revision", "protected-input-diff", "diff-capabilities", "shift-policy-and-locks"])],
  // Baseline may be a persisted workspace/revision or an approved configuration for an unsaved draft.
  ["VALIDATE", resource("workspace.validate", ["workspace.save"], "input-baseline",
    ["canonical-input-baseline", "protected-input-diff", "diff-capabilities", "shift-policy-and-locks"])],
  ["START_GENERATION", resource("generation.start", ["schedule.generate"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "owned-operation", "authorization-recheck"])],
  ["GENERATE", resource("generation.run", ["schedule.generate"], "workspace",
    ["canonical-resource", "current-revision", "approved-period-policy", "optional-owned-operation", "authorization-recheck"])],
  ["CANCEL_GENERATION", resource("generation.cancel", ["schedule.generate"], "operation",
    ["canonical-resource", "owned-operation", "authorization-recheck"])],
  ["GENERATION_STATUS", resource("generation.status", ["schedule.generate"], "operation",
    ["canonical-resource", "owned-operation", "authorization-recheck"])],
  ["PUBLISH", resource("workspace.publish", ["workspace.publish"], "workspace",
    ["canonical-resource", "current-revision", "shift-policy-and-locks"])],
  ["REOPEN_PUBLICATION", resource("workspace.reopen-publication", ["workspace.reopen"], "workspace",
    ["canonical-resource", "current-revision", "authorization-recheck"])],
  ["PREVIEW_WORKFORCE_SYNC", resource("workspace.preview-workforce-sync", ["workspace.read", "workspace.save"], "workspace",
    ["current-session", "canonical-resource", "current-revision", "approved-period-policy", "authorization-recheck"])],
  ["KEEP_WORKFORCE_DRAFT", resource("workspace.keep-workforce-draft", ["workspace.read", "workspace.save"], "workspace",
    ["current-session", "canonical-resource", "current-revision", "authorization-recheck"])],
  ["SYNC_WORKFORCE", resource("workspace.sync-workforce", ["workspace.read", "workspace.save"], "workspace",
    ["current-session", "canonical-resource", "current-revision", "approved-period-policy", "preview-hash", "authorization-recheck"])],
]);
const shiftCommands = new Map<string, EscalaResourcePolicy>([
  ["PREVIEW_PAYROLL_REFERENCES", resource("catalog.preview-payroll-references", ["settings.manage"], "global-catalog",
    ["administrator", "authorization-recheck"])],
  ["APPLY_PAYROLL_REFERENCES", resource("catalog.apply-payroll-references", ["settings.manage"], "global-catalog",
    ["administrator", "locked-global-references", "preview-hash", "authorization-recheck", "atomic-transaction"])],
  ["CREATE_CATALOG", resource("catalog.create", ["settings.manage"], "global-catalog", ["canonical-resource", "authorization-recheck"])],
  ["CREATE_CLOCK", resource("catalog.create-clock", ["shift.manage", "workspace.save"], "workspace",
    ["canonical-resource", "current-revision", "shift-policy-and-locks", "authorization-recheck"])],
  ["SET_CATALOG_ARCHIVED", resource("catalog.set-archived", ["settings.manage"], "global-catalog", ["canonical-resource", "authorization-recheck"])],
  ["FIND_CATALOG_ENTRY", resource("catalog.find-entry", ["settings.manage"], "global-catalog",
    ["administrator", "authorization-recheck"])],
  ["UPDATE_CATALOG_ENTRY", resource("catalog.update-entry", ["settings.manage"], "global-catalog",
    ["administrator", "locked-global-references", "authorization-recheck", "atomic-transaction"])],
  ["PREVIEW_CATALOG_MAINTENANCE", resource("catalog.preview-maintenance", ["settings.manage"], "global-catalog",
    ["administrator", "unsealed-catalog", "authorization-recheck"])],
  ["APPLY_CATALOG_MAINTENANCE", resource("catalog.apply-maintenance", ["settings.manage"], "global-catalog",
    ["administrator", "unsealed-catalog", "locked-global-references", "preview-hash", "authorization-recheck"])],
  ["SYNC", resource("catalog.sync", ["settings.manage", "shift.manage"], "workspace-selection",
    ["canonical-resource", "selection-revisions"])],
  ["PREVIEW_SWAP", resource("shift.preview-swap", ["shift.manage"], "workspace",
    ["canonical-resource", "current-revision", "shift-policy-and-locks"])],
  ["APPLY_SWAP", resource("shift.apply-swap", ["shift.manage", "workspace.save"], "workspace",
    ["canonical-resource", "current-revision", "preview-hash", "shift-policy-and-locks", "diff-capabilities", "authorization-recheck"])],
]);

const selectors = ["action", "purpose", "format", "projection", "workspaceId", "branchCode"] as const;
function expectedSelectors(request: EscalaRouteRequest): readonly typeof selectors[number][] {
  if (request.route === "/api/escalas") return request.method === "POST" ? ["action"] : request.method === "GET" ? ["workspaceId"] : [];
  if (request.route === "/api/escalas/turnos/opcoes" && request.method === "GET") return ["workspaceId"];
  if (request.route === "/api/escalas/turnos") return request.method === "POST" ? ["action"] : request.method === "GET" ? ["branchCode"] : [];
  if (["/api/escalas/access/admin", "/api/escalas/approved-policy"].includes(request.route) && request.method === "POST") return ["action"];
  if (request.route === "/api/escalas/import" && request.method === "POST") return ["purpose"];
  if (request.route === "/api/escalas/workforce" && request.method === "POST") return ["action", "purpose"];
  if (request.route === "/api/escalas/workforce/training-preview" && request.method === "POST") return ["action"];
  if (request.route === "/api/escalas/export" && request.method === "GET") return ["format", "projection"];
  if (request.route === "/api/escalas/period-report" && request.method === "GET") return ["format", "action"];
  if (request.route === "/api/escalas/turnos/export" && request.method === "GET") return ["format"];
  if (request.route === "/api/escalas/turnos/export/manifest" && request.method === "POST") return ["action"];
  if (request.route === "/api/escalas/feriados/rascunho" && request.method === "POST") return ["action"];
  if (request.route === "/api/escalas/revisoes" && request.method === "POST") return ["action"];
  return [];
}

/**
 * Classifies canonical route metadata; never authorizes a request. All requiredChecks remain mandatory.
 * HTTP parsing/origin/rate limits and resource resolution remain the caller's responsibility.
 * In particular, SAVE/CREATE need capabilities derived from a trusted diff, not client-supplied flags.
 */
export function classifyEscalaRoute(request: EscalaRouteRequest): EscalaRoutePolicy {
  if (!ESCALA_POLICY_ROUTES.some(route => route === request.route)) return denied("UNKNOWN_ROUTE");
  const expected = expectedSelectors(request);
  if (selectors.some(key => request[key] !== undefined && !expected.includes(key))) return denied("INVALID_SELECTOR");
  if (request.route === "/api/escalas/access/session") {
    if (request.method === "GET") return session("inspect", ["current-session", "active-operator", "scoped-mode"]);
    if (request.method === "POST") return session("enter", ["active-operator", "scoped-mode"]);
    if (request.method === "DELETE") return session("revoke-own", ["own-session"]);
    return denied("UNKNOWN_METHOD");
  }
  if (request.route === "/api/escalas/access/admin") {
    if (request.method === "GET") return resource("access.list", ["access.manage"], "tenant", ["current-session"]);
    if (request.method !== "POST") return denied("UNKNOWN_METHOD");
    if (typeof request.action !== "string" || !["CREATE_OPERATOR", "UPDATE_OPERATOR", "REPLACE_BRANCH_GRANTS", "REVOKE_SESSIONS", "SET_ACCESS_MODE"].includes(request.action)) return denied("UNKNOWN_ACTION");
    return resource("access.administer", ["access.manage"], "tenant", ["current-session", "authorization-recheck"]);
  }
  if (request.route === "/api/escalas/approved-policy") {
    if (request.method === "GET") return resource("configuration.list", ["workspace.read"], "approved-configuration", ["canonical-resource"]);
    if (request.method !== "POST") return denied("UNKNOWN_METHOD");
    if (request.action !== "APPROVE" && request.action !== "REVOKE") return denied("UNKNOWN_ACTION");
    return resource("configuration.administer", ["settings.manage"], "approved-configuration", ["canonical-resource", "authorization-recheck"]);
  }
  if (request.route === "/api/escalas") {
    if (request.method === "POST") return typeof request.action === "string"
      ? workspaceCommands.get(request.action) ?? denied("UNKNOWN_ACTION") : denied("UNKNOWN_ACTION");
    if (request.method === "GET") {
      if (request.workspaceId === undefined) return resource("workspace.list", ["workspace.read"], "branch-collection", ["filtered-branches"]);
      if (typeof request.workspaceId !== "string" || !request.workspaceId.trim() || request.workspaceId.length > 100) return denied("INVALID_SELECTOR");
      return resource("workspace.read", ["workspace.read"], "workspace", ["canonical-resource"]);
    }
    if (request.method === "DELETE") return resource("workspace.delete", ["workspace.delete"], "workspace", ["canonical-resource", "current-revision"]);
    return denied("UNKNOWN_METHOD");
  }
  if (request.route === "/api/escalas/import") {
    if (request.method === "GET") return resource("import.template", ["import.manage"], "tenant", []);
    if (request.method !== "POST") return denied("UNKNOWN_METHOD");
    const purpose = request.purpose === undefined ? "EMPLOYEES" : request.purpose;
    if (purpose === "SCHEDULE_XLSX") return resource("import.schedule-xlsx", ["import.schedule.xlsx", "workspace.save", "schedule.apply", "shift.manage", "employee.manage"], "workspace",
      ["upload-boundary", "canonical-resource", "current-revision", "preview-hash", "authorization-recheck"]);
    if (purpose !== "EMPLOYEES" && purpose !== "ABSENCES") return denied("INVALID_SELECTOR");
    // Administrative preparation can precede policy approval. It must not require the snapshot it is preparing.
    return purpose === "EMPLOYEES"
      ? resource("import.employees", ["import.manage"], "tenant", ["upload-boundary"])
      : resource("import.absences", ["import.manage"], "branch-context", ["canonical-input-baseline", "upload-boundary"]);
  }
  if (request.route === "/api/escalas/workforce/training-preview") {
    if (request.method !== "POST") return denied("UNKNOWN_METHOD");
    const checks = ["administrator", "current-session", "canonical-resource", "current-revision", "authorization-recheck"] as const;
    if (request.action === undefined) return resource("workforce.preview-training", ["settings.manage"], "workspace-selection", checks);
    if (request.action !== "CONFIRM" && request.action !== "CANCEL") return denied("UNKNOWN_ACTION");
    return resource(request.action === "CONFIRM" ? "workforce.confirm-training" : "workforce.cancel-training",
      ["settings.manage", "workspace.save", "schedule.apply"], "workspace-selection", [...checks, "preview-hash", "atomic-transaction"]);
  }
  if (request.route === "/api/escalas/workforce") {
    if (request.method === "GET") return resource("workforce.read", ["employee.manage"], "branch-context", ["canonical-resource"]);
    if (request.method !== "POST") return denied("UNKNOWN_METHOD");
    if (request.action === "IMPORT_PREVIEW" || request.action === "IMPORT_APPLY") {
      if (request.purpose !== "EMPLOYEES" && request.purpose !== "ABSENCES") return denied("INVALID_SELECTOR");
      return resource("workforce.import", ["import.manage"], "tenant",
        ["administrator", "upload-boundary", "current-revision", "preview-hash", "authorization-recheck"]);
    }
    if (request.purpose !== undefined) return denied("INVALID_SELECTOR");
    if (request.action === "SET_PERSON_SHIFT" || request.action === "ADD_BRANCH_SHIFT") {
      const capabilities: EscalaCapability[] = request.action === "SET_PERSON_SHIFT"
        ? ["employee.manage", "shift.manage"] : ["settings.manage", "shift.manage"];
      return resource("workforce.edit", capabilities, "branch-context", ["canonical-resource", "current-revision", "authorization-recheck"]);
    }
    if (request.action === "CREATE_BRANCH_SHIFT") return resource("workforce.edit", ["settings.manage", "shift.manage"], "branch-context",
      ["administrator", "canonical-resource", "current-revision", "authorization-recheck"]);
    if (typeof request.action !== "string" || !["CREATE_PERSON", "UPDATE_PERSON", "SET_ABSENCE", "REMOVE_ABSENCE", "SET_RETURN_DATE", "DISMISS_PERSON"].includes(request.action)) return denied("UNKNOWN_ACTION");
    return resource("workforce.edit", ["employee.manage"], "branch-context",
      ["canonical-resource", "current-revision", "authorization-recheck"]);
  }
  if (request.route === "/api/escalas/feriados") {
    if (request.method === "GET") return resource("holiday-settings.read", ["settings.manage"], "tenant", ["administrator", "current-session"]);
    if (request.method === "POST") return resource("holiday-settings.preview", ["settings.manage"], "tenant",
      ["administrator", "current-session", "current-revision"]);
    if (request.method === "PUT") return resource("holiday-settings.write", ["settings.manage"], "tenant",
      ["administrator", "current-revision", "authorization-recheck", "atomic-transaction"]);
    return denied("UNKNOWN_METHOD");
  }
  if (request.route === "/api/escalas/filiais/perfil") {
    if (request.method === "GET") return resource("branch-profile.read", ["settings.manage"], "tenant", ["administrator", "current-session"]);
    if (request.method === "PUT") return resource("branch-profile.write", ["settings.manage"], "tenant",
      ["administrator", "authorization-recheck", "atomic-transaction"]);
    return denied("UNKNOWN_METHOD");
  }
  if (request.route === "/api/escalas/revisoes") {
    if (request.method === "GET") return resource("revision-history.read", ["workspace.reopen"], "workspace",
      ["administrator", "current-session", "canonical-resource"]);
    if (request.method === "POST" && request.action === "RESTORE") return resource("revision-history.restore", ["workspace.reopen"], "workspace",
      ["administrator", "current-session", "canonical-resource", "current-revision", "authorization-recheck", "atomic-transaction"]);
    return denied(request.method === "POST" ? "UNKNOWN_ACTION" : "UNKNOWN_METHOD");
  }
  if (request.route === "/api/escalas/holiday-work-hours") {
    if (request.method === "GET") return resource("holiday-work.read", ["workspace.read"], "workspace",
      ["canonical-resource", "current-revision"]);
    if (request.method === "POST") return resource("holiday-work.write", ["workspace.read", "workspace.save", "schedule.apply"], "workspace",
      ["canonical-resource", "current-revision", "approved-period-policy", "authorization-recheck", "atomic-transaction"]);
    return denied("UNKNOWN_METHOD");
  }
  if (request.route === "/api/escalas/fixed-rest-changes") return request.method === "GET"
    ? resource("fixed-rest.read", ["workspace.read"], "workspace", ["canonical-resource", "current-revision"]) : denied("UNKNOWN_METHOD");
  if (request.route === "/api/escalas/feriados/rascunho") {
    if (request.method !== "POST") return denied("UNKNOWN_METHOD");
    if (request.action === "PREVIEW") return resource("holiday-draft.preview", ["workspace.read"], "workspace", ["canonical-resource", "current-revision"]);
    if (request.action === "APPLY") return resource("holiday-draft.apply", ["workspace.read", "workspace.save", "schedule.apply"], "workspace",
      ["canonical-resource", "current-revision", "protected-input-diff", "preview-hash", "authorization-recheck", "atomic-transaction"]);
    return denied("UNKNOWN_ACTION");
  }
  if (request.route === "/api/escalas/turnos/opcoes") return request.method === "GET"
    ? resource("shift.catalog-options", ["workspace.read", "shift.manage"], "workspace",
      ["canonical-resource", "current-revision", "approved-period-policy", "authorization-recheck"])
    : denied("UNKNOWN_METHOD");
  if (request.route === "/api/escalas/turnos") {
    if (request.method === "GET") {
      if (request.branchCode === undefined) return resource("catalog.read", ["settings.manage"], "global-catalog", ["administrator", "filtered-branches"]);
      if (typeof request.branchCode !== "string" || !request.branchCode.trim() || request.branchCode.trim().length > 160) return denied("INVALID_SELECTOR");
      return resource("catalog.workforce-options", ["employee.manage", "shift.manage"], "branch-context", ["canonical-resource", "active-shifts-only"]);
    }
    if (request.method === "POST") return typeof request.action === "string"
      ? shiftCommands.get(request.action) ?? denied("UNKNOWN_ACTION") : denied("UNKNOWN_ACTION");
    return denied("UNKNOWN_METHOD");
  }
  if (request.route === "/api/escalas/export") {
    if (request.method !== "GET") return denied("UNKNOWN_METHOD");
    if (request.format !== "pdf" && request.format !== "xlsx") return denied("INVALID_SELECTOR");
    const projection = request.projection === undefined ? "BASIC_SCHEDULE" : request.projection;
    if (projection !== "BASIC_SCHEDULE" && projection !== "ADMIN_FULL") return denied("INVALID_SELECTOR");
    const allOf: EscalaCapability[] = [`export.schedule.${request.format}`];
    // XLSX accepts the administrative selector for compatibility, but still has no analytics sheets.
    if (projection === "ADMIN_FULL") allOf.push("report.analytics");
    return resource("schedule.export", allOf, "workspace",
      ["canonical-resource", "current-revision", "export-projection-before-cache", "hours-only-state"], projection);
  }
  if (request.route === "/api/escalas/operational-report") return request.method === "GET"
    ? resource("report.analytics", ["workspace.read", "schedule.generate"], "workspace", ["canonical-resource", "current-revision", "hours-only-state", "authorization-recheck"])
    : denied("UNKNOWN_METHOD");
  if (request.route === "/api/escalas/vacation-report") return request.method === "GET"
    ? resource("report.vacation-advice", ["workspace.read", "export.schedule.pdf"], "workspace",
      ["canonical-resource", "current-revision", "hours-only-state", "authorization-recheck"])
    : denied("UNKNOWN_METHOD");
  if (request.route === "/api/escalas/period-report") {
    if (request.method !== "GET") return denied("UNKNOWN_METHOD");
    const checks = ["canonical-resource", "selection-revisions", "hours-only-state", "authorization-recheck"] as const;
    if (request.action === "schedule" && (request.format === "pdf" || request.format === "xlsx")) {
      return resource("schedule.export-period", ["workspace.read", `export.schedule.${request.format}`], "workspace-selection", checks, "BASIC_SCHEDULE");
    }
    if (request.action === "operational" && request.format === "pdf") {
      return resource("report.analytics-period", ["workspace.read", "schedule.generate"], "workspace-selection", checks);
    }
    return denied("INVALID_SELECTOR");
  }
  if (request.route === "/api/escalas/turnos/export/manifest") {
    if (request.method !== "POST") return denied("UNKNOWN_METHOD");
    if (request.action !== undefined && request.action !== "FINALIZE_CODES") return denied("UNKNOWN_ACTION");
    return request.action === "FINALIZE_CODES"
      ? resource("integration.finalize-codes", ["export.integration", "settings.manage"], "own-manifest",
        ["owned-manifest", "selection-revisions", "authorization-recheck", "preview-hash", "atomic-transaction"])
      : resource("integration.manifest", ["export.integration"], "workspace-selection", ["canonical-resource", "selection-revisions", "owned-manifest"]);
  }
  if (request.route !== "/api/escalas/turnos/export") return denied("UNKNOWN_ROUTE");
  if (request.method !== "GET") return denied("UNKNOWN_METHOD");
  if (!TURNO_EXPORT_FORMATS.some(format => format === request.format)) return denied("INVALID_SELECTOR");
  return resource("integration.download", ["export.integration"], "own-manifest",
    ["owned-manifest", "selection-revisions", "omission-consent", "authorization-recheck", "sealed-catalog"]);
}
