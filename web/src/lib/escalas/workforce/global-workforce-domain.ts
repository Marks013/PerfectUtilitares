import { z } from "zod";
import { canonicalBranchCode } from "../branch/branch-code";
import { addDays, dateRange, isDate } from "../dates";
import { EscalaError } from "../errors";
import { escalaEmployeeSchema, escalaInputSchema } from "../schema";
import { escalaAbsenceReasons, type EscalaAbsenceReason } from "../types";

const date = z.string().refine(isDate, "Informe uma data real no formato AAAA-MM-DD");
const branch = z.string().trim().min(1).max(160).transform(canonicalBranchCode);
const registration = z.string().trim().min(1).max(160);

const personSchema = z
  .strictObject({
    branchCode: branch,
    // Recorded only by a confirmed transfer. No effective date is inferred from a roster.
    previousBranchCodes: z.array(branch).min(1).max(1_000).optional(),
    employee: escalaEmployeeSchema,
    // The official team no longer lists this identity. This is not a dismissal.
    listed: z.literal(false).optional(),
    // First day outside the employment relationship; never inferred from a missing row.
    dismissedFrom: date.nullable(),
  })
  .superRefine(({ employee, dismissedFrom }, context) => {
    if (
      employee.activeUntil !== undefined ||
      employee.historyKnown ||
      employee.history.length ||
      employee.planningHistory ||
      employee.planningFuture ||
      employee.manualShiftOverrides ||
      employee.manualShiftBaseIds ||
      employee.manualShiftByDate ||
      employee.simulationDailyMinutes !== undefined
    ) {
      context.addIssue({ code: "custom", path: ["employee"], message: "Dados exclusivos do rascunho não pertencem à base global" });
    }
    if (dismissedFrom && employee.activeFrom && dismissedFrom < employee.activeFrom) {
      context.addIssue({ code: "custom", path: ["dismissedFrom"], message: "Desligamento anterior à admissão" });
    }
  });

export type WorkforceAbsenceReason = EscalaAbsenceReason;

const absenceSchema = z
  .strictObject({
    registration,
    startDate: date,
    endDate: date.nullable(),
    source: z.enum(["MANUAL", "FPHI105"]),
    reason: z.enum(escalaAbsenceReasons).optional(),
  })
  .refine(item => item.endDate === null || item.endDate >= item.startDate, {
    path: ["endDate"],
    error: "Término anterior ao início do afastamento",
  });

type Absence = z.output<typeof absenceSchema>;
type AbsenceKey = Pick<Absence, "registration" | "startDate">;
const absenceKey = (item: AbsenceKey) => JSON.stringify([item.registration, item.startDate]);

/** A confirmed workbook can add records. Existing events keep their provenance. */
export function addWorkbookWorkforceAbsences(snapshot: EscalaWorkforceSnapshot, records: readonly Omit<Absence, "source">[]) {
  const registrations = new Map<string, Absence[]>();
  for (const event of snapshot.absences) {
    const entries = registrations.get(event.registration) ?? [];
    entries.push(event);
    registrations.set(event.registration, entries);
  }
  const added: Absence[] = [];
  for (const record of records) {
    const parsed = absenceSchema.safeParse({ ...record, source: "MANUAL" });
    if (!parsed.success) throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_ABSENCE", "Informe início, término e motivo válidos para o afastamento.");
    const item = parsed.data;
    const entries = registrations.get(item.registration) ?? [];
    const overlaps = entries.filter(
      event => (event.endDate === null || item.startDate <= event.endDate) && (item.endDate === null || event.startDate <= item.endDate),
    );
    if (
      overlaps.length === 1 &&
      overlaps[0].startDate === item.startDate &&
      overlaps[0].endDate === item.endDate &&
      (item.reason === undefined || overlaps[0].reason === item.reason)
    )
      continue;
    if (overlaps.length)
      throw new EscalaError(
        409,
        "ESCALA_WORKFORCE_CONFLICTING_ABSENCE",
        `O afastamento iniciado em ${item.startDate.split("-").reverse().join("/")} se sobrepõe a outro registro, ou tem motivo diferente. Confira na Base Global.`,
      );
    entries.push(item);
    registrations.set(item.registration, entries);
    added.push(item);
  }
  if (snapshot.absences.length + added.length > 100_000)
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_CHANGE", "A Base Global atingiu o limite de afastamentos.");
  return { snapshot: added.length ? { ...snapshot, absences: [...snapshot.absences, ...added] } : snapshot, added };
}
export const maxEscalaWorkforcePeople = 10_000;

