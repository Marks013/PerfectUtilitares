import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import { detachPayrollLoans, relinkPayrollLoans } from "./publisher-maintenance";

const holder = {
  id: "new-holder",
  sourceKey: "same-source",
  registration: "42",
  cpf: "52998224725",
  companyCnpj: "76361807000111",
  fullName: "João de Souza",
};

const imported = {
  id: "new-loan",
  sourceIdentityRecorded: true,
  sourceCpfNormalized: null,
  employeeName: "JOAO DE SOUZA",
  companyCnpj: holder.companyCnpj,
  registration: holder.registration,
  beneficiary: holder,
};

function transaction(holders = [holder]) {
  const mocks = {
    unimedPayrollLoan: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
    },
    unimedBeneficiary: { findMany: vi.fn().mockResolvedValue(holders) },
  };
  return { mocks, tx: mocks as unknown as Prisma.TransactionClient };
}

describe("payroll loan republication", () => {
  it("rechecks the source and preserves a previously inferred CPF as registration evidence", async () => {
    const { tx, mocks } = transaction();
    mocks.unimedPayrollLoan.findMany.mockResolvedValue([imported]);
    const loans = await detachPayrollLoans(tx, "period");
    expect(mocks.unimedPayrollLoan.updateMany).toHaveBeenCalledWith({
      where: { competencyId: "period", beneficiaryId: { not: null } },
      data: { beneficiaryId: null },
    });
    await relinkPayrollLoans(tx, "period", loans);
    expect(mocks.unimedPayrollLoan.update).toHaveBeenCalledWith({
      where: { id: imported.id },
      data: { beneficiaryId: holder.id, matchMethod: "REGISTRATION", cpfNormalized: holder.cpf },
    });
  });

  it("leaves a recycled registration pending when the beneficiary name has changed", async () => {
    const { tx, mocks } = transaction([{ ...holder, fullName: "Outra Pessoa" }]);
    await relinkPayrollLoans(tx, "period", [imported]);
    expect(mocks.unimedPayrollLoan.update).toHaveBeenCalledWith({
      where: { id: imported.id },
      data: { beneficiaryId: null, matchMethod: null, cpfNormalized: null },
    });
  });

  it("maps the same legacy holder to the new row without rewriting CPF or provenance", async () => {
    const { tx, mocks } = transaction();
    await relinkPayrollLoans(tx, "period", [{ ...imported, sourceIdentityRecorded: false }]);
    expect(mocks.unimedPayrollLoan.update).toHaveBeenCalledWith({
      where: { id: imported.id },
      data: { beneficiaryId: holder.id },
    });
  });

  it("refuses to transfer a legacy loan to a new identity and never guesses unlinked legacy CPFs", async () => {
    const { tx, mocks } = transaction([{ ...holder, cpf: "11144477735" }]);
    const legacy = { ...imported, sourceIdentityRecorded: false };
    await expect(relinkPayrollLoans(tx, "period", [legacy])).rejects.toMatchObject({ code: "IMPORT_REJECTED" });
    await relinkPayrollLoans(tx, "period", [{ ...legacy, beneficiary: null }]);
    expect(mocks.unimedPayrollLoan.update).not.toHaveBeenCalled();
  });
});
