import { assignmentKey } from "./assignment-key";
import { keepBranchProfile, withBranchProfile } from "./branch-profile.server";
import type { Prisma } from "@/generated/prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { canonicalBranchCode } from "./branch-code";
import { branchPermission, EscalaError, requireEscalaPermission, type EscalaActor } from "./access/access";
import { escalaInputSchema } from "./schema";
import { validateEscala, validateSavedEscala } from "./validation/validation";
import { logSolverRejection } from "./solver/solver-diagnostics";
import { operationalDates } from "./dates";
import { preserveCalendarSourceContext, sundayCalendarDraft } from "./calendar-upgrade";
import { hasSplitMonthlyWeek } from "./planning-calendar";
import { publishedPlanningContext } from "./continuity";
import {
  assertPublishedBoundary,
  assertTrainingWritable,
  planningContext,
  preservePublishedContinuity,
  readPublishedPlanningPeers,
} from "./planning-context.server";
import { removeReplacedDraftApprovals } from "./remove-replaced-draft-approvals";
import { assertNoExternalPlanReferences, assertNoOperationalPlanData, assertPublishedPlanCanBeDeleted } from "./deletion-dependencies.server";
import {
  carryWorkforceState,
  checkWorkforceReady,
  checkWorkforceWrite,
  confirmedFpre136EmployeeIds,
  openEndedAbsenceEmployeeIds,
  workforceDraftInfo,
} from "./workforce/global-workforce-binding";
import { assertApprovedWorkforceClocks } from "./workforce/global-workforce-clock-protection";
import { assertTransferredWorkDoesNotOverlap } from "./workforce/global-workforce-publication";
import { assertCanDeleteTrainingDraft, assertNoTrainingOnCreation, assertTrainingDraftUnchanged } from "./training/training-draft-guard";
import { projectWorkforceForDraft, readWorkforceForDraft } from "./workforce/global-workforce-draft";
import { assertEscalaEmployeeRemovalAllowed, inputWithoutEscalaEmployee } from "./employee-removal";
import type { EscalaInput, EscalaWorkspace } from "./types";
import { storeClosingLabel, storeClosingMinutes, workAfterStoreClosing } from "./store-hours";
import { manualAssignmentIssues, manualShiftIssues, materializeManualShiftOverrides, newDraftManualShiftIssues } from "./shift-catalog/manual-override";
import { assertValidatorShiftIntent, verifyValidatorShiftIntent, type ValidatorShiftIntent } from "./shift-catalog/validator-swap";
import { lockEscalaAccess, requireEscalaCapability } from "./access/access";
import { loadEscalaApproval, inputFromEscalaApproval, hasCarriedApproval } from "./approved-policy-service";
import { loadLatestEscalaImportedTeam, persistEscalaImportedTeam, preserveLatestEscalaImportedTeamBeforeDelete } from "./imports/latest-imported-team";
import { addEmployeeFromEscalaApprovedModel, createInputFromEscalaApprovedPolicy } from "./approved-policy";
import {
  assertEscalaOperationalInput,
  assertEscalaProtectedAssignments,
  escalaGenerationSettingsChanged,
  onlyIndividualSundayExceptionsChanged,
  stableEscalaJson,
} from "./operational-input-policy";
import { ESCALA_CAPABILITIES, decideEscalaPermission } from "./access/permissions";
import { verifyEscalaProposal, type EscalaProposalScope } from "./solver/proposal-proof";
import type { EscalaAbsenceCommand, EscalaApprovedCreationMetadata, EscalaEmployeeEnrollment, EscalaWorkspaceAccessMetadata } from "./access/access-contracts";
import { assertNoPublishedAbsenceChanges, editDraftAbsences, preserveManualAbsences } from "./manual-absence";
import {
  assertManualCatalogSelections,
  excludeConfirmedImportAbsences,
  importAbsenceApprovalView,
  preserveLockedAssignments,
  updateSavedScenario,
  type AdminImportSaveIntent,
} from "./draft-save-policy";
import { draftManualRosterEdits } from "./manual-roster-edit";
import { scopedMonthDraft } from "./scoped-month-draft";
import { assertNoNewManualHolidayRest } from "./holidays/holiday-rest";
import { preservesClosedHolidayRestApprovals } from "./holidays/holiday-rest-approval";
import {
  assertHolidayRestSave,
  assertHolidayRestTransaction,
  holidayRestAudit,
  holidayRestCommands,
  type HolidayRestSave,
} from "./holidays/holiday-rest-save-guard";
import { workbookHolidayRestBaseline, type WorkbookHolidayRestRemoval } from "./workbook/schedule-workbook-holiday-rest";
import { isAutosaveCandidate, replaceGroupedAutosave } from "./draft-revision-grouping";
import { closedHolidayCompletionBaseline, completeClosedHolidaysForNewEmployees, missingClosedHolidayAssignments } from "./closed-holiday-assignments";
import { requireCurrentMunicipalHolidays, withMunicipalHolidays } from "./holidays/municipal-holiday-projection.server";
import { isLegacyWorkbookDate } from "./validation/labor-rules";
import {
  precedingSchedules,
  authorizeMonthlyConfiguration,
  inheritMonthlyDraft,
  findMonthlyApproval,
  auditMonthlyInheritance,
} from "./monthly/monthly-creation.server";
import type { EscalaPeriodMode } from "./planning-calendar";
import { carryMonthlyConfiguration } from "./monthly/monthly-creation";
import { retainMonthlyCarry } from "./monthly/monthly-carry-guard";
import { generateEscalaWith } from "./solver/service-generation";
import { preservesWorkbookHistory } from "./generation/generation-references";
import { applyFixedWeekendProfile, fixedWeekendEditIssue } from "./rest/rest-configuration";
import { refreshInformationalCoverage } from "./generation/automatic-coverage";
import { materializeFpre136References } from "./imports/fpre136-schedule";
import { savedWorkspaceView } from "./saved-workspace-view";
import {
  assertWorkbookAbsenceProjection,
  assertWorkbookLocalIdentity,
  persistWorkbookWorkforceAbsences,
  prepareLocalWorkbookAbsences,
  verifyWorkbookWorkforceAbsences,
  withCurrentIdentity,
  type WorkbookAbsenceEvent,
  type WorkbookWorkforceAbsenceIntent,
} from "./workbook/workbook-workforce-absences";
export { listEscalas } from "./workspace-list.server";

function actorProvenance(actor: EscalaActor) {
  return actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
}

function snapshotJson(input: EscalaInput): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue;
}

