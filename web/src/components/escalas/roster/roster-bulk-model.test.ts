import { manualCalendarProtection } from "@/lib/escalas/roster/manual-roster-edit";
import type { EscalaAssignment, EscalaInput } from "@/lib/escalas/types";
import { describe, expect, it } from "vitest";
import { canSelectRosterBulkDay, prepareRosterBulkWork } from "./roster-bulk-model";
import { applyRosterChanges, inspectRosterChanges } from "./roster-model";
import { newEmployee, newInput } from "../workspace/workspace-model";

const first = "2026-12-14",
  second = "2026-12-15";
const work = (date: string, shiftId = "day"): EscalaAssignment => ({ employeeId: "person", date, kind: "WORK", shiftId, locked: false });

function fixture() {
  const input = newInput("06", "Filial", "2026-12", 42);
  const person = {
    ...newEmployee(42, "day"),
    id: "person",
    registration: "1",
    name: "Pessoa",
    activeFrom: "2026-12-01",
    sector: "Caixa",
    role: "Caixa",
    scheduleMode: "TIMED" as const,
  };
  input.employees = [person];
  input.shifts = [
    {
      id: "day",
      name: "Diurno",
      segments: [
        { start: 360, end: 600, kind: "WORK" },
        { start: 600, end: 660, kind: "BREAK" },
        { start: 660, end: 924, kind: "WORK" },
      ],
    },
    {
      id: "late",
      name: "Tarde",
      segments: [
        { start: 780, end: 1020, kind: "WORK" },
        { start: 1020, end: 1080, kind: "BREAK" },
        { start: 1080, end: 1344, kind: "WORK" },
      ],
    },
  ];
  return { input, person };
}

