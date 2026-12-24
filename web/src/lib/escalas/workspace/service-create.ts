import { withBranchProfile } from "../branch/branch-profile.server";
import { db, type ModelFields } from "@/lib/db";
import { isUniqueViolation } from "@/lib/db-errors";
import { canonicalBranchCode } from "../branch/branch-code";
import { branchPermission, EscalaError, requireEscalaPermission, type EscalaActor } from "../access/access";
import { preserveCalendarSourceContext, sundayCalendarDraft } from "../calendar/calendar-upgrade";
import { publishedPlanningContext } from "../calendar/continuity";
import { planningContext } from "./planning-context.server";
import { carryWorkforceState, confirmedFpre136EmployeeIds, openEndedAbsenceEmployeeIds } from "../workforce/global-workforce-binding";
import { assertApprovedWorkforceClocks } from "../workforce/global-workforce-clock-protection";
import { assertNoTrainingOnCreation } from "../training/training-draft-guard";
import { projectWorkforceForDraft, readWorkforceForDraft } from "../workforce/global-workforce-draft";
import type { EscalaInput, EscalaWorkspace } from "../types";
import { materializeManualShiftOverrides } from "../shift-catalog/manual-override";
import { assertValidatorShiftIntent } from "../shift-catalog/validator-swap";
import { lockEscalaAccess, requireEscalaCapability } from "../access/access";
import { loadEscalaApproval, inputFromEscalaApproval } from "../policy/approved-policy-service";
import { loadLatestEscalaImportedTeam } from "../imports/latest-imported-team";
import { createInputFromEscalaApprovedPolicy } from "../policy/approved-policy";
import { stableEscalaJson } from "../policy/operational-input-policy";
import type { EscalaClockOrigin, EscalaApprovedCreationMetadata } from "../access/access-contracts";
import { assertManualCatalogSelections } from "../policy/draft-save-policy";
import { scopedMonthDraft } from "./scoped-month-draft";
import { assertNoNewManualHolidayRest } from "../holidays/holiday-rest";
import { missingClosedHolidayAssignments } from "../calendar/closed-holiday-assignments";
import { withMunicipalHolidays } from "../holidays/municipal-holiday-projection.server";
import {
  precedingSchedules,
  authorizeMonthlyConfiguration,
  inheritMonthlyDraft,
  findMonthlyApproval,
  auditMonthlyInheritance,
} from "../monthly/monthly-creation.server";
import type { EscalaPeriodMode } from "../calendar/planning-calendar";
import { carryMonthlyConfiguration } from "../monthly/monthly-creation";
import { retainMonthlyCarry } from "../monthly/monthly-carry-guard";
import { savedWorkspaceView } from "./saved-workspace-view";
import { actorProvenance, assertRevision, parseEscalaInput, snapshotJson } from "./service-shared";
import { getEscala, getEscalaForRead } from "./service-read";

