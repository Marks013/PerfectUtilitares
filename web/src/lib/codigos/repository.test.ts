import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import type { CodigoImportParseResult } from "./importer";
import { persistCodigoImport } from "./repository";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const { upsert } = dbFake.models.CodigoJornada;

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
});

function parsedRows(count: number): CodigoImportParseResult {
  return {
    totalLido: count,
    importaveis: Array.from({ length: count }, (_, index) => ({
      codigo: `COD-${index}`,
      horariosOriginal: "08:00 12:00 13:00 17:00",
      horariosNormalizado: `08:00 12:00 13:00 17:${String(index).padStart(2, "0")}`,
      origem: "CSV",
      linha: index + 1,
    })),
    ignorados: 0,
    erros: [],
  };
}

describe("persistCodigoImport", () => {
  it("persists all rows and the audit entry in one transaction, one write at a time", async () => {
    let running = 0;
    let overlap = 0;
    upsert.mockImplementation(async () => {
      running += 1;
      overlap = Math.max(overlap, running);
      await Promise.resolve();
      running -= 1;
      return {};
    });
    const parsed = parsedRows(51);
    parsed.importaveis.reverse();

    const result = await persistCodigoImport(db, parsed, "admin-1");

    expect(dbFake.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { timeout: 120_000 });
    expect(upsert).toHaveBeenCalledTimes(51);
    expect(overlap).toBe(1);
    expect(upsert.mock.calls.map(([args]) => args.create.horariosNormalizado)).toEqual(result.importaveis.map(row => row.horariosNormalizado).sort());
    expect(dbFake.calls.every(call => call.inTransaction)).toBe(true);
    expect(dbFake.calls.at(-1)).toMatchObject({ model: "AuditLog", terminal: "create" });
    expect(result.importados).toBe(51);
    expect(result.totalLido).toBe(51);
  });

  it("does not report a partial import when the transaction fails", async () => {
    dbFake.transaction.mockRejectedValueOnce(new Error("rollback"));

    await expect(persistCodigoImport(db, parsedRows(2), "admin-1")).rejects.toThrow("rollback");
  });

  it("returns zero without issuing writes for an empty import", async () => {
    const result = await persistCodigoImport(db, parsedRows(0), "admin-1");

    expect(dbFake.transaction).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(result.importados).toBe(0);
  });

  it("counts exact duplicates and rejects all lines with a conflicting clock", async () => {
    const parsed = parsedRows(2);
    const [first, other] = parsed.importaveis;
    parsed.importaveis = [first, other, { ...first, codigo: "0073", linha: 3 }, { ...other, linha: 4 }];
    parsed.totalLido = parsed.importaveis.length;

    const result = await persistCodigoImport(db, parsed, "admin-1");

    expect(result).toMatchObject({ importados: 1, repetidos: 1, conflitantes: 2 });
    expect(result.erros.map(({ linha, mensagem }) => [linha, mensagem])).toEqual([
      [1, expect.stringContaining("linha 3")],
      [3, expect.stringContaining("linha 1")],
    ]);
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      create: expect.objectContaining({ horariosNormalizado: other.horariosNormalizado }),
      update: { codigo: other.codigo, horariosOriginal: other.horariosOriginal, origem: other.origem, linha: other.linha },
      conflictOn: ["horariosNormalizado"],
    });
  });
});
