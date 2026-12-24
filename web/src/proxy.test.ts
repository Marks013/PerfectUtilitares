import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { proxy } from "./proxy";

const respond = (path: string) => proxy(new NextRequest(`https://example.test${path}`));

describe("compressão das respostas do Escalas e da Unimed", () => {
  it("define o tipo como texto nas rotas que só respondem JSON", () => {
    for (const path of [
      "/api/escalas",
      "/api/escalas?id=abc",
      "/api/escalas/criacao",
      "/api/escalas/equipe",
      "/api/escalas/folgas-feriado",
      "/api/escalas/geracao",
      "/api/escalas/publicacao",
      "/api/escalas/rascunho",
      "/api/escalas/sincronizacao",
      "/api/escalas/workforce?branchCode=01",
      "/api/escalas/turnos",
      "/api/unimed/beneficiaries?q=ana",
      "/api/unimed/configuration",
    ]) {
      expect(respond(path).headers.get("content-type")).toBe("application/json");
    }
  });

  it("não troca o tipo de arquivos nem de outras telas", () => {
    for (const path of [
      "/api/escalas/export?format=PDF",
      "/api/escalas/turnos/report",
      "/api/escalas/import",
      "/api/unimed/documents/job12345678",
      "/escala",
    ]) {
      expect(respond(path).headers.get("content-type")).toBeNull();
    }
  });
});

describe("tipo do pedido com corpo", () => {
  // O Next copia os cabeçalhos definidos no proxy para o pedido que a rota recebe.
  const send = (path: string, contentType?: string) =>
    proxy(
      new NextRequest(`https://example.test${path}`, {
        method: "POST",
        body: "x",
        headers: contentType ? { "content-type": contentType } : {},
      }),
    );

  it("não troca o tipo de um envio de arquivo ou de um pedido sem tipo JSON", () => {
    expect(send("/api/escalas/workforce", "multipart/form-data; boundary=x").headers.get("content-type")).toBeNull();
    expect(send("/api/escalas", "text/plain").headers.get("content-type")).toBeNull();
    expect(send("/api/unimed/configuration").headers.get("content-type")).toBeNull();
  });

  it("mantém a compressão quando o pedido já é JSON", () => {
    expect(send("/api/escalas", "application/json; charset=utf-8").headers.get("content-type")).toBe("application/json");
  });
});