export function parseEscalaInput(value: unknown): EscalaInput {
  const parsed = escalaInputSchema.safeParse(value);
  if (!parsed.success)
    throw new EscalaError(
      400,
      "ESCALA_INVALID_INPUT",
      parsed.error.issues
        .slice(0, 8)
        .map(issue => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    );
  return parsed.data;
}

// Branch authorization permits work on the current revision; unpublished historical drafts retain their approval rules.
export function getEscalaForRead(actor: EscalaActor, id: string) {
  return loadEscala(actor, id, undefined, "CONSULTATION");
}
export function getEscala(actor: EscalaActor, id: string, revision?: number) {
  return loadEscala(actor, id, revision, "STRICT");
}
export function getEscalaForOperationalReport(actor: EscalaActor, id: string, revision: number) {
  return loadEscala(actor, id, revision, "REPORT");
}

async function loadEscala(
  actor: EscalaActor,
  id: string,
  revision: number | undefined,
  purpose: "STRICT" | "CONSULTATION" | "REPORT",
): Promise<EscalaWorkspace & EscalaWorkspaceAccessMetadata> {
  const row = await prisma.escalaWorkspace.findFirst({ where: { id, tenantId: actor.tenantId } });
  if (!row) throw new EscalaError(404, "ESCALA_NOT_FOUND", "Escala não encontrada.");
  const permission = await branchPermission(actor, row.branchCode);
  const version = await prisma.escalaRevision.findUnique({
    where: {
      tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: row.id, revision: revision ?? row.revision },
    },
  });
  if (purpose === "REPORT" && (!version || (version.status !== "PUBLISHED" && version.revision !== row.revision))) {
    throw new EscalaError(409, "ESCALA_INVALID_OPERATIONAL_SELECTION", "A revisão selecionada mudou.");
  }
  if (!version) throw new EscalaError(404, "ESCALA_REVISION_NOT_FOUND", "Versão da escala não encontrada.");
  if (!actor.admin && version.status !== "PUBLISHED" && !version.approvedPolicyVersionId && version.revision !== row.revision) {
    throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "O planejamento precisa de aprovação administrativa antes do acesso operacional.");
  }
  const input = parseEscalaInput(version.input);
  const linkedApproval =
    !actor.admin && version.status === "DRAFT" && version.approvedPolicyVersionId
      ? await prisma.escalaBranchPolicyVersion.findFirst({
          where: { tenantId: actor.tenantId, id: version.approvedPolicyVersionId },
          select: { revokedAt: true, snapshot: true },
        })
      : null;
  let unavailable = Boolean(linkedApproval?.revokedAt);
  if (version.approvedPolicyVersionId && linkedApproval && !unavailable && hasCarriedApproval(linkedApproval.snapshot)) {
    try {
      await loadEscalaApproval(actor, version.approvedPolicyVersionId, prisma, input);
    } catch (error) {
      if (!(error instanceof EscalaError) || (error.status !== 403 && error.status !== 409)) throw error;
      unavailable = true;
    }
  }
  if (unavailable && purpose !== "CONSULTATION")
    throw new EscalaError(409, "ESCALA_CONFIG_REVOKED", "A configuração não está mais vigente. Consulte o administrador.");
  const effectivePermission =
    unavailable || (version.status === "PUBLISHED" && version.revision !== row.revision) ? { canEdit: false, canPublish: false } : permission;
  let workforce: EscalaWorkspace["workforce"];
  if (version.status === "DRAFT" && version.revision === row.revision) {
    workforce = await workforceDraftInfo(prisma, actor.tenantId, input, row.workforceState);
  } else if (version.status === "PUBLISHED" && Array.isArray(version.restHiddenEmployeeIds)) {
    const ids = new Set(input.employees.map(person => person.id));
    const hidden = version.restHiddenEmployeeIds.filter((id): id is string => typeof id === "string" && ids.has(id));
    if (hidden.length) workforce = { needsSync: false, openEndedAbsenceEmployeeIds: hidden };
  }
  return {
    ...savedWorkspaceView({ ...row, revision: version.revision, status: version.status, updatedAt: version.createdAt }, input, effectivePermission),
    approvedPolicyVersionId: version.approvedPolicyVersionId,
    ...(unavailable ? { approvedPolicyRevoked: true as const } : {}),
    ...(workforce ? { workforce } : {}),
  };
}

