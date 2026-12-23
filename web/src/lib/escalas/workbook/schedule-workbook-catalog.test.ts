import { describe, expect, it, vi } from "vitest";
import { readWorkbookCatalog } from "./schedule-workbook-catalog";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { markingKey, minutesClock } from "../shift-catalog/domain";

function catalog() {
  const findMany = vi.fn().mockResolvedValue([]);
  const payroll = vi.fn().mockResolvedValue([]);
  const db = { globalShiftCatalogEntry: { findMany }, escalaPayrollShiftReference: { findMany: payroll } } as unknown as NonNullable<
    Parameters<typeof readWorkbookCatalog>[1]
  >;
  return { findMany, payroll, db };
}

describe("conferência de códigos do XLSX em lotes", () => {
  it("não consulta o banco quando não há horários na planilha", async () => {
    const { db, findMany } = catalog();
    expect(await readWorkbookCatalog(new Map(), db)).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });

  it("reaproveita as marcações exatas e mantém a identificação de códigos arquivados", async () => {
    const { db, findMany } = catalog();
    const marks: TurnoClockMarks[] = [
      ["08:00", "12:00", "13:00", "17:24"],
      ["09:00", "13:00", "14:00", "18:24"],
    ];
    findMany.mockResolvedValue([
      { code: 1503, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1104, archivedAt: new Date("2026-12-09") },
      { code: 1504, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044, archivedAt: null },
      { code: 1505, firstIn: 481, firstOut: 721, secondIn: 781, secondOut: 1045, archivedAt: null },
    ]);
    const result = await readWorkbookCatalog(new Map(marks.map(marks => [markingKey(marks), marks])), db);
    expect(result).toEqual(
      new Map([
        [markingKey(marks[0]), { code: 1504, archived: false }],
        [markingKey(marks[1]), { code: 1503, archived: true }],
      ]),
    );
    expect(findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          OR: [
            { firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 },
            { firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1104 },
          ],
        },
      }),
    );
  });

  it("usa o código da folha de um horário já codificado, mesmo com um 1500+ igual cadastrado antes da lista", async () => {
    const { db, findMany, payroll } = catalog();
    const marks: TurnoClockMarks[] = [
      ["08:00", "12:00", "14:00", "18:00"],
      ["08:00", "12:00", "13:00", "17:00"],
      ["14:00", "17:00", "17:15", "20:05"],
      ["08:00", "12:00", "13:00", "17:24"],
    ];
    findMany.mockResolvedValue([
      { code: 1504, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044, archivedAt: null },
      { code: 1588, firstIn: 840, firstOut: 1020, secondIn: 1035, secondOut: 1205, archivedAt: null },
    ]);
    payroll.mockResolvedValue([
      { code: 1, markings: "08:00 12:00 14:00 18:00" },
      { code: 995, markings: "08:00 12:00 13:00 17:00" },
      { code: 341, markings: "14:00 17:00 17:15 20:05" },
    ]);
    const result = await readWorkbookCatalog(new Map(marks.map(marks => [markingKey(marks), marks])), db);
    expect(result).toEqual(
      new Map([
        [markingKey(marks[0]), { code: 1, archived: false }],
        [markingKey(marks[1]), { code: 995, archived: false }],
        [markingKey(marks[2]), { code: 341, archived: false }],
        [markingKey(marks[3]), { code: 1504, archived: false }],
      ]),
    );
    // The payroll list is read first; only clocks without a payroll code go to the 1500+ catalog.
    expect(payroll).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { markings: { in: marks.map(item => item.join(" ")) } } }));
    expect(findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { OR: [{ firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 }] } }),
    );
  });

  it("não usa a referência da folha enquanto ela está em conferência", async () => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED", "1");
    try {
      const { db, payroll } = catalog();
      const marks: TurnoClockMarks = ["08:00", "12:00", "14:00", "18:00"];
      expect(await readWorkbookCatalog(new Map([[markingKey(marks), marks]]), db)).toEqual(new Map());
      expect(payroll).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("confere 251 geometrias em três consultas de tamanho limitado", async () => {
    const { db, findMany } = catalog();
    const marks = Array.from({ length: 251 }, (_, index) => {
      const start = 360 + index;
      return [start, start + 240, start + 300, start + 564].map(minutesClock) as unknown as TurnoClockMarks;
    });
    expect(await readWorkbookCatalog(new Map(marks.map(marks => [markingKey(marks), marks])), db)).toEqual(new Map());
    expect(findMany.mock.calls.map(([query]) => query.where.OR.length)).toEqual([125, 125, 1]);
  });
});
