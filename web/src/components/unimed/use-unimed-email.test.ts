import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUnimedEmail } from "./use-unimed-email";

type Request = { beneficiaryId: string; idempotencyKey: string };
type Options = { onSuccess(sent: { recipients: number; rejectedRecipients: number }): void; onError(failure: unknown): void };

const server = vi.hoisted(() => ({ outcome: "sent" as "sent" | "failed", requests: [] as Request[] }));

vi.mock("react", () => ({
  useState: <T>(initial: T) => [initial, () => undefined],
  useRef: <T>(initial: T) => ({ current: initial }),
}));
vi.mock("@tanstack/react-query", () => ({
  useMutation: (options: Options) => ({
    isPending: false,
    mutate(request: Request) {
      server.requests.push(request);
      if (server.outcome === "sent") options.onSuccess({ recipients: 1, rejectedRecipients: 0 });
      else options.onError({ feedback: { message: "Falhou." } });
    },
  }),
}));

describe("chave contra envio duplicado do e-mail da Unimed", () => {
  beforeEach(() => {
    server.requests.length = 0;
  });

  it("um novo envio depois de um sucesso leva outra chave e chega ao destinatário", () => {
    server.outcome = "sent";
    const email = useUnimedEmail();

    email.send("pessoa-1");
    email.send("pessoa-1");

    expect(server.requests[1]?.idempotencyKey).not.toBe(server.requests[0]?.idempotencyKey);
  });

  it("repetir depois de uma falha mantém a chave, para não enviar duas vezes", () => {
    server.outcome = "failed";
    const email = useUnimedEmail();

    email.send("pessoa-1");
    email.send("pessoa-1");

    expect(server.requests[1]?.idempotencyKey).toBe(server.requests[0]?.idempotencyKey);
  });
});
