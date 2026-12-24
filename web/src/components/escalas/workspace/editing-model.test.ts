import { describe, expect, it } from "vitest";
import { visibleDates } from "@/lib/escalas/dates";
import {
  applyRosterChanges,
  applyRosterFixedRest,
  inspectRosterChanges,
  isCurrentRosterChange,
  rosterFixedRestOption,
  swapRosterDays,
} from "../roster/roster-model";
import { changeBranchWeeklyHours, newEmployee, newInput } from "./workspace-model";

function sample() {
  const input = newInput("08", "Filial sintética", "2026-11", 40);
  input.employees = ["Ana", "Bruno"].map((name, index) => ({
    ...newEmployee(40, "turno-inicial"),
    id: String(index),
    registration: `00${index}`,
    name,
    sector: "Padaria",
    role: "Atendente",
    activeFrom: "2020-01-01",
  }));
  input.assignments = [
    { employeeId: "0", date: "2026-11-03", kind: "WORK", shiftId: "turno-inicial" },
    { employeeId: "1", date: "2026-11-03", kind: "OFF" },
  ];
  return input;
}

describe("monthly roster editing and operational feedback", () => {
  it("fixa o dia escolhido no slot disponível e mantém as demais decisões da grade", () => {
    const input = sample();
    const person = {
      ...input.employees[0],
      offMode: "MIXED" as const,
      fixedOffDays: [3],
      fixedRestSlots: [
        { weekday: 1, enabled: false },
        { weekday: 3, enabled: true },
      ] satisfies NonNullable<(typeof input.employees)[number]["fixedRestSlots"]>,
    };
    const option = rosterFixedRestOption(input, person, "2026-11-03");
    expect(option?.employee).toMatchObject({
      offMode: "FIXED",
      fixedOffDays: [1, 3],
      fixedRestSlots: [
        { weekday: 1, enabled: true },
        { weekday: 3, enabled: true },
      ],
    });
    expect(person.fixedOffDays).toEqual([3]);
    expect(rosterFixedRestOption(input, option?.employee ?? person, "2026-11-05")?.message).toContain("já é uma folga fixa");
    expect(rosterFixedRestOption(input, option?.employee ?? person, "2026-11-04")?.message).toContain("dois dias fixos");
    const next = applyRosterChanges(input, [{ employeeId: person.id, date: "2026-11-03", kind: "OFF", locked: false }]);
    expect(next.assignments[0]).toMatchObject({ kind: "OFF", locked: false });
    expect(next.assignments[1]).toEqual(input.assignments[1]);
    expect(input.assignments[0].kind).toBe("WORK");
  });

  it("preserva o fechamento de domingo, o limite de folgas e o recorte", () => {
    const input = sample();
    const person = { ...input.employees[0], offMode: "MIXED" as const, fixedOffDays: [1] };
    expect(rosterFixedRestOption({ ...input, branchCode: "02" }, person, "2026-11-04")?.message).toContain("domingo fechado");
    expect(rosterFixedRestOption({ ...input, generationMode: "HOURS_ONLY" }, person, "2026-11-04")).toBeNull();
    expect(rosterFixedRestOption({ ...input, scheduleWorkbookDates: ["2026-11-13"] }, person, "2026-11-04")).toBeNull();
    input.assignments.push(
      { employeeId: person.id, date: "2026-11-04", kind: "OFF", locked: false },
      { employeeId: person.id, date: "2026-11-05", kind: "OFF", locked: false },
    );
    const variable = input.employees[0];
    expect(rosterFixedRestOption(input, variable, "2026-11-03")?.replacements?.map(day => day.date)).toEqual(["2026-11-04", "2026-11-05"]);
    expect(rosterFixedRestOption(input, variable, "2026-11-04")?.employee?.fixedOffDays).toEqual([2]);
    input.assignments.push({ employeeId: person.id, date: "2026-11-06", kind: "OFF", locked: false });
    expect(rosterFixedRestOption(input, variable, "2026-11-03")?.message).toContain("mais de duas folgas");
  });

  it.each([false, true])("registra sábado fixo e preserva as outras marcações (edição pela filial: %s)", branchScoped => {
    const input = sample(),
      person = input.employees[0];
    const date = "2026-11-07";
    input.restRulesVersion = 3;
    input.scheduleWorkbookDates = ["2026-11-03", date];
    input.assignments.push({ employeeId: person.id, date, kind: "WORK", shiftId: person.shiftIds[0], locked: false });
    const edited = applyRosterFixedRest(input, person.id, date, undefined, branchScoped);
    expect(edited.employees[0].fixedOffDays).toEqual([5]);
    expect(edited.assignments.filter(day => day.date !== date)).toEqual(input.assignments.filter(day => day.date !== date));
    expect(edited.assignments.find(day => day.date === date)).toMatchObject({ kind: "OFF", locked: false });
    expect(input.assignments.find(day => day.date === date)?.kind).toBe("WORK");
  });

  it.each(["WORK", "EMPTY"] as const)("fixa uma nova folga em %s apenas com substituição explícita no mesmo bloco", original => {
    const input = sample(),
      person = input.employees[0];
    input.shifts[0].id = person.shiftIds[0];
    input.assignments = input.assignments.filter(day => day.employeeId !== person.id);
    if (original === "WORK") input.assignments.push({ employeeId: person.id, date: "2026-11-03", kind: "WORK", shiftId: person.shiftIds[0], locked: false });
    input.assignments.push(
      { employeeId: person.id, date: "2026-11-04", kind: "OFF", locked: false },
      { employeeId: person.id, date: "2026-11-05", kind: "OFF", locked: true },
      { employeeId: person.id, date: "2026-11-11", kind: "OFF", locked: false },
    );
    const before = structuredClone(input);
    expect(rosterFixedRestOption(input, person, "2026-11-03", true)?.replacements?.map(day => day.date)).toEqual(["2026-11-04", "2026-11-05"]);
    for (const replacement of [undefined, "2026-11-11"]) {
      expect(() => applyRosterFixedRest(input, person.id, "2026-11-03", replacement, true)).toThrow(/folga móvel desta semana/);
    }
    const saved = applyRosterFixedRest(input, person.id, "2026-11-03", "2026-11-04", true);
    expect(saved.employees[0].fixedOffDays).toEqual([1]);
    expect(saved.assignments).toEqual(
      expect.arrayContaining([
        { employeeId: person.id, date: "2026-11-03", kind: "OFF", locked: false, shiftId: undefined },
        { employeeId: person.id, date: "2026-11-04", kind: "WORK", locked: false, shiftId: person.shiftIds[0] },
        ...before.assignments.filter(day => day.date !== "2026-11-03" && day.date !== "2026-11-04"),
      ]),
    );
    expect(applyRosterFixedRest(input, person.id, "2026-11-03", "2026-11-05", true).assignments).toContainEqual({
      employeeId: person.id,
      date: "2026-11-05",
      kind: "WORK",
      locked: true,
      shiftId: person.shiftIds[0],
    });
    expect(input).toEqual(before);
  });

  it("não oferece uma folga semanal fixa para substituição nem permite movê-la pela troca rápida", () => {
    const input = sample(),
      person = input.employees[0];
    person.offMode = "MIXED";
    person.fixedOffDays = [2];
    input.shifts[0].id = person.shiftIds[0];
    input.assignments.push(
      { employeeId: person.id, date: "2026-11-04", kind: "OFF", locked: false },
      { employeeId: person.id, date: "2026-11-05", kind: "OFF", locked: false },
    );
    expect(rosterFixedRestOption(input, person, "2026-11-03")?.replacements?.map(day => day.date)).toEqual(["2026-11-05"]);
    expect(() => swapRosterDays(input, { employeeId: person.id, date: "2026-11-03" }, { employeeId: person.id, date: "2026-11-04" })).toThrow(/Folgas fixas/);
  });

  it("keeps the whole visible month without generating technical days", () => {
    const input = sample();
    input.assignments.push({ employeeId: "1", date: "2026-12-05", kind: "OFF", locked: true });
    const before = structuredClone(input);
    expect(input.visibleMonth).toBe("2026-11");
    expect(visibleDates(input)).toHaveLength(30);
    expect(visibleDates(input).at(0)).toBe("2026-11-01");
    expect(visibleDates(input).at(-1)).toBe("2026-11-30");
    expect(input.planningWeekStartsOn).toBe("SUNDAY");
    expect(input.startDate).toBe("2026-11-01");
    expect(input.endDate).toBe("2026-11-30");
    expect(visibleDates(input)).not.toContain("2026-12-05");
    expect(input).toEqual(before);
  });

  it("propagates a new branch target while preserving shorter and individual references", () => {
    const input = sample();
    input.defaultWeeklyHours = 44;
    input.employees = [
      { ...input.employees[0], weeklyHours: 44, weeklyHoursMode: "BRANCH" },
      { ...input.employees[1], weeklyHours: 40, weeklyHoursMode: "INDIVIDUAL" },
      { ...input.employees[0], id: "short", registration: "short", weeklyHours: 40, weeklyHoursMode: undefined },
    ];
    const fortyTwo = changeBranchWeeklyHours(input, 42);
    expect(fortyTwo.employees.map(person => person.weeklyHours)).toEqual([42, 40, 40]);
    const forty = changeBranchWeeklyHours(fortyTwo, 40);
    expect(forty.employees.map(person => person.weeklyHours)).toEqual([40, 40, 40]);
    expect(changeBranchWeeklyHours(forty, 44).employees.map(person => person.weeklyHours)).toEqual([44, 40, 40]);
    expect(input.employees[0].weeklyHours).toBe(44);
  });

  it("swaps a rest and workday without changing the source or unrelated assignments", () => {
    const input = sample();
    const receiverShift = {
      ...input.shifts[0],
      id: "receiver",
      segments: input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 20, end: segment.end + 20 })),
    };
    input.shifts.push(receiverShift);
    input.employees[1].shiftIds = [receiverShift.id];
    const next = swapRosterDays(input, { employeeId: "0", date: "2026-11-03" }, { employeeId: "1", date: "2026-11-03" });
    expect(next.assignments).toContainEqual({ employeeId: "0", date: "2026-11-03", kind: "OFF", locked: false });
    expect(next.assignments).toContainEqual({ employeeId: "1", date: "2026-11-03", kind: "WORK", shiftId: receiverShift.id, locked: false });
    expect(input.assignments[0].kind).toBe("WORK");
    expect(input.assignments[1].kind).toBe("OFF");
  });

  it("preserves solver protection after a manual swap and rejects an incompatible clock", () => {
    const input = sample();
    input.assignments[0].locked = true;
    expect(swapRosterDays(input, { employeeId: "0", date: "2026-11-03" }, { employeeId: "1", date: "2026-11-03" }).assignments).toContainEqual({
      employeeId: "0",
      date: "2026-11-03",
      kind: "OFF",
      locked: true,
    });
    input.assignments[0].locked = false;
    input.employees[1].shiftIds = [];
    expect(() => swapRosterDays(input, { employeeId: "0", date: "2026-11-03" }, { employeeId: "1", date: "2026-11-03" })).toThrow("horário permitido");
  });

  it("preserves absences instead of transferring them in a shift or rest exchange", () => {
    const input = sample();
    input.assignments[1] = { employeeId: "1", date: "2026-11-03", kind: "ABSENCE" };
    expect(() => swapRosterDays(input, { employeeId: "0", date: "2026-11-03" }, { employeeId: "1", date: "2026-11-03" })).toThrow(
      "Ausências não são transferidas",
    );
    expect(input.assignments[1].kind).toBe("ABSENCE");
  });

  it("requires approval to unlock and a separate operation before modifying a locked day", () => {
    const input = sample();
    input.assignments[0].locked = true;
    const unlocked = { ...input.assignments[0], locked: false };
    expect(() => applyRosterChanges(input, [unlocked])).toThrow("bloqueada");
    expect(applyRosterChanges(input, [unlocked], true).assignments[0].locked).toBe(false);
    expect(() => applyRosterChanges(input, [{ employeeId: "0", date: "2026-11-03", kind: "OFF", locked: false }], true)).toThrow("bloqueada");
  });

  it("does not invent a clock schedule when editing an employee with missing imported hours", () => {
    const input = sample();
    input.employees[0].scheduleMode = "MISSING";
    input.employees[0].shiftIds = [];
    expect(() => applyRosterChanges(input, [{ employeeId: "0", date: "2026-11-03", kind: "WORK", shiftId: "turno-inicial" }])).toThrow("sem horário");
    expect(() => applyRosterChanges(input, [{ employeeId: "0", date: "2026-11-03", kind: "DUTY", locked: true }])).toThrow("ativar a proteção para folgas");
    const next = applyRosterChanges(input, [{ employeeId: "0", date: "2026-11-03", kind: "DUTY", locked: false }]);
    expect(next.assignments.find(item => item.employeeId === "0")?.kind).toBe("DUTY");
  });

  it("previews actual coverage loss for the changed day before confirming an edit", () => {
    const input = sample();
    input.demands = [{ id: "required", date: "2026-11-03", sector: "Padaria", start: 480, end: 600, minimum: 1 }];
    const next = applyRosterChanges(input, [{ employeeId: "0", date: "2026-11-03", kind: "OFF", locked: true }]);
    const impact = inspectRosterChanges(input, next);
    expect(impact.coverageIssues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "COVERAGE_DEFICIT", date: "2026-11-03" })]));
    expect(impact.newErrors.some(issue => issue.code === "COVERAGE_DEFICIT")).toBe(true);
    expect(impact.coverageIssues[0].message).toContain("0 presente(s)");
    expect(impact.coverageIssues[0].message).toContain("mínimo 1");
  });

  it("keeps estimates separate from mandatory minima in an edit preview", () => {
    const input = sample();
    input.policy.coverageReview = "SUGGESTED";
    input.demands = [{ id: "estimated", date: "2026-11-03", sector: "Padaria", start: 480, end: 600, minimum: 1, estimated: true }];
    const next = applyRosterChanges(input, [{ employeeId: "0", date: "2026-11-03", kind: "OFF" }]);
    const impact = inspectRosterChanges(input, next);
    expect(impact.coverageIssues[0]).toMatchObject({ code: "ESTIMATED_COVERAGE_GAP", severity: "WARNING" });
    expect(impact.newErrors.some(issue => issue.code === "ESTIMATED_COVERAGE_GAP")).toBe(false);
  });
  it("keeps undo valid when the workspace only stamps regeneration metadata", () => {
    const input = sample();
    const applied = applyRosterChanges(input, [{ employeeId: "0", date: "2026-11-03", kind: "OFF" }]);
    expect(isCurrentRosterChange(applied, applied)).toBe(true);
    expect(isCurrentRosterChange(applied, { ...applied, needsRegeneration: false })).toBe(true);
    const absence = applyRosterChanges(input, [{ employeeId: "0", date: "2026-11-03", kind: "ABSENCE" }]);
    expect(isCurrentRosterChange(absence, { ...absence, needsRegeneration: true })).toBe(true);
  });
  it("retains undo across an identical autosave acknowledgement but rejects real scenario or cell changes", () => {
    const applied = sample();
    expect(isCurrentRosterChange(applied, JSON.parse(JSON.stringify(applied)))).toBe(true);
    expect(isCurrentRosterChange(applied, { ...applied, assignments: [...applied.assignments] })).toBe(true);
    expect(isCurrentRosterChange(applied, { ...applied, employees: [...applied.employees] })).toBe(true);
    expect(isCurrentRosterChange(applied, { ...applied, assignments: [{ ...applied.assignments[0], locked: true }, ...applied.assignments.slice(1)] })).toBe(
      false,
    );
    expect(isCurrentRosterChange(applied, { ...applied, employees: applied.employees.map(person => ({ ...person, name: "Alterado" })) })).toBe(false);
    expect(isCurrentRosterChange(applied, { ...applied, branchName: "Outro planejamento" })).toBe(false);
  });
});
