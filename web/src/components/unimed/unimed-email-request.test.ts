import { afterEach, describe, expect, it, vi } from "vitest";
import { postUnimedEmail, type PendingEmailRequest } from "./unimed-email-request";

function stubServer(status: number) {
  const fetch = vi.fn(async () => Response.json({ sent: { recipients: 1, rejectedRecipients: 0 } }, { status }));
  vi.stubGlobal("fetch", fetch);
  return () => fetch.mock.calls.map(call => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)).idempotencyKey);
}

describe("chave contra envio duplicado do e-mail da Unimed", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("um novo envio depois de um sucesso leva outra chave e chega ao destinatário", async () => {
    const keys = stubServer(200);
    const pending: PendingEmailRequest = { current: null };

    await postUnimedEmail(pending, "pessoa-1");
    await postUnimedEmail(pending, "pessoa-1");

    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it("repetir depois de uma falha mantém a chave, para não enviar duas vezes", async () => {
    const keys = stubServer(500);
    const pending: PendingEmailRequest = { current: null };

    await postUnimedEmail(pending, "pessoa-1");
    await postUnimedEmail(pending, "pessoa-1");

    expect(keys()[1]).toBe(keys()[0]);
  });
});