export const escalaWorkforceSnapshotSchema = z
  .strictObject({
    version: z.literal(1),
    sourceCompanyCode: z
      .string()
      .regex(/^(?:0|[1-9]\d{0,59})$/)
      .optional(),
    people: z.array(personSchema).max(maxEscalaWorkforcePeople),
    catalogs: z.array(z.strictObject({ branchCode: branch, shifts: escalaInputSchema.shape.shifts })).max(1_000),
    absences: z.array(absenceSchema).max(100_000),
  })
  .superRefine(({ people, catalogs, absences }, context) => {
    const shiftReferences = new Map<string, Set<string>>();
    catalogs.forEach(({ branchCode, shifts }, index) => {
      const ids = new Set(shifts.map(shift => shift.id));
      if (shiftReferences.has(branchCode) || ids.size !== shifts.length) {
        context.addIssue({ code: "custom", path: ["catalogs", index], message: "Filial ou turno duplicado no catálogo" });
      }
      shiftReferences.set(branchCode, ids);
    });

    const registrations = new Set<string>();
    const branchEmployees = new Set<string>();
    people.forEach(({ branchCode, previousBranchCodes, employee }, index) => {
      const id = JSON.stringify([branchCode, employee.id]);
      if (registrations.has(employee.registration) || branchEmployees.has(id)) {
        context.addIssue({ code: "custom", path: ["people", index], message: "Matrícula da empresa ou identificador da filial duplicado" });
      }
      registrations.add(employee.registration);
      branchEmployees.add(id);
      const catalog = shiftReferences.get(branchCode);
      const references = [...employee.shiftIds, ...(employee.originalShiftIds ?? [])];
      if (employee.fixedImportedShiftId) references.push(employee.fixedImportedShiftId);
      if (!catalog || references.some(reference => !catalog.has(reference))) {
        context.addIssue({ code: "custom", path: ["people", index], message: "Catálogo ou turno da filial não encontrado" });
      }
      if (
        previousBranchCodes &&
        (new Set(previousBranchCodes).size !== previousBranchCodes.length ||
          previousBranchCodes.some(code => code === branchCode || !shiftReferences.has(code)))
      ) {
        context.addIssue({ code: "custom", path: ["people", index, "previousBranchCodes"], message: "Histórico de filiais inconsistente" });
      }
    });

    const events = new Set<string>();
    absences.forEach((item, index) => {
      const key = absenceKey(item);
      if (!registrations.has(item.registration) || events.has(key)) {
        context.addIssue({ code: "custom", path: ["absences", index], message: "Matrícula desconhecida ou afastamento duplicado" });
      }
      events.add(key);
    });
  });

export type EscalaWorkforceSnapshot = z.output<typeof escalaWorkforceSnapshotSchema>;

/** FPRE129 confirms identity data without enrolling anyone or changing existing Sunday choices. */
export function applyEscalaWorkforceFpre129(
  snapshot: EscalaWorkforceSnapshot,
  records: readonly {
    branchCode: string;
    registration: string;
    sex: "M" | "F";
  }[],
) {
  const key = (branchCode: string, registration: string) => JSON.stringify([canonicalBranchCode(branchCode), registration.replace(/^0+(?=\d)/, "")]);
  const peopleByKey = new Map<string, EscalaWorkforceSnapshot["people"][number] | null>();
  for (const person of snapshot.people) {
    const { registration } = person.employee;
    if (!/^\d{1,60}$/.test(registration)) continue;
    const identity = key(person.branchCode, registration);
    peopleByKey.set(identity, peopleByKey.has(identity) ? null : person);
  }
  const confirmed = new Map<string, "M" | "F">();
  for (const record of records) {
    const identity = key(record.branchCode, record.registration);
    const previous = confirmed.get(identity);
    if (!/^\d{1,60}$/.test(record.registration) || (previous !== undefined && previous !== record.sex) || peopleByKey.get(identity) === null) {
      throw new EscalaError(
        422,
        "ESCALA_WORKFORCE_AMBIGUOUS_REGISTRATION",
        "Há matrículas ambíguas ou dados de sexo divergentes para a mesma filial. Confira o FPRE129 antes de importar.",
      );
    }
    confirmed.set(identity, record.sex);
  }
  const matches = new Map<EscalaWorkforceSnapshot["people"][number], "M" | "F">();
  for (const [identity, sex] of confirmed) {
    const person = peopleByKey.get(identity);
    if (person) matches.set(person, sex);
  }
  let updatedCount = 0;
  const people = snapshot.people.map(person => {
    const sex = matches.get(person);
    if (sex === undefined || person.employee.sex === sex) return person;
    updatedCount++;
    return { ...person, employee: { ...person.employee, sex } };
  });
  return {
    next: updatedCount ? { ...snapshot, people } : snapshot,
    matchedCount: matches.size,
    unmatchedCount: confirmed.size - matches.size,
    updatedCount,
  };
}

