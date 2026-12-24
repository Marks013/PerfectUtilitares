import { validatedSentryDsn } from "../../sentry.shared";

type Apelidos = Record<string, { browser: string }>;

const trocar = (arquivo: string) => ({ browser: `./src/observability/navegador/${arquivo}` });

/**
 * Trocas de módulo que o Turbopack aplica só no pacote do navegador; servidor, edge e workers
 * continuam com os módulos originais.
 *
 * O `@sentry/nextjs` 11.29 importa `@sentry/core/server` (e `next/constants.js`) no código do cliente.
 * Isso levava para todas as telas código de servidor e o polyfill de `Buffer` (cerca de 34 KB).
 *
 * Sem DSN válido o Sentry do navegador fica desligado, então o SDK nem entra no pacote. O DSN é
 * fixado na compilação (`NEXT_PUBLIC_`), por isso a decisão pode ser tomada aqui.
 */
export function apelidosDoNavegador(dsn: string | undefined): Apelidos {
  return {
    "@sentry/core/server": trocar("sentry-core-server.ts"),
    "next/constants.js": trocar("next-constants.ts"),
    ...(validatedSentryDsn(dsn) ? {} : { "@sentry/nextjs": trocar("sentry-desligado.ts") }),
  };
}
