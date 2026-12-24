import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { detachPayrollLoans, relinkPayrollLoans } from "./publisher-maintenance";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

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

const { UnimedBeneficiary, UnimedPayrollLoan } = dbFake.models;

function seed(holders = [holder]) {
  UnimedBeneficiary.all.mockResolvedValue(holders);
  UnimedPayrollLoan.updateFirst.mockResolvedValue({ id: imported.id });
}

const detach = () => db.transaction(tx => detachPayrollLoans(tx, "period"));
const relink = (loans: Parameters<typeof relinkPayrollLoans>[2]) => db.transaction(tx => relinkPayrollLoans(tx, "period", loans));

describe("payroll loan republication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
  });

  it("rechecks the source and preserves a previously inferred CPF as registration evidence", async () => {
    seed();
    UnimedPayrollLoan.all.mockResolvedValue([imported]);
    const loans = await detach();
    expect(UnimedPayrollLoan.updateAndCount).toHaveBeenCalledWith({
      where: { competencyId: "period", beneficiaryId: { not: null } },
      data: { beneficiaryId: null },
    });
    await relink(loans);
    expect(UnimedPayrollLoan.updateFirst).toHaveBeenCalledWith({
      where: { id: imported.id },
      data: { beneficiaryId: holder.id, matchMethod: "REGISTRATION", cpfNormalized: holder.cpf },
    });
  });

  it("leaves a recycled registration pending when the beneficiary name has changed", async () => {
    seed([{ ...holder, fullName: "Outra Pessoa" }]);
    await relink([imported]);
    expect(UnimedPayrollLoan.updateFirst).toHaveBeenCalledWith({
      where: { id: imported.id },
      data: { beneficiaryId: null, matchMethod: null, cpfNormalized: null },
    });
  });

  it("maps the same legacy holder to the new row without rewriting CPF or provenance", async () => {
    seed();
    await relink([{ ...imported, sourceIdentityRecorded: false }]);
    expect(UnimedPayrollLoan.updateFirst).toHaveBeenCalledWith({
      where: { id: imported.id },
      data: { beneficiaryId: holder.id },
    });
  });

  it("refuses to transfer a legacy loan to a new identity and never guesses unlinked legacy CPFs", async () => {
    seed([{ ...holder, cpf: "11144477735" }]);
    const legacy = { ...imported, sourceIdentityRecorded: false };
    await expect(relink([legacy])).rejects.toMatchObject({ code: "IMPORT_REJECTED" });
    await relink([{ ...legacy, beneficiary: null }]);
    expect(UnimedPayrollLoan.updateFirst).not.toHaveBeenCalled();
  });
});
