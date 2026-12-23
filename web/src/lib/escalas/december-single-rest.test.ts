import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { addDays, dateRange } from "./dates";
import { findGenerationConflicts } from "./generation/generation-conflicts";
import { prepareGeneration } from "./generation/generation";
import { allowsSingleRestDecemberTransition, canUseSingleRestDecemberWeek } from "./validation/labor-rules";
import { manualShiftIssues, materializeManualShiftOverrides } from "./shift-catalog/manual-override";
import type { EscalaEmployee, EscalaInput, EscalaManualShiftOverride, EscalaShift } from "./types";
import { validateEscala, validateSavedEscala } from "./validation/validation";

const dates = dateRange("2026-12-13", "2026-12-19");
const short: EscalaShift = {
  id: "sete-horas",
  name: "07:00 de trabalho",
  segments: [
    { start: 480, end: 720, kind: "WORK" },
    { start: 720, end: 780, kind: "BREAK" },
    { start: 780, end: 960, kind: "WORK" },
  ],
};

function inputFor(flag = true, start = "2026-12-13", rest = "2026-12-16"): EscalaInput {
  const input = newInput("02", "Icaraíma sintética", "2026-12", 42);
  const end = start === dates[0] ? dates[6] : "2026-12-12";
  const person = {
    ...newEmployee(42, short.id),
    id: "p",
    registration: "0001",
    name: "Pessoa sintética",
    sector: "Caixa",
    role: "Caixa",
    activeFrom: start,
    activeUntil: end,
    scheduleMode: "TIMED" as const,
  };
  input.policy = { ...input.policy, calendarMode: "MANUAL", ...(flag ? { allowSingleRestDec2026Transition: true } : {}) };
  input.shifts.push(short);
  input.employees = [person];
  input.assignments = dateRange(start, end).map(date =>
    date === rest ? { employeeId: person.id, date, kind: "OFF" } : { employeeId: person.id, date, kind: "WORK", shiftId: short.id },
  );
  return input;
}

const errors = (input: EscalaInput, workbookReview = false) =>
  validateEscala(input, { workbookReview })
    .issues.filter(issue => issue.severity === "ERROR")
    .map(issue => issue.code);

