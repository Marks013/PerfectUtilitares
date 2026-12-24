import { assignmentKey } from "../roster/assignment-key";
import { and, db, type DatabaseExecutor, type ModelFields, type Transaction } from "@/lib/db";
import type { EscalaActor } from "../access/access";
import { fixedBoundaryReservations } from "../calendar/boundary";
import { canonicalBranchCode } from "../branch/branch-code";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { addDays, isDate, operationalDates, visibleDates } from "../dates";
import { EscalaError } from "../errors";
import {
  inCompanyTeam,
  addWorkbookWorkforceAbsences,
  type EscalaWorkforceSnapshot,
  projectEscalaWorkforceDraft,
  type WorkforceAbsenceReason,
} from "../workforce/global-workforce-domain";
import { parseWorkforceDraftState, readWorkforceForDraft } from "../workforce/global-workforce-draft";
import { editDraftAbsences } from "../roster/manual-absence";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { escalaInputSchema } from "../schema";
import { assertNoTrainingAbsenceOverlap } from "../training/training-absence-guard.server";
import { type WorkbookAbsenceBlock, WorkbookAbsenceBlockedError } from "./workbook-absence-blocks";
import { withWorkbookIdentity, type WorkbookIdentityTarget } from "./schedule-workbook-identity";
import type { EscalaInput, EscalaWorkspace } from "../types";

export type WorkbookAbsenceEvent = {
  employeeId: string;
  startDate: string;
  endDate: string | null;
  reason?: WorkforceAbsenceReason;
};

export type WorkbookRegisteredAbsence = { employeeId: string; date: string };

export type WorkbookWorkforceAbsenceIntent = {
  baseRevision: number;
  events: readonly WorkbookAbsenceEvent[];
  dates: readonly string[];
  registeredDays?: readonly WorkbookRegisteredAbsence[];
  /** Cargo e setor que o administrador confirmou; gravados na Base Global na mesma transação do rascunho. */
  identity?: readonly WorkbookIdentityTarget[];
};

type Draft = Pick<EscalaWorkspace, "id" | "revision" | "status" | "input">;
type WorkforceState = NonNullable<ReturnType<typeof parseWorkforceDraftState>>;
type WorkforceBase = NonNullable<Awaited<ReturnType<typeof readWorkforceForDraft>>>;
type AddedEvent = EscalaWorkforceSnapshot["absences"][number];
const maxRevision = 2_147_483_647;
const stale = () => new EscalaError(409, "ESCALA_WORKBOOK_STALE", "O rascunho ou a Base Global mudou. Confira a planilha novamente.");
const unmanagedOpen = () =>
  new EscalaError(422, "ESCALA_WORKBOOK_ABSENCE_REQUIRES_WORKFORCE", "Um afastamento sem previsão de retorno precisa de uma Base Global vinculada à filial.");
const adminOnlyIdentity = () =>
  new EscalaError(403, "ESCALA_WORKBOOK_IDENTITY_ADMIN_ONLY", "Somente administradores podem atualizar cargo e setor pela planilha.");
const covers = (event: Pick<WorkbookAbsenceEvent, "startDate" | "endDate">, date: string) =>
  date >= event.startDate && (event.endDate === null || date <= event.endDate);

function assertWorkbookAbsenceDates(input: EscalaInput, dates: readonly string[]) {
  const visible = new Set(visibleDates(input));
  if (dates.some((date, index) => !visible.has(date) || (index > 0 && date <= dates[index - 1])))
    throw new EscalaError(422, "ESCALA_ABSENCE_PERIOD", "Escolha apenas datas visíveis neste rascunho.");
}

