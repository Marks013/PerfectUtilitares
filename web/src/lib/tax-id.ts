/** Dígitos e verificação de CPF/CNPJ, usados por Unimed e Férias. */
export function digits(value: unknown) {
  return String(value ?? "").replace(/\D/g, "");
}

/** "000.000.000-00" quando há exatamente 11 dígitos; nulo nos demais casos, que cada tela trata a seu modo. */
export function formatCompleteCpf(value: string | null) {
  const cpf = digits(value);
  return cpf.length === 11 ? cpf.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4") : null;
}

function hasOnlyRepeatedDigits(value: string) {
  return /^(\d)\1+$/.test(value);
}

function checkDigit(base: string, weights: number[]) {
  const sum = base.split("").reduce((total, digit, index) => total + Number(digit) * weights[index], 0);
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

export function isValidCpf(value: string) {
  const cpf = digits(value);
  if (cpf.length !== 11 || hasOnlyRepeatedDigits(cpf)) return false;
  const first = checkDigit(cpf.slice(0, 9), [10, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigit(cpf.slice(0, 9) + first, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  return cpf.endsWith(`${first}${second}`);
}

export function isValidCnpj(value: string) {
  const cnpj = digits(value);
  if (cnpj.length !== 14 || hasOnlyRepeatedDigits(cnpj)) return false;
  const first = checkDigit(cnpj.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigit(cnpj.slice(0, 12) + first, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return cnpj.endsWith(`${first}${second}`);
}
