import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { proxy } from "./proxy";

const respond = (path: string) => proxy(new NextRequest(`https://example.test${path}`));

describe("compressão das respostas do Escalas", () => {
  it("define o tipo como texto nas rotas que só respondem JSON", () => {
    for (const path of ["/api/escalas", "/api/escalas?id=abc", "/api/escalas/workforce?branchCode=01", "/api/escalas/turnos"]) {
      expect(respond(path).headers.get("content-type")).toBe("application/json");
    }
  });

  it("não troca o tipo de arquivos nem de outras telas", () => {
    for (const path of ["/api/escalas/export?format=PDF", "/api/escalas/turnos/export", "/api/escalas/import", "/escala"]) {
      expect(respond(path).headers.get("content-type")).toBeNull();
    }
  });
});
