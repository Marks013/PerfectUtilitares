import { describe, expect, it } from "vitest";
import { formatCompleteCpf } from "./tax-id";

describe("CPF completo", () => {
  it("formata somente quando há exatamente 11 dígitos", () => {
    expect(formatCompleteCpf("12345678909")).toBe("123.456.789-09");
    expect(formatCompleteCpf("123.456.789-09")).toBe("123.456.789-09");
    expect(formatCompleteCpf("1234567890")).toBeNull();
    expect(formatCompleteCpf("123456789012")).toBeNull();
    expect(formatCompleteCpf(null)).toBeNull();
  });
});
