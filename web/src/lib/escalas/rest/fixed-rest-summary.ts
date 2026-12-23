import type { EscalaInput } from "../types";

/**
 * Informational only: it never blocks an import or a publication. The administrator keeps control of fixed rest;
 * these lists just make it easy to see who has a fixed weekday off or a standing holiday rest, and what changed.
 */
const WEEKDAYS = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"] as const;

type FixedRestPerson = {
  registration: string;
  name: string;
  role: string;
  sector: string;
  days: string[];
  holidayStanding: boolean;
  holidayRestDays: number;
};
type FixedRestChange = FixedRestPerson & { previousDays: string[]; previousHolidayStanding: boolean; previousHolidayRestDays: number };
type FixedRestGroup = { name: string; people: number; holiday: number };
export type FixedRestSummary = {
  people: number;
  holidayPeople: number;
  byRole: FixedRestGroup[];
  bySector: FixedRestGroup[];
};
export type FixedRestChanges = FixedRestSummary & { changes: FixedRestChange[]; truncated?: number };

const MAX_LISTED = 300;
const dayNames = (days: readonly number[]) =>
  [...new Set(days)]
    .sort((a, b) => a - b)
    .map(day => WEEKDAYS[day])
    .filter(Boolean);

function people(input: EscalaInput): FixedRestPerson[] {
  const holidayRest = new Map<string, number>();
  for (const day of input.assignments) if (day.holidayRestApproved) holidayRest.set(day.employeeId, (holidayRest.get(day.employeeId) ?? 0) + 1);
  return input.employees
    .map(person => ({
      registration: person.registration,
      name: person.name,
      role: person.role,
      sector: person.sector,
      days: person.offMode === "VARIABLE" ? [] : dayNames(person.fixedOffDays),
      holidayStanding: person.holidayRestStanding === true,
      holidayRestDays: holidayRest.get(person.id) ?? 0,
    }))
    .filter(person => person.days.length || person.holidayStanding || person.holidayRestDays);
}

function group(list: readonly FixedRestPerson[], key: "role" | "sector"): FixedRestGroup[] {
  const groups = new Map<string, FixedRestGroup>();
  for (const person of list) {
    const name = person[key].trim() || "Sem informação";
    const row = groups.get(name) ?? { name, people: 0, holiday: 0 };
    row.people++;
    if (person.holidayStanding || person.holidayRestDays) row.holiday++;
    groups.set(name, row);
  }
  return [...groups.values()].sort((a, b) => b.people - a.people || a.name.localeCompare(b.name));
}

/** Everyone with a fixed weekday rest or a holiday rest in this planning, grouped by role and sector. */
export function summarizeFixedRest(input: EscalaInput): FixedRestSummary {
  const list = people(input);
  return {
    people: list.length,
    holidayPeople: list.filter(person => person.holidayStanding || person.holidayRestDays).length,
    byRole: group(list, "role"),
    bySector: group(list, "sector"),
  };
}

/** Differences in fixed rest and holiday rest between two versions of the same planning, per person, role and sector. */
export function fixedRestChanges(before: EscalaInput, after: EscalaInput): FixedRestChanges {
  const previous = new Map(people(before).map(person => [person.registration, person]));
  const next = new Map(people(after).map(person => [person.registration, person]));
  const empty = (person: FixedRestPerson): FixedRestPerson => ({ ...person, days: [], holidayStanding: false, holidayRestDays: 0 });
  const changed: FixedRestChange[] = [];
  for (const registration of new Set([...previous.keys(), ...next.keys()])) {
    const old = previous.get(registration),
      current = next.get(registration);
    const base = current ?? (old as FixedRestPerson);
    const oldValue = old ?? empty(base),
      value = current ?? empty(base);
    if (oldValue.days.join() === value.days.join() && oldValue.holidayStanding === value.holidayStanding && oldValue.holidayRestDays === value.holidayRestDays)
      continue;
    changed.push({
      ...value,
      previousDays: oldValue.days,
      previousHolidayStanding: oldValue.holidayStanding,
      previousHolidayRestDays: oldValue.holidayRestDays,
    });
  }
  changed.sort((a, b) => a.sector.localeCompare(b.sector) || a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
  return {
    people: changed.length,
    holidayPeople: changed.filter(item => item.holidayStanding !== item.previousHolidayStanding || item.holidayRestDays !== item.previousHolidayRestDays)
      .length,
    byRole: group(changed, "role"),
    bySector: group(changed, "sector"),
    changes: changed.slice(0, MAX_LISTED),
    ...(changed.length > MAX_LISTED ? { truncated: changed.length - MAX_LISTED } : {}),
  };
}
