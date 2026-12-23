import { EscalaError } from "../errors";

export const companyRequired = () =>
  new EscalaError(
    409,
    "ESCALA_WORKFORCE_SOURCE_COMPANY_REQUIRED",
    "Informe o código oficial da empresa ao conferir o FPRE136 para vincular a origem da base global.",
  );
export const companyMismatch = () =>
  new EscalaError(
    422,
    "ESCALA_WORKFORCE_SOURCE_COMPANY_MISMATCH",
    "A empresa do arquivo não corresponde ao código oficial informado ou já vinculado à base global.",
  );

export function impactCounter() {
  const branches = new Map<
    string,
    { branchCode: string; added: number; removed: number; transferredIn: number; transferredOut: number; replacedAbsences: number }
  >();
  return {
    branch(branchCode: string) {
      const row = branches.get(branchCode) ?? { branchCode, added: 0, removed: 0, transferredIn: 0, transferredOut: 0, replacedAbsences: 0 };
      branches.set(branchCode, row);
      return row;
    },
    result: () => [...branches.values()].sort((first, second) => first.branchCode.localeCompare(second.branchCode)),
  };
}
