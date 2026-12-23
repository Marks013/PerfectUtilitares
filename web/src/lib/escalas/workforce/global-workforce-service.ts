import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { z } from "zod";
import { type EscalaActor, lockEscalaAccess, requireEscalaCapability } from "../access/access";
import { canonicalBranchCode } from "../branch-code";
import { CsvImportDiagnosticsError } from "../imports/csv-import-diagnostics";
import { addDays, isDate } from "../dates";
import { knownSexKey, readKnownEmployeeSex } from "./global-workforce-known-sex";
import { isEscalaPlanningParticipant } from "../eligibility";
import { EscalaError } from "../errors";
import { fphi105IgnoredRows, parseFphi105Report } from "../imports/fphi105";
import { parseFpre129Report } from "../imports/fpre129";
import { reviewFpre136JourneyCodes } from "../imports/fpre136-journey-codes";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import {
  applyEscalaWorkforceFphi105,
  applyEscalaWorkforceFpre129,
  dismissEscalaWorkforcePerson,
  type EscalaWorkforceSnapshot,
  escalaWorkforceSnapshotSchema,
  maxEscalaWorkforcePeople,
  setEscalaWorkforceAbsence,
  setEscalaWorkforceReturnDate,
} from "./global-workforce-domain";
import { branchWorkforceClockId, validateBranchWorkforceShift, validateDefaultWorkforceShift } from "./global-workforce-shift-rules";
import { applyEscalaWorkforceFpre136 } from "./global-workforce-team-import";
import { type EscalaImportPreview, type ImportOptions, readFpre136WorkforceSource } from "../imports/import";
import { workforceShiftLoadCheck } from "./global-workforce-shift-load";
import { ensureTurnoCatalogMarkings, findTurnoCatalogMarkings, getActiveTurnoCatalogEntry, lockGlobalTurnoCatalog } from "../shift-catalog/catalog";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { clockMinutes, markingKey, markingsFromShift } from "../shift-catalog/domain";
import { manualCatalogShift } from "../shift-catalog/manual-override";
import { escalaAbsenceReasons, type EscalaShift } from "../types";
import { assertNoTrainingAbsenceOverlap } from "../training/training-absence-guard.server";
import { partialFileBranches } from "./global-workforce-coverage";
import { ownReturnCorrection, protectedWorkforceChange, returnTrail } from "./global-workforce-protected";

const branch = z.string().trim().min(1).max(160).transform(canonicalBranchCode);
const registration = z.string().trim().min(1).max(160);
const date = z.string().refine(isDate);
const sex = z.enum(["M", "F"]);
const clock = z
  .string()
  .length(5)
  .refine(value => clockMinutes(value) !== null);
const maxRevision = 2_147_483_647;
const expectedRevision = z.number().int().positive().max(maxRevision);
const permanentCode = z.number().int().min(1500).max(2_000_000_000);
const fourMarks = z.tuple([clock, clock, clock, clock]);
const fields = {
  branchCode: branch,
  registration,
  expectedRevision,
};
const commandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("CREATE_PERSON"),
    ...fields,
    registration: z
      .string()
      .trim()
      .regex(/^\d{1,60}$/),
    name: z.string().trim().min(1).max(160),
    sector: z.string().trim().max(160),
    role: z.string().trim().max(160),
    activeFrom: date,
    sex,
  }),
  z.strictObject({
    action: z.literal("UPDATE_PERSON"),
    ...fields,
    name: z.string().trim().min(1).max(160).optional(),
    sector: z.string().trim().max(160).optional(),
    role: z.string().trim().max(160).optional(),
    activeFrom: date.optional(),
    sex: sex.optional(),
  }),
  z.strictObject({
    action: z.literal("SET_ABSENCE"),
    ...fields,
    startDate: date,
    endDate: date.nullable(),
    previousStartDate: date.optional(),
    reason: z.enum(escalaAbsenceReasons).optional(),
  }),
  z
    .strictObject({
      action: z.literal("SET_PERSON_SHIFT"),
      ...fields,
      shiftId: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[\p{L}\p{N}_.:-]+$/u)
        .optional(),
      catalogCode: permanentCode.optional(),
      expectedMarkings: fourMarks.optional(),
    })
    .refine(value =>
      value.shiftId !== undefined
        ? value.catalogCode === undefined && value.expectedMarkings === undefined
        : value.catalogCode !== undefined && value.expectedMarkings !== undefined,
    ),
  z.strictObject({
    action: z.literal("ADD_BRANCH_SHIFT"),
    branchCode: branch,
    expectedRevision,
    catalogCode: permanentCode,
    expectedMarkings: fourMarks,
    confirm: z.literal(true),
  }),
  z.strictObject({ action: z.literal("CREATE_BRANCH_SHIFT"), branchCode: branch, expectedRevision, markings: fourMarks, confirm: z.literal(true) }),
  z.strictObject({ action: z.literal("REMOVE_ABSENCE"), ...fields, startDate: date }),
  z.strictObject({ action: z.literal("SET_RETURN_DATE"), ...fields, startDate: date, returnDate: date }),
  z.strictObject({ action: z.literal("DISMISS_PERSON"), ...fields, dismissedFrom: date }),
]);
type ManualCommand = z.output<typeof commandSchema>;
type WorkforcePerson = EscalaWorkforceSnapshot["people"][number];

const stale = () => new EscalaError(409, "ESCALA_WORKFORCE_STALE", "A base global mudou. Recarregue antes de editar.");

async function loadSnapshot(tx: Prisma.TransactionClient, tenantId: string, requireInitialized = true) {
  const stored = await tx.escalaWorkforce.findUnique({
    where: { tenantId },
    select: { revision: true, snapshot: true },
  });
  if (!stored) {
    if (requireInitialized) throw new EscalaError(409, "ESCALA_WORKFORCE_NOT_READY", "A base global ainda não foi inicializada.");
    return { revision: 0, snapshot: { version: 1, people: [], catalogs: [], absences: [] } satisfies EscalaWorkforceSnapshot };
  }
  const snapshot = escalaWorkforceSnapshotSchema.safeParse(stored.snapshot);
  if (!snapshot.success) throw new EscalaError(409, "ESCALA_WORKFORCE_INVALID", "A base global não passou na conferência.");
  return { revision: stored.revision, snapshot: snapshot.data };
}