describe("seleção em lote na grade", () => {
  it("preenche apenas os dias escolhidos com o horário estável, sem proteger trabalho ou gravar no original", () => {
    const { input, person } = fixture();
    person.shiftIds = ["day", "late"];
    person.fixedImportedShiftId = "day";
    const before = structuredClone(input);
    const next = prepareRosterBulkWork(input, person.id, [second, first, first]);
    expect(next.input.assignments).toEqual([work(first), work(second)]);
    expect(next.impact.changedDays).toBe(2);
    expect(input).toEqual(before);
    expect(() => prepareRosterBulkWork(input, person.id, [first, first])).toThrow(/dois dias/);
  });

  it("marca presença sem horário como DUTY na mesma representação do editor", () => {
    const { input, person } = fixture();
    input.employees = [{ ...person, scheduleMode: "UNTIMED", shiftIds: [] }];
    const { input: next } = prepareRosterBulkWork(input, person.id, [first, second]);
    expect(next.assignments).toEqual([
      { employeeId: person.id, date: first, kind: "DUTY", locked: false },
      { employeeId: person.id, date: second, kind: "DUTY", locked: false },
    ]);
  });

  it("não toma uma decisão no lugar do usuário quando há horários diferentes permitidos", () => {
    const { input, person } = fixture();
    person.shiftIds = ["day", "late"];
    expect(() => prepareRosterBulkWork(input, person.id, [first, second])).toThrow(/horário vigente/);
    expect(input.assignments).toEqual([]);
  });

  it("recusa todo o lote se uma célula estiver preenchida, protegida ou fora do recorte importado", () => {
    const { input, person } = fixture();
    input.policy.closedDates = [second];
    expect(() => prepareRosterBulkWork(input, person.id, [first, second])).toThrow(/protegido/);
    expect(input.assignments).toEqual([]);
    input.policy.closedDates = [];
    input.assignments = [work(second)];
    expect(() => prepareRosterBulkWork(input, person.id, [first, second])).toThrow(/preenchido/);
    expect(input.assignments).toEqual([work(second)]);
    input.assignments = [];
    input.scheduleWorkbookDates = [first];
    expect(() => prepareRosterBulkWork(input, person.id, [first, second])).toThrow(/fora do período/);
    expect(input.assignments).toEqual([]);
  });

  it("reserva folgas fixas, fechamento de fim de semana, vínculo e modo só de horários", () => {
    const { input, person } = fixture();
    const saturday = "2026-12-19";
    const allowed = (value: EscalaInput, date: string) =>
      canSelectRosterBulkDay({
        input: value,
        person,
        date,
        mode: "WORK",
        visible: new Set([first, second, saturday]),
        protectedDates: manualCalendarProtection(value),
      });
    expect(allowed(input, saturday)).toBe(true);
    expect(allowed({ ...input, generationMode: "HOURS_ONLY" }, first)).toBe(false);
    person.sector = "Afastados";
    expect(allowed(input, first)).toBe(false);
    person.sector = "Caixa";
    expect(allowed({ ...input, policy: { ...input.policy, planningProfile: "FIXED_WEEKEND_ENTRY_ONLY" } }, saturday)).toBe(false);
    person.fixedOffDays = [0]; // Segunda-feira
    expect(allowed(input, first)).toBe(false);
    person.activeUntil = first;
    expect(allowed(input, second)).toBe(false);
  });

  it("seleciona ausência em dias vazios, trabalho/presença ou folga desbloqueados", () => {
    const { input, person } = fixture();
    const allowed = (assignment?: EscalaAssignment, managed = false) =>
      canSelectRosterBulkDay({
        input,
        person,
        date: first,
        assignment,
        mode: "ABSENCE",
        visible: new Set([first]),
        protectedDates: manualCalendarProtection(input),
        managed,
      });
    const day = work(first);
    expect(allowed()).toBe(true);
    expect(allowed(day)).toBe(true);
    expect(allowed({ ...day, kind: "DUTY", shiftId: undefined })).toBe(true);
    expect(allowed({ ...day, kind: "OFF", shiftId: undefined })).toBe(true);
    for (const kind of ["ABSENCE", "HOLIDAY"] as const) expect(allowed({ ...day, kind })).toBe(false);
    expect(allowed({ ...day, locked: true })).toBe(false);
    expect(allowed({ ...day, locked: undefined })).toBe(false);
    expect(allowed({ ...day, kind: "OFF", shiftId: undefined, locked: true })).toBe(false);
    person.manualShiftByDate = { [first]: "day" };
    expect(allowed(day)).toBe(true);
  });

  it("deixa a Base Global receber afastamento sobre folga fixa, folga travada e feriado dentro do período", () => {
    const { input, person } = fixture();
    person.fixedOffDays = [0]; // Segunda-feira (first)
    input.policy.closedDates = [first];
    const allowed = (assignment?: EscalaAssignment, managed = true) =>
      canSelectRosterBulkDay({
        input,
        person,
        date: first,
        assignment,
        mode: "ABSENCE",
        visible: new Set([first]),
        protectedDates: manualCalendarProtection(input),
        managed,
      });
    const off = { employeeId: "person", date: first, kind: "OFF" as const, locked: true };
    expect(allowed()).toBe(true);
    expect(allowed(off)).toBe(true);
    expect(allowed({ ...off, kind: "HOLIDAY" })).toBe(true);
    expect(allowed(work(first))).toBe(true);
    expect(allowed({ ...work(first), locked: true })).toBe(false);
    expect(allowed(off, false)).toBe(false);
    expect(allowed({ ...off, kind: "ABSENCE" })).toBe(false);
  });

  it("marca trabalho sobre folga ainda não fixada, nunca sobre folga travada", () => {
    const { input, person } = fixture();
    person.shiftIds = ["day"];
    const unlocked = { employeeId: "person", date: first, kind: "OFF" as const, locked: false };
    input.assignments = [unlocked, { ...unlocked, date: second }];
    const next = prepareRosterBulkWork(input, person.id, [first, second]);
    expect(next.input.assignments).toEqual([work(first), work(second)]);
    input.assignments = [
      { ...unlocked, locked: true },
      { ...unlocked, date: second },
    ];
    expect(() => prepareRosterBulkWork(input, person.id, [first, second])).toThrow(/preenchido/);
  });

  it("encontra conflito de descanso criado apenas pela combinação dos dois dias", () => {
    const { input, person } = fixture();
    person.shiftIds = ["day", "late"];
    person.manualShiftOverrides = [
      { catalogCode: null, shiftId: "late", markings: ["13:00", "17:00", "18:00", "22:24"], effectiveFrom: first, effectiveUntil: first },
      { catalogCode: null, shiftId: "day", markings: ["06:00", "10:00", "11:00", "15:24"], effectiveFrom: second, effectiveUntil: second },
    ];
    person.manualShiftByDate = { [first]: "late", [second]: "day" };
    const edits = [work(first, "late"), work(second)];
    for (const edit of edits) {
      expect(inspectRosterChanges(input, applyRosterChanges(input, [edit])).newErrors).not.toContainEqual(
        expect.objectContaining({ code: "INTER_SHIFT_REST" }),
      );
    }
    const next = prepareRosterBulkWork(input, person.id, [first, second]);
    expect(next.impact.newErrors).toContainEqual(expect.objectContaining({ code: "INTER_SHIFT_REST", date: second }));
    expect(input.assignments).toEqual([]);
  });
});