export function prepareLocalWorkbookAbsences(input: EscalaInput, events: readonly WorkbookAbsenceEvent[], dates: readonly string[], administrator: boolean) {
  assertWorkbookAbsenceDates(input, dates);
  let scoped = { ...input, scheduleWorkbookDates: [...dates] };
  const edits: ReturnType<typeof editDraftAbsences>[] = [];
  const claimed = new Set<string>();
  for (const event of events) {
    if (event.endDate === null) throw unmanagedOpen();
    const edit = editDraftAbsences(
      scoped,
      { action: "ADD_ABSENCE", employeeId: event.employeeId, startDate: event.startDate, endDate: event.endDate },
      administrator,
    );
    const changed = new Set([...edit.changedDates].map(date => assignmentKey({ employeeId: event.employeeId, date, kind: "ABSENCE" })));
    const conflicting = scoped.assignments.find(
      day =>
        day.employeeId === event.employeeId &&
        day.kind === "ABSENCE" &&
        covers(event, day.date) &&
        (edit.changedDates.size ||
          claimed.has(assignmentKey(day)) ||
          day.absenceSource !== "MANUAL" ||
          (event.reason !== undefined && day.absenceReason !== event.reason)),
    );
    if (conflicting) {
      const registration = scoped.employees.find(person => person.id === event.employeeId)?.registration ?? "";
      throw new WorkbookAbsenceBlockedError([{ registration, date: conflicting.date, cause: "RECORDED" }]);
    }
    for (const key of changed) claimed.add(key);
    scoped = {
      ...edit.input,
      scheduleWorkbookDates: [...dates],
      assignments:
        event.reason === undefined
          ? edit.input.assignments
          : edit.input.assignments.map(day => (changed.has(assignmentKey(day)) ? { ...day, absenceReason: event.reason } : day)),
    };
    if (edit.changedDates.size) edits.push({ ...edit, input: scoped });
  }
  return { input: { ...scoped, scheduleWorkbookDates: input.scheduleWorkbookDates }, edits };
}

function sortedAbsences(input: EscalaInput) {
  return input.assignments.filter(day => day.kind === "ABSENCE").sort((a, b) => assignmentKey(a).localeCompare(assignmentKey(b)));
}

/** Workbook clients cannot add, replace or delete ABSENCE rows outside the server projection. */
export function assertWorkbookAbsenceProjection(planned: EscalaInput, candidate: EscalaInput) {
  if (stableEscalaJson(sortedAbsences(planned)) !== stableEscalaJson(sortedAbsences(candidate)))
    throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "O lançamento só pode alterar os afastamentos conferidos na planilha.");
}

/** Só o administrador grava cargo e setor por planilha, e apenas nas matrículas que ele confirmou. */
export function assertWorkbookLocalIdentity(
  actor: EscalaActor,
  current: EscalaInput,
  candidate: EscalaInput,
  identity: readonly WorkbookIdentityTarget[] = [],
) {
  if (identity.length && !actor.admin) throw adminOnlyIdentity();
  assertWorkbookIdentityProjection(withWorkbookIdentity(current, identity), candidate);
}

/** Cargo e setor voltam ao cadastro atual; a Base Global recebe os confirmados na mesma transação. */
export const withCurrentIdentity = (candidate: EscalaInput, current: EscalaInput) =>
  withWorkbookIdentity(
    candidate,
    current.employees.map(({ registration, sector, role }) => ({ registration, sector, role })),
  );

/** A planilha só muda cargo e setor das matrículas que o administrador confirmou. */
function assertWorkbookIdentityProjection(planned: EscalaInput, candidate: EscalaInput) {
  const identity = (input: EscalaInput) =>
    input.employees.map(person => [person.id, person.sector, person.role]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  if (stableEscalaJson(identity(planned)) !== stableEscalaJson(identity(candidate)))
    throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "A planilha só pode alterar cargo e setor das pessoas confirmadas pelo administrador.");
}

function workforceIdentityTargets(base: WorkforceBase, branch: string, identity: readonly WorkbookIdentityTarget[]) {
  const listed = new Set(
    base.snapshot.people.filter(person => person.branchCode === branch && inCompanyTeam(person)).map(person => person.employee.registration),
  );
  if (identity.some(target => !listed.has(target.registration))) throw stale();
}

