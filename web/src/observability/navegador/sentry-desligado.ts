// Substitui `@sentry/nextjs` no navegador quando não há DSN (ver `apelidos.ts`).
// Só precisa ter o que o código do cliente usa; `apelidos.test.ts` confere a lista.
export function init(_opcoes: unknown): void {}
export function captureException(_erro: unknown): void {}
export function captureRouterTransitionStart(_destino: string, _tipo: string): void {}
export function getClient(): undefined {
  return undefined;
}
export function replayIntegration(_opcoes: unknown): undefined {
  return undefined;
}
export function feedbackIntegration(_opcoes: unknown): undefined {
  return undefined;
}
