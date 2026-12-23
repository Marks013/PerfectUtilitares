import { afterEach, describe, expect, it, vi } from "vitest";
import { db as executor } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { reviewFpre136JourneyCodes } from "./fpre136-journey-codes";

function clocks(weekday: string, saturday = "00:00-00:00 / 00:00-00:00") {
  return { sourceSchedule: { report: "FPRE136" as const, code: "0993", description: "Original", weekday, saturday } };
}

vi.mock("@/lib/db", () => import("@/test/db-fake"));

function catalog() {
  dbFake.reset();
  return {
    escalaPayrollShiftReference: { findMany: dbFake.models.EscalaPayrollShiftReference.all },
    globalShiftCatalogEntry: { findMany: dbFake.models.GlobalShiftCatalogEntry.all },
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("vínculo por marcações do FPRE136", () => {
  it("prefere os códigos oficiais de 6h, 7h20 e 8h e usa o catálogo de Escalas para 8h24", async () => {
    const db = catalog();
    const payroll = [
      { code: 3, markings: "13:00 19:00 00:00 00:00" },
      { code: 41, markings: "08:00 12:00 13:00 16:20" },
      { code: 108, markings: "08:00 12:00 13:00 17:00" },
    ];
    db.escalaPayrollShiftReference.findMany.mockResolvedValue(payroll);
    db.globalShiftCatalogEntry.findMany.mockResolvedValue([{ code: 1502, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 }]);
    const result = await reviewFpre136JourneyCodes(
      [
        clocks("08:00-12:00 / 13:00-17:24", "00:00-00:00 / 13:00-19:00"),
        clocks("08:00-12:00 / 13:00-17:00", "08:00-12:00 / 13:00-16:20"),
        clocks("08:00-12:00 / 13:00-17:00"),
      ],
      executor,
    );
    expect(result).toEqual([
      { ...payroll[1], code: "0041", source: "PAYROLL" },
      { ...payroll[2], code: "0108", source: "PAYROLL" },
      { markings: "08:00 12:00 13:00 17:24", code: "1502", source: "ESCALAS" },
      { ...payroll[0], code: "0003", source: "PAYROLL" },
    ]);
    expect(db.escalaPayrollShiftReference.findMany.mock.lastCall?.[0].where.markings.in).toContain("08:00 12:00 13:00 17:24");
    expect(db.globalShiftCatalogEntry.findMany.mock.lastCall?.[0].where).toEqual({
      code: { gte: 1500 },
      OR: [{ firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 }],
    });
  });

  it("só oferece cadastro de jornada nova de 8h24 válida e nunca sugere duplicar um código arquivado ou da folha", async () => {
    const db = catalog();
    const entries = [clocks("08:00-12:00 / 13:00-17:24"), clocks("08:00-12:30 / 13:00-16:54"), clocks("13:00-19:00 / 00:00-00:00")];
    const pending = await reviewFpre136JourneyCodes(entries, executor);
    expect(pending.filter(clock => clock.canCreate).map(clock => clock.markings)).toEqual(["08:00 12:00 13:00 17:24"]);
    db.globalShiftCatalogEntry.findMany.mockResolvedValue([
      { code: 1502, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044, archivedAt: new Date("2026-12-08") },
    ]);
    expect((await reviewFpre136JourneyCodes(entries, executor)).every(clock => !clock.canCreate)).toBe(true);
    db.escalaPayrollShiftReference.findMany.mockResolvedValue([{ code: 855, markings: "08:00 12:00 13:00 17:24" }]);
    expect(await reviewFpre136JourneyCodes(entries, executor)).toContainEqual({ markings: "08:00 12:00 13:00 17:24", code: "0855", source: "PAYROLL" });
  });

  it("sinaliza marcação inválida ou ausente no catálogo, mesmo que exista outro código com a mesma duração", async () => {
    const db = catalog();
    db.escalaPayrollShiftReference.findMany.mockResolvedValue([{ code: 993, markings: "08:00 14:00 00:00 00:00" }]);
    const result = await reviewFpre136JourneyCodes([clocks("07:00-13:00 / 00:00-00:00", "13:00-12:00 / 00:00-00:00")], executor);
    expect(result).toEqual([
      { markings: "07:00 13:00 00:00 00:00", code: null, source: null },
      { markings: "13:00 12:00 00:00 00:00", code: null, source: null },
    ]);
  });

  it("não exige código nem consulta catálogo para quatro zeros", async () => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED", "1");
    const db = catalog();
    expect(await reviewFpre136JourneyCodes([clocks("00:00-00:00 / 00:00-00:00")], executor)).toEqual([]);
    expect(db.escalaPayrollShiftReference.findMany).not.toHaveBeenCalled();
    expect(db.globalShiftCatalogEntry.findMany).not.toHaveBeenCalled();
  });
});
