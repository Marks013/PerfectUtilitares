import { describe, expect, it } from "vitest";
import { CONNECTION_FAILED_MESSAGE, TIMEOUT_MESSAGE, clientErrorMessage } from "./client-error-message";

describe("clientErrorMessage", () => {
  it("keeps the message the server sent", () => {
    expect(clientErrorMessage(new Error("A revisão mudou. Atualize a tela."), "padrão")).toBe("A revisão mudou. Atualize a tela.");
  });

  it.each(["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource.", "Network request failed"])(
    "turns the browser network failure %s into Portuguese",
    message => {
      expect(clientErrorMessage(new TypeError(message), "padrão")).toBe(CONNECTION_FAILED_MESSAGE);
    },
  );

  it("turns timeouts and aborted requests into a clear wait message", () => {
    expect(clientErrorMessage(new DOMException("The operation timed out.", "TimeoutError"), "padrão")).toBe(TIMEOUT_MESSAGE);
    expect(clientErrorMessage(new DOMException("signal is aborted without reason", "AbortError"), "padrão")).toBe(TIMEOUT_MESSAGE);
  });

  it("hides programming errors behind the fallback", () => {
    expect(clientErrorMessage(new TypeError("Cannot read properties of undefined (reading 'id')"), "Não foi possível salvar.")).toBe(
      "Não foi possível salvar.",
    );
  });

  it("uses the fallback for empty messages and non-errors", () => {
    expect(clientErrorMessage(new Error("  "), "padrão")).toBe("padrão");
    expect(clientErrorMessage("texto solto", "padrão")).toBe("padrão");
    expect(clientErrorMessage(undefined)).toBe("Não foi possível concluir. Tente novamente.");
  });
});