function newAbsenceTime(previous: EscalaWorkforceSnapshot, next: EscalaWorkforceSnapshot) {
  if (next.absences === previous.absences) return [];
  const key = (event: EscalaWorkforceSnapshot["absences"][number]) => JSON.stringify([event.registration, event.startDate]);
  const formerAbsences = new Map(previous.absences.map(event => [key(event), event]));
  return next.absences.flatMap(event => {
    const former = formerAbsences.get(key(event));
    if (!former) return [event];
    if (former.endDate === null || (event.endDate !== null && event.endDate <= former.endDate)) return [];
    return [{ ...event, startDate: addDays(former.endDate, 1) }];
  });
}

async function persistChange(
  tx: Prisma.TransactionClient,
  actor: EscalaActor,
  current: Awaited<ReturnType<typeof loadSnapshot>>,
  next: EscalaWorkforceSnapshot,
  action: string,
  summary: { branchCode: string; returnKey?: string } | { rowCount: number },
) {
  if (next === current.snapshot) return { revision: current.revision, changed: false };
  const validated = escalaWorkforceSnapshotSchema.safeParse(next);
  if (!validated.success) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_CHANGE", "A alteração é incompatível com a base global.");
  }
  await assertNoTrainingAbsenceOverlap(tx, actor.tenantId, newAbsenceTime(current.snapshot, next));
  if (current.revision === maxRevision) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_REVISION_LIMIT", "A base global atingiu o limite de revisões.");
  }
  const revision = current.revision + 1;
  const data = { revision, snapshot: validated.data as Prisma.InputJsonValue };
  if (current.revision === 0) {
    try {
      await tx.escalaWorkforce.create({ data: { tenantId: actor.tenantId, ...data } });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") throw stale();
      throw error;
    }
  } else {
    const updated = await tx.escalaWorkforce.updateMany({ where: { tenantId: actor.tenantId, revision: current.revision }, data });
    if (updated.count !== 1) throw stale();
  }
  if ((action === "SET_PERSON_SHIFT" || action === "ADD_BRANCH_SHIFT" || action === "CREATE_BRANCH_SHIFT") && "branchCode" in summary) {
    // The catalog/employee delta was branch-local. Do not rewrite other inputs or make
    // a stale or published schedule appear synchronized.
    await tx.$executeRaw`
      UPDATE "EscalaWorkspace"
      SET "workforceState" = jsonb_set("workforceState", '{baseRevision}', to_jsonb(${revision}::integer), false)
      WHERE "tenantId" = ${actor.tenantId} AND "branchCode" <> ${summary.branchCode} AND "status" = 'DRAFT'
        AND "workforceState" -> 'baseRevision' = to_jsonb(${current.revision}::integer)
    `;
  }
  const provenance = actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
  await tx.auditLog.create({
    data: {
      userId: actor.userId,
      action,
      entity: "EscalaWorkforce",
      entityId: actor.tenantId,
      metadata: { ...provenance, ...summary, previousRevision: current.revision, revision },
    },
  });
  return { revision, changed: true };
}

export async function readEscalaWorkforceBranch(actor: EscalaActor, branchCode: string) {
  const target = branch.safeParse(branchCode);
  if (!target.success) throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_BRANCH", "Informe uma filial válida.");
  return prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireEscalaCapability(actor, "employee.manage", target.data, tx);
    const { revision, snapshot } = await loadSnapshot(tx, actor.tenantId, false);
    const people = snapshot.people.filter(person => person.branchCode === target.data);
    const registrations = new Set(people.map(person => person.employee.registration));
    return {
      revision,
      ...(actor.admin && snapshot.sourceCompanyCode !== undefined ? { sourceCompanyCode: snapshot.sourceCompanyCode } : {}),
      people: people.map(person => {
        const scoped = { ...person };
        delete scoped.previousBranchCodes;
        return scoped;
      }),
      catalogs: snapshot.catalogs.filter(catalog => catalog.branchCode === target.data),
      absences: snapshot.absences.filter(absence => registrations.has(absence.registration)),
    };
  });
}

const workforceDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
function setPersonShift(snapshot: EscalaWorkforceSnapshot, person: WorkforcePerson, shift: EscalaShift): EscalaWorkforceSnapshot {
  const employee = person.employee;
  const today = workforceDate.format(new Date());
  if (
    person.listed === false ||
    (person.dismissedFrom && person.dismissedFrom <= today) ||
    employee.activeFrom > today ||
    !isEscalaPlanningParticipant(employee)
  ) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_PERSON_INACTIVE", "Escolha um colaborador ativo da equipe da filial.");
  }
  if (
    snapshot.absences.some(
      absence => absence.registration === employee.registration && absence.startDate <= today && (!absence.endDate || absence.endDate >= today),
    )
  ) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_PERSON_ABSENT", "Colaboradores em afastamento vigente não recebem um novo horário padrão.");
  }
  const source = employee.sourceSchedule?.weekday;
  const zeroSource = source && /^00:00(?:\s*(?:[-/]\s*)?00:00){3}$/.test(source.trim());
  if (effectiveScheduleMode(employee) === "UNTIMED" || zeroSource) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_UNTIMED", "Colaboradores sem controle de horário não recebem um horário padrão.");
  }

  const shifts = snapshot.catalogs.find(catalog => catalog.branchCode === person.branchCode)?.shifts ?? [];
  const duration = validateDefaultWorkforceShift(shift, today);
  const shiftId = shift.id;

  const issue = workforceShiftLoadCheck(employee, shifts, today)(duration);
  if (issue) throw new EscalaError(422, issue.code, issue.message);

  if (
    employee.scheduleMode === "TIMED" &&
    employee.fixedImportedShiftId === shiftId &&
    employee.shiftIds.length === 1 &&
    employee.shiftIds[0] === shiftId &&
    employee.originalShiftIds?.length === 1 &&
    employee.originalShiftIds[0] === shiftId
  )
    return snapshot;
  return {
    ...snapshot,
    people: snapshot.people.map(item =>
      item === person
        ? {
            ...item,
            employee: { ...employee, scheduleMode: "TIMED", shiftIds: [shiftId], originalShiftIds: [shiftId], fixedImportedShiftId: shiftId },
          }
        : item,
    ),
  };
}

