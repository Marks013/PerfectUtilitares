import { describe, expect, it } from "vitest";
import { readFpre113 } from "./payroll-reference-fpre113";

describe("leitura do FPRE113", () => {
  it("lê o cabeçalho com horários combinados", () => {
    expect(readFpre113("Código;Horários\n1001;08:00 12:00 13:00 17:00\n1002;08:00 14:00")).toEqual([
      { code: "1001", markings: "08:00 12:00 13:00 17:00" },
      { code: "1002", markings: "08:00 14:00" },
    ]);
  });

  it("aponta a linha de dados com número de colunas diferente do cabeçalho", () => {
    expect(() => readFpre113("Código;Horários\n1001;08:00 12:00 13:00 17:00\n1002;08:00;14:00")).toThrow(
      expect.objectContaining({ code: "TURNO_FPRE113_FORMAT", message: expect.stringContaining("linha de dados 2") }),
    );
  });
});
