export const numericCodigoJornada = /^\d{1,4}$/;
export const invalidCodigoJornada = "Informe um código numérico de até quatro dígitos, como 0993.";

/** The payroll display uses four digits without renumbering registered codes. */
export function formatCodigoJornada(value: string): string {
  return numericCodigoJornada.test(value) ? value.padStart(4, "0") : value;
}

export function codigoJornadaAliases(value: string): string[] {
  if (!numericCodigoJornada.test(value)) return [];
  const base = String(Number(value));
  return Array.from({ length: 5 - base.length }, (_, padding) => base.padStart(base.length + padding, "0"));
}
