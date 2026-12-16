import { describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import { escalaFailure } from "./http";
import { EscalaError } from "@/lib/escalas/errors";
describe("private scheduling error boundary", () => {
  it("preserves a structured domain denial", async () => {
    const response = escalaFailure(new EscalaError(403, "ESCALA_PROTECTED_INPUT", "Campos protegidos."));
    expect(response.status).toBe(403); expect(await response.json()).toMatchObject({ error: { code: "ESCALA_PROTECTED_INPUT" } });
  });
  it("acrescenta onde corrigir à mensagem do domínio sem mudar o código nem o status", async () => {
    const response = escalaFailure(new EscalaError(409, "ESCALA_WORKBOOK_STALE", "A planilha mudou."));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toEqual({ code: "ESCALA_WORKBOOK_STALE",
      message: "A planilha mudou. Onde corrigir: Importar planilha (XLSX), dentro do rascunho. Recarregue o rascunho e confira os dados atuais antes de repetir; nada foi perdido." });
  });
  it("does not expose unexpected persistence errors or their private payload", async () => {
    const response = escalaFailure(new Error("PRIVATE_PAYLOAD_MUST_NOT_ESCAPE"));
    expect(response.status).toBe(503); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("PRIVATE_PAYLOAD_MUST_NOT_ESCAPE");
  });
});
