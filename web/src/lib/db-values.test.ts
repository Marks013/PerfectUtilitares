import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { chunk, fromDateOnly, fromDbDecimal, fromDbList, fromNullableDateOnly, toDateOnly, toDbDecimal, toNullableDateOnly } from "@/lib/db-values";

describe("conversões de valores do banco", () => {
  it("usa o dia UTC nas colunas de data", () => {
    expect(toDateOnly(new Date("2026-03-15T23:30:00-03:00"))).toBe("2026-03-16");
    expect(fromDateOnly("2026-03-16")).toEqual(new Date("2026-03-16T00:00:00.000Z"));
    expect([toNullableDateOnly(null), fromNullableDateOnly(null)]).toEqual([null, null]);
    expect(() => fromDateOnly("16/03/2026")).toThrow(RangeError);
    expect(() => toDateOnly(new Date("+010000-01-01T00:00:00Z"))).toThrow(RangeError);
  });

  it("converte dinheiro sem passar por ponto flutuante", () => {
    expect(String(toDbDecimal(new Decimal("0.1").plus("0.2")))).toBe("0.3");
    expect(fromDbDecimal(toDbDecimal("123456789012.34")).toFixed(2)).toBe("123456789012.34");
    expect(() => toDbDecimal("abc")).toThrow(RangeError);
  });

  it("lê listas nulas como vazias e divide em lotes", () => {
    expect([fromDbList(null), fromDbList(["a", null, "b"])]).toEqual([[], ["a", "b"]]);
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([])).toEqual([]);
    expect(() => chunk([1], 0)).toThrow(RangeError);
  });
});
