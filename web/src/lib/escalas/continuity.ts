import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "./eligibility";
import { canonicalBranchCode } from "./branch-code";
import { createHash } from "node:crypto";
import { EscalaError } from "./errors";
import { operationalClosedHolidayDates } from "./calendar";
import { fixedBoundaryReservations } from "./boundary";
import { addDays, operationalDates, workbookOptionalHistoryDates } from "./dates";
import { isCivilMonthPeriod, planningWeekStart } from "./planning-calendar";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "./types";

function active(person: EscalaEmployee, date: string) {
  return isEscalaPlanningParticipant(person) && person.activeFrom <= date && (!person.activeUntil || person.activeUntil >= date);
}

function shiftSignature(shift: EscalaShift) {
  return JSON.stringify(shift.segments.map((segment) => [segment.start, segment.end, segment.kind]));
}

/** Index each published reference once, preserving assignment and reservation order. */
function indexPublishedPeer(peer: EscalaInput, firstDate: string, lastDate: string) {
  const employees = new Map(peer.employees.map((person) => [person.id, person]));
  const shifts = new Map(peer.shifts.map((shift) => [shift.id, shift]));
  const byRegistration = new Map<string, EscalaAssignment[]>();
  for (const assignment of [...peer.assignments, ...fixedBoundaryReservations(peer)]) {
    if (assignment.date < firstDate || assignment.date > lastDate) continue;
    const person = employees.get(assignment.employeeId);
    if (!person || !active(person, assignment.date)) continue;
    const records = byRegistration.get(person.registration);
    if (records) records.push(assignment);
    else byRegistration.set(person.registration, [assignment]);
  }
  return { branchCode: canonicalBranchCode(peer.branchCode), shifts, byRegistration };
}

