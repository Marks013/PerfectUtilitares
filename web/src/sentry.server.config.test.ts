import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it, vi } from "vitest";
import { SENTRY_TUNNEL_PATH } from "./sentry.shared";

// DSN local e inalcançável: nada deste teste sai para a rede.
vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://chavepublica@127.0.0.1:9/1");
vi.stubEnv("SENTRY_TRACES_SAMPLE_RATE", "0");
vi.stubEnv("SENTRY_PROFILES_SAMPLE_RATE", "0");

describe("túnel do Sentry no servidor", () => {
  const app = vi.fn();
  const server = createServer((_request, response) => {
    app();
    response.end("aplicação");
  });

  afterAll(async () => {
    server.close();
    const Sentry = await import("@sentry/nextjs");
    await Sentry.close(0);
    vi.unstubAllEnvs();
  });

  it("responde ao caminho /monitoring antes da aplicação e só repassa o próprio DSN", async () => {
    expect(SENTRY_TUNNEL_PATH).toBe("/monitoring");
    await import("./sentry.server.config");
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    // Envelope de outro projeto: o túnel recusa sem sair para a rede e sem chamar a aplicação.
    const response = await fetch(`http://127.0.0.1:${port}${SENTRY_TUNNEL_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope" },
      body: `${JSON.stringify({ dsn: "https://outra@o9.ingest.sentry.io/9" })}\n${JSON.stringify({ type: "event" })}\n{}`,
    });

    expect(response.status).toBe(403);
    expect(app).not.toHaveBeenCalled();
  }, 30_000);
});
