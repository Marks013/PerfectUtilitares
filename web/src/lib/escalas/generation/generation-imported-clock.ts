import { EscalaError } from "../errors";
import { dayOfWeek } from "../dates";
import { usesMixed42 } from "../validation/labor-rules";
import { importedShiftReference, preparedShiftSignature } from "./preparation";
import { fitsStoreClosing, storeClosingLabel, storeClosingMinutes } from "../hours/store-hours";
import type { EscalaEmployee, EscalaInput, EscalaShift } from "../types";
import { paidMinutes } from "./generation-references";
import { validateJourney, workJourney } from "../validation/validation-time";

const dateOnlyClockIssues = new Set(["CLOSED_DATE", "HOLIDAY_WORK", "CCT_SUNDAY_CERTIFICATE", "CCT_HOLIDAY_CERTIFICATE"]);

export function importedClockConflict(person: EscalaEmployee, reason: string): never {
  throw new EscalaError(
    422,
    "ESCALA_IMPORTED_CLOCK_CONFLICT",
    `Confira o horário oficial de ${person.registration} · ${person.name}. ${reason} A grade salva foi preservada.`,
  );
}

export function officialFpre136Clock(
  input: EscalaInput,
  person: EscalaEmployee,
  days: readonly string[],
  weekHours: readonly number[],
  shifts: Map<string, EscalaShift>,
  configured?: EscalaShift,
): EscalaShift {
  const source = configured ?? importedShiftReference(person);
  if (!source || !weekHours.length || weekHours.some(hours => paidMinutes(source) !== hours * 12)) {
    importedClockConflict(
      person,
      configured
        ? "O horário padrão escolhido na Base Global não completa a jornada do planejamento em cinco dias. Confira as marcações escolhidas."
        : "As marcações da base não completam a jornada do planejamento em cinco dias. Confira o horário de segunda a sexta e o sábado no FPRE136.",
    );
  }
  if (usesMixed42(input, { ...person, simulationDailyMinutes: undefined }) && weekHours.includes(42)) {
    importedClockConflict(person, "A regra de 8h e 9h deste setor exige duas jornadas diárias. Confira a regra com a administração.");
  }
  if (!fitsStoreClosing(source, storeClosingMinutes(input))) {
    importedClockConflict(person, `A saída passa do fechamento de ${storeClosingLabel(input)}.`);
  }
  for (const date of days) {
    if (input.policy.closedDates.includes(date) || person.fixedOffDays.includes(dayOfWeek(date))) continue;
    const journey = workJourney({ employeeId: person.id, date, kind: "WORK", shiftId: source.id }, source);
    const issue = validateJourney(input, journey).find(
      ({ code, severity }) => code === "MEAL_INTERVAL_EXCESSIVE" || (severity === "ERROR" && !dateOnlyClockIssues.has(code)),
    );
    if (issue) importedClockConflict(person, issue.message);
  }
  if (configured) return configured;
  const geometry = preparedShiftSignature(source);
  const registered = person.shiftIds.map(id => shifts.get(id)).find(shift => shift && preparedShiftSignature(shift) === geometry);
  const existing = shifts.get(source.id);
  if (!registered && existing && preparedShiftSignature(existing) !== geometry) {
    importedClockConflict(person, "O identificador do horário na grade tem marcações diferentes das importadas.");
  }
  const fixed = registered ?? existing ?? source;
  shifts.set(fixed.id, fixed);
  return fixed;
}
