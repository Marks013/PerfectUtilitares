/** Set REAJUSTE_SALARIAL_ENABLED=true on the app to resume the preserved module. */
export function isReajusteSalarialEnabled() {
  return process.env.REAJUSTE_SALARIAL_ENABLED === "true";
}

const DISABLED = { error: "O módulo Reajuste está temporariamente desativado.", code: "REAJUSTE_DISABLED" };

/** Resposta 503 do módulo suspenso, para o proxy e para as rotas de envio que ficam fora dele. */
export function reajusteDisabledResponse() {
  return isReajusteSalarialEnabled()
    ? null
    : Response.json(DISABLED, { status: 503, headers: { "Cache-Control": "no-store" } });
}

export function isReajusteSalarialPath(pathname: string) {
  return ["/reajuste-salarial", "/api/reajuste-salarial"].some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}
