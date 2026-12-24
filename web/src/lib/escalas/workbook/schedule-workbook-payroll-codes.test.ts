import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dayOfWeek, visibleDates } from "../dates";
import { exportEscalaXlsx } from "../export/export";
import { withEffectiveFpre136Reference } from "../imports/fpre136-schedule";
import { planScheduleWorkbook, readScheduleWorkbook, workbookClockKeys } from "./schedule-workbook";
import { escalaInputSchema } from "../schema";
import type { EscalaAssignment, EscalaShift, EscalaWorkspace } from "../types";
import { validateSavedEscala } from "../validation/validation";

type Case = { branch: string; code: number; weekday: string; saturday: string; segments: EscalaShift["segments"]; weeklyHours: number };
const cases: [string, Case][] = [
  [
    "Matriz 0001, 08:00–12:00 / 14:00–18:00, 40h",
    {
      branch: "01",
      code: 1,
      weekday: "08:00 - 12:00 / 14:00 - 18:00",
      saturday: "00:00 - 00:00 / 00:00 - 00:00",
      weeklyHours: 40,
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 840, kind: "BREAK" },
        { start: 840, end: 1080, kind: "WORK" },
      ],
    },
  ],
  [
    "Matriz 0995, 08:00–12:00 / 13:00–17:00, 40h",
    {
      branch: "01",
      code: 995,
      weekday: "08:00 - 12:00 / 13:00 - 17:00",
      saturday: "00:00 - 00:00 / 00:00 - 00:00",
      weeklyHours: 40,
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1020, kind: "WORK" },
      ],
    },
  ],
  [
    "0341, 14:00–17:00 / 17:15–20:05 (05:50)",
    {
      branch: "11",
      code: 341,
      weekday: "14:00 - 17:00 / 17:15 - 20:05",
      saturday: "14:00 - 17:00 / 17:15 - 20:05",
      weeklyHours: 42,
      segments: [
        { start: 840, end: 1020, kind: "WORK" },
        { start: 1020, end: 1035, kind: "BREAK" },
        { start: 1035, end: 1205, kind: "WORK" },
      ],
    },
  ],
  [
    "0468, 09:00–13:00 (04:00)",
    {
      branch: "18",
      code: 468,
      weekday: "09:00 - 13:00 / 00:00 - 00:00",
      saturday: "09:00 - 13:00 / 00:00 - 00:00",
      weeklyHours: 42,
      segments: [{ start: 540, end: 780, kind: "WORK" }],
    },
  ],
];

async function workbook({ branch, code, weekday, saturday, segments }: Case) {
  const input = newInput(branch, "Filial sintética", "2027-01", 42);
  input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [], closedDates: [] };
  input.storeClosingMinutes = 1320;
  input.shifts.push({ id: "fpre136-clock", name: "Horário da folha", segments });
  input.employees = [
    withEffectiveFpre136Reference({
      ...newEmployee(42, "fpre136-clock"),
      id: "person-1",
      registration: "6258",
      name: "Pessoa sintética",
      sector: "ADMINISTRACAO",
      role: "Auxiliar",
      activeFrom: input.startDate,
      scheduleMode: "TIMED",
      weeklyHoursMode: "BRANCH",
      shiftIds: ["fpre136-clock"],
      fixedImportedShiftId: "fpre136-clock",
      sourceSchedule: { report: "FPRE136", code: String(code).padStart(4, "0"), description: "Horário da folha", weekday, saturday },
    }),
  ];
  input.assignments = visibleDates(input).map(
    (date): EscalaAssignment =>
      dayOfWeek(date) < 5
        ? { employeeId: "person-1", date, kind: "WORK", shiftId: "fpre136-clock", locked: false }
        : { employeeId: "person-1", date, kind: "OFF", locked: false },
  );
  const saved: EscalaWorkspace = {
    id: "payroll-code",
    revision: 1,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2027-01-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
  return { input, rows: await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(saved, "both")), input) };
}

describe("horários com código da folha na planilha", () => {
  it.each(cases)("%s não vira horário novo nem cobra outra carga semanal", async (_name, item) => {
    const { input, rows } = await workbook(item);
    expect(input.employees[0].weeklyHours).toBe(item.weeklyHours);
    // readWorkbookCatalog answers the payroll code for these markings.
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: item.code, archived: false }]));
    const plan = planScheduleWorkbook(input, rows, catalog);
    expect(plan.missing).toEqual([]);
    expect(plan.stats).toMatchObject({ people: 1, clockChanges: 0 });
    expect(validateSavedEscala(escalaInputSchema.parse(plan.input)).issues.filter(issue => issue.severity === "ERROR")).toEqual([]);
    // Without the payroll answer the same clock was offered for the 1500+ catalog.
    expect(planScheduleWorkbook(input, rows, new Map()).missing).toHaveLength(1);
  });
});
