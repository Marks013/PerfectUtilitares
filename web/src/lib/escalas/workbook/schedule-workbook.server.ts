import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { requireEscalaCapability, type EscalaActor } from "../access/access";
import { addDays, operationalDates } from "../dates";
import { publishedPlanningContext } from "../continuity";
import { EscalaError } from "../errors";
import { assertWorkbookAbsenceScope } from "../workforce/global-workforce-binding";
import { readWorkforceForDraft } from "../workforce/global-workforce-draft";
import { projectEscalaWorkforceDraft } from "../workforce/global-workforce-domain";
import { requireCurrentMunicipalHolidays } from "../holidays/municipal-holiday-projection.server";
import { stableEscalaJson } from "../operational-input-policy";
import { hasSplitMonthlyWeek } from "../planning-calendar";
import { readPublishedPlanningPeers } from "../planning-context.server";
import { getEscala, parseEscalaInput, saveEscala } from "../service";
import { ensureTurnoCatalogMarkings, lockGlobalTurnoCatalog } from "../shift-catalog/catalog";
import { markingKey } from "../shift-catalog/domain";
import { newDraftManualShiftIssues } from "../shift-catalog/manual-override";
import { workbookAbsenceRowError } from "./workbook-absence-blocks";
import {
  bindWorkbookCatalog,
  planScheduleWorkbook,
  readScheduleWorkbook,
  ScheduleWorkbookContentError,
  workbookClockKeys,
  workbookIssuesError,
} from "./schedule-workbook";
import { withConfirmedWorkbookIdentity } from "./schedule-workbook-planning-rules";
import { fixedRestChanges } from "../rest/fixed-rest-summary";
import { resolveWorkbookAbsences, reviewWorkbookAbsences } from "./schedule-workbook-absences";
import { readWorkbookCatalog } from "./schedule-workbook-catalog";
import { identityTargets, workbookIdentityChanges } from "./schedule-workbook-identity";
import type { ScheduleWorkbookCommand, ScheduleWorkbookDiagnostics, ScheduleWorkbookPreview } from "./schedule-workbook-contracts";
import type { WorkbookIssue } from "./schedule-workbook-errors";
import { withPartialRows } from "./schedule-workbook-partial";
import { nameWorkbookError, nameWorkbookNotices, type WorkbookLinePeople } from "./schedule-workbook-people";
import { scheduleWorkbookConflictDetails, type WorkbookPreservedMark } from "./schedule-workbook-diagnostics";
import { assertTrainingDraftUnchanged } from "../training/training-draft-guard";
import type { EscalaInput, EscalaIssue } from "../types";
import { validateEscala, validateSavedEscala } from "../validation/validation";
import { applyFixedWeekendProfile } from "../rest/rest-configuration";
import { prepareLocalWorkbookAbsences, prepareWorkbookWorkforceAbsences } from "./workbook-workforce-absences";

const readWorkforceBase = (tenantId: string, branchCode: string) => db.transaction(tx => readWorkforceForDraft(tx, tenantId, branchCode));

function workbookEmployeeLines(input: EscalaInput, rows: Awaited<ReturnType<typeof readScheduleWorkbook>>) {
  const registrations = new Map(rows.map(row => [row.registration, row.line]));
  return new Map(
    input.employees.flatMap(person => {
      const line = registrations.get(person.registration);
      return line === undefined ? [] : [[person.id, line] as const];
    }),
  );
}