/** The file's Término is inclusive. An open reimport cannot erase a known return. */
export function applyEscalaWorkforceFphi105(snapshot: EscalaWorkforceSnapshot, records: ReadonlyArray<Omit<Absence, "source">>): EscalaWorkforceSnapshot {
  const registrations = new Set(snapshot.people.map(person => person.employee.registration));
  const absences = new Map(snapshot.absences.map(item => [absenceKey(item), item]));
  const incoming = new Map<string, Absence>();
  for (const record of records) {
    const item = absenceSchema.parse({ ...record, source: "FPHI105" });
    if (!registrations.has(item.registration)) {
      throw new EscalaError(422, "ESCALA_WORKFORCE_UNKNOWN_REGISTRATION", "O afastamento não corresponde à matrícula oficial da empresa.");
    }
    const key = absenceKey(item);
    const duplicate = incoming.get(key);
    if (duplicate && duplicate.endDate !== item.endDate) {
      throw new EscalaError(422, "ESCALA_WORKFORCE_CONFLICTING_ABSENCE", "O arquivo informa términos diferentes para o mesmo afastamento.");
    }
    incoming.set(key, item);
  }
  let changed = false;
  for (const [key, item] of incoming) {
    const previous = absences.get(key);
    if (previous && (item.endDate === null || item.endDate === previous.endDate)) continue;
    absences.set(key, previous?.reason && !item.reason ? { ...item, reason: previous.reason } : item);
    changed = true;
  }
  return changed ? escalaWorkforceSnapshotSchema.parse({ ...snapshot, absences: [...absences.values()] }) : snapshot;
}

type AbsenceEdit = { registration: string; startDate: string; endDate: string | null; previousStartDate?: string; reason?: Absence["reason"] };

/** Creates a manual absence, or edits the one that begins at previousStartDate. keepOrigin preserves where it came from. */
export function setEscalaWorkforceAbsence(
  snapshot: EscalaWorkforceSnapshot,
  person: EscalaWorkforceSnapshot["people"][number],
  command: AbsenceEdit,
  keepOrigin = false,
): EscalaWorkforceSnapshot {
  const { registration, startDate, endDate, previousStartDate } = command;
  const previous = snapshot.absences.find(absence => absence.registration === registration && absence.startDate === (previousStartDate ?? startDate));
  if (previousStartDate && !previous) {
    throw new EscalaError(404, "ESCALA_WORKFORCE_ABSENCE_NOT_FOUND", "Afastamento não encontrado.");
  }
  if (
    (endDate && endDate < startDate) ||
    (startDate !== previous?.startDate && (startDate < person.employee.activeFrom || Boolean(person.dismissedFrom && startDate >= person.dismissedFrom)))
  ) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_ABSENCE", "O início e o término do afastamento precisam respeitar o vínculo.");
  }
  const reason = command.reason ?? previous?.reason;
  if (previous && previous.startDate === startDate && previous.endDate === endDate && previous.reason === reason) return snapshot;
  if (previous && !previousStartDate) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_CONFLICTING_ABSENCE", "Já existe um afastamento com esse início. Edite o afastamento existente.");
  }
  if (snapshot.absences.some(absence => absence !== previous && absence.registration === registration && absence.startDate === startDate)) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_CONFLICTING_ABSENCE", "Já existe um afastamento com esse início.");
  }
  const source = keepOrigin && previous ? previous.source : "MANUAL";
  const next: Absence = { registration, startDate, endDate, source, ...(reason ? { reason } : {}) };
  return { ...snapshot, absences: previous ? snapshot.absences.map(absence => (absence === previous ? next : absence)) : [...snapshot.absences, next] };
}

/** The manual return date is the first available day, not an absence day. The absence keeps its origin. */
export function setEscalaWorkforceReturnDate(snapshot: EscalaWorkforceSnapshot, key: AbsenceKey, returnDate: string): EscalaWorkforceSnapshot {
  if (!isDate(returnDate) || returnDate <= key.startDate) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_RETURN", "A data de retorno deve ser posterior ao início do afastamento.");
  }
  const id = absenceKey(key);
  const item = snapshot.absences.find(absence => absenceKey(absence) === id);
  if (!item) throw new EscalaError(404, "ESCALA_WORKFORCE_ABSENCE_NOT_FOUND", "Afastamento não encontrado.");
  const endDate = addDays(returnDate, -1);
  if (item.endDate === endDate) return snapshot;
  return { ...snapshot, absences: snapshot.absences.map(absence => (absence === item ? { ...item, endDate } : absence)) };
}