describe("folga opcional na semana de 13 a 19 de dezembro de 2026", () => {
  it("aceita 6 × 7h no bloco com opção ativa e não muda a semana vizinha", () => {
    const input = inputFor();
    expect(errors(input)).toEqual([]);
    expect(errors(inputFor(false))).toContain("FIVE_BY_TWO");
    expect(errors(inputFor(true, "2026-12-06", "2026-12-09"))).toContain("FIVE_BY_TWO");
    expect(allowsSingleRestDecemberTransition(input, dates[6])).toBe(true);
    expect(allowsSingleRestDecemberTransition(input, "2026-12-20")).toBe(false);
  });

  it("conta o trabalho salvo fora da planilha, sem exceder o máximo da semana", () => {
    const input = { ...inputFor(), scheduleWorkbookDates: dates.slice(3) };
    expect(errors(input, true)).not.toContain("FIVE_BY_TWO");
    expect(errors({ ...input, policy: { ...input.policy, allowSingleRestDec2026Transition: false } }, true)).toContain("FIVE_BY_TWO");
    const allWork = input.assignments.map(day => ({ ...day, kind: "WORK" as const, shiftId: short.id }));
    expect(errors({ ...input, assignments: allWork }, true)).toEqual(expect.arrayContaining(["FIVE_BY_TWO", "WORK_STREAK"]));
  });

  it("não troca o teto de 42h sem a opção nem o máximo de cinco dias seguidos", () => {
    const input = inputFor();
    const longer = input.shifts[0];
    input.employees[0].shiftIds = [longer.id];
    input.assignments = input.assignments.map(item => (item.kind === "WORK" ? { ...item, shiftId: longer.id } : item));
    expect(errors({ ...input, policy: { ...input.policy, allowSingleRestDec2026Transition: false } })).toContain("WEEKLY_LIMIT");
    expect(errors(inputFor(true, dates[0], dates[0]))).toContain("WORK_STREAK");
  });

  it("aceita seis dias ENC sem atribuir uma jornada e mantém a opção obrigatória", () => {
    const input = inputFor(true, dates[0], "2026-12-18");
    input.employees[0].scheduleMode = "UNTIMED";
    input.employees[0].shiftIds = [];
    input.assignments = input.assignments.map(day => (day.kind === "OFF" ? day : { employeeId: "p", date: day.date, kind: "DUTY" }));
    const result = validateEscala(input, { workbookReview: true });
    expect(result.valid).toBe(true);
    expect(result.summaries[0]).toMatchObject({ workedMinutes: 0, workDays: 6, offDays: 1 });
    expect(errors({ ...input, policy: { ...input.policy, allowSingleRestDec2026Transition: false } }, true)).toContain("FIVE_BY_TWO");
  });

  it.each(["02", "11", "16", "18"])("admite 6 × 8h24 na publicação da filial %s apenas na transição autorizada", branchCode => {
    const input = inputFor(),
      shift = input.shifts[0];
    input.branchCode = branchCode;
    shift.segments = [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 780, kind: "BREAK" },
      { start: 780, end: 1044, kind: "WORK" },
    ];
    input.simulation = true;
    input.employees[0].shiftIds = [shift.id];
    input.assignments = input.assignments.map(day => (day.kind === "WORK" ? { ...day, shiftId: shift.id } : day));
    input.scheduleWorkbookDates = dates;
    const result = validateEscala(input, { workbookReview: true });
    for (const review of [result, validateSavedEscala(input)]) {
      expect(review).toMatchObject({ valid: true, readyToPublish: true });
      expect(review.issues).toContainEqual(
        expect.objectContaining({
          code: "DECEMBER_TRANSITION_EXTRA_HOURS",
          severity: "WARNING",
          date: dates[0],
          periodEnd: dates[6],
          actualMinutes: 3024,
          referenceMinutes: 2520,
        }),
      );
    }
    const noRest = { ...input, assignments: input.assignments.map(day => ({ ...day, kind: "WORK" as const, shiftId: shift.id })) };
    expect(validateSavedEscala(noRest)).toMatchObject({ valid: false, readyToPublish: false });
    expect(errors(noRest, true)).toContain("WEEKLY_LIMIT");
    const longer = { ...shift, segments: shift.segments.map((segment, index) => (index === 2 ? { ...segment, end: segment.end + 1 } : segment)) };
    const over = { ...input, shifts: input.shifts.map(item => (item.id === shift.id ? longer : item)) };
    expect(validateSavedEscala(over)).toMatchObject({ valid: false, readyToPublish: false });
    expect(errors(over, true)).toContain("WEEKLY_LIMIT");
    expect(errors({ ...input, policy: { ...input.policy, allowSingleRestDec2026Transition: false } }, true)).toContain("WEEKLY_LIMIT");
    expect(
      errors({
        ...input,
        scheduleWorkbookDates: undefined,
        assignments: input.assignments.map(day => ({ ...day, date: addDays(day.date, 7) })),
        employees: [{ ...input.employees[0], activeFrom: "2026-12-20", activeUntil: "2026-12-26" }],
      }),
    ).toContain("WEEKLY_LIMIT");
  });

  it("não aplica a exceção a horário não informado, duas folgas fixas sem planilha, férias ou fechamento", () => {
    const input = inputFor(),
      person = input.employees[0];
    const scenarios: Partial<EscalaEmployee>[] = [{ scheduleMode: "MISSING" }, { offMode: "FIXED", fixedOffDays: [1, 2] }];
    for (const patch of scenarios) {
      expect(canUseSingleRestDecemberWeek(input, { ...person, ...patch }, dates, () => false)).toBe(false);
    }
    expect(canUseSingleRestDecemberWeek(input, person, dates, () => true)).toBe(false);
  });

  it("permite um horário cadastrado de 7h com vigência limitada e o envia ao cálculo", () => {
    const input = inputFor();
    const employee = input.employees[0];
    const choice: EscalaManualShiftOverride = {
      catalogCode: 1500,
      shiftId: short.id,
      markings: ["08:00", "12:00", "13:00", "16:00"],
      effectiveFrom: dates[0],
      effectiveUntil: dates[6],
    };
    employee.manualShiftOverrides = [choice];
    const selected = materializeManualShiftOverrides(input);
    expect(manualShiftIssues(selected)).toEqual([]);
    expect(prepareGeneration(selected).input.employees[0].manualShiftByDate?.[dates[6]]).toBe(short.id);
    expect(manualShiftIssues({ ...selected, policy: { ...selected.policy, allowSingleRestDec2026Transition: false } }).map(item => item.code)).toContain(
      "MANUAL_SHIFT_WEEKLY_HOURS",
    );
    employee.manualShiftOverrides = [{ ...choice, continues: true }];
    expect(manualShiftIssues(materializeManualShiftOverrides(input)).map(item => item.code)).toContain("MANUAL_SHIFT_WEEKLY_HOURS");
  });

  it("não acusa capacidade impossível quando seis horários compatíveis alcançam o mínimo", () => {
    const input = inputFor();
    input.demands = input.assignments
      .filter(day => day.kind === "WORK")
      .flatMap(day =>
        short.segments
          .filter(segment => segment.kind === "WORK")
          .map(segment => ({
            id: `${day.date}-${segment.start}`,
            date: day.date,
            sector: "Caixa",
            start: segment.start,
            end: segment.end,
            minimum: 1,
            estimated: false,
          })),
      );
    expect(findGenerationConflicts(input).map(item => item.code)).not.toContain("COVERAGE_WEEKLY_CAPACITY");
    expect(findGenerationConflicts({ ...input, policy: { ...input.policy, allowSingleRestDec2026Transition: false } }).map(item => item.code)).toContain(
      "COVERAGE_WEEKLY_CAPACITY",
    );
  });
});