function findBranchCatalog(snapshot: EscalaWorkforceSnapshot, branchCode: string) {
  const catalog = snapshot.catalogs.find(entry => entry.branchCode === branchCode);
  if (!catalog) throw new EscalaError(404, "ESCALA_WORKFORCE_INVALID_BRANCH", "A filial não está cadastrada na base global.");
  return catalog;
}

function appendBranchClock(
  snapshot: EscalaWorkforceSnapshot,
  catalog: ReturnType<typeof findBranchCatalog>,
  markings: TurnoClockMarks,
  catalogCode: number,
  canonical = false,
) {
  const shiftId = branchWorkforceClockId(catalog.branchCode, markings);
  const today = workforceDate.format(new Date());
  const shift = manualCatalogShift({ catalogCode, shiftId, markings, effectiveFrom: today, effectiveUntil: today });
  const sameClock = (existing: EscalaShift) => {
    const result = markingsFromShift(existing);
    return result.ok && markingKey(result.markings) === markingKey(markings);
  };
  const existing = catalog.shifts.find(item => item.id === shiftId);
  if (existing && !sameClock(existing)) {
    throw new EscalaError(409, "TURNO_LOCAL_ID_CONFLICT", "O horário conflita com uma referência existente da filial.");
  }
  validateBranchWorkforceShift(shift, today);
  const registered = existing ?? (!canonical ? catalog.shifts.find(sameClock) : undefined);
  if (registered) return { snapshot, shift: registered };
  // A foreign/imported ID is not an authority for approval. Keep its historical
  // references, and create at most one context-bound alias for active choices.
  if (catalog.shifts.length >= 120) {
    throw new EscalaError(422, "ESCALA_SHIFT_LIMIT", "O catálogo da filial atingiu o limite de 120 horários.");
  }

  const next = {
    ...snapshot,
    catalogs: snapshot.catalogs.map(item =>
      item === catalog
        ? {
            ...item,
            shifts: [...item.shifts, shift],
          }
        : item,
    ),
  };
  return { snapshot: next, shift };
}

async function expectedCatalogClock(tx: Prisma.TransactionClient, actor: EscalaActor, catalogCode: number, expectedMarkings: TurnoClockMarks) {
  const entry = await getActiveTurnoCatalogEntry(actor, catalogCode, tx);
  if (markingKey(expectedMarkings) !== markingKey(entry.markings)) {
    throw new EscalaError(409, "TURNO_CATALOG_STALE", "O código agora corresponde a outro horário. Atualize o catálogo antes de confirmar.");
  }
  return entry;
}

async function resolvePersonClock(
  tx: Prisma.TransactionClient,
  actor: EscalaActor,
  snapshot: EscalaWorkforceSnapshot,
  person: WorkforcePerson,
  command: Extract<ManualCommand, { action: "SET_PERSON_SHIFT" }>,
) {
  const catalog = findBranchCatalog(snapshot, person.branchCode);
  await lockGlobalTurnoCatalog(tx);
  const entry =
    command.catalogCode !== undefined && command.expectedMarkings
      ? await expectedCatalogClock(tx, actor, command.catalogCode, command.expectedMarkings)
      : await resolveLegacyPersonClock(tx, actor, catalog, command.shiftId);
  const selected = appendBranchClock(snapshot, catalog, entry.markings, entry.code, true);
  return setPersonShift(selected.snapshot, person, selected.shift);
}

async function resolveLegacyPersonClock(
  tx: Prisma.TransactionClient,
  actor: EscalaActor,
  catalog: ReturnType<typeof findBranchCatalog>,
  shiftId: string | undefined,
) {
  const old = catalog.shifts.find(item => item.id === shiftId);
  if (!old) throw new EscalaError(404, "ESCALA_WORKFORCE_SHIFT_NOT_FOUND", "O horário não consta no catálogo desta filial.");
  validateDefaultWorkforceShift(old, workforceDate.format(new Date()));
  const result = markingsFromShift(old);
  const registered = result.ok ? await findTurnoCatalogMarkings(actor, result.markings, tx) : null;
  if (!result.ok || !registered || registered.archived) {
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_CATALOG_REQUIRED",
      "Esse horário não possui código ativo no catálogo. Selecione um horário do catálogo do sistema.",
    );
  }
  return { code: registered.code, markings: result.markings };
}

function applyManualChange(
  snapshot: EscalaWorkforceSnapshot,
  person: WorkforcePerson,
  command: Exclude<ManualCommand, { action: "CREATE_PERSON" | "ADD_BRANCH_SHIFT" | "CREATE_BRANCH_SHIFT" | "SET_PERSON_SHIFT" }>,
  keepOrigin: boolean,
): EscalaWorkforceSnapshot {
  switch (command.action) {
    case "UPDATE_PERSON": {
      const { name, sector, role, activeFrom, sex } = command;
      const employee = {
        ...person.employee,
        name: name ?? person.employee.name,
        sector: sector ?? person.employee.sector,
        role: role ?? person.employee.role,
        activeFrom: activeFrom ?? person.employee.activeFrom,
        sex: sex ?? person.employee.sex,
      };
      if (
        employee.name === person.employee.name &&
        employee.sector === person.employee.sector &&
        employee.role === person.employee.role &&
        employee.activeFrom === person.employee.activeFrom &&
        employee.sex === person.employee.sex
      )
        return snapshot;
      return { ...snapshot, people: snapshot.people.map(item => (item === person ? { ...item, employee } : item)) };
    }
    case "SET_ABSENCE":
      return setEscalaWorkforceAbsence(snapshot, person, command, keepOrigin);
    case "REMOVE_ABSENCE": {
      const absences = snapshot.absences.filter(absence => absence.registration !== command.registration || absence.startDate !== command.startDate);
      return absences.length === snapshot.absences.length ? snapshot : { ...snapshot, absences };
    }
    case "SET_RETURN_DATE":
      return setEscalaWorkforceReturnDate(snapshot, command, command.returnDate);
    case "DISMISS_PERSON":
      return dismissEscalaWorkforcePerson(snapshot, command.registration, command.dismissedFrom);
  }
}

