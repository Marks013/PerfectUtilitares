import { describe, expect, it } from "vitest";
import { cuidV1 } from "./cuid-v1";

describe("identificadores CUID v1", () => {
  it.each(["clabc123def456ghi789jklmn", "Cabcdef", "c123456"])("aceita %s", value => {
    expect(cuidV1().safeParse(value)).toEqual({ success: true, data: value });
  });

  // Formas de CUID2 e de UUID continuam recusadas, com a mesma mensagem de antes.
  it.each(["", "c12345", "abcdefgh", "tz4a98xxat96iws9zmbrgj3a", "cABCDEF1", "c-123456", "0b54c6a5-2f5e-4b5c-9a3d-1f2e3d4c5b6a"])("recusa %j", value => {
    const result = cuidV1().safeParse(value);
    expect(result.error?.issues.map(({ code, message }) => ({ code, message }))).toEqual([{ code: "invalid_format", message: "Invalid cuid" }]);
  });

  it("mantém os limites encadeados", () => {
    expect(cuidV1().max(8).safeParse("c123456789").success).toBe(false);
    expect(cuidV1().max(40).safeParse("c123456789").success).toBe(true);
  });
});
