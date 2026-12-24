/** Semana sintética completa (segunda a sexta trabalhadas), publicável sem base global. */
import { addDays, dateRange, dayOfWeek } from "@/lib/escalas/dates";
import type { EscalaInput } from "@/lib/escalas/types";

export function servicePeriod(branchCode: string, startDate: string): EscalaInput {
  const endDate = addDays(startDate, 6);
  const day = (date: string) => ({
    employeeId: "e1",
    date,
    kind: dayOfWeek(date) < 5 ? ("WORK" as const) : ("OFF" as const),
    ...(dayOfWeek(date) < 5 ? { shiftId: "day" } : {}),
  });
  return {
    schemaVersion: 1,
    branchCode,
    branchName: `Filial ${branchCode}`,
    startDate,
    endDate,
    defaultWeeklyHours: 42,
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "Instrumento validado no cenário",
      validFrom: "2026-01-01",
      validUntil: "2028-01-01",
      reviewed: true,
      reviewedBy: "Responsável",
      weeklyLimit: 44,
      dailyLimitMinutes: 600,
      compensationAuthorized: true,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      limitContinuousWorkBlocks: false,
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: true,
      nightWorkReviewed: false,
    },
    employees: [
      {
        id: "e1",
        registration: "0001",
        name: "Ana",
        sector: "Reposição",
        role: "Repositor",
        weeklyHours: 42,
        shiftIds: ["day"],
        activeFrom: "2020-01-01",
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: 1,
        sundayRestRule: "CLT_386",
        preferredOffDays: [5, 6],
        historyKnown: true,
        history: dateRange(addDays(startDate, -21), addDays(startDate, -1)).map(day),
      },
    ],
    shifts: [
      {
        id: "day",
        name: "Diurno",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1044, kind: "WORK" },
        ],
      },
    ],
    demands: dateRange(startDate, endDate).map(date => ({
      id: `d-${date}`,
      date,
      sector: "Reposição",
      start: 480,
      end: 720,
      minimum: dayOfWeek(date) < 5 ? 1 : 0,
    })),
    assignments: dateRange(startDate, endDate).map(day),
  };
}