function addWorkforcePerson(snapshot: EscalaWorkforceSnapshot, command: Extract<ManualCommand, { action: "CREATE_PERSON" }>): EscalaWorkforceSnapshot {
  const { branchCode, registration, name, sector, role, activeFrom, sex } = command;
  const identity = (value: string) => value.replace(/^0+(?=\d)/, "");
  if (snapshot.people.some(person => identity(person.employee.registration) === identity(registration))) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_DUPLICATE_REGISTRATION", "A matrícula informada já consta na base global.");
  }
  if (!snapshot.catalogs.some(catalog => catalog.branchCode === branchCode)) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_BRANCH", "A filial não está cadastrada na base global.");
  }
  return {
    ...snapshot,
    people: [
      ...snapshot.people,
      {
        branchCode,
        dismissedFrom: null,
        employee: {
          id: `global-${createHash("sha256").update(registration).digest("hex").slice(0, 24)}`,
          registration,
          name,
          sector,
          role,
          activeFrom,
          sex,
          weeklyHours: 42,
          weeklyHoursMode: "BRANCH",
          shiftIds: [],
          scheduleMode: "MISSING",
          offMode: "VARIABLE",
          fixedOffDays: [],
          offPattern: "ANY",
          maxConsecutiveSundays: 1,
          preferredOffDays: [],
          sundayRestRule: "PROTECTIVE",
          historyKnown: false,
          history: [],
        },
      },
    ],
  };
}

/** Internal command boundary: scope comes from the stored identity, not from a client-supplied snapshot. */
export async function editEscalaWorkforce(actor: EscalaActor, rawCommand: unknown) {
  const parsed = commandSchema.safeParse(rawCommand);
  if (!parsed.success) throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Confira os dados da alteração.");
  const command = parsed.data;
  return prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      if (command.action === "ADD_BRANCH_SHIFT" || command.action === "CREATE_BRANCH_SHIFT") {
        if (!actor.admin)
          throw new EscalaError(
            403,
            "ESCALA_ACTION_FORBIDDEN",
            "Somente administradores podem cadastrar ou disponibilizar horários nesta filial. Escolha um código ativo do catálogo.",
          );
        await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      } else await requireEscalaCapability(actor, "employee.manage", command.branchCode, tx);
      if (command.action === "SET_PERSON_SHIFT" || command.action === "ADD_BRANCH_SHIFT" || command.action === "CREATE_BRANCH_SHIFT") {
        await requireEscalaCapability(actor, "shift.manage", command.branchCode, tx);
      }
      const current = await loadSnapshot(tx, actor.tenantId);
      if (current.revision !== command.expectedRevision) throw stale();
      if (command.action === "ADD_BRANCH_SHIFT") {
        const catalog = findBranchCatalog(current.snapshot, command.branchCode);
        await lockGlobalTurnoCatalog(tx);
        const entry = await expectedCatalogClock(tx, actor, command.catalogCode, command.expectedMarkings);
        const next = appendBranchClock(current.snapshot, catalog, entry.markings, entry.code).snapshot;
        return persistChange(tx, actor, current, next, command.action, { branchCode: command.branchCode });
      }
      if (command.action === "CREATE_BRANCH_SHIFT") {
        const catalog = findBranchCatalog(current.snapshot, command.branchCode);
        const { entries, createdCount } = await ensureTurnoCatalogMarkings(tx, actor, [command.markings]);
        const entry = entries[0];
        if (!entry) throw new EscalaError(409, "TURNO_CATALOG_CHANGED", "Não foi possível confirmar o código permanente. Nenhum horário foi cadastrado.");
        const next = appendBranchClock(current.snapshot, catalog, entry.markings, entry.code).snapshot;
        const result = await persistChange(tx, actor, current, next, command.action, { branchCode: command.branchCode });
        return {
          ...result,
          changed: result.changed || createdCount > 0,
          catalogEntry: entry,
          clockRegistration: createdCount > 0 ? ("CREATED" as const) : result.changed ? ("ADDED_TO_BRANCH" as const) : ("ALREADY_AVAILABLE" as const),
        };
      }
      if (command.action === "CREATE_PERSON") {
        return persistChange(tx, actor, current, addWorkforcePerson(current.snapshot, command), command.action, { branchCode: command.branchCode });
      }
      const person = current.snapshot.people.find(item => item.branchCode === command.branchCode && item.employee.registration === command.registration);
      if (!person) throw new EscalaError(404, "ESCALA_WORKFORCE_PERSON_NOT_FOUND", "Não foi encontrada uma matrícula correspondente nesta filial.");
      const protectedChange = protectedWorkforceChange(current.snapshot, person, command);
      const corrected =
        protectedChange && !actor.admin ? await ownReturnCorrection(tx, actor.tenantId, current.snapshot, person.employee.registration, command) : false;
      if (protectedChange && !corrected) {
        if (!actor.admin) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", protectedChange);
        await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      }
      const next =
        command.action === "SET_PERSON_SHIFT"
          ? await resolvePersonClock(tx, actor, current.snapshot, person, command)
          : applyManualChange(current.snapshot, person, command, corrected);
      return persistChange(tx, actor, current, next, command.action, {
        branchCode: command.branchCode,
        ...returnTrail(next, person.employee.registration, command, corrected),
      });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
}