/** Published plans provide planning context only; actual attendance always remains separate. */
export function publishedPlanningContext(
  input: EscalaInput,
  published: EscalaInput[],
  confirmedPublications: readonly EscalaInput[] = [],
  confirmedHolidaySources = confirmedPublications,
): EscalaInput {
  const firstDate = addDays(input.startDate, -21);
  const lastDate = addDays(input.endDate, 21);
  const opening =
    confirmedPublications.length && isCivilMonthPeriod(input) && !input.planningCalendarSource
      ? planningWeekStart(input.startDate, { planningWeekStartsOn: input.planningWeekStartsOn })
      : input.startDate;
  const trusted = new Set(confirmedPublications);
  const trustedHolidaySources = new Set(confirmedHolidaySources);
  const peers = published.map((peer) => {
    const actualDates = new Set(trusted.has(peer) ? operationalDates(peer).filter((day) => day >= opening && day < input.startDate) : []);
    const approvedClosures =
      trustedHolidaySources.has(peer) && peer.assignments.some((day) => day.holidayRestApproved) ? operationalClosedHolidayDates(peer) : new Set<string>();
    const approvedDates = approvedClosures.size ? new Set(operationalDates(peer).filter((day) => approvedClosures.has(day))) : new Set<string>();
    return {
      ...indexPublishedPeer(peer, firstDate, lastDate),
      confirmedOpening: new Set(peer.assignments.filter((day) => actualDates.has(day.date))),
      approvedRests: new Set(peer.assignments.filter((day) => day.kind === "HOLIDAY" && day.holidayRestApproved && approvedDates.has(day.date))),
    };
  });
  const branchCode = canonicalBranchCode(input.branchCode);
  const referenced = new Set(
    [...input.assignments, ...input.employees.flatMap((person) => person.history)].flatMap((item) => (item.shiftId ? [item.shiftId] : [])),
  );
  for (const person of input.employees) {
    for (const id of [
      ...person.shiftIds,
      ...(person.originalShiftIds ?? []),
      ...(person.manualShiftBaseIds ?? []),
      ...(person.manualShiftOverrides ?? []).map((selection) => selection.shiftId),
      ...Object.values(person.manualShiftByDate ?? {}),
    ]) {
      referenced.add(id);
    }
    if (person.fixedImportedShiftId) referenced.add(person.fixedImportedShiftId);
  }
  const retained = input.shifts.filter((shift) => !shift.id.startsWith("plan-") || referenced.has(shift.id));
  const shifts = new Map(retained.map((shift) => [shift.id, shift]));
  const bySegments = new Map(retained.map((shift) => [shiftSignature(shift), shift.id]));
  const copied = new Map<string, EscalaShift>();
  const employees = input.employees.map((person) => {
    if (isAdministrativeEscalaSector(person.sector)) return person;
    const { planningHistory: _untrusted, planningFuture: _untrustedFuture, ...clean } = person;
    const records = new Map<string, EscalaAssignment>();
    const signatures = new Map<string, string>();
    if (person.planningEnabled === false) return clean;
    for (const peer of peers) {
      if (peer.branchCode !== branchCode)
        throw new EscalaError(409, "ESCALA_PUBLISHED_CONTINUITY", "A versão publicada não corresponde à filial desta proposta.");
      for (const assignment of peer.byRegistration.get(person.registration) ?? []) {
        if (!active(person, assignment.date) || (assignment.date >= input.startDate && assignment.date <= input.endDate)) continue;
        const sourceShift = assignment.kind === "WORK" && assignment.shiftId ? peer.shifts.get(assignment.shiftId) : undefined;
        if (assignment.kind === "WORK" && !sourceShift)
          throw new EscalaError(
            409,
            "ESCALA_PUBLISHED_CONTINUITY",
            `O horário publicado d${whoAt(person, assignment.date)} não foi encontrado na escala publicada vizinha. Reabra e publique de novo a escala vizinha desse período.`,
          );
        const segments = sourceShift ? shiftSignature(sourceShift) : "";
        const signature = JSON.stringify([assignment.kind, segments]);
        if (signatures.has(assignment.date) && signatures.get(assignment.date) !== signature)
          throw new EscalaError(
            409,
            "ESCALA_PUBLISHED_OVERLAP",
            `Duas escalas publicadas desta filial divergem para ${whoAt(person, assignment.date)}. Compatibilize as publicações vizinhas desse período antes de continuar.`,
          );
        signatures.set(assignment.date, signature);
        let shiftId: string | undefined;
        if (sourceShift) {
          shiftId = bySegments.get(segments) ?? `plan-${createHash("sha256").update(segments).digest("hex").slice(0, 32)}`;
          const existing = shifts.get(shiftId) ?? copied.get(shiftId);
          if (existing && shiftSignature(existing) !== segments)
            throw new EscalaError(
              409,
              "ESCALA_PUBLISHED_CONTINUITY",
              `O horário publicado d${whoAt(person, assignment.date)} usa um identificador que já existe com outra jornada neste rascunho. Troque o horário desse dia no rascunho.`,
            );
          if (!existing)
            copied.set(shiftId, { id: shiftId, name: "Horário de proposta publicada", segments: sourceShift.segments.map((segment) => ({ ...segment })) });
          bySegments.set(segments, shiftId);
        }
        // Same-day draft training commitments may complete the history, but only
        // a real mark from a publication proves the previous slice is settled.
        const certified = peer.confirmedOpening.has(assignment) || records.get(assignment.date)?.locked === true;
        const approvedRest = peer.approvedRests.has(assignment) || records.get(assignment.date)?.holidayRestApproved;
        records.set(assignment.date, {
          employeeId: person.id,
          date: assignment.date,
          kind: assignment.kind,
          ...(shiftId ? { shiftId } : {}),
          ...(certified ? { locked: true as const } : {}),
          ...(approvedRest ? { holidayRestApproved: true as const } : {}),
        });
      }
    }
    const sorted = [...records.values()].sort((a, b) => a.date.localeCompare(b.date));
    const history = sorted.filter((item) => item.date < input.startDate);
    const future = sorted.filter((item) => item.date > input.endDate);
    return { ...clean, ...(history.length ? { planningHistory: history } : {}), ...(future.length ? { planningFuture: future } : {}) };
  });
  if (shifts.size + copied.size > 120)
    throw new EscalaError(422, "ESCALA_CONTINUITY_SHIFT_LIMIT", "A continuidade excede 120 horários distintos. Revise os horários antes de gerar ou publicar.");
  return { ...input, employees, shifts: [...shifts.values(), ...copied.values()] };
}

const dayLabel = (date: string) => date.split("-").reverse().join("/");
const whoAt = (person: EscalaInput["employees"][number], date: string) => `a matrícula ${person.registration} em ${dayLabel(date)}`;

