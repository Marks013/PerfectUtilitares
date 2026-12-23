import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { markingKey } from "./domain";
import { getValidatorTurnoClock, listValidatorTurnoClocks, registeredReducedClockKeys, registeredValidatorClocks } from "./validator-registered-clocks";

vi.mock("@/lib/db", () => import("@/test/db-fake"));
const state = { findMany: dbFake.models.EscalaPayrollShiftReference.all, findUnique: dbFake.models.EscalaPayrollShiftReference.first };
/** The retired Validador table is never read. */
const legacy = () => dbFake.calls.filter(call => call.model === "CodigoJornada");

const morning = { code: 993, markings: "07:00 13:00 00:00 00:00" };
const afternoon = { code: 3, markings: "13:00 19:00 00:00 00:00" };
const short = { code: 1197, markings: "07:00 11:00 00:00 00:00" };
beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
});
afterEach(() => vi.unstubAllEnvs());

describe("Escalas-owned payroll references", () => {
  it("lista os códigos de 8h só para a semana de 40h e nenhum outro dia longo", async () => {
    const matriz = [
      { code: 1, markings: "08:00 12:00 14:00 18:00" },
      { code: 995, markings: "08:00 12:00 13:00 17:00" },
      { code: 2, markings: "07:00 11:00 12:15 17:15" },
    ];
    state.findMany.mockResolvedValueOnce(matriz);
    expect((await listValidatorTurnoClocks(480)).map(entry => entry.code)).toEqual([1, 995]);
    expect(await listValidatorTurnoClocks(500)).toEqual([]);
    expect(state.findMany).toHaveBeenCalledTimes(1);
  });

  it("listas, consulta por código e exportação funcionam sem ler o Validador", async () => {
    state.findMany.mockResolvedValueOnce([short, morning, afternoon]);
    expect(await listValidatorTurnoClocks(360)).toMatchObject([
      { code: 993, validatorCodeText: "0993" },
      { code: 3, validatorCodeText: "0003" },
    ]);
    state.findUnique.mockResolvedValueOnce(afternoon);
    expect(await getValidatorTurnoClock(3)).toMatchObject({ code: 3, validatorCodeText: "0003" });
    expect(state.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { code: 3 } }));
    const marks = ["13:00", "19:00", "00:00", "00:00"] as const;
    state.findMany.mockResolvedValueOnce([afternoon]).mockResolvedValueOnce([afternoon]);
    expect((await registeredValidatorClocks([marks])).get(markingKey(marks))).toEqual({ code: 3, validatorCodeText: "0003" });
    expect(await registeredReducedClockKeys([marks])).toEqual(new Set([markingKey(marks)]));
    expect(legacy()).toEqual([]);
  });

  it("não consulta a base antiga se o código não estiver cadastrado", async () => {
    state.findUnique.mockResolvedValue(null);
    expect(await getValidatorTurnoClock(993)).toBeNull();
    expect(legacy()).toEqual([]);
  });

  it.each([
    { code: 414, marks: ["07:00", "11:00", "12:00", "15:00"] as const },
    { code: 855, marks: ["08:00", "12:00", "13:00", "17:24"] as const },
    { code: 703, marks: ["07:00", "11:00", "12:00", "17:00"] as const },
  ])("reusa o código exato $code no TXT sem alterar as opções nem ocultá-lo nos relatórios", async ({ code, marks }) => {
    state.findMany.mockResolvedValue([{ code, markings: marks.join(" "), linkOnly: true }]);
    expect(await registeredValidatorClocks([marks])).toEqual(new Map());
    expect(await registeredReducedClockKeys([marks])).toEqual(new Set());
    expect(state.findMany).not.toHaveBeenCalled();
    expect((await registeredValidatorClocks([marks], "EXPORT")).get(markingKey(marks))).toEqual({ code, validatorCodeText: String(code).padStart(4, "0") });
    expect(state.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { markings: { in: [marks.join(" ")] } } }));
    expect(legacy()).toEqual([]);
  });

  it("preserva o identificador da folha só para exportação e o exclui da consulta de horários elegíveis", async () => {
    const link = { ...morning, linkOnly: true };
    state.findUnique.mockResolvedValue(link);
    state.findMany.mockImplementation(async ({ where }) => (where.linkOnly === false ? [] : [link]));
    expect(await listValidatorTurnoClocks(360)).toEqual([]);
    expect(state.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { linkOnly: false } }));
    expect(await getValidatorTurnoClock(993)).toMatchObject({ code: 993, payrollLinkOnly: true });
    const marks = ["07:00", "13:00", "00:00", "00:00"] as const;
    expect((await registeredValidatorClocks([marks])).get(markingKey(marks))).toEqual({ code: 993, validatorCodeText: "0993" });
  });

  it("pausa emissão e consulta dependente na virada, sem atingir relatórios congelados", async () => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED", "1");
    await expect(registeredReducedClockKeys([])).resolves.toEqual(new Set());
    await expect(registeredValidatorClocks([])).rejects.toMatchObject({ code: "TURNO_PAYROLL_CUTOVER_PAUSED" });
    await expect(getValidatorTurnoClock(993)).rejects.toMatchObject({ code: "TURNO_PAYROLL_CUTOVER_PAUSED" });
    await expect(registeredReducedClockKeys([["07:00", "13:00", "00:00", "00:00"]])).rejects.toMatchObject({
      code: "TURNO_PAYROLL_CUTOVER_PAUSED",
    });
    expect(state.findMany).not.toHaveBeenCalled();
  });
});