async function requireWorkforceImporter(tx: Prisma.TransactionClient, actor: EscalaActor) {
  await lockEscalaAccess(tx, actor.tenantId);
  await requireEscalaCapability(actor, "import.manage", undefined, tx);
  if (!actor.admin) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem importar para a base global.");
}

/** Default last day for people the new file no longer lists: the final day of the month before the import. */
/** The month is read in São Paulo time: after 21:00 on the last day the UTC date is already next month. */
export function lastDayOfPreviousMonth(now: Date) {
  const part = (type: string) =>
    Number(
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit" }).formatToParts(now).find(item => item.type === type)
        ?.value,
    );
  return new Date(Date.UTC(part("year"), part("month") - 1, 0)).toISOString().slice(0, 10);
}

/** Lists leave the roster dismissed, with the history kept. Dates default to the suggestion and can be adjusted per person. */
function dismissRemovedPeople(
  next: EscalaWorkforceSnapshot,
  removed: readonly { registration: string; suggestedLastDay: string }[],
  supplied: readonly { registration: string; lastDay: string }[] = [],
) {
  const known = new Set(removed.map(person => person.registration));
  if (supplied.some(item => !known.has(item.registration)) || new Set(supplied.map(item => item.registration)).size !== supplied.length) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_PREVIEW_CHANGED", "A lista de saídas mudou. Confira o arquivo de novo.");
  }
  const dates = new Map(supplied.map(item => [item.registration, item.lastDay]));
  return removed.reduce((snapshot, person) => {
    const lastDay = dates.get(person.registration) ?? person.suggestedLastDay;
    const target = snapshot.people.find(item => item.employee.registration === person.registration);
    // dismissedFrom is the first day outside the company, so the chosen last day stays inside the employment.
    const dismissedFrom = addDays(lastDay, 1);
    if (target && dismissedFrom < target.employee.activeFrom) {
      throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_DISMISSAL", `${target.employee.name}: o último dia não pode ser anterior à admissão.`);
    }
    return dismissEscalaWorkforcePerson(snapshot, person.registration, dismissedFrom);
  }, next);
}

const normalizeCompanyCode = (value: string) => value.replace(/^0+(?=\d)/, "");
const companyRequired = () =>
  new EscalaError(
    409,
    "ESCALA_WORKFORCE_SOURCE_COMPANY_REQUIRED",
    "Informe o código oficial da empresa ao conferir o FPRE136 para vincular a origem da base global.",
  );
const companyMismatch = () =>
  new EscalaError(
    422,
    "ESCALA_WORKFORCE_SOURCE_COMPANY_MISMATCH",
    "A empresa do arquivo não corresponde ao código oficial informado ou já vinculado à base global.",
  );

function impactCounter() {
  const branches = new Map<
    string,
    { branchCode: string; added: number; removed: number; transferredIn: number; transferredOut: number; replacedAbsences: number }
  >();
  return {
    branch(branchCode: string) {
      const row = branches.get(branchCode) ?? { branchCode, added: 0, removed: 0, transferredIn: 0, transferredOut: 0, replacedAbsences: 0 };
      branches.set(branchCode, row);
      return row;
    },
    result: () => [...branches.values()].sort((first, second) => first.branchCode.localeCompare(second.branchCode)),
  };
}