export async function createEscala(
  actor: EscalaActor,
  input: EscalaInput,
  approvedPolicyVersionId?: string,
  origin?: EscalaWorkspace,
  reuseImportedTeam = false,
  scopedMonth: boolean | { preferredApprovalId?: string; clockOrigin?: EscalaClockOrigin } = false,
): Promise<EscalaWorkspace & EscalaApprovedCreationMetadata & { approvedPolicyVersionId: string | null; openedExisting?: true }> {
  assertNoTrainingOnCreation(input);
  if ((input.scheduleWorkbookDates || input.scheduleWorkbookLegacyPrefixOmitted) && !origin)
    throw new EscalaError(400, "ESCALA_WORKBOOK_PERIOD", "Importe a planilha no rascunho para definir os dias visíveis.");
  if (
    input.planningCalendarSource &&
    (!origin || input.planningCalendarSource.workspaceId !== origin.id || input.planningCalendarSource.revision !== origin.revision)
  )
    throw new EscalaError(400, "ESCALA_CALENDAR_SOURCE_INVALID", "Use a ação de atualização da semana para criar uma proposta com origem conferida.");
  input = { ...input, branchCode: canonicalBranchCode(input.branchCode) };
  input = retainMonthlyCarry(undefined, input);
  if (input.assignments.some(day => day.holidayRestApproved))
    throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Confirme a folga no feriado pela grade de um rascunho já salvo.");
  const permission = await branchPermission(actor, input.branchCode);
  await requireEscalaCapability(actor, "workspace.create", input.branchCode);
  if (!actor.admin && !approvedPolicyVersionId && !scopedMonth)
    throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "Selecione uma configuração aprovada pelo administrador.");
  if (!approvedPolicyVersionId && !origin) assertNoNewManualHolidayRest(undefined, input);
  if (!approvedPolicyVersionId && !origin) assertValidatorShiftIntent(undefined, input);
  input = materializeManualShiftOverrides(input);
  // Coverage provenance belongs to each row; legacy global review never promotes estimates.
  input = preserveCalendarSourceContext(input, publishedPlanningContext(input, []));
  let importedFrom: { workspaceId: string; revision: number } | undefined;
  let workforce: EscalaWorkspace["workforce"];
  const row = await db
    .transaction(async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      const creationContext = await requireEscalaCapability(actor, "workspace.create", input.branchCode, tx);
      if (scopedMonth) {
        await requireEscalaCapability(actor, "workspace.read", input.branchCode, tx);
        const existing = await tx.orm.public.EscalaWorkspace.select("id").first({
          tenantId: actor.tenantId,
          branchCode: input.branchCode,
          startDate: input.startDate,
          endDate: input.endDate,
        });
        if (existing) return { kind: "existing", id: existing.id } as const;
      }
      let originWorkforce: unknown;
      if (origin) {
        const latest = await tx.orm.public.EscalaWorkspace.first({ id: origin.id, tenantId: actor.tenantId, revision: origin.revision });
        if (!latest || latest.revision !== origin.revision)
          throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento original mudou. Recarregue antes de atualizar a semana.");
        originWorkforce = latest.workforceState;
      }
      const configured = scopedMonth
        ? await findMonthlyApproval(tx, actor, input, typeof scopedMonth === "object" ? scopedMonth.preferredApprovalId : undefined)
        : null;
      const previous = origin ? undefined : await precedingSchedules(tx, actor, input, Boolean(scopedMonth));
      const prior = previous?.configuration;
      if (configured) {
        const approved = await loadEscalaApproval(actor, configured.id, tx, input);
        const explicit = createInputFromEscalaApprovedPolicy(approved.row.snapshot, approved.row.snapshotHash);
        if (!explicit.ok) throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "Configuração inválida.");
        approvedPolicyVersionId = configured.id;
        input = explicit.value;
      }
      const derived = scopedMonth && !configured && prior ? await authorizeMonthlyConfiguration(tx, actor, input, prior) : undefined;
      if (derived) {
        approvedPolicyVersionId = derived.id;
        input = derived.input;
      } else if (scopedMonth && !configured && prior) input = carryMonthlyConfiguration(input, prior.input);
      const base = await readWorkforceForDraft(tx, actor.tenantId, input.branchCode);
      let applicableApproval: Awaited<ReturnType<typeof loadEscalaApproval>>["snapshot"] | undefined;
      if (approvedPolicyVersionId) {
        const approved = await loadEscalaApproval(actor, approvedPolicyVersionId, tx);
        applicableApproval = approved.snapshot;
        const approvedInput = createInputFromEscalaApprovedPolicy(approved.row.snapshot, approved.row.snapshotHash);
        if (!approvedInput.ok) throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "Configuração inválida.");
        const expected = parseEscalaInput(approvedInput.value);
        if (stableEscalaJson(publishedPlanningContext(materializeManualShiftOverrides(expected), [])) !== stableEscalaJson(input)) {
          throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "A criação deve usar a configuração aprovada exata.");
        }
        if ((reuseImportedTeam || configured) && !base) {
          const imported = await loadLatestEscalaImportedTeam(tx, actor.tenantId, input);
          if (imported) {
            input = imported.input;
            importedFrom = { workspaceId: imported.workspaceId, revision: imported.revision };
          }
        }
      }
      input = await withMunicipalHolidays(actor.tenantId, await withBranchProfile(actor.tenantId, input, tx), tx);
      const projection = base ? projectWorkforceForDraft(input, carryWorkforceState(input, originWorkforce), base) : null;
      if (projection) {
        if (applicableApproval) assertApprovedWorkforceClocks(input, projection.input, applicableApproval, base?.snapshot);
        input = projection.input;
      }
      // An upgrade from a saved draft keeps the choices that draft already had.
      await assertManualCatalogSelections(actor, input, origin?.input, tx);
      const created = await tx.orm.public.EscalaWorkspace.create({
        tenantId: actor.tenantId,
        branchCode: input.branchCode,
        branchName: input.branchName,
        startDate: input.startDate,
        endDate: input.endDate,
        ...(projection ? { workforceState: projection.state as ModelFields["EscalaWorkspace"]["workforceState"] } : {}),
      });
      const inherited = await inheritMonthlyDraft(
        tx,
        actor,
        await planningContext(actor, created.id, input, tx),
        previous,
        applicableApproval,
        creationContext,
        Boolean(scopedMonth),
        typeof scopedMonth === "object" ? scopedMonth.clockOrigin : undefined,
      );
      const holidays = scopedMonth ? missingClosedHolidayAssignments(inherited.input) : [];
      input = parseEscalaInput(holidays.length ? { ...inherited.input, assignments: [...inherited.input.assignments, ...holidays] } : inherited.input);
      assertNoTrainingOnCreation(input);
      if (base) {
        const hidden = openEndedAbsenceEmployeeIds(input, base.snapshot);
        workforce = {
          needsSync: false,
          officialFpre136EmployeeIds: confirmedFpre136EmployeeIds(input, base.snapshot),
          ...(hidden.length ? { openEndedAbsenceEmployeeIds: hidden } : {}),
        };
      }
      await tx.orm.public.EscalaRevision.create({
        tenantId: actor.tenantId,
        workspaceId: created.id,
        revision: 1,
        status: "DRAFT",
        input: snapshotJson(input),
        createdById: actor.userId,
        approvedPolicyVersionId: approvedPolicyVersionId ?? null,
        ...actorProvenance(actor),
      });
      await tx.orm.public.AuditLog.create({
        userId: actor.userId,
        action: "CREATE",
        entity: "EscalaWorkspace",
        entityId: created.id,
        metadata: {
          ...actorProvenance(actor),
          tenantId: actor.tenantId,
          revision: 1,
          employeeCount: input.employees.length,
          ...(importedFrom ? { importedTeamOrigin: importedFrom } : {}),
          ...(derived && prior ? { inheritedConfiguration: { workspaceId: prior.workspaceId, revision: prior.revision, policyId: derived.id } } : {}),
          ...(inherited.monthlyInheritance && previous?.patternSource
            ? {
                monthlyInheritance: {
                  ...auditMonthlyInheritance(inherited.monthlyInheritance),
                  workspaceId: previous.patternSource.workspaceId,
                  revision: previous.patternSource.revision,
                },
              }
            : {}),
        } as ModelFields["AuditLog"]["metadata"],
      });
      return { kind: "created", row: created, monthlyInheritance: inherited.monthlyInheritance } as const;
    })
    .catch((error: unknown) => {
      if (isUniqueViolation(error, "EscalaWorkspace_tenantId_branchCode_startDate_endDate_key")) {
        throw new EscalaError(409, "ESCALA_ALREADY_EXISTS", "Já existe um planejamento desta filial e período. Abra o planejamento existente para continuar.");
      }
      throw error;
    });
  if (row.kind === "existing") return { ...(await getEscalaForRead(actor, row.id)), openedExisting: true };
  return {
    ...savedWorkspaceView(row.row, input, permission),
    approvedPolicyVersionId: approvedPolicyVersionId ?? null,
    ...(workforce ? { workforce } : {}),
    ...(row.monthlyInheritance ? { monthlyInheritance: row.monthlyInheritance } : {}),
    ...(reuseImportedTeam ? { teamSeed: importedFrom ? "LATEST_IMPORT" : "APPROVED_CONFIGURATION" } : {}),
  };
}

