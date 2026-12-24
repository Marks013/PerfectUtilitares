import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PHASE_PRODUCTION_BUILD as faseOriginal } from "next/constants";
import { describe, expect, it } from "vitest";

import nextConfig from "../../../next.config";
import { apelidosDoNavegador } from "./apelidos";
import * as constantes from "./next-constants";
import * as coreServer from "./sentry-core-server";
import * as desligado from "./sentry-desligado";

const DSN = "https://chave@o0.ingest.example.com/1";
const raiz = resolve(__dirname, "../../..");

/** Nomes que `codigo` importa de `modulo`, tanto por `import { a }` quanto por `Sentry.a`. */
function nomesUsados(codigo: string, modulo: string) {
  const nomes: string[] = [];
  const escapado = modulo.replace(/[./]/g, "\\$&");
  for (const [, lista] of codigo.matchAll(new RegExp(`(?:import|export)\\s*\\{([^}]*)\\}\\s*from\\s*["']${escapado}["']`, "g"))) {
    nomes.push(...lista.split(",").map(nome => nome.trim().split(/\s+as\s+/)[0]));
  }
  for (const [, apelido] of codigo.matchAll(new RegExp(`import\\s*\\*\\s*as\\s+(\\w+)\\s+from\\s*["']${escapado}["']`, "g"))) {
    nomes.push(...[...codigo.matchAll(new RegExp(`\\b${apelido}\\.(\\w+)`, "g"))].map(achado => achado[1]));
  }
  return nomes.filter(Boolean);
}

function arquivosDoCliente() {
  const todos = readdirSync(join(raiz, "src"), { recursive: true, encoding: "utf8" }).filter(
    arquivo => /\.tsx?$/.test(arquivo) && !/\.test\.tsx?$/.test(arquivo) && !arquivo.startsWith("observability/navegador"),
  );
  return todos.filter(arquivo => {
    if (arquivo === "instrumentation-client.ts" || arquivo === "sentry.client-integrations.ts") return true;
    return /^\s*["']use client["']/.test(readFileSync(join(raiz, "src", arquivo), "utf8"));
  });
}

/** Percorre o que a entrada de navegador do SDK alcança por caminhos relativos. */
function modulosDoSdkNoNavegador() {
  const fila = [join(raiz, "node_modules/@sentry/nextjs/build/esm/client/index.js")];
  const vistos = new Set<string>();
  for (const arquivo of fila) {
    if (vistos.has(arquivo) || !existsSync(arquivo)) continue;
    vistos.add(arquivo);
    for (const [, alvo] of readFileSync(arquivo, "utf8").matchAll(/(?:from\s*|import\s*)["'](\.[^"']+)["']/g)) {
      fila.push(resolve(dirname(arquivo), alvo));
    }
  }
  return [...vistos].map(arquivo => readFileSync(arquivo, "utf8"));
}

describe("apelidosDoNavegador", () => {
  it("mantém o SDK do Sentry quando há DSN", () => {
    expect(apelidosDoNavegador(DSN)).not.toHaveProperty(["@sentry/nextjs"]);
  });

  it.each([undefined, "", "   ", "http://sem-tls.example.com/1", "isto não é URL"])("desliga o SDK sem DSN válido (%j)", dsn => {
    expect(apelidosDoNavegador(dsn)).toHaveProperty(["@sentry/nextjs"]);
  });

  it("troca só no navegador e aponta para arquivos que existem", () => {
    for (const troca of Object.values(apelidosDoNavegador(undefined))) {
      expect(Object.keys(troca)).toEqual(["browser"]);
      expect(existsSync(join(raiz, troca.browser))).toBe(true);
    }
  });

  it("está ligado na configuração do Next", () => {
    expect(nextConfig.turbopack?.resolveAlias).toMatchObject(apelidosDoNavegador(process.env.NEXT_PUBLIC_SENTRY_DSN));
  });
});

describe("substitutos do navegador", () => {
  it("o substituto sem DSN cobre tudo o que o código do cliente usa do Sentry", () => {
    const usados = arquivosDoCliente().flatMap(arquivo => nomesUsados(readFileSync(join(raiz, "src", arquivo), "utf8"), "@sentry/nextjs"));

    expect(usados).toEqual(expect.arrayContaining(["init", "captureException", "captureRouterTransitionStart"]));
    expect(Object.keys(desligado)).toEqual(expect.arrayContaining(usados));
  });

  it("o substituto sem DSN não faz nada", () => {
    expect(() => desligado.captureException(new Error("falha"))).not.toThrow();
    expect(desligado.getClient()).toBeUndefined();
  });

  it.each([
    ["@sentry/core/server", coreServer],
    ["next/constants.js", constantes],
  ])("cobre o que o SDK importa de %s no navegador", (modulo, substituto) => {
    const usados = modulosDoSdkNoNavegador().flatMap(codigo => nomesUsados(codigo, modulo));

    expect(usados.length).toBeGreaterThan(0);
    expect(Object.keys(substituto)).toEqual(expect.arrayContaining(usados));
  });

  it("repete o valor original da constante", () => {
    expect(constantes.PHASE_PRODUCTION_BUILD).toBe(faseOriginal);
  });
});