function prepareFphi105(tenantId: string, current: Awaited<ReturnType<typeof loadSnapshot>>, file: Buffer) {
  const { sourceCompanyCode } = current.snapshot;
  if (sourceCompanyCode === undefined) throw companyRequired();
  const report = parseFphi105Report(file);
  const companies = report.companyCodes;
  // A bad row never blocks the others: a file with at least one valid absence is reviewed row by row.
  if (!report.records.length) {
    const first = report.issues[0];
    if (first) throw new CsvImportDiagnosticsError("ESCALA_WORKFORCE_UNREVIEWABLE_IMPORT", `Linha ${first.line}: ${first.message}`, report.issues);
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_UNREVIEWABLE_IMPORT",
      report.ignoredAttendanceRows && !report.invalidRows && !report.unrecognizedRows
        ? "O arquivo tem somente faltas do ponto ou da folha. Exporte um relatório com afastamentos."
        : "O arquivo está incompleto ou tem linhas não reconhecidas. Exporte o FPHI105 completo em CSV.",
    );
  }
  if (companies.size > 1) {
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_MULTIPLE_SOURCE_COMPANIES",
      "O arquivo mistura empresas. Exporte só a empresa desta base; pode incluir todas as filiais dela.",
    );
  }
  if (!companies.has(sourceCompanyCode)) throw companyMismatch();
  const people = new Map(current.snapshot.people.map(person => [person.employee.registration, person]));
  const employmentTypes = new Map<string, string>();
  const eventKey = (registration: string, startDate: string) => JSON.stringify([registration, startDate]);
  const existing = new Map(current.snapshot.absences.map(event => [eventKey(event.registration, event.startDate), event]));
  const reportBranches = new Map<string, string>();
  const recordsByBranch = new Map<string, { branchCode: string; rowCount: number; openRowCount: number }>();
  const unknownRegistrationRows: { line: number; registration: string }[] = [];
  const ignoredRows = fphi105IgnoredRows(report);
  const records = report.records.flatMap(({ line, registration, startDate, endDate, branchCode, employmentType }) => {
    const person = people.get(registration);
    // One registration missing from the Base Global is listed for review instead of blocking everyone else.
    if (!person) {
      unknownRegistrationRows.push({ line, registration });
      return [];
    }
    const previousType = employmentTypes.get(registration);
    const sourceBranch = branchCode ? canonicalBranchCode(branchCode) : undefined;
    const key = eventKey(registration, startDate);
    const previousBranch = reportBranches.get(key);
    const event = existing.get(key);
    // A former branch may close the known event, but cannot open or rewrite it.
    const historicalReturn =
      sourceBranch !== undefined &&
      person.previousBranchCodes?.includes(sourceBranch) &&
      endDate !== null &&
      event !== undefined &&
      (event.endDate === null || event.endDate === endDate);
    if (
      (sourceBranch !== undefined && sourceBranch !== person.branchCode && !historicalReturn) ||
      (sourceBranch !== undefined && previousBranch !== undefined && previousBranch !== sourceBranch) ||
      (previousType !== undefined && previousType !== employmentType)
    ) {
      ignoredRows.rows.push({ line, message: "A filial ou o vínculo desta matrícula não confere com o cadastro." });
      return [];
    }
    if (sourceBranch !== undefined) reportBranches.set(key, sourceBranch);
    employmentTypes.set(registration, employmentType);
    const branchCount = recordsByBranch.get(person.branchCode) ?? { branchCode: person.branchCode, rowCount: 0, openRowCount: 0 };
    branchCount.rowCount++;
    if (endDate === null) branchCount.openRowCount++;
    recordsByBranch.set(person.branchCode, branchCount);
    return [{ registration, startDate, endDate }];
  });
  if (!records.length && !unknownRegistrationRows.length && ignoredRows.rows[0])
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_AMBIGUOUS_REGISTRATION",
      `Linha ${ignoredRows.rows[0].line}: ${ignoredRows.rows[0].message} Compare o relatório com o cadastro.`,
    );
  if (!records.length)
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_UNKNOWN_REGISTRATION",
      `Linha ${unknownRegistrationRows[0]?.line}: nenhuma matrícula do arquivo está na Base Global. Confira a empresa e o cadastro.`,
    );
  const next = applyEscalaWorkforceFphi105(current.snapshot, records);
  const impact = impactCounter();
  for (const event of next.absences) {
    const previous = existing.get(eventKey(event.registration, event.startDate));
    const person = people.get(event.registration);
    if (person && previous && previous.endDate !== event.endDate) impact.branch(person.branchCode).replacedAbsences++;
  }
  const fileHash = createHash("sha256").update(file).digest("hex");
  const impactHash = createHash("sha256")
    .update(JSON.stringify([tenantId, current.revision, fileHash, next]))
    .digest("hex");
  return {
    next,
    summary: {
      revision: current.revision,
      impactHash,
      rowCount: records.length,
      ...(report.ignoredAttendanceRows ? { ignoredAttendanceRows: report.ignoredAttendanceRows } : {}),
      ...(unknownRegistrationRows.length ? { unknownRegistrationRows } : {}),
      ...(ignoredRows.rows.length || ignoredRows.unrecognized
        ? { ignoredRows: ignoredRows.rows.slice(0, 50), ignoredRowCount: ignoredRows.rows.length + ignoredRows.unrecognized }
        : {}),
      openRowCount: records.filter(record => record.endDate === null).length,
      recordsByBranch: [...recordsByBranch.values()].sort((a, b) => a.branchCode.localeCompare(b.branchCode, "pt-BR", { numeric: true })),
      changed: next !== current.snapshot,
      canApply: true,
      requiresRemovalConfirmation: false,
      impactByBranch: impact.result(),
    },
  };
}

const correctionsSchema = z
  .array(
    z.strictObject({
      line: z
        .number()
        .int()
        .min(2)
        .max(512 * 1024 + 1),
      registration: z
        .string()
        .trim()
        .regex(/^\d{1,60}$/),
    }),
  )
  .max(maxEscalaWorkforcePeople)
  .refine(rows => new Set(rows.map(row => row.line)).size === rows.length);
const employeeKey = (branchCode: string, registration: string) => JSON.stringify([branchCode, registration]);
const employeeDetail = z
  .strictObject({
    branchCode: branch,
    registration: z
      .string()
      .trim()
      .regex(/^\d{1,60}$/),
    sex: sex.optional(),
    activeFrom: date.optional(),
  })
  .refine(value => value.sex !== undefined || value.activeFrom !== undefined);
const employeeDetailsSchema = z
  .array(employeeDetail)
  .max(maxEscalaWorkforcePeople)
  .refine(rows => new Set(rows.map(row => employeeKey(row.branchCode, row.registration))).size === rows.length);
const importRevision = z.number().int().min(0).max(maxRevision);
const importFields = {
  purpose: z.enum(["EMPLOYEES", "ABSENCES", "DEMOGRAPHICS"]),
  registrationCorrections: correctionsSchema.optional(),
  employeeDetails: employeeDetailsSchema.optional(),
  sourceCompanyCode: z
    .string()
    .trim()
    .regex(/^\d{1,60}$/)
    .transform(normalizeCompanyCode)
    .optional(),
};
const workforceImportCommandSchema = z
  .discriminatedUnion("action", [
    z.strictObject({ ...importFields, action: z.literal("IMPORT_PREVIEW"), expectedRevision: importRevision.optional() }),
    z.strictObject({
      ...importFields,
      action: z.literal("IMPORT_APPLY"),
      expectedRevision: importRevision,
      impactHash: z.hash("sha256"),
      confirmRemovals: z.boolean().optional(),
      dismissals: z
        .array(z.strictObject({ registration: z.string().trim().min(1).max(160), lastDay: date }))
        .max(maxEscalaWorkforcePeople)
        .optional(),
    }),
  ])
  .refine(
    command =>
      command.purpose === "EMPLOYEES" ||
      (command.registrationCorrections === undefined &&
        command.employeeDetails === undefined &&
        command.sourceCompanyCode === undefined &&
        (command.action !== "IMPORT_APPLY" || (command.confirmRemovals === undefined && command.dismissals === undefined))),
  );
type ImportCommand = z.output<typeof workforceImportCommandSchema>;

