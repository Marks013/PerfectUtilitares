// Substitui `@sentry/core/server` no navegador (ver `apelidos.ts`).
// O original só age no runtime edge da Vercel, então no navegador ele já não fazia nada.
export function vercelWaitUntil(_tarefa: Promise<unknown>): void {}