const absenceDependentWorkbookChecks = new Set([
  "FIVE_BY_TWO",
  "WEEKLY_MINUTES",
  "WEEKLY_LIMIT",
  "MIXED_42_WEEK",
  "WORK_STREAK",
  "SUNDAY_ROTATION",
  "CONSECUTIVE_REST_LIMIT",
  "CONSECUTIVE_OFF",
  "WEEKLY_REST",
  "INTER_SHIFT_REST",
]);
const workbookCatalogRequired = (missing: ReturnType<typeof planScheduleWorkbook>["missing"]) =>
  new ScheduleWorkbookContentError(
    "Peça à administração para cadastrar os horários indicados no catálogo global. Depois, confira a planilha novamente.",
    {
      issues: [],
      general: missing.map(marks => ({ source: "FILE", title: "Horário sem cadastro", message: marks.join(" · ") })),
    },
    "TURNO_CATALOG_REQUIRED",
  );

function workbookContinuityKey(input: EscalaInput) {
  const records = input.employees.flatMap(person => [...(person.planningHistory ?? []), ...(person.planningFuture ?? [])]);
  const ids = new Set(records.flatMap(day => (day.shiftId ? [day.shiftId] : [])));
  return stableEscalaJson([records, input.shifts.filter(shift => ids.has(shift.id)).map(shift => [shift.id, shift.segments])]);
}

function newWorkbookConflict(
  before: EscalaInput,
  after: EscalaInput,
  rows: Awaited<ReturnType<typeof readScheduleWorkbook>>,
  incomplete: boolean,
  pendingAbsences: ReturnType<typeof reviewWorkbookAbsences>["pending"] = [],
) {
  const key = (issue: EscalaIssue) => JSON.stringify([issue.code, issue.employeeId, issue.date, issue.message]);
  const lines = workbookEmployeeLines(after, rows);
  // Compare both grids over the same dates, keeping the earlier records for continuity.
  const scopedBefore = {
    ...before,
    scheduleWorkbookDates: after.scheduleWorkbookDates,
    scheduleWorkbookLegacyPrefixOmitted: after.scheduleWorkbookLegacyPrefixOmitted,
  };
  const validationOptions = { workbookReview: true };
  const assignmentKey = (day: EscalaInput["assignments"][number]) => `${day.employeeId}\0${day.date}`;
  const oldKinds = new Map(before.assignments.map(day => [assignmentKey(day), day.kind]));
  const pendingByPerson = new Map<string, typeof pendingAbsences>();
  for (const request of pendingAbsences) {
    const personRequests = pendingByPerson.get(request.person.id) ?? [];
    personRequests.push(request);
    pendingByPerson.set(request.person.id, personRequests);
  }
  const awaitsAbsence = (issue: EscalaIssue) => {
    const requests = issue.employeeId ? pendingByPerson.get(issue.employeeId) : undefined;
    if (!requests?.length) return false;
    if (!issue.date || !absenceDependentWorkbookChecks.has(issue.code)) return false;
    const start = issue.periodStart ?? issue.date,
      end = issue.periodEnd ?? issue.date;
    return requests.some(request => {
      if (request.startDate > end || request.lastMarkedDate < start) return false;
      if (issue.code !== "SUNDAY_ROTATION") return true;
      for (let sunday = start; sunday <= end; sunday = addDays(sunday, 7)) {
        if (request.row.absenceMarks?.has(sunday)) return true;
      }
      return false;
    });
  };
  const baseline = new Set(
    validateEscala(scopedBefore, validationOptions)
      .issues.filter(issue => issue.severity === "ERROR")
      .map(key),
  );
  const nextIssues = validateEscala(after, validationOptions).issues;
  const errors = new Map(
    [...newDraftManualShiftIssues(before, after), ...nextIssues]
      .filter(issue => issue.severity === "ERROR" && !baseline.has(key(issue)) && !awaitsAbsence(issue))
      // Team-wide conclusions depend on rows whose changes could not be interpreted.
      .filter(issue => !incomplete || (issue.employeeId && lines.has(issue.employeeId)))
      .map(issue => [key(issue), issue]),
  );
  if (!errors.size) return;
  const rowsByLine = new Map(rows.map(row => [row.line, row]));
  const preservedMarks = new Map<string, WorkbookPreservedMark[]>();
  for (const day of after.assignments) {
    const line = lines.get(day.employeeId);
    if (
      line === undefined ||
      !rowsByLine.get(line)?.blankDates?.has(day.date) ||
      (day.kind !== "OFF" && day.kind !== "WORK" && day.kind !== "DUTY") ||
      oldKinds.get(assignmentKey(day)) !== day.kind
    )
      continue;
    const marks = preservedMarks.get(day.employeeId) ?? [];
    marks.push({ date: day.date, kind: day.kind });
    preservedMarks.set(day.employeeId, marks);
  }
  const details = scheduleWorkbookConflictDetails(after, [...errors.values()], lines, preservedMarks);
  const count = details.issues.length;
  const message =
    count === 0
      ? "A planilha entra em conflito com o rascunho. Confira os ajustes abaixo."
      : count === 1
        ? "Uma linha precisa de ajuste antes de importar."
        : `${count} linhas precisam de ajuste antes de importar.`;
  return new ScheduleWorkbookContentError(message, details, "ESCALA_WORKBOOK_CONFLICT");
}

