import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ParsedAddress, ParsedBeneficiary, ParsedInvoiceItem, ParsedUnimedSource } from "@/lib/unimed/importer";
import type { PublishUnimedInput } from "@/lib/unimed/publisher";

const mocks = vi.hoisted(() => ({
  canUse: vi.fn(),
  reconcile: vi.fn(),
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/unimed/access", () => ({
  canUseUnimed: mocks.canUse,
}));

vi.mock("@/lib/unimed/reconcile", () => ({
  reconcileUnimedSources: mocks.reconcile,
}));

import { planUnimedCompetencyRetention, publishUnimedImport } from "@/lib/unimed/publisher";
import { dbFake, writeConflict } from "@/test/db-fake";

const {
  AuditLog,
  UnimedBeneficiary,
  UnimedBranch,
  UnimedCompetency,
  UnimedImportBatch,
  UnimedImportSnapshot,
  UnimedImportSourceResult,
  UnimedInvoiceItem,
  UnimedModuleSession,
  User,
} = dbFake.models;

function source<T>(checksum: string, rows: T[], overrides: Record<string, unknown> = {}): ParsedUnimedSource<T> {
  return {
    checksum,
    diagnostics: [],
    fileCount: 1,
    rejectedCount: 0,
    rows,
    skippedCount: 0,
    ...overrides,
  } as unknown as ParsedUnimedSource<T>;
}

function sessionInput(overrides: Partial<PublishUnimedInput> = {}): PublishUnimedInput {
  return {
    tenantId: "tenant-1",
    moduleSessionId: "session-1",
    year: 2026,
    month: 8,
    beneficiaries: source<ParsedBeneficiary>("beneficiaries-checksum", [{} as unknown as ParsedBeneficiary]),
    ...overrides,
  };
}