function projectManaged(
  actor: EscalaActor,
  input: EscalaInput,
  state: WorkforceState,
  base: WorkforceBase,
  events: readonly WorkbookAbsenceEvent[],
  dates: readonly string[],
  registeredDays: readonly WorkbookRegisteredAbsence[] = [],
  identity: readonly WorkbookIdentityTarget[] = [],
) {
  assertWorkbookAbsenceDates(input, dates);
  const employees = new Map(input.employees.map(person => [person.id, person]));
  const branch = canonicalBranchCode(input.branchCode);
  const official = new Map(
    base.snapshot.people.filter(person => person.branchCode === branch && inCompanyTeam(person)).map(person => [person.employee.registration, person]),
  );
  const recorded = events.map(({ employeeId, ...event }) => {
    if (
      !isDate(event.startDate) ||
      !dates.some(date => covers(event, date)) ||
      (event.endDate !== null && (!isDate(event.endDate) || event.endDate < event.startDate))
    ) {
      throw new EscalaError(422, "ESCALA_ABSENCE_PERIOD", "Informe um afastamento válido que inclua pelo menos um dia da planilha.");
    }
    const local = employees.get(employeeId);
    const linked = local && official.get(local.registration);
    if (
      !local ||
      !linked ||
      local.activeFrom > event.startDate ||
      linked.employee.activeFrom > event.startDate ||
      (local.activeUntil && (event.endDate === null || event.endDate > local.activeUntil)) ||
      (linked.dismissedFrom && (event.endDate === null || event.endDate >= linked.dismissedFrom))
    ) {
      throw new EscalaError(422, "ESCALA_ABSENCE_EMPLOYEE", "O período do afastamento precisa respeitar o vínculo atual na Base Global desta filial.");
    }
    return { ...event, registration: local.registration };
  });
  workforceIdentityTargets(base, branch, identity);
  const withAbsences = addWorkbookWorkforceAbsences(base.snapshot, recorded);
  const { added } = withAbsences;
  const targets = new Map(identity.map(target => [target.registration, target]));
  let identityChanged = 0;
  const snapshot = !targets.size
    ? withAbsences.snapshot
    : {
        ...withAbsences.snapshot,
        people: withAbsences.snapshot.people.map(person => {
          const target = person.branchCode === branch && inCompanyTeam(person) ? targets.get(person.employee.registration) : undefined;
          if (!target || (person.employee.sector === target.sector && person.employee.role === target.role)) return person;
          identityChanged++;
          return { ...person, employee: { ...person.employee, sector: target.sector, role: target.role } };
        }),
      };
  const changed = added.length > 0 || identityChanged > 0;
  const eventKey = (registration: string, startDate: string) => JSON.stringify([registration, startDate]);
  const newEvents = new Set(added.map(item => eventKey(item.registration, item.startDate)));
  if (changed && base.revision >= maxRevision) throw new EscalaError(409, "ESCALA_WORKFORCE_REVISION_LIMIT", "A Base Global atingiu o limite de revisões.");
  const assignments = new Map(input.assignments.map(day => [assignmentKey(day), day]));
  const closed = new Set(applyLocalHolidayCalendar(input).policy.closedDates);
  const managed = new Map(state.managedAbsenceKeys.map(([employeeId, date]) => [`${employeeId}\0${date}`, [employeeId, date] as [string, string]]));
  const addedKeys = new Set<string>();
  const blocks: WorkbookAbsenceBlock[] = [];
  const projectDay = (person: EscalaInput["employees"][number], date: string, reason: WorkforceAbsenceReason | undefined, newlyRecorded: boolean) => {
    const assignment = { employeeId: person.id, date, kind: "ABSENCE", ...(reason ? { absenceReason: reason } : {}) } as const;
    const key = assignmentKey(assignment);
    const current = assignments.get(key);
    if (current?.kind === "ABSENCE") {
      // O afastamento existente prevalece; só um motivo diferente pede decisão.
      if (newlyRecorded && !addedKeys.has(key) && reason && current.absenceReason && reason !== current.absenceReason)
        blocks.push({ registration: person.registration, date, cause: "RECORDED" });
      return;
    }
    if (current?.kind === "HOLIDAY" || closed.has(date)) return;
    // Horário manual é preferência de dia trabalhado: não impede afastamento e volta a valer no retorno.
    // Dia sem marca de fixação não aparece fixado na grade: só o operador continua sem poder alterá-lo.
    if (current && (current.locked === true || (!actor.admin && current.locked !== false))) {
      blocks.push({ registration: person.registration, date, cause: current.locked ? "LOCKED" : "ADMIN_ONLY" });
      return;
    }
    assignments.set(key, assignment);
    managed.set(key, [person.id, date]);
    addedKeys.add(key);
  };
  if (registeredDays.length) {
    const { absenceDates, absenceReasons } = projectEscalaWorkforceDraft(base.snapshot, branch, input.startDate, input.endDate);
    const workbookDates = new Set(dates);
    for (const { employeeId, date } of registeredDays) {
      const person = employees.get(employeeId);
      if (
        !person ||
        !workbookDates.has(date) ||
        date < person.activeFrom ||
        (person.activeUntil && date > person.activeUntil) ||
        !absenceDates.get(person.registration)?.has(date)
      )
        throw stale();
      projectDay(person, date, absenceReasons?.get(person.registration)?.get(date) ?? undefined, false);
    }
  }
  for (const event of events) {
    const person = employees.get(event.employeeId);
    if (!person) throw stale();
    const newlyRecorded = newEvents.has(eventKey(person.registration, event.startDate));
    for (const date of dates) if (covers(event, date)) projectDay(person, date, event.reason, newlyRecorded);
  }
  if (blocks.length) throw new WorkbookAbsenceBlockedError(blocks);
  const nextState = {
    ...state,
    baseRevision: base.revision + Number(changed),
    managedAbsenceKeys: [...managed].sort(([left], [right]) => left.localeCompare(right)).map(([, value]) => value),
  };
  return {
    input: withWorkbookIdentity({ ...input, assignments: [...assignments.values()] }, identity),
    addedKeys,
    snapshot,
    added,
    changed,
    identityChanged,
    state: nextState,
    baseRevision: base.revision,
  };
}