export async function createEscala(
  actor: EscalaActor,
  input: EscalaInput,
  approvedPolicyVersionId?: string,
  origin?: EscalaWorkspace,
  reuseImportedTeam = false,
  scopedMonth: boolean | { preferredApprovalId?: string } = false,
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
  const row = await prisma
    .$transaction(async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      const creationContext = await requireEscalaCapability(actor, "workspace.create", input.branchCode, tx);
      if (scopedMonth) {
        await requireEscalaCapability(actor, "workspace.read", input.branchCode, tx);
        const existing = await tx.escalaWorkspace.findFirst({
          where: {
            tenantId: actor.tenantId,
            branchCode: input.branchCode,
            startDate: input.startDate,
            endDate: input.endDate,
          },
          select: { id: true },
        });
        if (existing) return { kind: "existing", id: existing.id } as const;
      }
      let originWorkforce: unknown;
      if (origin) {
        const latest = await tx.escalaWorkspace.findFirst({ where: { id: origin.id, tenantId: actor.tenantId, revision: origin.revision } });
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
      const created = await tx.escalaWorkspace.create({
        data: {
          tenantId: actor.tenantId,
          branchCode: input.branchCode,
          branchName: input.branchName,
          startDate: input.startDate,
          endDate: input.endDate,
          ...(projection ? { workforceState: projection.state } : {}),
        },
      });
      const inherited = await inheritMonthlyDraft(
        tx,
        actor,
        await planningContext(actor, created.id, input, tx),
        previous,
        applicableApproval,
        creationContext,
        Boolean(scopedMonth),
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
      await tx.escalaRevision.create({
        data: {
          tenantId: actor.tenantId,
          workspaceId: created.id,
          revision: 1,
          status: "DRAFT",
          input: snapshotJson(input),
          createdById: actor.userId,
          approvedPolicyVersionId: approvedPolicyVersionId ?? null,
          ...actorProvenance(actor),
        },
      });
      await tx.auditLog.create({
        data: {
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
          },
        },
      });
      return { kind: "created", row: created, monthlyInheritance: inherited.monthlyInheritance } as const;
    })
    .catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
        const target = "meta" in error && error.meta && typeof error.meta === "object" && "target" in error.meta ? error.meta.target : null;
        if (
          (Array.isArray(target) && target.includes("branchCode")) ||
          (typeof target === "string" && target.includes("EscalaWorkspace_tenantId_branchCode_startDate_endDate"))
        ) {
          throw new EscalaError(
            409,
            "ESCALA_ALREADY_EXISTS",
            "Já existe um planejamento desta filial e período. Abra o planejamento existente para continuar.",
          );
        }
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
  options: { periodMode?: EscalaPeriodMode; branchName?: string; approvedPolicyVersionId?: string } = {},
) {
  if (options.branchName && !actor.admin) throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "Apenas a administração pode definir o nome da filial.");
  const input = parseEscalaInput(scopedMonthDraft(branchCode, month, options.periodMode, options.branchName));
  const saved = await createEscala(actor, input, undefined, undefined, Boolean(options.approvedPolicyVersionId), {
    preferredApprovalId: options.approvedPolicyVersionId,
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

async function proposalScope(
  actor: EscalaActor,
  current: EscalaWorkspace & { approvedPolicyVersionId: string | null },
  db: Prisma.TransactionClient = prisma,
): Promise<EscalaProposalScope> {
  if (!actor.moduleSessionId && !actor.accountSessionId)
    throw new EscalaError(401, "ESCALA_ACCESS_REQUIRED", "Entre novamente para obter uma proposta vinculada à sua sessão.");
  const context = await requireEscalaCapability(actor, "schedule.generate", current.input.branchCode, db);
  const policy = await db.escalaModuleAccessPolicy.findUnique({ where: { tenantId: actor.tenantId }, select: { version: true } });
  if (current.approvedPolicyVersionId) await loadEscalaApproval(actor, current.approvedPolicyVersionId, db, current.input);
  const principal = context.principal;
  return {
    tenantId: actor.tenantId,
    principal: `${principal?.kind}:${principal?.id}`,
    session: actor.moduleSessionId ?? actor.accountSessionId ?? "",
    workspaceId: current.id,
    revision: current.revision,
    approvalId: current.approvedPolicyVersionId,
    accessVersion: createHash("sha256")
      .update(stableEscalaJson({ context, policyVersion: policy?.version ?? 0, accountSecurityVersion: actor.accountSecurityVersion }))
      .digest("hex"),
  };
}

/** Reauthorize generation delivery independently of its status or proof. */
export async function recheckEscalaGeneration(actor: EscalaActor, id: string, expectedRevision: number): Promise<EscalaProposalScope> {
  const latest = await getEscala(actor, id);
  try {
    assertRevision(latest, expectedRevision);
    checkWorkforceReady(latest);
  } catch (error) {
    logSolverRejection("service-recheck", "RECHECK_FAILED");
    throw error;
  }
  return proposalScope(actor, latest);
}

export async function addEscalaEmployee(actor: EscalaActor, id: string, expectedRevision: number, enrollment: EscalaEmployeeEnrollment) {
  const current = await getEscala(actor, id);
  assertRevision(current, expectedRevision);
  await requireEscalaCapability(actor, "employee.manage", current.input.branchCode);
  if (!current.approvedPolicyVersionId) throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "Selecione uma aprovação administrativa.");
  const approved = await loadEscalaApproval(actor, current.approvedPolicyVersionId, prisma, current.input);
  const registration = enrollment.registration.trim();
  // A registration remains unique in the roster, even when its admission date is known.
  if (current.input.employees.some(person => person.registration === registration)) {
    throw new EscalaError(422, "ESCALA_DUPLICATE_REGISTRATION", "Esta matrícula já está cadastrada na equipe desta escala.");
  }
  const personId = randomUUID();
  const enrollmentResult = addEmployeeFromEscalaApprovedModel(
    approved.row.snapshot,
    approved.row.snapshotHash,
    {
      id: personId,
      regimeModelId: enrollment.regimeModelId,
      name: enrollment.name,
      registration,
      activeFrom: enrollment.activeFrom ?? "",
      sex: enrollment.sex,
      preferredOffDays: [],
    },
    current.input,
  );
  if (!enrollmentResult.ok) throw new EscalaError(422, "ESCALA_CONFIG_APPROVAL_REQUIRED", "Modelo ou matrícula não permitido nesta aprovação.");
  return saveEscala(actor, id, expectedRevision, applyFixedWeekendProfile(enrollmentResult.value), false, {
    serverEnrollment: { employeeId: personId, regimeModelId: enrollment.regimeModelId },
  });
}

export async function removeEscalaEmployee(actor: EscalaActor, id: string, expectedRevision: number, employeeId: string) {
  const current = await getEscala(actor, id);
  assertRevision(current, expectedRevision);
  await requireEscalaCapability(actor, "workspace.save", current.input.branchCode);
  await requireEscalaCapability(actor, "employee.manage", current.input.branchCode);
  return saveEscala(actor, id, expectedRevision, inputWithoutEscalaEmployee(current.input, employeeId), false, { serverRemoval: { employeeId } });
}

export async function changeEscalaAbsence(actor: EscalaActor, id: string, expectedRevision: number, command: EscalaAbsenceCommand) {
  const current = await getEscala(actor, id);
  assertRevision(current, expectedRevision);
  await requireEscalaCapability(actor, "employee.manage", current.input.branchCode);
  if (current.status !== "DRAFT")
    throw new EscalaError(409, "ESCALA_ABSENCE_DRAFT_REQUIRED", "Ajuste afastamentos em um rascunho, não em uma escala publicada.");
  return saveEscala(actor, id, expectedRevision, editDraftAbsences(current.input, command, actor.admin).input, false, { manualAbsence: command });
}

export async function rebaseEscalaApproval(actor: EscalaActor, id: string, expectedRevision: number, approvalId: string) {
  const current = await getEscala(actor, id);
  await requireEscalaCapability(actor, "settings.manage");
  const approved = await loadEscalaApproval(actor, approvalId);
  const protectedPeople = (people: EscalaInput["employees"]) =>
    people.map(person => {
      const copy = structuredClone(person) as Partial<typeof person>;
      delete copy.name;
      delete copy.preferredOffDays;
      delete copy.planningHistory;
      delete copy.planningFuture;
      delete copy.offMode;
      delete copy.fixedOffDays;
      delete copy.fixedRestSlots;
      if (current.workforce?.needsSync === false) delete copy.sex;
      return copy;
    });
  if (stableEscalaJson(protectedPeople(current.input.employees)) !== stableEscalaJson(protectedPeople(approved.snapshot.seed.employees))) {
    throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "A aprovação precisa incluir os dados protegidos da equipe atual antes da vinculação.");
  }
  const { carriedApproval: _inherited, ...configuration } = approved.snapshot.configuration;
  const input = parseEscalaInput({
    ...configuration,
    planningCalendarSource: current.input.planningCalendarSource,
    // An approval never carries training links; dropping them would refuse the whole save.
    trainingTransfers: current.input.trainingTransfers,
    scheduleWorkbookDates: current.input.scheduleWorkbookDates,
    scheduleWorkbookLegacyPrefixOmitted: current.input.scheduleWorkbookLegacyPrefixOmitted,
    employees: current.input.employees,
    shifts: current.input.shifts,
    assignments: current.input.assignments,
    needsRegeneration: true,
  });
  return saveEscala(actor, id, expectedRevision, await withMunicipalHolidays(actor.tenantId, input), false, { rebaseId: approvalId });
}

