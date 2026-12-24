/**
 * Unimed contra o banco real: dinheiro, datas `@db.Date`, importações em massa e
 * o hash da planilha. As expectativas literais foram registradas com o Prisma 7.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ParsedAddress, ParsedBeneficiary, ParsedInvoiceItem, ParsedPayrollLoan, ParsedUnimedSource } from "@/lib/unimed/importer";
import { disposableDatabaseUrl, openSql } from "./db-test-support";

const cookie = vi.hoisted(() => ({ value: "" }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (cookie.value ? { value: cookie.value } : undefined) }) }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
const documentValues = vi.hoisted(() => ({ rendered: [] as unknown[] }));
vi.mock("@/lib/unimed/document-template", () => ({
  loadVerifiedTemplate: async () => new Uint8Array(),
  renderUnimedDocumentTemplate: async (_template: unknown, kind: string, values: unknown) => {
    documentValues.rendered.push({ kind, values });
    return new Uint8Array([1]);
  },
}));

import { GET as searchBeneficiaries } from "@/app/api/unimed/beneficiaries/route";
import { GET as readConfiguration } from "@/app/api/unimed/configuration/route";
import { GET as snapshotRoute } from "@/app/api/unimed/excel/v1/snapshot/route";
import { runUnimedCalculation } from "@/lib/unimed/calculation-service";
import { calculateUnimed } from "@/lib/unimed/calculation";
import { saveUnimedConfiguration, type UnimedConfigurationInput } from "@/lib/unimed/configuration";
import { generateUnimedDocument } from "@/lib/unimed/documents";
import { createUnimedExcelSnapshot } from "@/lib/unimed/excel-snapshot";
import { encodeUnimedSessionCookie } from "@/lib/unimed/module-session";
import { publishPayrollLoanImport } from "@/lib/unimed/payroll-loan-publisher";
import { publishUnimedImport } from "@/lib/unimed/publisher";

const TENANT = "udb-tenant";
const USER = "udb-manager-user";
const SESSION = "udb-session-admin";
const TOKEN = "u".repeat(43);
let sql: Awaited<ReturnType<typeof openSql>>;

const rows = (text: string, values: unknown[] = []) => sql.rows(text.replaceAll("$T", `'${TENANT}'`), values);

async function cleanUp() {
  await rows(`DELETE FROM "AuditLog" WHERE "userId" = $1 OR "metadata" ->> 'moduleSessionId' = $2 OR "entityId" = $T`, [USER, SESSION]);
  for (const table of ["UnimedPayrollLoan", "UnimedInvoiceItem", "UnimedBeneficiary", "UnimedBranch", "UnimedPlanPriceVersion", "UnimedAgeBracket"]) {
    await rows(`DELETE FROM "${table}" WHERE "tenantId" = $T`);
  }
  await rows(`DELETE FROM "UnimedImportBatch" WHERE "tenantId" = $T`);
  await rows(`DELETE FROM "UnimedCompetency" WHERE "tenantId" = $T`);
  await rows(`DELETE FROM "UnimedModuleSession" WHERE "tenantId" = $T`);
  await rows(`DELETE FROM "User" WHERE "id" = $1`, [USER]);
  await rows(`DELETE FROM "Tenant" WHERE "id" = $T`);
  await rows(`DELETE FROM "ApiRateLimitBucket"`);
}

beforeAll(async () => {
  disposableDatabaseUrl();
  process.env.DEFAULT_TENANT_SLUG = "unimed-db";
  process.env.UNIMED_ACCESS_COOKIE_SECRET = "u".repeat(48);
  sql = await openSql();
  await cleanUp();
  await rows(`INSERT INTO "Tenant" ("id", "name", "slug", "updatedAt") VALUES ($T, 'Unimed DB', 'unimed-db', now())`);
  await rows(
    `INSERT INTO "User" ("id", "tenantId", "email", "name", "passwordHash", "role", "updatedAt")
     VALUES ($1, $T, 'gestor@unimed-db.invalid', 'Gestora Sintética', 'x', 'OPERATOR', now())`,
    [USER],
  );
  await rows(`INSERT INTO "UnimedUserAccess" ("id", "tenantId", "userId", "level", "updatedAt") VALUES ('udb-access', $T, $1, 'MANAGER', now())`, [USER]);
  await rows(
    `INSERT INTO "UnimedModuleSession" ("id", "tenantId", "tokenHash", "level", "operatorName", "expiresAt")
     VALUES ($1, $T, $2, 'ADMIN', 'Operadora Sintética', (now() AT TIME ZONE 'UTC') + interval '1 day')`,
    [SESSION, createHash("sha256").update(TOKEN).digest("hex")],
  );
  cookie.value = encodeUnimedSessionCookie(TOKEN);
});

afterAll(async () => {
  await cleanUp();
  await sql.close();
});

const brackets = [
  { code: "A", label: "0 a 39", minAge: 0, maxAge: 39, sortOrder: 2 },
  { code: "B", label: "40 ou mais", minAge: 40, maxAge: null, sortOrder: 3 },
];

function configuration(validFrom: string, patch: Partial<UnimedConfigurationInput> = {}): UnimedConfigurationInput {
  return {
    validFrom,
    billingClosure: "AUTOMATIC_DAY_25",
    annualAdjustmentPercent: 10.55,
    differencePercent: 0.07,
    ageBrackets: brackets,
    planPrices: [
      { planCode: "P2", ageBracketCode: "A", companyAmount: 1000.005, employeeAmount: 0.1 },
      { planCode: "P1", ageBracketCode: "B", companyAmount: 250.4, employeeAmount: 99.99 },
      { planCode: "P1", ageBracketCode: "A", companyAmount: 123.45, employeeAmount: 45.67 },
    ],
    addonPrices: [{ code: "FUN", label: "Funeral", amount: 12.3 }],
    reasons: [
      { code: 1, label: "Exclusão de dependente", documentKind: "NONE" },
      { code: 2, label: "Exclusão de titular", documentKind: "RN561" },
      { code: 8, label: "Dispensa", documentKind: "INACTIVE_TERM" },
    ],
    email: { enabled: true, recipients: ["dp@unimed-db.invalid", "rh@unimed-db.invalid"], subjectTemplate: "Solicitação de Coparticipação" },
    ...patch,
  };
}

const planPriceRows = () =>
  rows(
    `SELECT b."code" AS bracket, p."planCode" AS plan, p."companyAmount"::text AS company, p."employeeAmount"::text AS employee,
            p."validFrom"::text AS "from", p."validTo"::text AS "to"
     FROM "UnimedPlanPriceVersion" p JOIN "UnimedAgeBracket" b ON b."id" = p."ageBracketId"
     WHERE p."tenantId" = $T ORDER BY p."validFrom", p."planCode", b."code"`,
  );

const revision = async () => Number((await rows(`SELECT "revision"::text AS r FROM "UnimedExcelSnapshotRevision" WHERE "tenantId" = $T`))[0]?.r ?? 0);

describe("configuração", () => {
  it("salva vigências, encerra a anterior e mantém só as duas mais recentes", async () => {
    expect(await saveUnimedConfiguration(TENANT, USER, configuration("2026-08-01"))).toEqual({
      validFrom: "2026-08-01",
      ageBrackets: 2,
      planPrices: 3,
      addonPrices: 1,
      reasons: 3,
      removedConfigurationPeriods: [],
    });
    const renamed = [{ ...brackets[0]!, label: "Até 39" }, brackets[1]!];
    await saveUnimedConfiguration(TENANT, { moduleSessionId: SESSION }, configuration("2026-09-01", { ageBrackets: renamed }));
    // Regravar a mesma vigência atualiza e remove o preço que saiu.
    await saveUnimedConfiguration(
      TENANT,
      { moduleSessionId: SESSION },
      configuration("2026-09-01", {
        ageBrackets: renamed,
        planPrices: [
          { planCode: "P1", ageBracketCode: "A", companyAmount: 130, employeeAmount: 50 },
          { planCode: "P1", ageBracketCode: "B", companyAmount: 260, employeeAmount: 100 },
        ],
        addonPrices: [],
        reasons: [{ code: 2, label: "Exclusão de titular", documentKind: "RN561" }],
      }),
    );

    expect(await planPriceRows()).toEqual([
      { bracket: "A", plan: "P1", company: "123.45", employee: "45.67", from: "2026-08-01", to: "2026-08-31" },
      { bracket: "B", plan: "P1", company: "250.40", employee: "99.99", from: "2026-08-01", to: "2026-08-31" },
      { bracket: "A", plan: "P2", company: "1000.01", employee: "0.10", from: "2026-08-01", to: "2026-08-31" },
      { bracket: "A", plan: "P1", company: "130.00", employee: "50.00", from: "2026-09-01", to: null },
      { bracket: "B", plan: "P1", company: "260.00", employee: "100.00", from: "2026-09-01", to: null },
    ]);
    expect(await rows(`SELECT "code", "label", "sortOrder", "active" FROM "UnimedAgeBracket" WHERE "tenantId" = $T ORDER BY "code"`)).toEqual([
      { code: "A", label: "0 a 39", sortOrder: 0, active: false },
      { code: "B", label: "40 ou mais", sortOrder: 1, active: false },
    ]);
    expect(
      await rows(
        `SELECT "closure", "closingDay", "validFrom"::text AS "from", "validTo"::text AS "to", "ageBracketSnapshot" -> 0 ->> 'label' AS label
         FROM "UnimedBillingSetting" WHERE "tenantId" = $T ORDER BY "validFrom"`,
      ),
    ).toEqual([
      { closure: "AUTOMATIC_DAY_25", closingDay: 25, from: "2026-08-01", to: "2026-08-31", label: "0 a 39" },
      { closure: "AUTOMATIC_DAY_25", closingDay: 25, from: "2026-09-01", to: null, label: "Até 39" },
    ]);
    expect(
      await rows(`SELECT "annualAdjustment"::text AS annual, "difference"::text AS difference, "validTo"::text AS "to" FROM "UnimedCalculationRuleVersion"
                  WHERE "tenantId" = $T ORDER BY "validFrom"`),
    ).toEqual([
      { annual: "0.1055", difference: "0.0007", to: "2026-08-31" },
      { annual: "0.1055", difference: "0.0007", to: null },
    ]);
    expect(await rows(`SELECT "code", "documentKind", "active" FROM "UnimedExclusionReason" WHERE "tenantId" = $T ORDER BY "code"`)).toEqual([
      { code: 1, documentKind: "RN561", active: false },
      { code: 2, documentKind: "RN561", active: true },
      { code: 8, documentKind: "INACTIVE_TERM", active: false },
    ]);
    expect(await rows(`SELECT "recipients", "enabled" FROM "UnimedEmailSetting" WHERE "tenantId" = $T`)).toEqual([
      { recipients: ["dp@unimed-db.invalid", "rh@unimed-db.invalid"], enabled: true },
    ]);

    expect(await saveUnimedConfiguration(TENANT, USER, configuration("2026-10-01", { ageBrackets: renamed }))).toMatchObject({
      removedConfigurationPeriods: ["2026-08-01"],
    });
    expect((await planPriceRows()).map(row => row.from)).toEqual(["2026-09-01", "2026-09-01", "2026-10-01", "2026-10-01", "2026-10-01"]);
    const audit = await rows(
      `SELECT "userId", "action", "metadata" FROM "AuditLog" WHERE "entity" = 'UnimedConfiguration' AND "entityId" = $T ORDER BY "createdAt" DESC LIMIT 1`,
    );
    expect(audit[0]).toMatchSnapshot();
  });

  it("recusa vigência antiga e a que removeria a configuração em uso, sem gravar nada", async () => {
    const before = await planPriceRows();
    await expect(saveUnimedConfiguration(TENANT, USER, configuration("2026-07-01"))).rejects.toMatchObject({ name: "UnimedConfigurationRetentionError" });
    expect(await planPriceRows()).toEqual(before);
    await saveUnimedConfiguration(TENANT, USER, configuration("2090-05-01"));
    const future = await planPriceRows();
    await expect(saveUnimedConfiguration(TENANT, USER, configuration("2090-06-01"))).rejects.toMatchObject({
      name: "UnimedCurrentConfigurationRequiredError",
    });
    expect(await planPriceRows()).toEqual(future);
    await expect(saveUnimedConfiguration(TENANT, "nao-existe", configuration("2090-05-01"))).rejects.toThrow("sem permissão");
    // Volta à vigência corrente para os próximos testes.
    await rows(`DELETE FROM "UnimedPlanPriceVersion" WHERE "tenantId" = $T AND "validFrom" = '2090-05-01'`);
    for (const table of ["UnimedAddonPriceVersion", "UnimedBillingSetting", "UnimedCalculationRuleVersion"]) {
      await rows(`DELETE FROM "${table}" WHERE "tenantId" = $T AND "validFrom" = '2090-05-01'`);
      await rows(`UPDATE "${table}" SET "validTo" = NULL WHERE "tenantId" = $T AND "validFrom" = '2026-10-01'`);
    }
    await rows(`UPDATE "UnimedPlanPriceVersion" SET "validTo" = NULL WHERE "tenantId" = $T AND "validFrom" = '2026-10-01'`);
  });

  it("entrega a mesma resposta da rota: dinheiro, datas, listas e histórico", async () => {
    const response = await readConfiguration();
    const body = (await response.json()) as { planPrices: { id?: string }[]; addonPrices: { id?: string }[] };
    expect(response.status).toBe(200);
    for (const price of [...body.planPrices, ...body.addonPrices]) delete price.id;
    expect(body).toMatchSnapshot();
  });
});

function source<Row>(rowsList: Row[], checksum: string): ParsedUnimedSource<Row> {
  return { fileCount: 1, checksum, rows: rowsList, rejectedCount: 0, skippedCount: 0, diagnostics: [] };
}

const emptyAddress = { addressLine: null, number: null, complement: null, district: null, postalCode: null, city: null, state: null, pis: null };

function person(sourceKey: string, patch: Partial<ParsedBeneficiary> = {}): ParsedBeneficiary {
  return {
    sourceKey,
    branchCode: "MATRIZ",
    registration: null,
    fullName: `Pessoa ${sourceKey}`,
    cpf: `000000000${sourceKey.slice(-2).padStart(2, "0")}`,
    birthDate: "1990-01-01",
    inclusionDate: "2022-03-31",
    category: "HOLDER",
    relationship: null,
    planName: "Plano Sintético",
    accommodation: "Enfermaria",
    companyCnpj: "11111111000191",
    address: emptyAddress,
    ...patch,
  };
}

function invoice(sourceKey: string, of: ParsedBeneficiary, patch: Partial<ParsedInvoiceItem> = {}): ParsedInvoiceItem {
  return {
    sourceKey,
    branchCode: of.branchCode,
    contract: null,
    registration: of.registration,
    cpf: of.cpf,
    card: sourceKey,
    beneficiaryName: of.fullName,
    holderName: null,
    relationship: null,
    category: of.category,
    accommodation: null,
    itemCode: null,
    itemDescription: "MENSALIDADE",
    amount: 100.1,
    planCode: "P1",
    ...patch,
  };
}

const holder = person("h01", {
  registration: "10",
  rg: "123",
  birthDate: "1980-12-31",
  address: { ...emptyAddress, addressLine: "Rua A", number: "1", city: "Umuarama", state: "PR", pis: "9" },
});
const dependent = person("d02", { category: "DEPENDENT", fullName: "Dependente Azul", birthDate: "2015-03-01", address: emptyAddress });
const second = person("h03", { branchCode: "FILIAL", companyCnpj: "22222222000191", registration: "20", fullName: "Zeca_100% Filial" });

function fullImport(tag: string, people = [holder, dependent, second]) {
  const items = [
    invoice("i1", holder, { amount: 1234.5 }),
    invoice("i2", dependent, { holderName: holder.fullName, amount: 0.1 + 0.2 }),
    invoice("i3", second, { amount: 99.999 }),
    invoice("i4", person("x99"), { cpf: "99999999999", amount: -12.34, itemDescription: "AJUSTE", planCode: null }),
  ];
  const addresses: ParsedAddress[] = [
    { registration: "20", fullName: second.fullName, cpf: second.cpf, addressLine: "Rua B", number: "2", district: "Centro", postalCode: "87000000", city: "Cidade", state: "PR", pis: null },
  ];
  return { beneficiaries: source(people, `${tag}-b`), invoiceItems: source(items, `${tag}-i`), addresses: source(addresses, `${tag}-a`) };
}

const beneficiaryRows = (month: number) =>
  rows(
    `SELECT b."sourceKey" AS key, b."category", h."sourceKey" AS holder, br."code" AS branch, b."registration", b."cpf", b."rg",
            b."birthDate"::text AS birth, b."inclusionDate"::text AS inclusion, b."planCode" AS plan, b."hasAddon" AS addon,
            a."addressLine" AS street, a."pis"
     FROM "UnimedBeneficiary" b
     JOIN "UnimedCompetency" c ON c."id" = b."competencyId"
     LEFT JOIN "UnimedBeneficiary" h ON h."id" = b."holderId"
     LEFT JOIN "UnimedBranch" br ON br."id" = b."branchId"
     LEFT JOIN "UnimedAddress" a ON a."beneficiaryId" = b."id"
     WHERE b."tenantId" = $T AND c."month" = ${month} ORDER BY b."sourceKey"`,
  );

const competencyRows = () => rows(`SELECT "month", "status", "activatedAt" IS NOT NULL AS activated FROM "UnimedCompetency" WHERE "tenantId" = $T ORDER BY "month"`);

describe("publicação da base", () => {
  it("guarda a fonte parcial sem publicar os beneficiários", async () => {
    const { beneficiaries } = fullImport("aug");
    const result = await publishUnimedImport({ tenantId: TENANT, userId: USER, year: 2026, month: 8, beneficiaries });
    expect(result).toMatchObject({ idempotent: false, ready: false, missingSources: ["INVOICES", "ADDRESSES"] });
    expect(await beneficiaryRows(8)).toEqual([]);
    expect(await competencyRows()).toEqual([{ month: 8, status: "DRAFT", activated: false }]);
  });

  it("publica, liga dependentes e endereços e repete sem efeito", async () => {
    const input = { tenantId: TENANT, userId: USER, year: 2026, month: 8, ...fullImport("aug") };
    const published = await publishUnimedImport(input);
    expect(published).toMatchObject({ idempotent: false, ready: true, missingSources: [] });
    expect(published.summary).toMatchSnapshot();
    expect(await beneficiaryRows(8)).toMatchSnapshot();

    const before = await revision();
    const again = await publishUnimedImport(input);
    expect(again).toEqual({ ...published, idempotent: true, summary: expect.anything() });
    expect(again.summary).toEqual(expect.objectContaining({ ...published.summary, ready: true, missingSources: [] }));
    // Uma republicação idêntica não grava nada: a versão da planilha não muda.
    expect(await revision()).toBe(before);
  });

  it("mantém as duas competências mais recentes e recusa a anterior sem gravar", async () => {
    await publishUnimedImport({ tenantId: TENANT, moduleSessionId: SESSION, year: 2026, month: 9, ...fullImport("sep") });
    expect(await competencyRows()).toEqual([
      { month: 8, status: "PREVIOUS", activated: true },
      { month: 9, status: "ACTIVE", activated: true },
    ]);
    const before = await revision();
    await expect(publishUnimedImport({ tenantId: TENANT, userId: USER, year: 2026, month: 7, ...fullImport("jul") })).rejects.toMatchObject({
      code: "COMPETENCY_OUTSIDE_RETENTION_WINDOW",
    });
    expect(await competencyRows()).toHaveLength(2);
    expect(await revision()).toBe(before);
    await expect(publishUnimedImport({ tenantId: TENANT, userId: "nao-existe", year: 2026, month: 9, ...fullImport("x") })).rejects.toMatchObject({
      code: "INVALID_ACTOR",
    });

    await publishUnimedImport({ tenantId: TENANT, userId: USER, year: 2026, month: 10, ...fullImport("oct") });
    expect(await competencyRows()).toEqual([
      { month: 9, status: "PREVIOUS", activated: true },
      { month: 10, status: "ACTIVE", activated: true },
    ]);
    expect(
      await rows(`SELECT i."sourceKey" AS key, i."amount"::text AS amount, i."planCode" AS plan, br."code" AS branch, b."sourceKey" AS person
                  FROM "UnimedInvoiceItem" i JOIN "UnimedCompetency" c ON c."id" = i."competencyId"
                  LEFT JOIN "UnimedBranch" br ON br."id" = i."branchId" LEFT JOIN "UnimedBeneficiary" b ON b."id" = i."beneficiaryId"
                  WHERE i."tenantId" = $T AND c."month" = 10 ORDER BY i."sourceKey"`),
    ).toMatchSnapshot();
    expect(await rows(`SELECT "code", "name", "cnpj", "active" FROM "UnimedBranch" WHERE "tenantId" = $T ORDER BY "code"`)).toMatchSnapshot();
    expect(
      await rows(`SELECT b."status", b."sourceCount", b."rowCount", b."warningCount", b."requestedById", b."publishedById", c."month",
                         (SELECT string_agg(r."source"::text || ':' || r."rowCount", ',' ORDER BY r."source") FROM "UnimedImportSourceResult" r WHERE r."batchId" = b."id") AS sources
                  FROM "UnimedImportBatch" b JOIN "UnimedCompetency" c ON c."id" = b."competencyId" WHERE b."tenantId" = $T ORDER BY c."month", b."createdAt"`),
    ).toMatchSnapshot();
    const audit = await rows(`SELECT "userId", "action", "entity", "metadata" FROM "AuditLog" WHERE "userId" = $1 AND "entity" = 'UnimedCompetency' ORDER BY "createdAt" DESC LIMIT 1`, [USER]);
    expect(audit[0]).toMatchSnapshot();
  });

  it("renomeia a filial pelo CNPJ e desativa a que sumiu", async () => {
    const before = await rows(`SELECT "id", "code" FROM "UnimedBranch" WHERE "tenantId" = $T ORDER BY "code"`);
    const renamed = { ...holder, branchCode: "SEDE" };
    await publishUnimedImport({
      tenantId: TENANT,
      userId: USER,
      year: 2026,
      month: 10,
      beneficiaries: source([renamed, { ...dependent, branchCode: "SEDE" }], "oct-rename"),
      invoiceItems: source([invoice("i1", renamed)], "oct-rename-i"),
    });
    const after = await rows(`SELECT "id", "code", "active" FROM "UnimedBranch" WHERE "tenantId" = $T ORDER BY "code"`);
    expect(after.map(row => [row.code, row.active])).toEqual([
      ["FILIAL", false],
      ["SEDE", true],
    ]);
    expect(after[1]!.id).toBe(before.find(row => row.code === "MATRIZ")!.id);
    await publishUnimedImport({ tenantId: TENANT, userId: USER, year: 2026, month: 10, ...fullImport("oct-back") });
  });
});

function loan(sourceKey: string, patch: Partial<ParsedPayrollLoan> = {}): ParsedPayrollLoan {
  return {
    sourceKey,
    sourceRow: 2,
    competence: "2026-10",
    cpfNormalized: holder.cpf,
    registration: "10",
    employeeName: holder.fullName,
    contractNumber: `C-${sourceKey}`,
    installmentAmount: 100.01,
    startCompetence: "2026-01",
    endCompetence: "2027-12",
    bankCode: "341",
    bankName: "Banco Sintético",
    totalInstallments: 24,
    loanAmount: 2400.005,
    releasedAmount: null,
    contractStartDate: "2026-01-01",
    contractEndDate: null,
    companyCnpj: holder.companyCnpj,
    ...patch,
  };
}

const loanRows = () =>
  rows(`SELECT l."sourceKey" AS key, b."sourceKey" AS person, l."matchMethod" AS method, l."cpfNormalized" AS cpf, l."sourceCpfNormalized" AS source_cpf,
               l."installmentAmount"::text AS installment, l."loanAmount"::text AS loan, l."releasedAmount"::text AS released,
               l."contractStartDate"::text AS start, l."contractEndDate"::text AS finish, l."sourceIdentityRecorded" AS recorded
        FROM "UnimedPayrollLoan" l LEFT JOIN "UnimedBeneficiary" b ON b."id" = l."beneficiaryId" WHERE l."tenantId" = $T ORDER BY l."sourceKey"`);

describe("consignado", () => {
  const loans = [
    loan("l1"),
    loan("l2", { installmentAmount: 0.02, bankCode: "001", contractNumber: "B-2" }),
    loan("l3", { cpfNormalized: null, registration: "20", employeeName: second.fullName, companyCnpj: second.companyCnpj, installmentAmount: 50.5 }),
    loan("l4", { cpfNormalized: "77777777777", registration: null, employeeName: "Sem Cadastro" }),
  ];
  const input = () => ({ tenantId: TENANT, userId: USER, year: 2026, month: 10, loans: { ...source(loans, "loan-oct"), sourceSheet: "Planilha1" } });

  it("publica com valores exatos, repete sem efeito e religa após nova base", async () => {
    const published = await publishPayrollLoanImport(input());
    expect(published.summary).toMatchSnapshot();
    const linked = await loanRows();
    expect(linked).toMatchSnapshot();
    expect(await publishPayrollLoanImport(input())).toEqual({ ...published, idempotent: true });

    await publishUnimedImport({ tenantId: TENANT, userId: USER, year: 2026, month: 10, ...fullImport("oct-loans") });
    expect(await loanRows()).toEqual(linked);
    expect(
      await rows(`SELECT b."status", s."source", s."summary" ->> 'skipped' AS skipped FROM "UnimedImportBatch" b
                  JOIN "UnimedImportSourceResult" s ON s."batchId" = b."id" WHERE b."tenantId" = $T AND s."source" = 'PAYROLL_LOANS'`),
    ).toEqual([{ status: "PUBLISHED", source: "PAYROLL_LOANS", skipped: "0" }]);
  });

  it("soma as parcelas vigentes no cálculo, com as datas da base", async () => {
    const [current] = await rows(
      `SELECT b."id", (SELECT d."id" FROM "UnimedBeneficiary" d WHERE d."holderId" = b."id") AS dependent FROM "UnimedBeneficiary" b
       JOIN "UnimedCompetency" c ON c."id" = b."competencyId" WHERE b."tenantId" = $T AND c."month" = 10 AND b."sourceKey" = 'h01'`,
    );
    const result = await runUnimedCalculation(TENANT, {
      beneficiaryId: current!.id as string,
      dependentIds: [current!.dependent as string],
      manualDependents: [],
      reasonCode: 2,
      exclusionDate: "2026-10-26",
      billingClosure: "AUTOMATIC_DAY_25",
    });
    const json = JSON.stringify(result).replaceAll(current!.dependent as string, "DEPENDENT");
    expect(JSON.parse(json)).toMatchSnapshot();
  });
});

describe("planilha de Excel", () => {
  it("monta o mesmo conteúdo, byte a byte, nos dois escopos", async () => {
    // Ordem da competência anterior: setembro continua na base.
    const asOf = new Date("2026-10-15T12:00:00.000Z");
    const full = await createUnimedExcelSnapshot(TENANT, { scope: "FULL", asOf });
    const calculation = await createUnimedExcelSnapshot(TENANT, { scope: "CALCULATION", asOf });
    expect(full).toMatchObject({ snapshotVersion: createHash("sha256").update(JSON.stringify({ ...full, snapshotVersion: undefined }), "utf8").digest("hex") });
    expect([full.snapshotVersion, calculation.snapshotVersion]).toMatchInlineSnapshot(`
      [
        "fff11bceb512b0aa5c1e6d159f61769abe49ae8b0e5ff5d44b05903cbce0fb7a",
        "0938babcf0c438f0d20c216936bec22afbcda077608d5d4084736add01be3568",
      ]
    `);
    expect(full.competencies[0]!.payrollLoans[0]).toMatchSnapshot();
    expect(full.configuration.priceHistory).toMatchSnapshot();
    expect(calculation.competencies[0]!.beneficiaries[0]).toMatchSnapshot();
  });

  it("responde pela rota com a versão da revisão do banco, e 304 para a mesma versão", async () => {
    const token = `pu_unimed_${"t".repeat(43)}`;
    await rows(
      `INSERT INTO "UnimedExcelDevice" ("id", "tenantId", "tokenHash", "tokenPrefix", "label", "createdBy", "snapshotScope", "expiresAt", "updatedAt")
       VALUES ('udb-device', $T, $1, 'pu_unimed_tttttttt...', 'Planilha', $2, 'FULL', (now() AT TIME ZONE 'UTC') + interval '1 day', now())`,
      [createHash("sha256").update(token).digest("hex"), SESSION],
    );
    const request = (etag?: string) =>
      snapshotRoute(
        new Request("http://localhost:3002/api/unimed/excel/v1/snapshot", {
          headers: { authorization: `Bearer ${token}`, ...(etag ? { "if-none-match": etag } : {}) },
        }),
      );
    const day = new Date().toISOString().slice(0, 10);
    const expected = `"${createHash("sha256")
      .update(JSON.stringify([1, TENANT, "FULL", String(await revision()), day]))
      .digest("hex")}"`;
    const response = await request();
    const body = (await response.json()) as { snapshotVersion: string; competencies: unknown[] };
    expect([response.status, response.headers.get("etag")]).toEqual([200, expected]);
    expect([`"${body.snapshotVersion}"`, body.competencies.length]).toEqual([expected, 2]);
    expect((await request(`W/${expected}`)).status).toBe(304);
    expect(await rows(`SELECT "lastUsedAt" IS NOT NULL AS used FROM "UnimedExcelDevice" WHERE "id" = 'udb-device'`)).toEqual([{ used: true }]);
  });
});

async function search(query: string) {
  const response = await searchBeneficiaries(new Request(`http://localhost:3002/api/unimed/beneficiaries?${query}`));
  const body = await response.json();
  expect(response.status).toBe(200);
  return body;
}

const keys = (body: { beneficiaries: { fullName: string }[] }) => body.beneficiaries.map(item => item.fullName);

describe("busca e documentos", () => {
  it("busca por nome sem diferenciar caixa, por CPF de dependente e por matrícula", async () => {
    expect(keys(await search("q=PESSOA"))).toEqual(["Pessoa h01"]);
    expect(keys(await search("q=azul"))).toEqual(["Pessoa h01"]);
    expect(keys(await search(`q=${dependent.cpf}`))).toEqual(["Pessoa h01"]);
    expect(keys(await search("q=_1"))).toMatchInlineSnapshot(`
      [
        "Pessoa h01",
        "Zeca_100% Filial",
      ]
    `);
    expect(keys(await search("q=0%25"))).toMatchInlineSnapshot(`
      [
        "Pessoa h01",
        "Zeca_100% Filial",
      ]
    `);
    expect(keys(await search("q=10"))).toEqual(["Pessoa h01"]);
    expect(keys(await search("q=999"))).toEqual([]);
    const body = await search("q=10&referenceDate=2026-10-20");
    const json = JSON.stringify(body).replace(/"id":"[^"]+"/g, '"id":"x"');
    expect(JSON.parse(json)).toMatchSnapshot();
  });

  it("monta o documento com o titular, os dependentes escolhidos, o endereço e a filial", async () => {
    await rows(`UPDATE "UnimedBranch" SET "companyName" = 'Razão Sintética', "city" = 'Umuarama', "state" = 'PR' WHERE "tenantId" = $T AND "code" = 'MATRIZ'`);
    const ids = await rows(
      `SELECT b."id", b."sourceKey" FROM "UnimedBeneficiary" b JOIN "UnimedCompetency" c ON c."id" = b."competencyId" WHERE b."tenantId" = $T AND c."month" = 10`,
    );
    const id = (key: string) => ids.find(row => row.sourceKey === key)!.id as string;
    documentValues.rendered.length = 0;
    await generateUnimedDocument(TENANT, id("h01"), "RN561", { dependentIds: [id("d02")], reasonCode: 1, manualDependents: [{ fullName: "Manual", cpf: "12345678901" }] });
    await generateUnimedDocument(TENANT, id("h01"), "INACTIVE_TERM");
    await generateUnimedDocument(TENANT, id("d02"), "RN561");
    await expect(generateUnimedDocument(TENANT, id("h01"), "RN561", { dependentIds: [id("h03")] })).rejects.toMatchObject({ status: 404 });
    expect(documentValues.rendered).toMatchSnapshot();
  });
});

describe("cálculo", () => {
  it("arredonda como antes em toda a grade de entradas", () => {
    const results: unknown[] = [];
    const amounts = [0, 0.01, 0.1, 1.005, 33.335, 100, 999.99, 12_345.67];
    for (const [index, amount] of amounts.entries()) {
      for (const exclusionDate of ["2026-01-01", "2026-02-28", "2028-02-29", "2026-03-24", "2026-03-25", "2026-12-31"]) {
        const other = amounts[(index + 3) % amounts.length]!;
        results.push(
          calculateUnimed({
            reasonCode: index % 2 ? 1 : 2,
            exclusionDate,
            planEnrollmentDate: "2025-12-15",
            billingClosure: "AUTOMATIC_DAY_25",
            holder: { invoicePlanAmount: amount, payrollPlanAmount: other, addonAmount: amounts[(index + 1) % amounts.length]! },
            dependents: [{ invoicePlanAmount: other, addonAmount: amount }],
          }),
        );
      }
    }
    expect(createHash("sha256").update(JSON.stringify(results)).digest("hex")).toMatchInlineSnapshot(`"aa6ab8e9219aa56246341befca2e26c99af86237f5d5e2620ffe9d6277d68e2a"`);
  });
});

describe("importação grande", () => {
  it("grava mais linhas do que cabem em um único comando", { timeout: 180_000 }, async () => {
    const people = Array.from({ length: 4_200 }, (_, index) =>
      person(`g${index}`, {
        cpf: String(30_000_000_000 + index),
        registration: String(1000 + index),
        address: { ...emptyAddress, addressLine: `Rua ${index}` },
        ...(index % 2 ? { category: "DEPENDENT" as const } : {}),
      }),
    );
    const items = people.map((item, index) => invoice(`gi${index}`, item, index % 2 ? { holderName: people[index - 1]!.fullName } : {}));
    const result = await publishUnimedImport({
      tenantId: TENANT,
      userId: USER,
      year: 2026,
      month: 11,
      beneficiaries: source(people, "big-b"),
      invoiceItems: source(items, "big-i"),
      addresses: source([], "big-a"),
    });
    expect(result.summary).toMatchObject({ beneficiaries: 4_200, invoiceItems: 4_200, addresses: 4_200 });
    const loans = people.filter((_, index) => index % 2 === 0).flatMap(item => [0, 1].map(n => loan(`${item.sourceKey}-${n}`, { competence: "2026-11", cpfNormalized: item.cpf })));
    const published = await publishPayrollLoanImport({ tenantId: TENANT, userId: USER, year: 2026, month: 11, loans: { ...source(loans, "big-l"), sourceSheet: "P" } });
    expect(published.summary).toMatchObject({ payrollLoans: 4_200, matchedByCpf: 4_200, totalInstallmentAmount: 420_042 });
    await publishUnimedImport({ tenantId: TENANT, userId: USER, year: 2026, month: 11, beneficiaries: source(people, "big-b2") });
    expect(
      await rows(`SELECT (SELECT count(*)::int FROM "UnimedBeneficiary" b JOIN "UnimedCompetency" c ON c."id" = b."competencyId" WHERE c."tenantId" = $T AND c."month" = 11) AS people,
                         (SELECT count(*)::int FROM "UnimedBeneficiary" b JOIN "UnimedCompetency" c ON c."id" = b."competencyId" WHERE c."tenantId" = $T AND c."month" = 11 AND b."holderId" IS NOT NULL) AS linked,
                         (SELECT count(*)::int FROM "UnimedPayrollLoan" l JOIN "UnimedCompetency" c ON c."id" = l."competencyId" WHERE c."tenantId" = $T AND c."month" = 11 AND l."beneficiaryId" IS NOT NULL) AS loans`),
    ).toEqual([{ people: 4_200, linked: 2_100, loans: 4_200 }]);
  });
});
