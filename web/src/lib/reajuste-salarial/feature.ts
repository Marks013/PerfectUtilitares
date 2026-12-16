/** Set REAJUSTE_SALARIAL_ENABLED=true on the app to resume the preserved module. */
export function isReajusteSalarialEnabled() {
  return process.env.REAJUSTE_SALARIAL_ENABLED === "true";
}

export function isReajusteSalarialPath(pathname: string) {
  return ["/reajuste-salarial", "/api/reajuste-salarial"].some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}