export async function validateEscalaOperational(actor: EscalaActor, id: string, expectedRevision: number, input: EscalaInput) {
  const current = await getEscala(actor, id);
  assertRevision(current, expectedRevision);
  if (!preservesClosedHolidayRestApprovals(current.input.assignments, input.assignments))
    throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Confira a exceção de folga pelo rascunho salvo.");
  const context = await requireEscalaCapability(actor, "workspace.save", current.input.branchCode);
  preserveManualAbsences(current.input, input);
  if (!actor.admin) {
    if (current.approvedPolicyVersionId) await loadEscalaApproval(actor, current.approvedPolicyVersionId, prisma, current.input);
    const baseline = current.status === "DRAFT" ? closedHolidayCompletionBaseline(current.input, input) : current.input;
    if (baseline !== current.input) await requireEscalaCapability(actor, "schedule.apply", current.input.branchCode);
    assertEscalaOperationalInput(
      baseline,
      input,
      ESCALA_CAPABILITIES.filter(capability => decideEscalaPermission(context, capability).allowed),
    );
  }
  const prepared = materializeManualShiftOverrides(input);
  const saved = current.input;
  if (
    current.status === "DRAFT" &&
    hasSplitMonthlyWeek(saved) &&
    prepared.branchCode === saved.branchCode &&
    prepared.startDate === saved.startDate &&
    prepared.endDate === saved.endDate &&
    prepared.planningWeekStartsOn === saved.planningWeekStartsOn &&
    prepared.periodMode === saved.periodMode
  ) {
    const peers = await readPublishedPlanningPeers(actor, id, saved);
    return validateSavedEscala(publishedPlanningContext(prepared, peers, peers));
  }
  return validateSavedEscala(prepared);
}

const workbookCapabilities = ["import.schedule.xlsx", "schedule.apply", "shift.manage", "employee.manage"] as const;
const estimatedDemands = (input: EscalaInput) => input.demands.filter(demand => demand.estimated === true);
const withoutEstimatedCoverage = (input: EscalaInput) => ({
  ...input,
  coverageBasis: undefined,
  demands: input.demands.filter(demand => demand.estimated !== true),
});
/** Only an administrator reaches this comparison, and the standing holiday rest is a decision of theirs, not a rule of the approved regime. */
const approvalView = (input: EscalaInput) => ({
  ...withoutEstimatedCoverage(input),
  employees: input.employees.map(({ holidayRestStanding: _standing, ...person }) => person),
});
type ScheduleWorkbookSave = {
  bind(tx: Prisma.TransactionClient, input: EscalaInput): Promise<EscalaInput>;
  audit: {
    people: number;
    restChanges: number;
    clockChanges: number;
    holidayRestRemovals?: number;
    identityChanges?: number;
    ignoredRows?: number;
    legacyPrefix?: { cleared: number; protected: number };
  };
  holidayRestRemovals?: readonly WorkbookHolidayRestRemoval[];
  workforceAbsences?: WorkbookWorkforceAbsenceIntent;
  localAbsences?: readonly WorkbookAbsenceEvent[];
  identity?: WorkbookWorkforceAbsenceIntent["identity"];
};