/** Separate from return/absence operations; only the dedicated caller can mark dismissal. */
export function dismissEscalaWorkforcePerson(snapshot: EscalaWorkforceSnapshot, registration: string, dismissedFrom: string): EscalaWorkforceSnapshot {
  const person = snapshot.people.find(item => item.employee.registration === registration);
  if (!person) throw new EscalaError(404, "ESCALA_WORKFORCE_UNKNOWN_REGISTRATION", "Matrícula não encontrada.");
  if (!isDate(dismissedFrom) || dismissedFrom < person.employee.activeFrom) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_DISMISSAL", "O desligamento não pode ser anterior à admissão.");
  }
  if (person.dismissedFrom === dismissedFrom) return snapshot;
  return { ...snapshot, people: snapshot.people.map(item => (item === person ? { ...person, dismissedFrom } : item)) };
}

/** Who left the company list still belongs to the team for the days worked before a recorded dismissal. */
export const inCompanyTeam = (person: { listed?: boolean; dismissedFrom: string | null }) => person.listed !== false || person.dismissedFrom !== null;

/** A transfer with no recorded date uses the current branch without inventing a historical split. */
export function workforcePeopleInDraft(snapshot: EscalaWorkforceSnapshot, branchCode: string, startDate: string, endDate: string) {
  const branch = canonicalBranchCode(branchCode);
  return snapshot.people.filter(
    person =>
      person.branchCode === branch &&
      inCompanyTeam(person) &&
      person.dismissedFrom !== person.employee.activeFrom &&
      person.employee.activeFrom <= endDate &&
      (person.dismissedFrom === null || person.dismissedFrom > startDate),
  );
}

/** Registrations whose admission or dismissal date leaves no day of employment inside the period. */
export function workforceRegistrationsOutsideDates(snapshot: EscalaWorkforceSnapshot, branchCode: string, startDate: string, endDate: string) {
  const branch = canonicalBranchCode(branchCode);
  return new Set(
    snapshot.people
      .filter(
        person =>
          person.branchCode === branch &&
          (person.dismissedFrom === person.employee.activeFrom ||
            person.employee.activeFrom > endDate ||
            (person.dismissedFrom !== null && person.dismissedFrom <= startDate)),
      )
      .map(person => person.employee.registration),
  );
}

/** Draft projection. The caller maps official registrations to draft IDs and enforces protected cells. */
export function projectEscalaWorkforceDraft(snapshot: EscalaWorkforceSnapshot, branchCode: string, startDate: string, endDate: string) {
  if (!isDate(startDate) || !isDate(endDate) || endDate < startDate || endDate > addDays(startDate, 41)) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_PERIOD", "O rascunho deve abranger até 42 dias.");
  }
  const branch = canonicalBranchCode(branchCode);
  const people = workforcePeopleInDraft(snapshot, branch, startDate, endDate);
  const employees = people.map(person =>
    person.dismissedFrom === null ? person.employee : { ...person.employee, activeUntil: addDays(person.dismissedFrom, -1) },
  );
  const peopleByRegistration = new Map(employees.map(employee => [employee.registration, employee]));
  const absenceDates = new Map<string, Set<string>>();
  const absenceReasons = new Map<string, Map<string, EscalaAbsenceReason | null>>();
  for (const absence of snapshot.absences) {
    const employee = peopleByRegistration.get(absence.registration);
    if (!employee) continue;
    const lower = [startDate, employee.activeFrom, absence.startDate].sort().at(-1) ?? startDate;
    const upper = [endDate, employee.activeUntil ?? endDate, absence.endDate ?? endDate].sort()[0];
    if (lower > upper) continue;
    const dates = absenceDates.get(absence.registration) ?? new Set<string>();
    for (const day of dateRange(lower, upper)) {
      dates.add(day);
      if (!absence.reason) continue;
      const reasons = absenceReasons.get(absence.registration) ?? new Map<string, EscalaAbsenceReason | null>();
      const prior = reasons.get(day);
      reasons.set(day, prior === undefined || prior === absence.reason ? absence.reason : null);
      absenceReasons.set(absence.registration, reasons);
    }
    absenceDates.set(absence.registration, dates);
  }
  return {
    employees,
    shifts: snapshot.catalogs.find(catalog => catalog.branchCode === branch)?.shifts ?? [],
    absenceDates,
    ...(absenceReasons.size ? { absenceReasons } : {}),
  };
}