function summary() {
  return {
    beneficiaries: 0,
    invoiceItems: 0,
    addresses: 0,
    branches: 0,
    skippedRows: 0,
    warnings: {
      unmatchedInvoiceItems: 0,
      unmatchedDependents: 0,
      ambiguousPlanCodes: 0,
    },
    information: {
      addressOnlyRows: 0,
      dependentsLinkedByRegistration: 0,
      dependentsLinkedFromPreviousCompetency: 0,
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  mocks.canUse.mockReturnValue(true);

  UnimedBranch.create.mockResolvedValue({ id: "branch-1" });
  // A busca da competência anterior é a única ordenada.
  UnimedCompetency.first.mockImplementation(async ({ orderBy }: { orderBy?: unknown }) => (orderBy ? null : { id: "competency-1" }));
  UnimedCompetency.updateFirst.mockResolvedValue({ id: "competency-1" });
  UnimedImportBatch.create.mockResolvedValue({ id: "batch-1" });
  UnimedImportBatch.updateFirst.mockResolvedValue({ id: "batch-1" });
  UnimedModuleSession.first.mockResolvedValue({ id: "session-1", level: "MANAGER", operatorName: "OPERADOR" });
});

describe("Unimed publisher", () => {
  it("keeps the newest competency active when an older competency is reimported", () => {
    const retention = planUnimedCompetencyRetention(
      [
        { id: "july", year: 2026, month: 7, status: "PREVIOUS" },
        { id: "august", year: 2026, month: 8, status: "ACTIVE" },
      ],
      "july",
    );

    expect(retention).toEqual({
      active: { id: "august", year: 2026, month: 8, status: "ACTIVE" },
      previous: { id: "july", year: 2026, month: 7, status: "PREVIOUS" },
      expiredIds: [],
      importedCompetencyRetained: true,
    });
  });

  it("rejects a competency older than the two retained bases", () => {
    const retention = planUnimedCompetencyRetention(
      [
        { id: "june", year: 2026, month: 6, status: "DRAFT" },
        { id: "july", year: 2026, month: 7, status: "PREVIOUS" },
        { id: "august", year: 2026, month: 8, status: "ACTIVE" },
      ],
      "june",
    );

    expect(retention.expiredIds).toEqual(["june"]);
    expect(retention.importedCompetencyRetained).toBe(false);
  });

  it("rejects an import without any source before opening a transaction", async () => {
    await expect(
      publishUnimedImport({
        tenantId: "tenant-1",
        moduleSessionId: "session-1",
        year: 2026,
        month: 8,
      }),
    ).rejects.toMatchObject({
      code: "IMPORT_REJECTED",
    });

    expect(dbFake.transaction).not.toHaveBeenCalled();
  });

  it("rejects a source containing rejected rows", async () => {
    await expect(
      publishUnimedImport(
        sessionInput({
          beneficiaries: source<ParsedBeneficiary>("rejected-checksum", [], { rejectedCount: 1 }),
        }),
      ),
    ).rejects.toMatchObject({
      code: "IMPORT_REJECTED",
    });

    expect(dbFake.transaction).not.toHaveBeenCalled();
  });

  it("rejects an authenticated actor without publish permission", async () => {
    User.first.mockResolvedValueOnce({
      id: "user-1",
      name: "USUARIO",
      role: "USER",
      unimedAccess: {
        tenantId: "tenant-1",
        level: "VIEWER",
        active: true,
      },
    });
    mocks.canUse.mockReturnValueOnce(false);

    const input = sessionInput({
      moduleSessionId: undefined,
      userId: "user-1",
    });

    await expect(publishUnimedImport(input)).rejects.toMatchObject({
      code: "INVALID_ACTOR",
    });

    expect(mocks.canUse).toHaveBeenCalled();
    expect(UnimedCompetency.first).not.toHaveBeenCalled();
    expect(UnimedCompetency.create).not.toHaveBeenCalled();
  });

  it("returns the latest published batch when the provided source is unchanged", async () => {
    const storedSummary = summary();

    UnimedImportSnapshot.all.mockResolvedValueOnce([
      { source: "BENEFICIARIES", checksum: "beneficiaries-checksum" },
      { source: "INVOICES", checksum: "invoices-checksum" },
      { source: "ADDRESSES", checksum: "addresses-checksum" },
    ]);
    UnimedImportBatch.first.mockResolvedValueOnce({
      id: "published-batch",
      validationSummary: storedSummary,
    });

    const result = await publishUnimedImport(sessionInput());

    expect(result).toEqual({
      idempotent: true,
      ready: true,
      missingSources: [],
      competencyId: "competency-1",
      batchId: "published-batch",
      summary: storedSummary,
    });
    expect(UnimedImportBatch.create).not.toHaveBeenCalled();
    expect(UnimedImportSnapshot.upsert).not.toHaveBeenCalled();
    // A competência existente não é regravada.
    expect(UnimedCompetency.create).not.toHaveBeenCalled();
  });

  it("retries a serializable write conflict and then returns idempotently", async () => {
    dbFake.transaction.mockRejectedValueOnce(writeConflict());
    UnimedImportSnapshot.all.mockResolvedValueOnce([
      { source: "BENEFICIARIES", checksum: "beneficiaries-checksum" },
      { source: "INVOICES", checksum: "invoices-checksum" },
      { source: "ADDRESSES", checksum: "addresses-checksum" },
    ]);
    UnimedImportBatch.first.mockResolvedValueOnce({
      id: "published-batch",
      validationSummary: summary(),
    });

    const result = await publishUnimedImport(sessionInput());

    expect(result.idempotent).toBe(true);
    expect(dbFake.transaction).toHaveBeenCalledTimes(2);
    expect(dbFake.transaction).toHaveBeenLastCalledWith(expect.any(Function), { isolationLevel: "Serializable", timeout: 60_000 });
    expect(dbFake.query).toHaveBeenCalledWith({ sql: expect.stringContaining("pg_advisory_xact_lock"), values: ["unimed:tenant-1"] });
    expect(UnimedImportBatch.create).not.toHaveBeenCalled();
  });

  it("publishes snapshots without activating the competency while sources are missing", async () => {
    const beneficiarySource = source<ParsedBeneficiary>("beneficiaries-checksum", [{} as unknown as ParsedBeneficiary]);

    UnimedImportSnapshot.all.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        source: "BENEFICIARIES",
        payload: beneficiarySource,
      },
    ]);

    const result = await publishUnimedImport(sessionInput({ beneficiaries: beneficiarySource }));

    expect(result).toMatchObject({
      idempotent: false,
      ready: false,
      missingSources: ["INVOICES", "ADDRESSES"],
      competencyId: "competency-1",
      batchId: "batch-1",
    });

    expect(UnimedImportSnapshot.upsert).toHaveBeenCalledOnce();
    expect(UnimedImportSourceResult.createAndCount).toHaveBeenCalledOnce();

    expect(UnimedImportBatch.updateFirst).toHaveBeenCalledWith({
      where: { id: "batch-1" },
      data: expect.objectContaining({
        status: "PUBLISHED",
        validationSummary: expect.objectContaining({
          ready: false,
          missingSources: ["INVOICES", "ADDRESSES"],
        }),
      }),
    });

    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(UnimedCompetency.updateFirst).not.toHaveBeenCalled();

    expect(AuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "PUBLISH",
        entity: "UnimedImportSnapshot",
        entityId: "competency-1",
      }),
    });
  });

  it("reconciles all sources and activates a complete competency", async () => {
    const beneficiarySource = source<ParsedBeneficiary>("beneficiaries-checksum", [{} as unknown as ParsedBeneficiary]);
    const invoiceSource = source<ParsedInvoiceItem>("invoices-checksum", [{} as unknown as ParsedInvoiceItem]);
    const addressSource = source<ParsedAddress>("addresses-checksum", [{} as unknown as ParsedAddress]);

    UnimedImportSnapshot.all.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { source: "BENEFICIARIES", payload: beneficiarySource },
      { source: "INVOICES", payload: invoiceSource },
      { source: "ADDRESSES", payload: addressSource },
    ]);

    mocks.reconcile.mockReturnValueOnce({
      branches: [
        {
          code: "001",
          cnpj: "76361807000111",
        },
      ],
      beneficiaries: [
        {
          sourceKey: "beneficiary-source",
          branchCode: "001",
          registration: "1001",
          fullName: "JOAO DA SILVA",
          cpf: "52998224725",
          rg: null,
          birthDate: "1990-01-01",
          inclusionDate: "2026-08-01",
          category: "HOLDER",
          relationship: "TITULAR",
          planName: "PLANO",
          planCode: "P1",
          accommodation: "ENFERMARIA",
          companyCnpj: "76361807000111",
          hasAddon: false,
          holderSourceKey: null,
          address: {},
        },
        ...["dependent-1", "dependent-2"].map(sourceKey => ({
          sourceKey,
          branchCode: " 001 ",
          fullName: "DEPENDENTE",
          birthDate: "2015-01-01",
          inclusionDate: "2026-08-01",
          category: "DEPENDENT",
          holderSourceKey: "beneficiary-source",
          address: {},
        })),
      ],
      invoiceItems: [
        {
          sourceKey: "invoice-source",
          branchCode: "001",
          beneficiarySourceKey: "beneficiary-source",
          beneficiaryName: "JOAO DA SILVA",
          holderName: "JOAO DA SILVA",
          category: "HOLDER",
          itemCode: "001",
          itemDescription: "CONSULTA",
          amount: 100,
          planCode: "P1",
        },
      ],
      warnings: {
        unmatchedInvoiceItems: 0,
        unmatchedDependents: 0,
        ambiguousPlanCodes: 0,
      },
      warningDetails: [],
      information: {
        addressOnlyRows: 0,
        dependentsLinkedByRegistration: 0,
        dependentsLinkedFromPreviousCompetency: 0,
      },
    });

    UnimedBeneficiary.all
      .mockResolvedValueOnce([
        {
          id: "beneficiary-db-1",
          sourceKey: "beneficiary-source",
        },
        { id: "dependent-db-1", sourceKey: "dependent-1" },
        { id: "dependent-db-2", sourceKey: "dependent-2" },
      ])
      .mockResolvedValueOnce([]);
    UnimedCompetency.all.mockResolvedValueOnce([
      {
        id: "competency-1",
        year: 2026,
        month: 8,
        status: "DRAFT",
      },
      {
        id: "competency-previous",
        year: 2026,
        month: 7,
        status: "ACTIVE",
      },
      {
        id: "competency-expired",
        year: 2026,
        month: 6,
        status: "PREVIOUS",
      },
    ]);

    const result = await publishUnimedImport({
      tenantId: "tenant-1",
      moduleSessionId: "session-1",
      year: 2026,
      month: 8,
      beneficiaries: beneficiarySource,
      invoiceItems: invoiceSource,
      addresses: addressSource,
    });

    expect(result).toMatchObject({
      idempotent: false,
      ready: true,
      missingSources: [],
      competencyId: "competency-1",
      batchId: "batch-1",
      summary: {
        beneficiaries: 3,
        invoiceItems: 1,
        branches: 1,
      },
    });

    expect(UnimedBranch.create).toHaveBeenCalledOnce();
    // Um único comando vincula todos os dependentes, sem uma ida ao banco por titular.
    expect(dbFake.execute).toHaveBeenCalledOnce();
    expect(dbFake.execute.mock.calls[0]?.[0].values).toEqual([["dependent-db-1", "dependent-db-2"], ["beneficiary-db-1", "beneficiary-db-1"], "competency-1"]);
    expect(UnimedBeneficiary.updateAndCount).not.toHaveBeenCalled();
    expect(UnimedBeneficiary.createAndCount).toHaveBeenCalledOnce();
    expect(UnimedBeneficiary.createAndCount).toHaveBeenCalledWith({
      data: expect.arrayContaining([expect.objectContaining({ sourceKey: "beneficiary-source", birthDate: "1990-01-01", inclusionDate: "2026-08-01" })]),
    });
    expect(UnimedInvoiceItem.createAndCount).toHaveBeenCalledOnce();
    expect(String(UnimedInvoiceItem.createAndCount.mock.calls[0]?.[0].data[0].amount)).toBe("100");

    expect(UnimedCompetency.updateAndCount).toHaveBeenCalledWith({
      where: {
        tenantId: "tenant-1",
        status: "ACTIVE",
        id: { not: "competency-1" },
      },
      data: { status: "PREVIOUS" },
    });

    expect(UnimedCompetency.updateFirst).toHaveBeenCalledWith({
      where: { id: "competency-1" },
      data: expect.objectContaining({
        status: "ACTIVE",
      }),
    });

    expect(UnimedCompetency.deleteAndCount).toHaveBeenCalledWith({
      where: { id: { in: ["competency-expired"] } },
    });

    expect(AuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entity: "UnimedCompetency",
        entityId: "competency-1",
      }),
    });
  });

  it("aborts a complete publication when a beneficiary has no persisted branch", async () => {
    const beneficiarySource = source<ParsedBeneficiary>("beneficiaries-checksum", [{} as unknown as ParsedBeneficiary]);
    const invoiceSource = source<ParsedInvoiceItem>("invoices-checksum", [{} as unknown as ParsedInvoiceItem]);
    const addressSource = source<ParsedAddress>("addresses-checksum", [{} as unknown as ParsedAddress]);

    UnimedImportSnapshot.all.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { source: "BENEFICIARIES", payload: beneficiarySource },
      { source: "INVOICES", payload: invoiceSource },
      { source: "ADDRESSES", payload: addressSource },
    ]);

    mocks.reconcile.mockReturnValueOnce({
      branches: [],
      beneficiaries: [
        {
          sourceKey: "beneficiary-source",
          branchCode: "404",
          address: {},
        },
      ],
      invoiceItems: [],
      warnings: {
        unmatchedInvoiceItems: 0,
        unmatchedDependents: 0,
        ambiguousPlanCodes: 0,
      },
      warningDetails: [],
      information: {
        addressOnlyRows: 0,
        dependentsLinkedByRegistration: 0,
        dependentsLinkedFromPreviousCompetency: 0,
      },
    });

    await expect(
      publishUnimedImport({
        tenantId: "tenant-1",
        moduleSessionId: "session-1",
        year: 2026,
        month: 8,
        beneficiaries: beneficiarySource,
        invoiceItems: invoiceSource,
        addresses: addressSource,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_BRANCH",
    });

    expect(UnimedBeneficiary.createAndCount).not.toHaveBeenCalled();
    expect(UnimedCompetency.updateFirst).not.toHaveBeenCalled();
  });
});