export async function saveEscala(
  actor: EscalaActor,
  id: string,
  expectedRevision: number,
  input: EscalaInput,
  publish = false,
  options: {
    proposalProof?: string;
    catalogIntent?: boolean;
    assignedCatalogCode?: number;
    assignedValidatorClock?: ValidatorShiftIntent;
    serverEnrollment?: { employeeId: string; regimeModelId: string };
    serverRemoval?: { employeeId: string };
    rebaseId?: string;
    adminImport?: AdminImportSaveIntent;
    manualAbsence?: EscalaAbsenceCommand;
    scheduleWorkbook?: ScheduleWorkbookSave;
    holidayRest?: HolidayRestSave;
  } = {},
) {
  input = { ...input, branchCode: canonicalBranchCode(input.branchCode) };
  const current = await getEscala(actor, id);
  input = keepBranchProfile(current.input, input);
  requireEscalaPermission(current, publish ? "publish" : "edit");
  assertRevision(current, expectedRevision);
  assertTrainingDraftUnchanged(current.input, input);
  const workbook = options.scheduleWorkbook;
  if (workbook && (publish || Object.keys(options).length !== 1))
    throw new EscalaError(403, "ESCALA_WORKBOOK_FORBIDDEN", "A planilha só pode alterar um rascunho.");
  const holidayRestBaseline = workbookHolidayRestBaseline(current.input, input, workbook?.holidayRestRemovals);
  const holidayRest = holidayRestCommands(options.holidayRest);
  if (holidayRest) {
    assertHolidayRestSave(actor, current.input, input, holidayRest, publish, Object.keys(options).length);
  } else if (!preservesClosedHolidayRestApprovals(holidayRestBaseline.assignments, input.assignments, Boolean(options.proposalProof))) {
    throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Confirme ou retire a folga no feriado pela ação própria na grade.");
  }
  const managedWorkbook = workbook?.workforceAbsences;
  if (managedWorkbook && workbook?.localAbsences?.length)
    throw new EscalaError(403, "ESCALA_WORKBOOK_FORBIDDEN", "Use a Base Global para todos os afastamentos desta planilha.");
  const localWorkbook = workbook?.localAbsences?.length
    ? prepareLocalWorkbookAbsences(current.input, workbook.localAbsences, operationalDates(input), actor.admin)
    : undefined;
  if (workbook && !managedWorkbook) {
    assertWorkbookAbsenceProjection(localWorkbook?.input ?? current.input, input);
    assertWorkbookLocalIdentity(actor, current.input, input, workbook.identity);
  }
  if (
    !workbook &&
    (input.scheduleWorkbookLegacyPrefixOmitted !== current.input.scheduleWorkbookLegacyPrefixOmitted ||
      stableEscalaJson(input.scheduleWorkbookDates) !== stableEscalaJson(current.input.scheduleWorkbookDates))
  ) {
    throw new EscalaError(409, "ESCALA_WORKBOOK_PERIOD", "Reabra o rascunho antes de editar os dias da planilha.");
  }
  if (!workbook && !options.serverRemoval && !preservesWorkbookHistory(current.input, input.assignments)) {
    throw new EscalaError(409, "ESCALA_WORKBOOK_PERIOD", "Os dias fora do recorte importado permanecem no histórico. Ajuste as datas que aparecem na grade.");
  }
  if (!options.proposalProof) input = retainMonthlyCarry(current.input, input);
  if (!publish && current.status === "PUBLISHED") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra a publicação como rascunho antes de editar.");
  if (JSON.stringify(input.planningCalendarSource) !== JSON.stringify(current.input.planningCalendarSource))
    throw new EscalaError(409, "ESCALA_CALENDAR_SOURCE_CHANGED", "A origem da atualização da semana não pode ser alterada. Recarregue o rascunho atual.");
  const context = await requireEscalaCapability(actor, publish ? "workspace.publish" : "workspace.save", current.input.branchCode);
  const canUnlock = !publish && !options.proposalProof && decideEscalaPermission(context, "workspace.unlock").allowed;
  if (workbook) {
    for (const capability of workbookCapabilities) await requireEscalaCapability(actor, capability, current.input.branchCode);
  }
  const absence = options.manualAbsence && editDraftAbsences(current.input, options.manualAbsence, actor.admin);
  if (absence) {
    await requireEscalaCapability(actor, "employee.manage", current.input.branchCode);
    if (current.status !== "DRAFT" || publish || Object.keys(options).length !== 1 || stableEscalaJson(absence.input) !== stableEscalaJson(input))
      throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "O lançamento deve alterar somente os afastamentos indicados no rascunho.");
  } else if (options.adminImport?.audit.purpose !== "ABSENCES" && !localWorkbook && !managedWorkbook) preserveManualAbsences(current.input, input);
  const removal = options.serverRemoval;
  if (removal) {
    await requireEscalaCapability(actor, "employee.manage", current.input.branchCode);
    if (
      publish ||
      options.proposalProof ||
      options.catalogIntent ||
      options.serverEnrollment ||
      options.rebaseId ||
      options.adminImport ||
      stableEscalaJson(inputWithoutEscalaEmployee(current.input, removal.employeeId)) !== stableEscalaJson(input)
    ) {
      throw new EscalaError(403, "ESCALA_EMPLOYEE_REMOVAL_INVALID", "A remoção deve alterar somente o colaborador indicado e seus dias editáveis.");
    }
  }
  if (options.proposalProof) await requireEscalaCapability(actor, "schedule.apply", current.input.branchCode);
  if (options.adminImport) {
    if (
      !actor.admin ||
      publish ||
      options.proposalProof ||
      options.catalogIntent ||
      options.serverEnrollment ||
      options.rebaseId ||
      typeof options.adminImport.verify !== "function"
    )
      throw new EscalaError(403, "ESCALA_IMPORT_INTENT_INVALID", "A importação exige confirmação administrativa própria.");
    await requireEscalaCapability(actor, "import.manage");
  }
  let approvalId = options.rebaseId ?? current.approvedPolicyVersionId;
  if (options.adminImport?.invalidatesApproval) approvalId = null;
  const rawInput = structuredClone(input);
  const recheckSunday = actor.admin && !publish && !Object.keys(options).length && onlyIndividualSundayExceptionsChanged(current.input, rawInput);
  if (!workbook) assertValidatorShiftIntent(current.input, rawInput, options.catalogIntent && !publish ? options.assignedValidatorClock : undefined);
  const directRosterEdit = !publish && (options.catalogIntent || !Object.keys(options).length);
  const editBaseline = directRosterEdit && !options.catalogIntent ? closedHolidayCompletionBaseline(current.input, rawInput) : current.input;
  const manualEdits = directRosterEdit ? draftManualRosterEdits(editBaseline, rawInput) : undefined;
  const directAssignmentsChanged = directRosterEdit && stableEscalaJson(current.input.assignments) !== stableEscalaJson(rawInput.assignments);
  const operatorChangedGeneration = !actor.admin && !workbook && !options.proposalProof && escalaGenerationSettingsChanged(current.input, rawInput);
  const lockedKeys = new Set(current.input.assignments.filter(day => day.locked === true).map(assignmentKey));
  const requiresUnlockAuthority =
    !publish && !options.proposalProof && rawInput.assignments.some(day => day.locked === false && lockedKeys.has(assignmentKey(day)));
  if (options.rebaseId) await requireEscalaCapability(actor, "settings.manage");
  let fixedRestChanged = false;
  if (!actor.admin) {
    if (approvalId) await loadEscalaApproval(actor, approvalId, prisma, current.input);
    if (options.proposalProof) verifyEscalaProposal(options.proposalProof, await proposalScope(actor, current), input);
    if (workbook) {
      if (!managedWorkbook)
        assertEscalaProtectedAssignments(workbookHolidayRestBaseline(localWorkbook?.input ?? current.input, input, workbook.holidayRestRemovals), input);
    } else if (!options.serverEnrollment && !removal && !absence)
      fixedRestChanged = assertEscalaOperationalInput(
        editBaseline,
        input,
        ESCALA_CAPABILITIES.filter(capability => decideEscalaPermission(context, capability).allowed),
        Boolean(options.proposalProof),
        options.catalogIntent,
        canUnlock,
        manualEdits,
        options.proposalProof ? await withMunicipalHolidays(actor.tenantId, current.input) : undefined,
      );
  } else if (options.proposalProof) verifyEscalaProposal(options.proposalProof, await proposalScope(actor, current), input);
  else if (approvalId && !options.rebaseId && !options.serverEnrollment && !removal && !absence) {
    // An administrator may edit rules/data, but an old approval must not certify the new regime.
    const audit = options.adminImport?.audit;
    const approvalInput = audit?.purpose === "ABSENCES" ? importAbsenceApprovalView(current.input, input, audit.startDate, audit.endDate) : input;
    try {
      if (!workbook && !holidayRest)
        assertEscalaOperationalInput(
          approvalView(editBaseline),
          approvalView(approvalInput),
          ESCALA_CAPABILITIES,
          false,
          Boolean(options.catalogIntent),
          canUnlock,
          manualEdits,
        );
    } catch (error) {
      if (!(error instanceof EscalaError) || error.code !== "ESCALA_PROTECTED_INPUT") throw error;
      approvalId = null;
    }
  }
  if (
    input.branchCode !== current.input.branchCode ||
    input.startDate !== current.input.startDate ||
    input.endDate !== current.input.endDate ||
    input.periodMode !== current.input.periodMode
  ) {
    throw new EscalaError(409, "ESCALA_IDENTITY_CHANGED", "Filial e período identificam esta escala. Crie outra proposta para alterar esses campos.");
  }
  if (!options.proposalProof) assertNoNewManualHolidayRest(current.input, input);
  if (!workbook && !options.proposalProof && input.scheduleWorkbookDates?.some(isLegacyWorkbookDate)) {
    const legacyIssues = (value: EscalaInput) =>
      validateEscala(value).issues.filter(issue => issue.code === "SUNDAY_ROTATION" && issue.date && isLegacyWorkbookDate(issue.date));
    const identity = (issue: ReturnType<typeof legacyIssues>[number]) => JSON.stringify([issue.employeeId, issue.date, issue.periodStart]);
    const known = new Set(legacyIssues(current.input).map(identity));
    const introduced = legacyIssues(input).find(issue => !known.has(identity(issue)));
    if (introduced) throw new EscalaError(422, "ESCALA_LEGACY_SUNDAY_EDIT", introduced.message);
  }
  const restConflict = fixedWeekendEditIssue(current.input, input);
  if (restConflict)
    throw new EscalaError(
      422,
      "ESCALA_FIXED_WEEKEND",
      `A filial tem folgas fixas no sábado e no domingo. Confira a marcação de ${restConflict.date.split("-").reverse().join("/")}.`,
    );
  if (absence && !absence.changedDates.size) return current;
  if (options.serverEnrollment || (actor.admin && directRosterEdit && !options.catalogIntent))
    input = completeClosedHolidaysForNewEmployees(current.input, input);
  input = materializeManualShiftOverrides(input);
  if (!options.proposalProof && !options.adminImport && !options.rebaseId && !options.serverEnrollment && !removal) {
    const { assertLocalShiftCatalogIntegrity } = await import("./shift-catalog/local-integrity");
    assertLocalShiftCatalogIntegrity(current.input, input);
  }
  const manualIssue =
    workbook || directRosterEdit
      ? newDraftManualShiftIssues(current.input, input, manualEdits)[0]
      : (manualShiftIssues(input)[0] ?? manualAssignmentIssues(input)[0]);
  if (manualIssue) throw new EscalaError(422, manualIssue.code, manualIssue.message);
  preserveLockedAssignments(excludeConfirmedImportAbsences(editBaseline, input, options.adminImport), input, canUnlock, manualEdits);
  input = updateSavedScenario(input, current.input, Boolean(removal), recheckSunday);
  if (storeClosingMinutes(current.input) !== storeClosingMinutes(input)) {
    input = {
      ...input,
      needsRegeneration: input.needsRegeneration || input.assignments.length > 0,
      demands: input.demands.filter(demand => demand.estimated !== true),
    };
  }
  input = preserveCalendarSourceContext(current.input, publishedPlanningContext(input, []));
  const lateWork = workAfterStoreClosing(input);
  if (lateWork.length && !publish) {
    const previous = new Map(current.input.assignments.map(day => [assignmentKey(day), day]));
    const previousShifts = new Map(current.input.shifts.map(shift => [shift.id, shift.segments]));
    const nextShifts = new Map(input.shifts.map(shift => [shift.id, shift.segments]));
    // Keep an obsolete draft recoverable, including an explicit unlock. Never
    // accept newly introduced or edited late work, even with a caller-supplied stale flag.
    const unchangedLateWork = lateWork.every(day => {
      const old = previous.get(assignmentKey(day));
      return (
        old?.kind === "WORK" &&
        old.shiftId === day.shiftId &&
        JSON.stringify(previousShifts.get(old.shiftId ?? "")) === JSON.stringify(nextShifts.get(day.shiftId ?? ""))
      );
    });
    if (!unchangedLateWork)
      throw new EscalaError(
        422,
        "ESCALA_CLOSING_EXCEEDED",
        `Há trabalho após o fechamento da loja (${storeClosingLabel(input)}). Ajuste a saída ou gere uma nova proposta antes de salvar. Os registros não foram alterados.`,
      );
    input = { ...input, needsRegeneration: true };
  }
  if (!publish && !options.proposalProof && !input.needsRegeneration) {
    // The client fingerprint identifies the scenario, not the submitted estimated values.
    if (
      actor.admin &&
      !Object.keys(options).length &&
      (input.coverageBasis !== current.input.coverageBasis || stableEscalaJson(estimatedDemands(input)) !== stableEscalaJson(estimatedDemands(current.input)))
    )
      input = withoutEstimatedCoverage(input);
    input = refreshInformationalCoverage(input);
  }
  let validation = validateSavedEscala(input);
  const status = publish ? "PUBLISHED" : "DRAFT";
  const alreadyPublished = publish && current.status === "PUBLISHED";
  const unchangedDraft =
    !publish &&
    current.status === "DRAFT" &&
    !Object.keys(options).length &&
    approvalId === current.approvedPolicyVersionId &&
    stableEscalaJson(current.input) === stableEscalaJson(input);
  const revision = expectedRevision + 1;
  const updatedAt = new Date();
  let groupedAutosave = false;
  let restHiddenEmployeeIds: string[] = [];
  let officialFpre136EmployeeIds: string[] | undefined;
  let workbookWorkforce: EscalaWorkspace["workforce"];
  await prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, publish ? "workspace.publish" : "workspace.save", current.input.branchCode, tx);
      if (holidayRest) await assertHolidayRestTransaction(actor, tx, { workspaceId: id, current: current.input, expectedRevision, approvalId }, holidayRest);
      if (directAssignmentsChanged && !options.catalogIntent) await requireEscalaCapability(actor, "schedule.apply", current.input.branchCode, tx);
      if (directAssignmentsChanged && !options.catalogIntent && rawInput.assignments.some(day => day.kind === "OFF"))
        assertNoNewManualHolidayRest(current.input, await withMunicipalHolidays(actor.tenantId, rawInput, tx));
      if (operatorChangedGeneration) {
        await requireEscalaCapability(actor, "workspace.save", current.input.branchCode, tx);
        await requireEscalaCapability(actor, "schedule.generate", current.input.branchCode, tx);
      }
      if (workbook) for (const capability of workbookCapabilities) await requireEscalaCapability(actor, capability, input.branchCode, tx);
      const projected = managedWorkbook ? await verifyWorkbookWorkforceAbsences(tx, actor, current, rawInput, managedWorkbook) : undefined;
      const workforceInput = projected
        ? { ...withCurrentIdentity(rawInput, current.input), assignments: rawInput.assignments.filter(day => !projected.addedKeys.has(assignmentKey(day))) }
        : rawInput;
      const workforce = await checkWorkforceWrite(tx, actor.tenantId, current, workforceInput, {
        legacyTeamWrite: Boolean(options.adminImport || options.serverEnrollment || removal),
        absenceCommand: options.manualAbsence,
        // Absence write checks use the stripped input, but scope must see the AF
        // that was independently re-projected and verified in this transaction.
        ...(projected ? { verifiedWorkbookScope: rawInput } : {}),
      });
      if (localWorkbook && workforce) throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "A filial tem Base Global vinculada. Confira a planilha novamente.");
      if (fixedRestChanged) await requireEscalaCapability(actor, "employee.manage", current.input.branchCode, tx);
      if (options.adminImport) {
        await requireEscalaCapability(actor, "import.manage", undefined, tx);
        await options.adminImport.verify(tx, current, rawInput);
      }
      if (workbook) {
        if (projected && !actor.admin)
          assertEscalaProtectedAssignments(workbookHolidayRestBaseline(projected.input, rawInput, workbook.holidayRestRemovals), rawInput);
        for (const edit of localWorkbook?.edits ?? []) await assertNoPublishedAbsenceChanges(tx, actor.tenantId, id, current.input, edit);
        input = await workbook.bind(tx, input);
        const boundHolidayRestBaseline = workbookHolidayRestBaseline(current.input, input, workbook.holidayRestRemovals);
        if (!preservesClosedHolidayRestApprovals(boundHolidayRestBaseline.assignments, input.assignments))
          throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "A planilha não pode criar uma aprovação de folga no feriado.");
        assertWorkbookAbsenceProjection(projected?.input ?? localWorkbook?.input ?? current.input, input);
        validation = validateSavedEscala(input);
      }
      if (!publish && workforce) officialFpre136EmployeeIds = confirmedFpre136EmployeeIds(input, projected?.snapshot ?? workforce.snapshot);
      if (projected) {
        const hidden = openEndedAbsenceEmployeeIds(input, projected.snapshot);
        const { openEndedAbsenceEmployeeIds: _oldOpenAbsences, ...previousWorkforce } = current.workforce ?? { needsSync: false };
        workbookWorkforce = {
          ...previousWorkforce,
          needsSync: false,
          officialFpre136EmployeeIds,
          ...(hidden.length ? { openEndedAbsenceEmployeeIds: hidden } : {}),
        };
      }
      await assertManualCatalogSelections(actor, input, current.input, tx, Boolean(workbook));
      if (absence) {
        await requireEscalaCapability(actor, "employee.manage", current.input.branchCode, tx);
        await assertNoPublishedAbsenceChanges(tx, actor.tenantId, id, current.input, absence);
      }
      if (requiresUnlockAuthority) await requireEscalaCapability(actor, "workspace.unlock", current.input.branchCode, tx);
      if (options.proposalProof) {
        await requireEscalaCapability(actor, "schedule.apply", current.input.branchCode, tx);
        verifyEscalaProposal(options.proposalProof, await proposalScope(actor, current, tx), rawInput);
        if (hasSplitMonthlyWeek(input)) {
          // An adjacent publication can change without altering the draft's
          // signed revision. Recheck the week under the same tenant write lock.
          const peers = await readPublishedPlanningPeers(actor, id, input, tx);
          assertPublishedBoundary(
            publishedPlanningContext(materializeManualShiftOverrides(input), peers, peers),
            publishedPlanningContext(materializeManualShiftOverrides(current.input), peers, peers),
          );
        }
      }
      if ((publish && current.status !== "PUBLISHED") || options.proposalProof || options.rebaseId)
        await requireCurrentMunicipalHolidays(actor.tenantId, input, tx);
      if (options.serverEnrollment) await requireEscalaCapability(actor, "employee.manage", current.input.branchCode, tx);
      if (removal) {
        await requireEscalaCapability(actor, "employee.manage", current.input.branchCode, tx);
        await assertEscalaEmployeeRemovalAllowed(tx, actor.tenantId, id, expectedRevision, current.input, removal.employeeId);
      }
      if (options.catalogIntent) {
        await requireEscalaCapability(actor, "shift.manage", current.input.branchCode, tx);
        if (options.assignedValidatorClock) await verifyValidatorShiftIntent(tx, options.assignedValidatorClock);
        if (options.assignedCatalogCode !== undefined) {
          const { getActiveTurnoCatalogEntry, lockGlobalTurnoCatalog } = await import("./shift-catalog/catalog");
          await lockGlobalTurnoCatalog(tx);
          await getActiveTurnoCatalogEntry(actor, options.assignedCatalogCode, tx);
        }
      }
      if (options.rebaseId) await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      if (approvalId) {
        const approved = await loadEscalaApproval(actor, approvalId, tx, input);
        if (
          approved.row.branchCode !== input.branchCode ||
          approved.row.startDate !== input.startDate ||
          approved.row.endDate !== input.endDate ||
          approved.row.visibleMonth !== (input.visibleMonth ?? null)
        )
          throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "Configuração de outro período.");
      }
      if (publish) {
        input = materializeFpre136References(await preservePublishedContinuity(tx, actor, id, input));
        await assertTransferredWorkDoesNotOverlap(tx, actor.tenantId, input, workforce?.snapshot);
        validation = validateSavedEscala(input);
        if (!validation.readyToPublish)
          throw new EscalaError(422, "ESCALA_NOT_READY", "A escala possui impedimentos ou pendências. Resolva a conferência antes de publicar.");
        if (workforce) restHiddenEmployeeIds = openEndedAbsenceEmployeeIds(input, workforce.snapshot);
      }
      if (alreadyPublished || unchangedDraft) {
        if (unchangedDraft) await assertTrainingWritable(tx, actor.tenantId, id, current.input, input, false);
        const latest = await tx.escalaWorkspace.findFirst({ where: { id, tenantId: actor.tenantId, revision: expectedRevision }, select: { revision: true } });
        if (!latest)
          throw new EscalaError(409, "ESCALA_STALE_REVISION", "Esta escala foi alterada por outra pessoa. Recarregue a versão atual antes de continuar.");
        return;
      }
      if (projected) await persistWorkbookWorkforceAbsences(tx, actor, input.branchCode, projected);
      await assertTrainingWritable(tx, actor.tenantId, id, current.input, input, publish);
      const updated = await tx.escalaWorkspace.updateMany({
        where: { id, tenantId: actor.tenantId, revision: expectedRevision },
        data: { revision, status, branchName: input.branchName, updatedAt, ...(projected ? { workforceState: projected.state as Prisma.InputJsonValue } : {}) },
      });
      if (updated.count !== 1)
        throw new EscalaError(409, "ESCALA_STALE_REVISION", "Esta escala foi alterada por outra pessoa. Recarregue a versão atual antes de continuar.");
      const autosave = isAutosaveCandidate({
        publish,
        optionCount: Object.keys(options).length,
        status: current.status,
        approvalChanged: approvalId !== current.approvedPolicyVersionId,
      });
      groupedAutosave =
        autosave && (await replaceGroupedAutosave(tx, { actor, workspaceId: id, previousRevision: expectedRevision, approvalId, now: updatedAt }));
      await tx.escalaRevision.create({
        data: {
          tenantId: actor.tenantId,
          workspaceId: id,
          revision,
          status,
          input: snapshotJson(input),
          createdById: actor.userId,
          approvedPolicyVersionId: approvalId,
          ...actorProvenance(actor),
          ...(autosave ? { autosave: true } : {}),
          ...(restHiddenEmployeeIds.length ? { restHiddenEmployeeIds } : {}),
        },
      });
      const importedTeam = options.adminImport?.audit;
      if (importedTeam?.purpose === "EMPLOYEES")
        await persistEscalaImportedTeam(tx, {
          tenantId: actor.tenantId,
          workspaceId: id,
          revision,
          startDate: importedTeam.startDate,
          endDate: importedTeam.endDate,
          input,
        });
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: publish ? "PUBLISH" : "UPDATE",
          entity: "EscalaWorkspace",
          entityId: id,
          metadata: {
            ...actorProvenance(actor),
            tenantId: actor.tenantId,
            revision,
            previousRevision: expectedRevision,
            employeeCount: input.employees.length,
            ...(groupedAutosave ? { groupedAutosave: true } : {}),
            approvedPolicyVersionId: approvalId,
            approvalInvalidated: Boolean(current.approvedPolicyVersionId && !approvalId),
            ...(options.adminImport ? { adminImport: options.adminImport.audit } : {}),
            ...(workbook
              ? {
                  importedScheduleWorkbook: {
                    ...workbook.audit,
                    ...(projected?.added.length ? { workforceAbsences: projected.added.length } : {}),
                    ...(localWorkbook?.edits.length ? { localAbsences: localWorkbook.edits.length } : {}),
                  },
                }
              : {}),
            ...(absence ? { manualAbsence: { ...options.manualAbsence, changedDays: absence.changedDates.size } } : {}),
            ...(holidayRest ? { closedHolidayRest: holidayRestAudit(holidayRest) } : {}),
            ...(editBaseline !== current.input ? { filledClosedHolidays: editBaseline.assignments.length - current.input.assignments.length } : {}),
            ...(removal ? { removedEmployeeId: removal.employeeId } : {}),
            ...(options.serverEnrollment ? { employeeId: options.serverEnrollment.employeeId, regimeModelId: options.serverEnrollment.regimeModelId } : {}),
          },
        },
      });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
  if (alreadyPublished || unchangedDraft) return current;
  const { workforce: draftWorkforce, ...metadata } = current;
  const workforce = publish
    ? restHiddenEmployeeIds.length
      ? { needsSync: false, openEndedAbsenceEmployeeIds: restHiddenEmployeeIds }
      : undefined
    : (workbookWorkforce ?? (draftWorkforce && { ...draftWorkforce, officialFpre136EmployeeIds }));
  return {
    ...metadata,
    revision,
    status,
    input,
    validation,
    approvedPolicyVersionId: approvalId,
    updatedAt: updatedAt.toISOString(),
    ...(workforce ? { workforce } : {}),
  } as EscalaWorkspace;
}

