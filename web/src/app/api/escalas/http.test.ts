import { describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import { escalaFailure } from "./http";
import { EscalaError } from "@/lib/escalas/errors";
describe("private scheduling error boundary", () => {
  it("preserves a structured domain denial", async () => {
    const response = escalaFailure(new EscalaError(403, "ESCALA_PROTECTED_INPUT", "Campos protegidos."));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_PROTECTED_INPUT" } });
  });
  it("acrescenta onde corrigir à mensagem do domínio sem mudar o código nem o status", async () => {
    const response = escalaFailure(new EscalaError(409, "ESCALA_WORKBOOK_STALE", "A planilha mudou."));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toEqual({
      code: "ESCALA_WORKBOOK_STALE",
      message:
        "A planilha mudou. Onde corrigir: Importar planilha (XLSX), dentro do rascunho. Recarregue o rascunho e confira os dados atuais antes de repetir; nada foi perdido.",
    });
  });
  it("explica o tempo esgotado da transação como gravação em andamento e pede nova tentativa", async () => {
    const failures = [
      { code: "P2028" },
      { code: "P2034" },
      { code: "RUNTIME.TRANSACTION_TIMEOUT" },
      { kind: "sql_query", sqlState: "40001" },
      { kind: "sql_connection", message: "timeout exceeded when trying to connect" },
    ];
    for (const failure of failures) {
      const response = escalaFailure(Object.assign(new Error("PRIVATE_PAYLOAD_MUST_NOT_ESCAPE"), failure));
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      const text = await response.text();
      expect(text).not.toContain("PRIVATE_PAYLOAD_MUST_NOT_ESCAPE");
      expect(JSON.parse(text).error).toMatchObject({ code: "ESCALA_BUSY", message: expect.stringContaining("Nada foi salvo") });
    }
  });
  it("responde escala existente à violação de unicidade, com o erro do Prisma 8", async () => {
    const response = escalaFailure(Object.assign(new Error("duplicate key"), { kind: "sql_query", sqlState: "23505" }));
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("ESCALA_ALREADY_EXISTS");
  });
  it("does not expose unexpected persistence errors or their private payload", async () => {
    const response = escalaFailure(new Error("PRIVATE_PAYLOAD_MUST_NOT_ESCAPE"));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("PRIVATE_PAYLOAD_MUST_NOT_ESCAPE");
  });
});