function workbookPublicationIssues(input: EscalaInput, rows: Awaited<ReturnType<typeof readScheduleWorkbook>>) {
  const lines = workbookEmployeeLines(input, rows);
  const people = new Map(input.employees.map(person => [person.id, person]));
  const assessment = validateSavedEscala(input).issues;
  const issues = assessment
    .filter(issue => issue.severity !== "WARNING")
    .map(issue => {
      if (issue.code !== "DAY_PENDING" || !issue.employeeId || lines.has(issue.employeeId)) return issue;
      const person = people.get(issue.employeeId);
      return person ? { ...issue, message: `${person.name} (matrícula ${person.registration}). ${issue.message}` } : issue;
    });
  return issues.length ? scheduleWorkbookConflictDetails(input, issues, lines) : undefined;
}

function workbookMarkingWarnings(
  input: EscalaInput,
  rows: Awaited<ReturnType<typeof readScheduleWorkbook>>,
  preserved: ScheduleWorkbookDiagnostics["issues"],
): ScheduleWorkbookPreview["markingWarnings"] {
  const unmarked = rows.filter(row => row.unmarkedCalendar);
  if (!unmarked.length && !preserved.length) return;
  const names = new Map(input.employees.map(person => [person.registration, person.name]));
  return {
    issues: [
      ...preserved,
      ...unmarked.map(
        ({ line, registration }) =>
          ({
            line,
            source: "FILE",
            message: `${names.get(registration) ?? "Colaborador"} (matrícula ${registration}) está sem marcações nos dias importados. Nesses dias, as marcações já salvas no rascunho serão mantidas.`,
          }) as const,
      ),
    ].sort((first, second) => first.line - second.line),
  };
}

