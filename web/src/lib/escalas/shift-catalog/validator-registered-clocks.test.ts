import { beforeEach, describe, expect, it, vi } from "vitest";
import { markingKey } from "./domain";
import { getValidatorTurnoClock, listValidatorTurnoClocks, registeredValidatorClocks } from "./validator-registered-clocks";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({ prisma: { codigoJornada: { findMany } } }));

const short = { codigo: "1198", horariosNormalizado: "08:00 11:00 11:15 14:15" };
const later = { codigo: "1199", horariosNormalizado: "09:00 12:00 12:15 15:15" };
const saturday = { codigo: "1197", horariosNormalizado: "07:00 11:00" };
beforeEach(() => findMany.mockReset());

describe("reuse of the Validator registry", () => {
  it("lists only same-duration codes, descending, ignoring ambiguous or noncanonical entries", async () => {
    findMany.mockResolvedValue([short, later, saturday,
      { codigo: "1200", horariosNormalizado: "10:00 13:00 13:15 16:15" },
      { codigo: "1200", horariosNormalizado: "11:00 15:00" },
      { codigo: "01201", horariosNormalizado: "12:00 15:00 15:15 18:15" }]);
    expect(await listValidatorTurnoClocks(360)).toMatchObject([{ code: 1199, fromValidator: true }, { code: 1198, fromValidator: true }]);
  });

  it("admits one exact existing code and refuses if another code has its two-mark alias", async () => {
    findMany.mockResolvedValueOnce([saturday]).mockResolvedValueOnce([saturday]);
    expect(await getValidatorTurnoClock(1197)).toEqual({
      code: 1197, fromValidator: true, name: "07:00 11:00 00:00 00:00", markings: ["07:00", "11:00", "00:00", "00:00"],
    });
    findMany.mockResolvedValueOnce([saturday]).mockResolvedValueOnce([saturday, { codigo: "1196", horariosNormalizado: "07:00 11:00 00:00 00:00" }]);
    expect(await getValidatorTurnoClock(1197)).toBeNull();
  });

  it("preserva 0993 e 0003 e recusa outra grafia do mesmo código se houver ambiguidade", async () => {
    const morning = { codigo: "0993", horariosNormalizado: "07:00 13:00" };
    const afternoon = { codigo: "0003", horariosNormalizado: "13:00 19:00 00:00 00:00" };
    findMany.mockResolvedValueOnce([morning, afternoon]);
    expect(await listValidatorTurnoClocks(360)).toMatchObject([
      { code: 993, validatorCodeText: "0993", markings: ["07:00", "13:00", "00:00", "00:00"] },
      { code: 3, validatorCodeText: "0003", markings: ["13:00", "19:00", "00:00", "00:00"] },
    ]);
    findMany.mockResolvedValueOnce([afternoon]).mockResolvedValueOnce([afternoon]);
    expect(await getValidatorTurnoClock(3)).toMatchObject({ code: 3, validatorCodeText: "0003" });
    expect(findMany.mock.calls[1][0].where.codigo.in).toEqual(["3", "03", "003", "0003"]);
    const duplicate = { codigo: "3", horariosNormalizado: "12:00 18:00" };
    findMany.mockResolvedValueOnce([afternoon, duplicate]);
    expect(await getValidatorTurnoClock(3)).toBeNull();
    const marks = ["13:00", "19:00", "00:00", "00:00"] as const;
    findMany.mockResolvedValueOnce([afternoon]).mockResolvedValueOnce([afternoon, duplicate]);
    expect((await registeredValidatorClocks([marks])).get(markingKey(marks))).toEqual({ conflict: true });
  });
});
