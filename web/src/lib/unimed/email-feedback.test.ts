import { describe, expect, it } from "vitest";
import { readUnimedEmailFailure } from "./email-feedback";

const fallbackMessage = "Não conseguimos confirmar o envio. Consulte o administrador antes de iniciar outro envio.";
const uncertainMessage = "Não conseguimos confirmar a entrega. Peça ao administrador para verificar o envio antes de tentar novamente.";

function errorResponse(status: number, code: string, eventId?: string) {
  return Response.json(
    {
      error: { code, message: "Detalhe interno que não deve ser exibido.", details: { eventId } },
    },
    { status },
  );
}

describe("readUnimedEmailFailure", () => {
  it.each([
    [400, "INVALID_JSON", "Os dados da solicitação não puderam ser lidos. Confira os dados antes de confirmar novamente."],
    [400, "INVALID_CONTENT_LENGTH", "O tamanho informado para os dados é inválido. Atualize a página antes de tentar novamente."],
    [408, "REQUEST_TIMEOUT", "A solicitação demorou demais. Confira sua conexão antes de tentar novamente."],
    [413, "PAYLOAD_TOO_LARGE", "Os dados da solicitação ultrapassam o tamanho permitido."],
    [415, "UNSUPPORTED_MEDIA_TYPE", "O formato dos dados da solicitação não é aceito. Atualize a página antes de tentar novamente."],
  ])("explains the refusal before delivery starts for %i %s", async (status, code, reason) => {
    await expect(readUnimedEmailFailure(errorResponse(status, code))).resolves.toEqual({
      message: `O envio não foi iniciado. ${reason}`,
    });
    await expect(readUnimedEmailFailure(errorResponse(503, code))).resolves.toEqual({
      message: fallbackMessage,
    });
  });

  it("shows a valid event reference for the delivery conflict", async () => {
    const eventId = "clrmcqud00000kz087f1wd7ri";
    const response = errorResponse(409, "UNIMED_EMAIL_DELIVERY_UNCERTAIN", eventId);

    await expect(readUnimedEmailFailure(response)).resolves.toEqual({
      message: `${uncertainMessage} Informe a referência ${eventId}.`,
    });
  });

  it("uses cautious feedback without a reference when the status does not match", async () => {
    const response = errorResponse(503, "UNIMED_EMAIL_DELIVERY_UNCERTAIN", "clrmcqud00000kz087f1wd7ri");

    await expect(readUnimedEmailFailure(response)).resolves.toEqual({ message: fallbackMessage });
  });

  it("omits an unsafe reference even when the status matches", async () => {
    const response = errorResponse(409, "UNIMED_EMAIL_DELIVERY_UNCERTAIN", "private@example.com");

    await expect(readUnimedEmailFailure(response)).resolves.toEqual({ message: uncertainMessage });
  });

  it.each([408, 409])("uses cautious feedback for an unexpected code at status %i", async status => {
    const response = errorResponse(status, "UNEXPECTED", "clrmcqud00000kz087f1wd7ri");

    await expect(readUnimedEmailFailure(response)).resolves.toEqual({ message: fallbackMessage });
  });
});