async function workbookPass(
  actor: EscalaActor,
  command: ScheduleWorkbookCommand,
  bytes: Buffer,
  excluded: ReadonlySet<number>,
  ignored: WorkbookIssue[],
  people: WorkbookLinePeople,
) {
  const current = await getEscala(actor, command.workspaceId);
  const branch = current.input.branchCode;
  await requireEscalaCapability(actor, "import.schedule.xlsx", branch);
  if (!current.canEdit) throw new EscalaError(403, "ESCALA_WORKBOOK_FORBIDDEN", "Você não pode importar neste rascunho.");
  if (current.status !== "DRAFT" || current.revision !== command.expectedRevision || current.workforce?.needsSync) {
    throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "Abra o rascunho atualizado e confira a planilha novamente.");
  }
  await requireEscalaCapability(actor, "workspace.save", branch);
  await requireEscalaCapability(actor, "schedule.apply", branch);
  await requireEscalaCapability(actor, "shift.manage", branch);
  await requireEscalaCapability(actor, "employee.manage", branch);
  if (command.action === "APPLY" && command.confirmIdentityChanges && !actor.admin) {
    throw new EscalaError(403, "ESCALA_WORKBOOK_IDENTITY_ADMIN_ONLY", "Somente administradores podem atualizar cargo e setor pela planilha.");
  }
  const issues: ScheduleWorkbookDiagnostics["issues"] = [];
  const fileRows = await readScheduleWorkbook(bytes, current.input, issues, people);
  // Importação parcial: linhas com erro de passagens anteriores ficam de fora e intactas no rascunho.
  for (let index = issues.length - 1; excluded.size && index >= 0; index--) if (excluded.has(issues[index].line)) issues.splice(index, 1);
  const rows = fileRows.filter(row => !excluded.has(row.line));
  if (!rows.length) throw workbookIssuesError({ issues: [...issues, ...ignored] });
  const dates = rows[0].dates;
  await requireCurrentMunicipalHolidays(actor.tenantId, current.input, undefined, dates);
  const configured = applyFixedWeekendProfile(current.input);
  const base = await readWorkforceBase(actor.tenantId, branch);
  const officialDates = base && projectEscalaWorkforceDraft(base.snapshot, branch, configured.startDate, configured.endDate).absenceDates;
  const { pending, absenceRequests, registeredDays, ...absenceNotices } = reviewWorkbookAbsences(
    configured,
    rows,
    officialDates ?? undefined,
    base?.snapshot.absences,
  );
  // Cargo e setor da planilha diferentes do cadastro: aparecem na prévia e só mudam com a confirmação do administrador.
  const identityPeople = workbookIdentityChanges(configured.employees, rows);
  const confirmedIdentity = command.action === "APPLY" && command.confirmIdentityChanges === true && !issues.length ? identityTargets(identityPeople) : [];
  // Confirmações de linhas deixadas de fora numa importação parcial não valem nesta passagem.
  const confirmations = command.absenceConfirmations?.filter(item => !excluded.has(item.line)) ?? [];
  const { complete, events } = resolveWorkbookAbsences(pending, issues.length ? [] : confirmations, configured);
  const confirmedEvents = complete && !issues.length ? events : [];
  const prepared =
    !issues.length && (confirmedEvents.length || registeredDays.length || confirmedIdentity.length)
      ? await prepareWorkbookWorkforceAbsences(actor, current, confirmedEvents, dates, registeredDays, confirmedIdentity).catch(error => {
          throw workbookAbsenceRowError(error, rows);
        })
      : undefined;
  const localAbsences = prepared && !prepared.intent && events.length ? events : undefined;
  const absenceInput = localAbsences
    ? prepareLocalWorkbookAbsences(configured, localAbsences, dates, actor.admin).input
    : prepared?.intent
      ? applyFixedWeekendProfile(prepared.input)
      : configured;
  const dateRanges: ScheduleWorkbookPreview["dateRanges"] = [];
  for (const date of dates) {
    const last = dateRanges.at(-1);
    if (last && addDays(last.to, 1) === date) last.to = date;
    else dateRanges.push({ from: date, to: date });
  }
  const catalog = await readWorkbookCatalog(workbookClockKeys(rows));
  const replaceManualClockLines = [...new Set(command.replaceManualClockLines)].sort((a, b) => a - b);
  const clockChoices = {
    ...(command.clockChangeFrom ? { clockChangeFrom: command.clockChangeFrom } : {}),
    ...(command.removeSavedClocks ? { removeSavedClocks: true } : {}),
  };
  const plan = planScheduleWorkbook(absenceInput, rows, catalog, !actor.admin, issues, new Set(replaceManualClockLines), clockChoices);
  if (!plan.acceptedRows.length) throw workbookIssuesError({ issues });
  const next = plan.onlyTraining ? current.input : parseEscalaInput(plan.input);
  // Check the same official neighbor revisions for both grids. Do not trust a
  // context saved in the draft before the adjacent month was published.
  const split = !plan.onlyTraining && hasSplitMonthlyWeek(current.input);
  const peers = split ? await readPublishedPlanningPeers(actor, current.id, current.input) : [];
  const contextualNext = split ? publishedPlanningContext(next, peers, peers) : next;
  const continuityKey = split ? workbookContinuityKey(contextualNext) : null;
  // While AF is unconfirmed, report only conflicts independent of those dates.
  const conflict = newWorkbookConflict(
    split ? publishedPlanningContext(configured, peers, peers) : configured,
    contextualNext,
    plan.acceptedRows,
    issues.length > 0 || excluded.size > 0,
    complete ? [] : pending,
  );
  if (issues.length) throw workbookIssuesError({ issues: [...issues, ...(conflict?.details.issues ?? [])] });
  if (conflict) throw conflict;
  assertTrainingDraftUnchanged(current.input, next);
  if (current.workforce && current.input.scheduleWorkbookDates) {
    const previousDates = new Set(current.input.scheduleWorkbookDates);
    if (operationalDates(next).some(date => !previousDates.has(date))) {
      const scopeBase = base ?? (await readWorkforceBase(actor.tenantId, branch));
      if (scopeBase) assertWorkbookAbsenceScope(current.input, next, scopeBase.snapshot);
    }
  }
  if (!complete) {
    if (plan.missing.length && !actor.admin) throw workbookCatalogRequired(plan.missing);
    if (command.action === "APPLY")
      throw new EscalaError(422, "ESCALA_WORKBOOK_ABSENCE_REQUIRED", "Informe o motivo, o período e a previsão de retorno dos afastamentos antes de aplicar.");
    await requireEscalaCapability(actor, "import.schedule.xlsx", branch);
    return { absenceRequests, ...absenceNotices };
  }
  const markingWarnings = workbookMarkingWarnings(next, plan.acceptedRows, plan.markingWarnings);
  const { ignoredHiddenRows, ignoredHiddenSectors } = fileRows[0];
  // A confirmação de cargo e setor não entra no código da prévia: ela vale para a mesma lista que a prévia mostrou.
  const { identity: _identity, ...managedAbsences } = prepared?.intent ?? { identity: undefined };
  const absenceIntent = prepared?.intent && (prepared.intent.events.length || prepared.intent.registeredDays?.length) ? managedAbsences : null;
  const previewId = createHash("sha256")
    .update(bytes)
    .update(
      stableEscalaJson([
        actor.tenantId,
        actor.userId,
        actor.moduleSessionId,
        actor.admin,
        current.id,
        current.revision,
        next,
        plan.stats,
        [...plan.usedClocks.keys()].map(key => [key, catalog.get(key)]),
        markingWarnings,
        ignoredHiddenRows,
        events,
        absenceIntent,
        replaceManualClockLines,
        clockChoices,
        continuityKey,
        identityPeople.length ? identityPeople : null,
        excluded.size ? [...excluded].sort((a, b) => a - b) : null,
      ]),
    )
    .digest("hex");
  if (command.action === "PREVIEW") {
    const fixedRest = fixedRestChanges(current.input, next);
    const preview: ScheduleWorkbookPreview = {
      ...plan.stats,
      newShifts: plan.missing,
      registersNewShifts: actor.admin,
      previewId,
      dateRanges,
      markingWarnings,
      ...(ignoredHiddenRows ? { ignoredHiddenRows, ignoredHiddenSectors } : {}),
      ...(plan.manualClockChoices.length ? { manualClockChoices: plan.manualClockChoices } : {}),
      ...absenceNotices,
      ...(ignored.length ? { ignoredRows: { issues: [...ignored].sort((a, b) => a.line - b.line) } } : {}),
      ...(fixedRest.people ? { fixedRestChanges: fixedRest } : {}),
      ...(identityPeople.length ? { identityChanges: { canConfirm: actor.admin, people: identityPeople } } : {}),
      publicationIssues: workbookPublicationIssues(contextualNext, rows),
    };
    await requireEscalaCapability(actor, "import.schedule.xlsx", branch);
    return { preview };
  }
  if (previewId !== command.previewId) throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "A planilha ou os horários disponíveis mudaram. Confira novamente.");
  // A worksheet containing only protected training rows has no writable changes.
  if (plan.onlyTraining) return { workspace: current };
  if (plan.missing.length && !actor.admin) throw workbookCatalogRequired(plan.missing);
  if (plan.missing.length && !command.confirmNewShifts)
    throw new EscalaError(409, "ESCALA_WORKBOOK_NEW_SHIFTS", "Confirme a criação dos horários novos antes de importar.");
  const workspace = await saveEscala(actor, current.id, current.revision, withConfirmedWorkbookIdentity(next, confirmedIdentity), false, {
    scheduleWorkbook: {
      ...(confirmedIdentity.length ? { identity: confirmedIdentity } : {}),
      ...(plan.holidayRestRemovals.length ? { holidayRestRemovals: plan.holidayRestRemovals } : {}),
      ...(prepared?.intent ? { workforceAbsences: prepared.intent } : {}),
      ...(localAbsences ? { localAbsences } : {}),
      bind: async (tx, candidate) => {
        await requireCurrentMunicipalHolidays(actor.tenantId, candidate, tx, dates);
        if (split) {
          const currentPeers = await readPublishedPlanningPeers(actor, current.id, current.input, tx);
          if (workbookContinuityKey(publishedPlanningContext(next, currentPeers, currentPeers)) !== continuityKey) {
            throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "O planejamento do mês vizinho mudou. Confira a planilha novamente.");
          }
        }
        await lockGlobalTurnoCatalog(tx);
        const codes = new Map<string, number>();
        const existingClocks = new Map([...plan.usedClocks].filter(([key]) => catalog.has(key)));
        const refreshed = await readWorkbookCatalog(existingClocks, tx);
        for (const key of existingClocks.keys()) {
          const actual = refreshed.get(key);
          if (!actual || actual.code !== catalog.get(key)?.code || actual.archived) {
            throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "Um horário não está mais disponível. Confira a planilha novamente.");
          }
        }
        if (actor.admin && plan.missing.length) {
          const entries = await ensureTurnoCatalogMarkings(tx, actor, plan.missing);
          for (const entry of entries.entries) codes.set(markingKey(entry.markings), entry.code);
          if (plan.missing.some(marks => !codes.has(markingKey(marks)))) {
            throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "Não foi possível confirmar todos os horários. Confira a planilha novamente.");
          }
        }
        return bindWorkbookCatalog(candidate, codes, current.input);
      },
      audit: {
        people: plan.stats.people,
        restChanges: plan.stats.restChanges,
        clockChanges: plan.stats.clockChanges,
        ...(plan.stats.holidayRestRemovals ? { holidayRestRemovals: plan.stats.holidayRestRemovals } : {}),
        ...(confirmedIdentity.length ? { identityChanges: confirmedIdentity.length } : {}),
        ...(excluded.size ? { ignoredRows: excluded.size } : {}),
        ...(plan.stats.legacyPrefix ? { legacyPrefix: plan.stats.legacyPrefix } : {}),
      },
    },
  });
  return { workspace };
}

export async function processScheduleWorkbook(actor: EscalaActor, command: ScheduleWorkbookCommand, bytes: Buffer) {
  const people: WorkbookLinePeople = new Map();
  try {
    const result = await withPartialRows(command.allowPartial, (excluded, ignored) => workbookPass(actor, command, bytes, excluded, ignored, people));
    if (result.preview) return { ...result, preview: nameWorkbookNotices(result.preview, people) };
    return result.workspace ? result : nameWorkbookNotices(result, people);
  } catch (error) {
    throw nameWorkbookError(error, people);
  }
}
