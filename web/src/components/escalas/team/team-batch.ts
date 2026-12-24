import { isAdministrativeEscalaSector } from "@/lib/escalas/roster/eligibility";
import { fixedRestSlots, withFixedRestSlots } from "@/lib/escalas/rest/fixed-rest";
import { branchClosesOnSunday } from "@/lib/escalas/rest/rest-configuration";
import type { EscalaEmployee, EscalaInput, WeeklyHours } from "@/lib/escalas/types";
import { validateEmployeeForm } from "./employee-form";

/** Uma folga no lote: mantém a de cada pessoa, devolve ao rodízio ou fixa num dia (0 = segunda). */
export type BatchRestChoice = "keep" | "rotation" | number;

export type BatchResult = { input: EscalaInput; changed: number; skipped: string[] };

const SUNDAY = 6;
const same = (left: EscalaEmployee, right: EscalaEmployee) => JSON.stringify(left) === JSON.stringify(right);

/** Aplica a mesma mudança às pessoas marcadas; quem ficaria com cadastro inválido é deixado como está. */
function applyToSelected(input: EscalaInput, ids: ReadonlySet<string>, change: (person: EscalaEmployee) => EscalaEmployee | null): BatchResult {
  let changed = 0;
  const skipped: string[] = [];
  const employees = input.employees.map(person => {
    if (!ids.has(person.id) || isAdministrativeEscalaSector(person.sector)) return person;
    const next = change(person);
    if (!next) {
      skipped.push(person.name);
      return person;
    }
    if (same(next, person)) return person;
    const before = validateEmployeeForm(person, input.employees).errors;
    if (Object.keys(validateEmployeeForm(next, input.employees).errors).some(field => !(field in before))) {
      skipped.push(person.name);
      return person;
    }
    changed += 1;
    return next;
  });
  return { input: changed ? { ...input, employees } : input, changed, skipped };
}

export function batchWeeklyHours(input: EscalaInput, ids: ReadonlySet<string>, hours: WeeklyHours) {
  return applyToSelected(input, ids, person =>
    person.weeklyHours === hours && person.weeklyHoursMode === "INDIVIDUAL" ? person : { ...person, weeklyHours: hours, weeklyHoursMode: "INDIVIDUAL" },
  );
}

export function batchFixedRest(input: EscalaInput, ids: ReadonlySet<string>, choices: [BatchRestChoice, BatchRestChoice]) {
  const sundayClosed = branchClosesOnSunday(input);
  return applyToSelected(input, ids, person => {
    if (choices.every(choice => choice === "keep")) return person;
    const slots = fixedRestSlots(person);
    for (const index of [0, 1] as const) {
      const choice = choices[index];
      if (choice !== "keep") slots[index] = choice === "rotation" ? { weekday: null, enabled: false } : { weekday: choice, enabled: true };
    }
    const [first, second] = slots;
    // As mesmas duas recusas do cadastro individual: dia repetido e, com domingo fechado, três descansos.
    if (first.enabled && second.enabled && (first.weekday === second.weekday || (sundayClosed && first.weekday !== SUNDAY && second.weekday !== SUNDAY)))
      return null;
    return withFixedRestSlots(person, slots);
  });
}

export function batchPlanning(input: EscalaInput, ids: ReadonlySet<string>, included: boolean) {
  return applyToSelected(input, ids, person =>
    (person.planningEnabled !== false) === included
      ? person
      : {
          ...person,
          planningEnabled: included,
          planningExclusionReason: included ? undefined : "Não incluído manualmente nesta proposta.",
        },
  );
}

export function batchSummary(label: string, { changed, skipped }: BatchResult) {
  const done = changed ? `${label}: ${changed} ${changed === 1 ? "pessoa" : "pessoas"}.` : "Nenhum cadastro mudou.";
  return skipped.length ? `${done} Ficaram como estavam, confira em Configurar: ${skipped.join(", ")}.` : done;
}
