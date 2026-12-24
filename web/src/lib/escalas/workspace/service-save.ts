import { assignmentKey } from "../roster/assignment-key";
import { keepBranchProfile } from "../branch/branch-profile.server";
import { db, type ModelFields, type Transaction } from "@/lib/db";
import { canonicalBranchCode } from "../branch/branch-code";
import { EscalaError, requireEscalaPermission, type EscalaActor } from "../access/access";
import { validateEscala, validateSavedEscala } from "../validation/validation";
import { operationalDates } from "../dates";
import { preserveCalendarSourceContext } from "../calendar/calendar-upgrade";
import { hasSplitMonthlyWeek } from "../calendar/planning-calendar";
import { publishedPlanningContext } from "../calendar/continuity";
import { assertPublishedBoundary, assertTrainingWritable, preservePublishedContinuity, readPublishedPlanningPeers } from "./planning-context.server";
import { checkWorkforceWrite, confirmedFpre136EmployeeIds, openEndedAbsenceEmployeeIds } from "../workforce/global-workforce-binding";
import { assertTransferredWorkDoesNotOverlap } from "../workforce/global-workforce-publication";
import { assertTrainingDraftUnchanged } from "../training/training-draft-guard";
import { assertEscalaEmployeeRemovalAllowed, inputWithoutEscalaEmployee } from "./employee-removal";
import type { EscalaInput, EscalaWorkspace } from "../types";
import { storeClosingLabel, storeClosingMinutes, workAfterStoreClosing } from "../hours/store-hours";
import { manualAssignmentIssues, manualShiftIssues, materializeManualShiftOverrides, newDraftManualShiftIssues } from "../shift-catalog/manual-override";
import { assertValidatorShiftIntent, verifyValidatorShiftIntent, type ValidatorShiftIntent } from "../shift-catalog/validator-swap";
import { lockEscalaAccess, requireEscalaCapability } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { persistEscalaImportedTeam } from "../imports/latest-imported-team";
import {
  assertEscalaOperationalInput,
  assertEscalaProtectedAssignments,
  escalaGenerationSettingsChanged,
  onlyIndividualSundayExceptionsChanged,
  stableEscalaJson,
} from "../policy/operational-input-policy";
import { ESCALA_CAPABILITIES, decideEscalaPermission } from "../access/permissions";
import { verifyEscalaProposal } from "../solver/proposal-proof";
import type { EscalaAbsenceCommand } from "../access/access-contracts";
import { assertNoPublishedAbsenceChanges, editDraftAbsences, preserveManualAbsences } from "../roster/manual-absence";
import {
  assertManualCatalogSelections,
  excludeConfirmedImportAbsences,
  importAbsenceApprovalView,
  preserveLockedAssignments,
  updateSavedScenario,
  type AdminImportSaveIntent,
} from "../policy/draft-save-policy";
import { draftManualRosterEdits } from "../roster/manual-roster-edit";
import { assertNoNewManualHolidayRest } from "../holidays/holiday-rest";
import { preservesClosedHolidayRestApprovals } from "../holidays/holiday-rest-approval";
import {
  assertHolidayRestSave,
  assertHolidayRestTransaction,
  holidayRestAudit,
  holidayRestCommands,
  type HolidayRestSave,
} from "../holidays/holiday-rest-save-guard";
import { workbookHolidayRestBaseline, type WorkbookHolidayRestRemoval } from "../workbook/schedule-workbook-holiday-rest";
import { isAutosaveCandidate, replaceGroupedAutosave } from "../revisions/draft-revision-grouping";
import { closedHolidayCompletionBaseline, completeClosedHolidaysForNewEmployees } from "../calendar/closed-holiday-assignments";
import { requireCurrentMunicipalHolidays, withMunicipalHolidays } from "../holidays/municipal-holiday-projection.server";
import { isLegacyWorkbookDate } from "../validation/labor-rules";
import { retainMonthlyCarry } from "../monthly/monthly-carry-guard";
import { preservesWorkbookHistory } from "../generation/generation-references";
import { fixedWeekendEditIssue } from "../rest/rest-configuration";
import { refreshInformationalCoverage } from "../generation/automatic-coverage";
import { materializeFpre136References } from "../imports/fpre136-schedule";
import {
  assertWorkbookAbsenceProjection,
  assertWorkbookLocalIdentity,
  persistWorkbookWorkforceAbsences,
  prepareLocalWorkbookAbsences,
  verifyWorkbookWorkforceAbsences,
  withCurrentIdentity,
  type WorkbookAbsenceEvent,
  type WorkbookWorkforceAbsenceIntent,
} from "../workbook/workbook-workforce-absences";
import { actorProvenance, assertRevision, snapshotJson } from "./service-shared";
import { getEscala } from "./service-read";
import { proposalScope } from "./service-proposal-scope";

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
  bind(tx: Transaction, input: EscalaInput): Promise<EscalaInput>;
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
    if (approvalId) await loadEscalaApproval(actor, approvalId, db, current.input);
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
    const { assertLocalShiftCatalogIntegrity } = await import("../shift-catalog/local-integrity");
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
  await db.transaction(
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
          const { getActiveTurnoCatalogEntry, lockGlobalTurnoCatalog } = await import("../shift-catalog/catalog");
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
        const latest = await tx.orm.public.EscalaWorkspace.select("revision").first({ id, tenantId: actor.tenantId, revision: expectedRevision });
        if (!latest)
          throw new EscalaError(409, "ESCALA_STALE_REVISION", "Esta escala foi alterada por outra pessoa. Recarregue a versão atual antes de continuar.");
        return;
      }
      if (projected) await persistWorkbookWorkforceAbsences(tx, actor, input.branchCode, projected);
      await assertTrainingWritable(tx, actor.tenantId, id, current.input, input, publish);
      const updated = await tx.orm.public.EscalaWorkspace.where({ id, tenantId: actor.tenantId, revision: expectedRevision }).updateAndCount({
        revision,
        status,
        branchName: input.branchName,
        updatedAt,
        ...(projected ? { workforceState: projected.state as ModelFields["EscalaWorkspace"]["workforceState"] } : {}),
      });
      if (updated !== 1)
        throw new EscalaError(409, "ESCALA_STALE_REVISION", "Esta escala foi alterada por outra pessoa. Recarregue a versão atual antes de continuar.");
      const autosave = isAutosaveCandidate({
        publish,
        optionCount: Object.keys(options).length,
        status: current.status,
        approvalChanged: approvalId !== current.approvedPolicyVersionId,
      });
      groupedAutosave =
        autosave && (await replaceGroupedAutosave(tx, { actor, workspaceId: id, previousRevision: expectedRevision, approvalId, now: updatedAt }));
      await tx.orm.public.EscalaRevision.create({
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
      await tx.orm.public.AuditLog.create({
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
        } as ModelFields["AuditLog"]["metadata"],
      });
    },
    { isolationLevel: "ReadCommitted", timeout: 15000 },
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
