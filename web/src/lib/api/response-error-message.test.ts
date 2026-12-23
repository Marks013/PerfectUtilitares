import { describe, expect, it } from "vitest";
import { readResponseErrorMessage } from "./response-error-message";

describe("mensagem de erro de uma resposta da API", () => {
  it("lê o texto, o objeto com mensagem e usa a alternativa nos demais casos", async () => {
    await expect(readResponseErrorMessage(Response.json({ error: "Texto" }), "Alternativa")).resolves.toBe("Texto");
    await expect(readResponseErrorMessage(Response.json({ error: { message: "Objeto" } }), "Alternativa")).resolves.toBe("Objeto");
    await expect(readResponseErrorMessage(Response.json({}), "Alternativa")).resolves.toBe("Alternativa");
    await expect(readResponseErrorMessage(Response.json(null), "Alternativa")).resolves.toBe("Alternativa");
    await expect(readResponseErrorMessage(new Response("fora do ar"), "Alternativa")).resolves.toBe("Alternativa");
  });
});