async function context(executor: DatabaseExecutor, actor: EscalaActor, workspace: Draft) {
  if (workspace.status !== "DRAFT") throw stale();
  const base = await readWorkforceForDraft(executor, actor.tenantId, workspace.input.branchCode);
  if (!base) return undefined;
  const row = await executor.orm.public.EscalaWorkspace.select("workforceState").first({
    id: workspace.id,
    tenantId: actor.tenantId,
    revision: workspace.revision,
    status: "DRAFT",
  });
  const state = parseWorkforceDraftState(row?.workforceState);
  if (!state || state.baseRevision !== base.revision) throw stale();
  return { base, state };
}

async function assertPublished(executor: DatabaseExecutor, tenantId: string, workspace: Draft, events: readonly AddedEvent[]) {
  if (!events.length) return;
  const first = events.map(event => event.startDate).sort()[0];
  const last = events.some(event => event.endDate === null)
    ? undefined
    : events
        .map(event => event.endDate as string)
        .sort()
        .at(-1);
  const branchCode = workspace.input.branchCode;
  const eventsByRegistration = new Map<string, AddedEvent[]>();
  for (const event of events) {
    const personEvents = eventsByRegistration.get(event.registration) ?? [];
    personEvents.push(event);
    eventsByRegistration.set(event.registration, personEvents);
  }
  let neighbors = executor.orm.public.EscalaWorkspace.where(row =>
    and(
      row.tenantId.eq(tenantId),
      row.branchCode.eq(branchCode),
      row.id.neq(workspace.id),
      row.endDate.gte(addDays(first, -1)),
      row.status.eq("PUBLISHED"),
      row.revisions.some(revision => and(revision.tenantId.eq(tenantId), revision.status.eq("PUBLISHED"))),
    ),
  );
  if (last) neighbors = neighbors.where(row => row.startDate.lte(last));
  const peers = await neighbors
    .select("id")
    .include("revisions", revisions =>
      revisions
        .where({ tenantId, status: "PUBLISHED" })
        .orderBy(revision => revision.revision.desc())
        .limit(1)
        .select("input"),
    )
    .all();
  const blocks: WorkbookAbsenceBlock[] = [];
  const unreadable = () =>
    new EscalaError(409, "ESCALA_ABSENCE_CONFLICT", "Um planejamento publicado desta filial não pôde ser conferido. Nenhum afastamento foi alterado.");
  for (const peer of peers) {
    const parsed = escalaInputSchema.safeParse(peer.revisions[0]?.input);
    if (!parsed.success || canonicalBranchCode(parsed.data.branchCode) !== canonicalBranchCode(branchCode)) throw unreadable();
    const people = new Map(parsed.data.employees.map(person => [person.id, person.registration]));
    const overnight = new Set(
      parsed.data.shifts.filter(shift => shift.segments.some(segment => segment.kind !== "BREAK" && segment.end > 1440)).map(shift => shift.id),
    );
    for (const day of [...parsed.data.assignments, ...fixedBoundaryReservations(parsed.data)]) {
      const registration = people.get(day.employeeId);
      const personEvents = registration ? eventsByRegistration.get(registration) : undefined;
      const overlap = personEvents?.some(
        event => covers(event, day.date) || (day.kind === "WORK" && day.shiftId && overnight.has(day.shiftId) && covers(event, addDays(day.date, 1))),
      );
      if (registration && overlap) blocks.push({ registration, date: day.date, cause: "PUBLISHED" });
    }
  }
  if (blocks.length) throw new WorkbookAbsenceBlockedError(blocks);
}