function completeImportedEmployees(
  previews: EscalaImportPreview[],
  snapshot: EscalaWorkforceSnapshot,
  details: NonNullable<ImportCommand["employeeDetails"]>,
  knownSex: ReadonlyMap<string, "M" | "F"> = new Map(),
) {
  const existing = new Set(snapshot.people.map(person => person.employee.registration));
  const supplied = new Map(details.map(value => [employeeKey(value.branchCode, value.registration), value]));
  const missing: { branchCode: string; registration: string; name: string; needsSex: boolean; needsAdmission: boolean }[] = [];
  const corrected = previews.map(preview => {
    const branchCode = canonicalBranchCode(preview.report?.branchCode ?? "");
    return {
      ...preview,
      employees: preview.employees.map(person => {
        if (existing.has(person.registration)) return person;
        const identity = employeeKey(branchCode, person.registration);
        const detail = supplied.get(identity);
        supplied.delete(identity);
        if (detail && ((detail.sex !== undefined && person.sex !== undefined) || (detail.activeFrom !== undefined && person.activeFrom))) {
          throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Preencha somente os campos que faltam no relatório.");
        }
        const sex = person.sex ?? detail?.sex ?? knownSex.get(knownSexKey(branchCode, person.registration));
        const activeFrom = person.activeFrom || detail?.activeFrom || "";
        if (!sex || !activeFrom)
          missing.push({
            branchCode,
            registration: person.registration,
            name: person.name,
            needsSex: !sex,
            needsAdmission: !activeFrom,
          });
        return { ...person, sex, activeFrom };
      }),
    };
  });
  if (supplied.size)
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Preencha os dados pendentes apenas para os novos colaboradores dessa planilha.");
  return { previews: corrected, missing };
}

function prepareFpre129(tenantId: string, current: Awaited<ReturnType<typeof loadSnapshot>>, file: Buffer) {
  const { sourceCompanyCode } = current.snapshot;
  if (sourceCompanyCode === undefined) throw companyRequired();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file);
  } catch {
    text = new TextDecoder("windows-1252").decode(file);
  }
  const report = parseFpre129Report(text);
  if (normalizeCompanyCode(report.companyCode) !== sourceCompanyCode) throw companyMismatch();
  const { next, matchedCount, unmatchedCount, updatedCount } = applyEscalaWorkforceFpre129(current.snapshot, report.records);
  const fileHash = createHash("sha256").update(file).digest("hex");
  const impactHash = createHash("sha256")
    .update(JSON.stringify([tenantId, current.revision, "DEMOGRAPHICS", fileHash, next]))
    .digest("hex");
  return {
    next,
    summary: {
      revision: current.revision,
      impactHash,
      matchedCount,
      unmatchedCount,
      updatedCount,
      rowCount: report.records.length,
      canApply: matchedCount > 0,
      changed: next !== current.snapshot,
      impactByBranch: [],
      requiresRemovalConfirmation: false,
    },
  };
}

async function prepareFpre136(
  tx: Prisma.TransactionClient,
  tenantId: string,
  current: Awaited<ReturnType<typeof loadSnapshot>>,
  file: Buffer,
  command: ImportCommand,
) {
  const boundCompany = current.snapshot.sourceCompanyCode;
  const expectedCompany = boundCompany ?? command.sourceCompanyCode;
  if (expectedCompany === undefined) throw companyRequired();
  const { branchCodes, companyCode, previewBranches } = readFpre136WorkforceSource(file);
  if (companyCode !== expectedCompany || (command.sourceCompanyCode !== undefined && command.sourceCompanyCode !== expectedCompany)) throw companyMismatch();
  const corrections = command.registrationCorrections;
  const registrationCorrections = new Map(corrections?.map(item => [item.line, item.registration]));
  const options: ImportOptions = {
    registrationCorrections,
    defaultWeeklyHours: 42,
    startDate: "",
    fpre136WorkforceEmployeeLimit: maxEscalaWorkforcePeople,
  };
  const previews = previewBranches(options);
  const missingRegistrations = previews
    .flatMap(preview =>
      (preview.replacement?.missingRegistrations ?? []).map(item => ({
        ...item,
        branchCode: preview.report?.branchCode,
      })),
    )
    .sort((first, second) => first.line - second.line);
  if (corrections?.some(item => !missingRegistrations.some(missing => missing.line === item.line && missing.resolved))) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Corrija somente as linhas sem matrícula indicadas pela prévia.");
  }
  const completed = completeImportedEmployees(previews, current.snapshot, command.employeeDetails ?? [], await readKnownEmployeeSex(tx, tenantId));
  const missingEmployeeDetails = completed.missing;
  if (command.action === "IMPORT_APPLY") await lockGlobalTurnoCatalog(tx);
  const journeyCodes = await reviewFpre136JourneyCodes(
    completed.previews.flatMap(preview => preview.employees),
    tx,
  );
  const missingJourneyCodes = journeyCodes.filter(reference => reference.code === null).map(reference => reference.markings);
  const creatableJourneyCodes = journeyCodes.filter(reference => reference.canCreate).map(reference => reference.markings);
  const canApply = missingRegistrations.every(item => item.resolved) && !missingEmployeeDetails.length && !missingJourneyCodes.length;
  const rowCount = previews[0].report?.sourceEmployees ?? 0;
  if (current.revision === 0 && !rowCount) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INCOMPLETE_TEAM", "A primeira importação precisa conter pelo menos uma pessoa.");
  }
  const linked = boundCompany === undefined ? { ...current.snapshot, sourceCompanyCode: expectedCompany } : current.snapshot;
  const next = canApply ? applyEscalaWorkforceFpre136(linked, completed.previews, branchCodes) : current.snapshot;
  const impact = impactCounter();
  const before = new Map(current.snapshot.people.map(person => [person.employee.registration, person]));
  for (const person of next.people) {
    const previous = before.get(person.employee.registration);
    if (previous?.branchCode && previous.branchCode !== person.branchCode) {
      impact.branch(person.branchCode).transferredIn++;
      if (previous.listed !== false) impact.branch(previous.branchCode).transferredOut++;
    } else if (person.listed === false && previous && previous.listed !== false) impact.branch(person.branchCode).removed++;
    else if (person.listed !== false && (!previous || previous.listed === false)) impact.branch(person.branchCode).added++;
  }
  const impactByBranch = impact.result();
  const suggestedLastDay = lastDayOfPreviousMonth(new Date());
  const removedPeople = next.people
    .flatMap(person => {
      const previous = before.get(person.employee.registration);
      if (person.listed !== false || !previous || previous.listed === false || person.dismissedFrom !== null) return [];
      return [
        {
          branchCode: person.branchCode,
          registration: person.employee.registration,
          name: person.employee.name,
          activeFrom: person.employee.activeFrom,
          suggestedLastDay: suggestedLastDay < person.employee.activeFrom ? person.employee.activeFrom : suggestedLastDay,
        },
      ];
    })
    .sort((a, b) => a.branchCode.localeCompare(b.branchCode) || a.name.localeCompare(b.name));
  const roleSectorChanges = next.people
    .flatMap(person => {
      const previous = before.get(person.employee.registration);
      if (!previous || person.listed === false || previous.listed === false) return [];
      if (previous.employee.sector === person.employee.sector && previous.employee.role === person.employee.role) return [];
      return [
        {
          branchCode: person.branchCode,
          registration: person.employee.registration,
          name: person.employee.name,
          before: { sector: previous.employee.sector, role: previous.employee.role },
          after: { sector: person.employee.sector, role: person.employee.role },
        },
      ];
    })
    .sort((a, b) => a.branchCode.localeCompare(b.branchCode) || a.name.localeCompare(b.name));
  const requiresRemovalConfirmation = impactByBranch.some(branch => branch.removed > 0 || branch.transferredOut > 0);
  const listedBefore = new Map<string, number>();
  for (const person of before.values()) if (person.listed !== false) listedBefore.set(person.branchCode, (listedBefore.get(person.branchCode) ?? 0) + 1);
  const partialBranches = partialFileBranches(new Map(impactByBranch.map(branch => [branch.branchCode, branch.removed])), listedBefore);
  const fileHash = createHash("sha256").update(file).digest("hex");
  const impactHash = createHash("sha256")
    .update(JSON.stringify([tenantId, current.revision, expectedCompany, fileHash, canApply, impactByBranch, next, journeyCodes]))
    .digest("hex");
  return {
    next,
    summary: {
      revision: current.revision,
      impactHash,
      branchCodes,
      missingRegistrations,
      ...(missingEmployeeDetails.length ? { missingEmployeeDetails } : {}),
      ...(missingJourneyCodes.length ? { missingJourneyCodes } : {}),
      ...(creatableJourneyCodes.length ? { creatableJourneyCodes } : {}),
      canApply,
      rowCount,
      changed: next !== current.snapshot,
      impactByBranch,
      requiresRemovalConfirmation,
      ...(removedPeople.length ? { removedPeople } : {}),
      ...(partialBranches.length ? { partialFileBranches: partialBranches } : {}),
      ...(roleSectorChanges.length ? { roleSectorChanges } : {}),
    },
  };
}