function assertRevision(workspace: EscalaWorkspace, expectedRevision: number) {
  if (workspace.revision !== expectedRevision)
    throw new EscalaError(409, "ESCALA_STALE_REVISION", "A versão da proposta mudou. Recarregue a escala e gere uma nova análise.");
}

export function generateEscala(actor: EscalaActor, id: string, expectedRevision: number, options?: Parameters<typeof generateEscalaWith>[4]) {
  return generateEscalaWith({ getEscala, assertRevision, parseEscalaInput, recheckEscalaGeneration }, actor, id, expectedRevision, options);
}

/** Explicit deletion; FK Restrict requires removing the exact revisions in the same transaction. */
export async function deleteEscala(actor: EscalaActor, id: string, expectedRevision: number) {
  await requireEscalaCapability(actor, "workspace.delete");
  const row = await prisma.escalaWorkspace.findFirst({ where: { id, tenantId: actor.tenantId } });
  if (!row) throw new EscalaError(404, "ESCALA_NOT_FOUND", "Planejamento não encontrado nesta empresa.");
  const permission = await branchPermission(actor, row.branchCode);
  requireEscalaPermission(permission, "edit");
  if (row.revision !== expectedRevision) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou. Recarregue antes de excluir.");
  await prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "workspace.delete", undefined, tx);
      const lockKey = `escalas-publication:${JSON.stringify([actor.tenantId, row.branchCode])}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      const current = await tx.escalaWorkspace.findFirst({ where: { id, tenantId: actor.tenantId } });
      if (!current || current.revision !== expectedRevision)
        throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou durante a exclusão. Recarregue a lista.");
      await assertCanDeleteTrainingDraft(tx, actor.tenantId, id, expectedRevision);
      const published = await tx.escalaRevision.findFirst({
        where: { tenantId: actor.tenantId, workspaceId: id, status: "PUBLISHED" },
        orderBy: { revision: "desc" },
        select: { revision: true },
      });
      if (published) requireEscalaPermission(permission, "publish");
      await assertNoExternalPlanReferences(tx, current);
      const approvalOrigins = await tx.escalaBranchPolicyVersion.count({ where: { tenantId: actor.tenantId, originWorkspaceId: id } });
      if (approvalOrigins && (!actor.admin || published))
        throw new EscalaError(
          409,
          "ESCALA_DELETE_DEPENDENCY",
          published
            ? "Este planejamento publicado originou a configuração aprovada da filial; o histórico de aprovação é preservado."
            : "Este rascunho originou uma configuração aprovada da filial. Só um administrador pode excluí-lo.",
        );
      await assertNoOperationalPlanData(tx, current);
      if (approvalOrigins) await removeReplacedDraftApprovals(tx, actor.tenantId, current);
      if (published) await assertPublishedPlanCanBeDeleted(tx, current);
      await preserveLatestEscalaImportedTeamBeforeDelete(tx, actor.tenantId, row.branchCode, id);
      await tx.escalaRevision.deleteMany({ where: { tenantId: actor.tenantId, workspaceId: id } });
      const deleted = await tx.escalaWorkspace.deleteMany({ where: { tenantId: actor.tenantId, id, revision: expectedRevision } });
      if (deleted.count !== 1) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou durante a exclusão. Nenhum dado foi removido.");
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: "DELETE",
          entity: "EscalaWorkspace",
          entityId: id,
          metadata: {
            ...actorProvenance(actor),
            tenantId: actor.tenantId,
            revision: expectedRevision,
            branchCode: current.branchCode,
            startDate: current.startDate,
            endDate: current.endDate,
            lastPublishedRevision: published?.revision ?? null,
          },
        },
      });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
  return { deletedId: id };
}