/** Shared technical days already published are commitments, not new opportunities to reschedule. */
export function preservePublishedDays(input: EscalaInput, published: EscalaInput[], confirmedHolidaySources: readonly EscalaInput[] = published): EscalaInput {
  const trusted = new Set(confirmedHolidaySources);
  const peers = published.map((peer) => ({ ...indexPublishedPeer(peer, input.startDate, input.endDate), compareHolidayRest: trusted.has(peer) }));
  const optionalHistory = workbookOptionalHistoryDates(input);
  const branchCode = canonicalBranchCode(input.branchCode);
  const shifts = [...input.shifts];
  const signatures = new Map(shifts.map((shift) => [shiftSignature(shift), shift.id]));
  const assignments = new Map(input.assignments.map((item) => [JSON.stringify([item.employeeId, item.date]), item]));
  const commitments = new Map<string, string>();
  const employees = input.employees.map((person) => {
    if (isAdministrativeEscalaSector(person.sector)) return person;
    const allowed = new Set(person.shiftIds);
    for (const peer of peers) {
      if (peer.branchCode !== branchCode) throw new EscalaError(409, "ESCALA_PUBLISHED_CONTINUITY", "A referência publicada pertence a outra filial.");
      for (const item of peer.byRegistration.get(person.registration) ?? []) {
        // The confirmed transition leaves this prefix outside the new draft's scope.
        if (optionalHistory.has(item.date)) continue;
        if (!active(person, item.date))
          throw new EscalaError(
            409,
            "ESCALA_PUBLISHED_CONTINUITY",
            `Há dia publicado d${whoAt(person, item.date)}, mas a pessoa está fora do vínculo (admissão, desligamento ou afastamento) neste rascunho. Confira o vínculo e o período dela antes de continuar.`,
          );
        // Without clock control the published workday stays a commitment, but only as presence.
        const presence = person.scheduleMode === "UNTIMED" && item.kind === "WORK";
        const kind = presence ? "DUTY" : item.kind;
        const sourceShift = !presence && item.shiftId ? peer.shifts.get(item.shiftId) : undefined;
        if (kind === "WORK" && !sourceShift)
          throw new EscalaError(
            409,
            "ESCALA_PUBLISHED_CONTINUITY",
            `O horário publicado d${whoAt(person, item.date)} não foi encontrado na escala publicada vizinha; a escala anterior foi preservada. Reabra e publique de novo a escala vizinha.`,
          );
        const approvedRest = peer.compareHolidayRest && item.holidayRestApproved === true;
        const signature = JSON.stringify([kind, sourceShift ? shiftSignature(sourceShift) : "", approvedRest]);
        const key = JSON.stringify([person.id, item.date]);
        if (commitments.has(key) && commitments.get(key) !== signature)
          throw new EscalaError(
            409,
            "ESCALA_PUBLISHED_OVERLAP",
            `Duas escalas publicadas divergem para ${whoAt(person, item.date)}. Compatibilize as revisões vizinhas antes de continuar.`,
          );
        commitments.set(key, signature);
        const existing = assignments.get(key);
        if (existing) {
          const existingShift = shifts.find((shift) => shift.id === existing.shiftId);
          if (
            existing.kind !== kind ||
            (existingShift ? shiftSignature(existingShift) : "") !== (sourceShift ? shiftSignature(sourceShift) : "") ||
            (peer.compareHolidayRest && Boolean(existing.holidayRestApproved) !== approvedRest)
          )
            throw new EscalaError(
              409,
              "ESCALA_PUBLISHED_OVERLAP",
              `O dia d${whoAt(person, item.date)} diverge do que já foi publicado (${existing.kind === kind ? "outro horário" : "outro tipo de dia"}). Ajuste esse dia no rascunho ou reabra a publicação vizinha; nada foi sobrescrito.`,
            );
          // An existing absence is already immutable during generation. Keep
          // its provenance and stored lock flag when it matches the publication.
          if (existing.kind === "ABSENCE") continue;
        }
        let shiftId: string | undefined;
        if (sourceShift) {
          if (person.scheduleMode === "MISSING" || person.scheduleMode === "UNTIMED")
            throw new EscalaError(
              409,
              "ESCALA_PUBLISHED_CONTINUITY",
              `A matrícula ${person.registration} tem horário publicado em ${dayLabel(item.date)}, mas está sem jornada definida neste rascunho. Defina a jornada dela ou confira a referência importada.`,
            );
          const segments = shiftSignature(sourceShift);
          shiftId = existing?.shiftId ?? signatures.get(segments);
          if (!shiftId) {
            shiftId = `plan-${createHash("sha256").update(segments).digest("hex").slice(0, 32)}`;
            const collision = shifts.find((shift) => shift.id === shiftId);
            if (collision && shiftSignature(collision) !== segments)
              throw new EscalaError(
                409,
                "ESCALA_PUBLISHED_CONTINUITY",
                `O horário publicado d${whoAt(person, item.date)} usa um identificador que já existe com outra jornada neste rascunho. Troque o horário desse dia no rascunho.`,
              );
            if (!collision) shifts.push({ ...sourceShift, id: shiftId, segments: sourceShift.segments.map((segment) => ({ ...segment })) });
            signatures.set(segments, shiftId);
          }
          allowed.add(shiftId);
        }
        assignments.set(key, {
          employeeId: person.id,
          date: item.date,
          kind,
          ...(shiftId ? { shiftId } : {}),
          locked: true,
          ...(existing?.monthlyCarry ? { monthlyCarry: true } : {}),
          ...(existing?.carriedHolidayRest ? { carriedHolidayRest: true } : {}),
          ...(existing?.holidayRestApproved || approvedRest ? { holidayRestApproved: true } : {}),
        });
      }
    }
    if (allowed.size > 12)
      throw new EscalaError(
        422,
        "ESCALA_CONTINUITY_SHIFT_LIMIT",
        `A matrícula ${person.registration} passa de 12 horários diferentes somando os dias já publicados. Padronize os horários dela nos meses vizinhos antes de continuar.`,
      );
    return { ...person, shiftIds: [...allowed] };
  });
  if (shifts.length > 120) throw new EscalaError(422, "ESCALA_CONTINUITY_SHIFT_LIMIT", "A continuidade excede 120 horários distintos.");
  return { ...input, employees, shifts, assignments: [...assignments.values()] };
}
