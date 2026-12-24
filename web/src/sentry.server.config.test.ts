import { createServer } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { afterAll, describe, expect, it, vi } from "vitest";
import { SENTRY_TUNNEL_PATH } from "./sentry.shared";

vi.stubEnv("SENTRY_TRACES_SAMPLE_RATE", "0");
vi.stubEnv("SENTRY_PROFILES_SAMPLE_RATE", "0");

describe("túnel do Sentry no servidor", () => {
  const app = vi.fn();
  const server = createServer((_request, response) => {
    app();
    response.end("aplicação");
  });

  // Faz o papel do ingest: só conta a conexão que o túnel abre; nada deste teste sai para a rede.
  const forwarded = vi.fn();
  const ingest = createTcpServer(socket => {
    forwarded();
    socket.destroy();
  });

  afterAll(async () => {
    server.close();
    ingest.close();
    const Sentry = await import("@sentry/nextjs");
    await Sentry.close(0);
    vi.unstubAllEnvs();
  });

  it("responde ao caminho /monitoring antes da aplicação e só repassa o próprio DSN", async () => {
    expect(SENTRY_TUNNEL_PATH).toBe("/monitoring");
    await new Promise<void>(resolve => ingest.listen(0, "127.0.0.1", resolve));
    const dsn = `https://chavepublica@127.0.0.1:${(ingest.address() as AddressInfo).port}/1`;
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", dsn);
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
    expect(forwarded).not.toHaveBeenCalled();

    await fetch(`http://127.0.0.1:${port}${SENTRY_TUNNEL_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope" },
      body: `${JSON.stringify({ dsn })}\n${JSON.stringify({ type: "event" })}\n{}`,
    });

    expect(forwarded).toHaveBeenCalled();
    expect(app).not.toHaveBeenCalled();
  }, 30_000);
});