export async function importEscalaWorkforce(actor: EscalaActor, rawCommand: unknown, file: Buffer) {
  const parsed = workforceImportCommandSchema.safeParse(rawCommand);
  if (!parsed.success) throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Abra a Base Global e confira o arquivo de novo.");
  const command = parsed.data;
  const bytes = Buffer.from(file);
  return prisma.$transaction(
    async tx => {
      await requireWorkforceImporter(tx, actor);
      const current = await loadSnapshot(tx, actor.tenantId, command.purpose !== "EMPLOYEES");
      if (command.expectedRevision !== undefined && current.revision !== command.expectedRevision) throw stale();
      const { next, summary } =
        command.purpose === "EMPLOYEES"
          ? await prepareFpre136(tx, actor.tenantId, current, bytes, command)
          : command.purpose === "DEMOGRAPHICS"
            ? prepareFpre129(actor.tenantId, current, bytes)
            : prepareFphi105(actor.tenantId, current, bytes);
      if (command.action === "IMPORT_PREVIEW") {
        await assertNoTrainingAbsenceOverlap(tx, actor.tenantId, newAbsenceTime(current.snapshot, next));
        return { preview: summary };
      }
      if ("missingJourneyCodes" in summary && summary.missingJourneyCodes?.length) {
        throw new EscalaError(
          422,
          "ESCALA_WORKFORCE_JOURNEY_CODES_REQUIRED",
          "Há horários sem código correspondente. Confira o catálogo e analise o arquivo novamente. Nada foi salvo.",
        );
      }
      if (!summary.canApply)
        throw new EscalaError(
          422,
          "ESCALA_WORKFORCE_INCOMPLETE_TEAM",
          command.purpose === "DEMOGRAPHICS"
            ? "Nenhuma matrícula do FPRE129 corresponde à filial cadastrada na base."
            : "Preencha os dados indicados na conferência antes de confirmar.",
        );
      if (summary.impactHash !== command.impactHash)
        throw new EscalaError(409, "ESCALA_WORKFORCE_PREVIEW_CHANGED", "O arquivo ou a base mudou. Confira o arquivo de novo.");
      if (summary.requiresRemovalConfirmation && command.confirmRemovals !== true) {
        throw new EscalaError(409, "ESCALA_WORKFORCE_REMOVALS_CONFIRMATION_REQUIRED", "Confira quem sairá ou mudará de filial e confirme essas mudanças.");
      }
      const actions = { EMPLOYEES: "IMPORT_FPRE136", ABSENCES: "IMPORT_FPHI105", DEMOGRAPHICS: "IMPORT_FPRE129" } as const;
      const removedPeople = "removedPeople" in summary ? summary.removedPeople : undefined;
      const final = removedPeople?.length
        ? dismissRemovedPeople(next, removedPeople, command.action === "IMPORT_APPLY" ? command.dismissals : undefined)
        : next;
      return persistChange(tx, actor, current, final, actions[command.purpose], { rowCount: summary.rowCount });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 30000 },
  );
}
