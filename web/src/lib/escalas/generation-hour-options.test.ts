import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "../../components/escalas/workspace-model";
import { prepareGeneration } from "./generation";
import { paidMinutes } from "./generation-references";
import { prepareRoster } from "./preparation";
import type { EscalaInput } from "./types";

function fixture(): EscalaInput {
  const input = newInput("02", "Teste", "2026-11", 42);
  input.shifts = [{ id: "source", name: "Importado", segments: [{ start: 480, end: 720, kind: "WORK" }, { start: 720, end: 780, kind: "BREAK" }, { start: 780, end: 1020, kind: "WORK" }] }];
  input.employees = [{ ...newEmployee(42, "source"), id: "person", name: "Pessoa", registration: "1", sector: "Loja", role: "Operador", weeklyHoursMode: "BRANCH", scheduleMode: "TIMED", sourceSchedule: {
    report: "FPRE136", code: "1", description: "Referência", weekday: "08:00-12:00 / 13:00-17:00", saturday: "08:00-12:00 / 00:00-00:00",
  } }];
  return input;
}

describe("stable endpoint selection in clock generation", () => {
  it("selects the nearest endpoint geometry without changing imported reference text or meal duration", () => {
    const input = fixture(), original = structuredClone(input), result = prepareGeneration(input).input;
    const shifts = result.employees[0].shiftIds.map(id => result.shifts.find(shift => shift.id === id));
    expect(shifts).toHaveLength(1);
    expect(shifts[0]?.segments[0].start).toBe(480);
    expect(shifts[0]?.segments.at(-1)?.end).toBe(1044);
    expect(shifts.every(shift => shift?.segments.reduce((sum, segment) => sum + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0) === 504)).toBe(true);
    expect(shifts.every(shift => shift?.segments.filter(segment => segment.kind === "BREAK").every(segment => segment.end - segment.start === 60))).toBe(true);
    expect(result.employees[0].sourceSchedule).toEqual(input.employees[0].sourceSchedule);
    expect(input).toEqual(original);
  });
  it("keeps every existing assignment kind in HOURS_ONLY while selecting one compatible adjusted clock", () => {
    const input = fixture(); input.generationMode = "HOURS_ONLY";
    input.assignments = [{ employeeId: "person", date: "2026-11-02", kind: "WORK", shiftId: "source" },
      { employeeId: "person", date: "2026-11-03", kind: "OFF" },
      { employeeId: "person", date: "2026-11-04", kind: "ABSENCE", locked: true }];
    const original = structuredClone(input), result = prepareGeneration(input).input;
    expect(result.assignments).toEqual(input.assignments);
    expect(result.employees[0].shiftIds).toHaveLength(1);
    expect(result.shifts.find(shift => shift.id === "source")).toEqual(input.shifts[0]);
    expect(input).toEqual(original);
  });
  it("still pins an already compatible imported 42h reference instead of shifting it", () => {
    const input = fixture(); input.generationMode = "HOURS_ONLY";
    input.shifts[0].segments[2].end = 1044;
    const source = input.employees[0].sourceSchedule;
    if (!source) throw new Error("Missing fixture source"); source.weekday = "08:00-12:00 / 13:00-17:24";
    const result = prepareGeneration(input).input;
    expect(result.employees[0].fixedImportedShiftId).toBeTruthy();
    expect(result.shifts.find(shift => shift.id === result.employees[0].fixedImportedShiftId)?.segments).toEqual(input.shifts[0].segments);
  });
  it.each(["DAYS_AND_HOURS", "HOURS_ONLY"] as const)("mantém todas as batidas salvo a primeira entrada nas sugestões: %s", mode => {
    const input = fixture();
    input.branchCode = "01";
    input.branchName = "Matriz";
    input.generationMode = mode;
    const snapshot = structuredClone(input);
    const result = prepareGeneration(input).input;
    const shift = result.shifts.find(shift => shift.id === result.employees[0].fixedImportedShiftId);
    expect(shift?.segments).toEqual([{ ...input.shifts[0].segments[0], start: 456 }, ...input.shifts[0].segments.slice(1)]);
    expect(result.employees[0].fixedOffDays).toEqual([5, 6]);
    expect(input).toEqual(snapshot);
  });
  it("bloqueia sugestão inviável em vez de refazer intervalo e saída no perfil de entrada única", () => {
    const input = fixture();
    input.branchCode = "10";
    input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    input.generationMode = "DAYS_AND_HOURS";
    input.storeClosingMinutes = 1019;
    const original = structuredClone(input);
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "ESCALA_FIRST_ENTRY_CONFLICT" }));
    expect(input).toEqual(original);
  });

  it("mantém horário salvo sem apagar a alternativa da transição de 44h para 42h", () => {
    const original = fixture();
    const input = { ...newInput("01", "Matriz", "2026-12", 44), shifts: original.shifts, employees: original.employees };
    input.employees[0].weeklyHours = 44;
    const [source] = input.shifts;
    const saved = { ...source, id: "salvo-42", segments: [{ ...source.segments[0], start: 456 }, ...source.segments.slice(1)] };
    input.shifts.push(saved);
    input.employees[0].shiftIds.push(saved.id);
    input.employees[0].fixedImportedShiftId = saved.id;
    const result = prepareRoster(input, 44);
    const allowed = result.shifts.filter(shift => result.employees[0].shiftIds.includes(shift.id));
    expect(allowed).toContainEqual(saved);
    expect(allowed.map(paidMinutes).sort()).toEqual([504, 528]);
    expect(allowed.every(shift => JSON.stringify(shift.segments.slice(1)) === JSON.stringify(source.segments.slice(1)))).toBe(true);
  });

  it("mantém o dia de 9h do regime misto mesmo com referência normal de 8h já salva", () => {
    const input = fixture();
    input.branchCode = "10";
    input.branchName = "Atacado";
    input.mixed42Sectors = ["Loja"];
    input.policy.mealIntervalAgreement = { maximumMinutes: 180, validFrom: "", validUntil: "", reviewed: false, reviewedBy: "", source: "" };
    const person = input.employees[0];
    if (!person.sourceSchedule) throw new Error("Missing fixture source");
    person.sourceSchedule.weekday = "07:00-11:30 / 14:30-19:00";
    input.shifts[0].segments = [
      { kind: "WORK", start: 480, end: 690 },
      { kind: "BREAK", start: 690, end: 870 },
      { kind: "WORK", start: 870, end: 1140 },
    ];
    person.fixedImportedShiftId = input.shifts[0].id;
    const result = prepareRoster(input, 42);
    const allowed = result.shifts.filter(shift => result.employees[0].shiftIds.includes(shift.id));
    expect(allowed).toContainEqual(input.shifts[0]);
    expect(allowed.map(paidMinutes).sort()).toEqual([480, 540]);
  });

  it("exclui do domínio automático o horário antigo incompatível, preservando-o na data bloqueada", () => {
    const original = fixture();
    const input = { ...newInput("01", "Matriz", "2026-12", 44), shifts: original.shifts, employees: original.employees };
    const person = input.employees[0];
    person.weeklyHours = 44;
    const other = { ...input.shifts[0], id: "outra-saida", segments: [
      { kind: "WORK" as const, start: 480, end: 720 },
      { kind: "BREAK" as const, start: 720, end: 810 },
      { kind: "WORK" as const, start: 810, end: 1074 },
    ] };
    input.shifts.push(other);
    person.shiftIds.push(other.id);
    const locked = { employeeId: person.id, date: "2026-12-17", kind: "WORK" as const, shiftId: other.id, locked: true };
    input.assignments = [locked];
    const result = prepareGeneration(input).input;
    expect(result.employees[0].shiftIds).not.toContain(other.id);
    expect(result.assignments).toContainEqual(locked);
    expect(result.shifts).toContainEqual(other);
    const allowed = result.shifts.filter(shift => result.employees[0].shiftIds.includes(shift.id));
    expect(allowed.map(paidMinutes).sort()).toEqual([504, 528]);
    expect(allowed.map(shift => shift.segments.slice(1))).toEqual([input.shifts[0].segments.slice(1), input.shifts[0].segments.slice(1)]);
  });
});