export async function prepareWorkbookWorkforceAbsences(
  actor: EscalaActor,
  workspace: Draft,
  events: readonly WorkbookAbsenceEvent[],
  dates: readonly string[] = operationalDates(workspace.input),
  registeredDays: readonly WorkbookRegisteredAbsence[] = [],
  identity: readonly WorkbookIdentityTarget[] = [],
): Promise<{ input: EscalaInput; intent?: WorkbookWorkforceAbsenceIntent }> {
  if (!events.length && !registeredDays.length && !identity.length) return { input: workspace.input };
  const source = await context(db, actor, workspace);
  if (!source) {
    if (registeredDays.length) throw stale();
    if (events.some(event => event.endDate === null)) throw unmanagedOpen();
    return { input: workspace.input };
  }
  const projected = projectManaged(actor, workspace.input, source.state, source.base, events, dates, registeredDays);
  workforceIdentityTargets(source.base, canonicalBranchCode(workspace.input.branchCode), identity);
  await assertPublished(db, actor.tenantId, workspace, projected.added);
  await assertNoTrainingAbsenceOverlap(db, actor.tenantId, projected.added);
  // O planejamento da planilha segue com o cadastro atual; cargo e setor confirmados só entram ao salvar.
  return {
    input: projected.input,
    intent: {
      baseRevision: source.base.revision,
      events: events.map(event => ({ ...event })),
      dates: [...dates],
      ...(registeredDays.length ? { registeredDays: registeredDays.map(day => ({ ...day })) } : {}),
      ...(identity.length ? { identity: identity.map(target => ({ ...target })) } : {}),
    },
  };
}

export async function verifyWorkbookWorkforceAbsences(
  tx: Transaction,
  actor: EscalaActor,
  workspace: Draft,
  candidate: EscalaInput,
  intent: WorkbookWorkforceAbsenceIntent,
) {
  if (intent.identity?.length && !actor.admin) throw adminOnlyIdentity();
  const source = await context(tx, actor, workspace);
  if (!source || source.base.revision !== intent.baseRevision || stableEscalaJson(intent.dates) !== stableEscalaJson(operationalDates(candidate)))
    throw stale();
  const projected = projectManaged(actor, workspace.input, source.state, source.base, intent.events, intent.dates, intent.registeredDays, intent.identity);
  assertWorkbookAbsenceProjection(projected.input, candidate);
  assertWorkbookIdentityProjection(projected.input, candidate);
  if (projected.added.length) {
    const lockKey = `escalas-publication:${JSON.stringify([actor.tenantId, workspace.input.branchCode])}`;
    await tx.execute(tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.affectedCount().build());
    await assertPublished(tx, actor.tenantId, workspace, projected.added);
    await assertNoTrainingAbsenceOverlap(tx, actor.tenantId, projected.added);
  }
  return projected;
}

export async function persistWorkbookWorkforceAbsences(
  tx: Transaction,
  actor: EscalaActor,
  branchCode: string,
  projected: Awaited<ReturnType<typeof verifyWorkbookWorkforceAbsences>>,
) {
  if (!projected.changed) return;
  const revision = projected.state.baseRevision;
  const updated = await tx.orm.public.EscalaWorkforce.where({ tenantId: actor.tenantId, revision: projected.baseRevision }).updateAndCount({
    revision,
    snapshot: projected.snapshot as ModelFields["EscalaWorkforce"]["snapshot"],
  });
  if (updated !== 1) throw stale();
  const channel = actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
  if (projected.added.length)
    await tx.orm.public.AuditLog.create({
      userId: actor.userId,
      action: "IMPORT_WORKBOOK_ABSENCES",
      entity: "EscalaWorkforce",
      entityId: actor.tenantId,
      metadata: {
        branchCode,
        revision,
        previousRevision: projected.baseRevision,
        count: projected.added.length,
        ...channel,
      } as ModelFields["AuditLog"]["metadata"],
    });
  if (projected.identityChanged)
    await tx.orm.public.AuditLog.create({
      userId: actor.userId,
      action: "IMPORT_WORKBOOK_IDENTITY",
      entity: "EscalaWorkforce",
      entityId: actor.tenantId,
      metadata: {
        branchCode,
        revision,
        previousRevision: projected.baseRevision,
        count: projected.identityChanged,
        ...channel,
      } as ModelFields["AuditLog"]["metadata"],
    });
}
