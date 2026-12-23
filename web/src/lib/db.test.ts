import { describe, expect, it, vi } from "vitest";
import { createDatabaseOptions, createId, DEFAULT_TRANSACTION_TIMEOUT_MS, databaseLog, db } from "@/lib/db";

describe("configuração do banco", () => {
  it("usa as mesmas variáveis de pool do cliente anterior e limita a transação", () => {
    const options = createDatabaseOptions({
      DATABASE_URL: "postgresql://app:segredo@db:5432/app?schema=public&sslmode=require",
      DATABASE_POOL_MAX: "7",
      DATABASE_CONNECTION_TIMEOUT_MS: "1500",
      DATABASE_IDLE_TIMEOUT_MS: "0",
    });

    expect(options.url).toBe("postgresql://app:segredo@db:5432/app?sslmode=require");
    expect(options.poolOptions).toEqual({ max: 7, connectionTimeoutMillis: 1500, idleTimeoutMillis: 0 });
    expect(options.transactionOptions).toEqual({ timeout: DEFAULT_TRANSACTION_TIMEOUT_MS });
    expect(DEFAULT_TRANSACTION_TIMEOUT_MS).toBe(5_000);
  });

  it("recusa outro schema, que seria ignorado em silêncio", () => {
    expect(() => createDatabaseOptions({ DATABASE_URL: "postgresql://a:b@db:5432/app?schema=unimed" })).toThrow("schema public");
  });

  it("silencia só o aviso de assinatura ausente e não registra parâmetros", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    databaseLog.warn({ code: "CONTRACT.SIGNATURE_MISSING", message: "x" });
    expect(warn).not.toHaveBeenCalled();
    databaseLog.warn({ code: "OUTRO", message: "aviso", params: ["segredo"] });
    expect(warn).toHaveBeenCalledWith("[db]", { code: "OUTRO", message: "aviso" });
    warn.mockRestore();
  });

  it("gera IDs cuid v1 e expõe os modelos sem conectar", () => {
    expect(createId()).toMatch(/^c[a-z0-9]{24}$/);
    expect(db.orm.public.User).toBeDefined();
  });
});
