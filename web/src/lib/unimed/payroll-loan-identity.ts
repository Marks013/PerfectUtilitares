type Holder = {
  id: string;
  cpf: string | null;
  registration: string | null;
  fullName: string;
  companyCnpj: string | null;
};

type LoanIdentity = {
  cpfNormalized: string | null;
  registration: string | null;
  employeeName: string;
  companyCnpj: string | null;
};

export function normalizedPayrollName(value: string) {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleUpperCase("pt-BR");
}

function cnpjDigits(value: string | null) {
  const digits = value?.replace(/\D/g, "");
  return digits?.length === 14 ? digits : null;
}

function registrationKey(value: string | null) {
  const registration = value?.trim();
  if (!registration) return null;
  return /^\d+$/.test(registration) ? registration.replace(/^0+(?=\d)/, "") : registration;
}

function companyRegistrationKey(registration: string | null, cnpj: string | null) {
  const key = registrationKey(registration);
  const company = cnpjDigits(cnpj);
  return key && company ? `${company}:${key}` : null;
}

function uniqueBy<T>(rows: T[], key: (row: T) => string | null) {
  const unique = new Map<string, T | null>();
  for (const row of rows) {
    const value = key(row);
    if (value) unique.set(value, unique.has(value) ? null : row);
  }
  return unique;
}

export function createPayrollLoanMatcher(holders: Holder[]) {
  const byCpf = uniqueBy(holders, row => row.cpf);
  const byRegistration = uniqueBy(holders, row => companyRegistrationKey(row.registration, row.companyCnpj));
  return (loan: LoanIdentity) => {
    const name = normalizedPayrollName(loan.employeeName);
    const registration = companyRegistrationKey(loan.registration, loan.companyCnpj);
    const registrationHolder = registration ? byRegistration.get(registration) : undefined;
    const beneficiary = loan.cpfNormalized
      ? (byCpf.get(loan.cpfNormalized) ?? undefined)
      : name && registrationHolder?.cpf && name === normalizedPayrollName(registrationHolder.fullName)
        ? registrationHolder
        : undefined;
    const matchMethod = beneficiary ? (loan.cpfNormalized ? "CPF" : "REGISTRATION") : null;
    return { beneficiary, matchMethod, cpfNormalized: loan.cpfNormalized ?? beneficiary?.cpf ?? null };
  };
}