export async function createEscalaApproved(actor: EscalaActor, approvedPolicyVersionId: string) {
  return createEscala(actor, await inputFromEscalaApproval(actor, approvedPolicyVersionId), approvedPolicyVersionId, undefined, true);
}

export async function createEscalaMonth(
  actor: EscalaActor,
  branchCode: string,
  month: string,
  options: { periodMode?: EscalaPeriodMode; branchName?: string; approvedPolicyVersionId?: string; clockOrigin?: EscalaClockOrigin } = {},
) {
  if (options.branchName && !actor.admin) throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "Apenas a administração pode definir o nome da filial.");
  const input = parseEscalaInput(scopedMonthDraft(branchCode, month, options.periodMode, options.branchName));
  const saved = await createEscala(actor, input, undefined, undefined, Boolean(options.approvedPolicyVersionId), {
    preferredApprovalId: options.approvedPolicyVersionId,
    clockOrigin: options.clockOrigin ?? "BASE",
  });
  if (saved.input.periodMode !== input.periodMode)
    throw new EscalaError(409, "ESCALA_CALENDAR_CONFLICT", "Já existe um planejamento desse intervalo com outro calendário.");
  return saved;
}

/** Explicit upgrade creates another revision history; the source is never overwritten. */
export async function upgradeEscalaCalendar(actor: EscalaActor, id: string, expectedRevision: number): Promise<EscalaWorkspace> {
  const current = await getEscala(actor, id);
  requireEscalaPermission(current, "edit");
  assertRevision(current, expectedRevision);
  const draft = parseEscalaInput(sundayCalendarDraft(current.input, { workspaceId: id, revision: expectedRevision }));
  return createEscala(actor, draft, undefined, current);
}
