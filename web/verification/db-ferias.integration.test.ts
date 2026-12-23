/**
 * Painel, trava do reajuste e leitura de férias contra o banco real. As
 * expectativas, inclusive a revisão das férias, foram registradas com o Prisma 7.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { disposableDatabaseUrl, openSql } from "./db-test-support";

vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: "f-operator", role: "OPERATOR", status: "ACTIVE", tenantId: "f-tenant" } })) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import DashboardPage from "@/app/(app)/dashboard/page";
import { db } from "@/lib/db";
import { readFeriasSnapshot } from "@/lib/ferias/repository";
import { runWithReajusteProcessingSlot } from "@/lib/reajuste-salarial/processing-gate";

const TENANT = "f-tenant";
let sql: Awaited<ReturnType<typeof openSql>>;

async function cleanUp() {
  for (const table of ["UnimedUserAccess", "UnimedPayrollLoan", "UnimedInvoiceItem", "UnimedBeneficiary", "UnimedBranch"]) {
    await sql.rows(`DELETE FROM "${table}" WHERE "tenantId" = $1`, [TENANT]);
  }
  await sql.rows(`DELETE FROM "User" WHERE "id" = 'f-operator'`);
  await sql.rows(`DELETE FROM "Tenant" WHERE "id" = $1`, [TENANT]);
}

beforeAll(async () => {
  disposableDatabaseUrl();
  sql = await openSql();
  await cleanUp();
  await sql.rows(`INSERT INTO "Tenant" ("id", "name", "slug", "updatedAt") VALUES ($1, 'Férias', 'ferias-db', now())`, [TENANT]);
  await sql.rows(
    `INSERT INTO "User" ("id", "tenantId", "email", "name", "passwordHash", "role", "updatedAt")
     VALUES ('f-operator', $1, 'operador@ferias.invalid', 'Operador', 'x', 'OPERATOR', now())`,
    [TENANT],
  );
});

afterAll(async () => {
  await cleanUp();
  await sql.close();
});

describe("painel", () => {
  it("mostra a Unimed ao operador só com concessão ativa no seu cadastro", async () => {
    const hasUnimed = async () => renderToStaticMarkup(await DashboardPage()).includes('href="/unimed"');
    expect(await hasUnimed()).toBe(false);
    await sql.rows(`INSERT INTO "UnimedUserAccess" ("id", "tenantId", "userId", "active", "updatedAt") VALUES ('f-grant', $1, 'f-operator', true, now())`, [TENANT]);
    expect(await hasUnimed()).toBe(true);
    await sql.rows(`UPDATE "UnimedUserAccess" SET "active" = false WHERE "id" = 'f-grant'`);
    expect(await hasUnimed()).toBe(false);
  });
});

describe("trava distribuída do reajuste", () => {
  it("ocupa duas vagas, recusa a terceira e libera ao terminar", async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => {
      release = resolve;
    });
    let started = 0;
    const slow = () =>
      runWithReajusteProcessingSlot(async () => {
        started += 1;
        await hold;
        return "ok";
      });
    const running = [slow(), slow()];
    await vi.waitFor(() => expect(started).toBe(2));
    expect(await runWithReajusteProcessingSlot(async () => "não")).toEqual({ status: "busy" });
    release();
    expect(await Promise.all(running)).toEqual([
      { status: "acquired", value: "ok" },
      { status: "acquired", value: "ok" },
    ]);
    expect(await runWithReajusteProcessingSlot(async () => 1)).toEqual({ status: "acquired", value: 1 });
  });

  it("deixa a operação protegida consultar e abrir a própria transação no banco", async () => {
    const result = await runWithReajusteProcessingSlot(async () => {
      const tenant = await db.orm.public.Tenant.select("slug").first({ id: TENANT });
      return db.transaction(async tx => [tenant?.slug, (await tx.orm.public.Tenant.select("slug").first({ id: TENANT }))?.slug]);
    });
    expect(result).toEqual({ status: "acquired", value: ["ferias-db", "ferias-db"] });
  });
});

describe("leitura de férias", () => {
  it("mantém linhas, valores, datas e a revisão da base completa", async () => {
    const at = "2026-09-02 12:00:00";
    const run = (text: string) => sql.rows(text.replaceAll("$T", `'${TENANT}'`).replaceAll("$AT", `'${at}'`));
    await run(`INSERT INTO "UnimedCompetency" ("id","tenantId","year","month","status","updatedAt")
               VALUES ('f-comp',$T,2026,9,'ACTIVE',$AT), ('f-prev',$T,2026,8,'PREVIOUS',$AT)`);
    await run(`INSERT INTO "UnimedImportBatch" ("id","tenantId","competencyId","idempotencyKey","status","publishedAt","updatedAt")
               VALUES ('f-batch-prev',$T,'f-prev','prev','PUBLISHED',$AT,$AT), ('f-batch-loan',$T,'f-comp','loan','PUBLISHED',NULL,$AT),
                      ('f-batch-staged',$T,'f-comp','staged','STAGED',NULL,$AT)`);
    await run(`INSERT INTO "UnimedImportSourceResult" ("id","batchId","source","fileCount","rowCount","checksum")
               VALUES ('f-src-i','f-batch-prev','INVOICES',1,2,NULL), ('f-src-b','f-batch-prev','BENEFICIARIES',1,2,'b'),
                      ('f-src-l','f-batch-loan','PAYROLL_LOANS',1,1,'l'), ('f-src-s','f-batch-staged','BENEFICIARIES',1,9,'s')`);
    await run(`INSERT INTO "UnimedImportSnapshot" ("id","tenantId","competencyId","source","checksum","rowCount","payload","updatedAt")
               VALUES ('f-snap-i',$T,'f-prev','INVOICES','i',2,'{}',$AT), ('f-snap-b',$T,'f-prev','BENEFICIARIES','b',2,'{}',$AT)`);
    await run(`INSERT INTO "UnimedBranch" ("id","tenantId","code","name","cnpj","updatedAt") VALUES ('f-branch',$T,'01','Matriz','00000000000100',$AT)`);
    await run(`INSERT INTO "UnimedBeneficiary" ("id","tenantId","competencyId","branchId","holderId","sourceKey","registration","fullName","cpf","category","birthDate","planCode","updatedAt")
               VALUES ('f-person-a',$T,'f-prev','f-branch',NULL,'p1','100','Pessoa Sintética','00000000000','HOLDER','1990-03-01','P1',$AT),
                      ('f-person-b',$T,'f-prev',NULL,'f-person-a','p2',NULL,'Dependente Sintético',NULL,'DEPENDENT',NULL,NULL,$AT)`);
    await run(`INSERT INTO "UnimedInvoiceItem" ("id","tenantId","competencyId","branchId","beneficiaryId","sourceKey","beneficiaryName","holderName","category","itemDescription","amount")
               VALUES ('f-invoice-a',$T,'f-prev','f-branch','f-person-a','i1','Pessoa Sintética',NULL,'HOLDER','Mensalidade',1234.50),
                      ('f-invoice-b',$T,'f-prev',NULL,NULL,'i2','Dependente Sintético','Pessoa Sintética','DEPENDENT','Aditivo',-0.05)`);
    await run(`INSERT INTO "UnimedPayrollLoan" ("id","tenantId","competencyId","beneficiaryId","sourceKey","sourceRow","competence","cpfNormalized","registration","employeeName","contractNumber","installmentAmount","startCompetence","endCompetence","bankCode","bankName","companyCnpj","updatedAt")
               VALUES ('f-loan',$T,'f-comp',NULL,'l1',2,'2026-09','00000000000','100','Pessoa Sintética','C1',100.00,'2026-01','2027-01','001','Banco','00000000000100',$AT)`);
    await run(`INSERT INTO "UnimedAgeBracket" ("id","tenantId","code","label","minAge","maxAge","sortOrder","updatedAt") VALUES ('f-age',$T,'A','Faixa A',0,99,1,$AT)`);
    await run(`INSERT INTO "UnimedPlanPriceVersion" ("id","tenantId","ageBracketId","planCode","employeeAmount","companyAmount","validFrom","validTo","updatedAt")
               VALUES ('f-price-a',$T,'f-age','P1',0.10,1000.00,'2026-09-01','2026-09-01',$AT),
                      ('f-price-b',$T,'f-age','P2',20.00,0,'2026-01-01',NULL,$AT),
                      ('f-price-old',$T,'f-age','P1',1,1,'2025-01-01','2026-08-31',$AT)`);
    await run(`INSERT INTO "UnimedBillingSetting" ("id","tenantId","closure","ageBracketSnapshot","validFrom","updatedAt")
               VALUES ('f-billing',$T,'OPEN','[{"code":"A","label":"Histórica","minAge":0,"maxAge":58,"sortOrder":1}]','2026-09-01',$AT)`);

    const { revision, ...snapshot } = await readFeriasSnapshot(TENANT, "2026-09");
    expect(snapshot).toMatchInlineSnapshot(`
      {
        "beneficiaries": [
          {
            "birthDate": "1990-03-01",
            "branchCode": "01",
            "branchId": "f-branch",
            "branchLabel": "01 - Matriz",
            "category": "HOLDER",
            "cpf": "00000000000",
            "fullName": "Pessoa Sintética",
            "holderId": null,
            "id": "f-person-a",
            "planCode": "P1",
            "registration": "100",
          },
          {
            "birthDate": null,
            "branchCode": undefined,
            "branchId": null,
            "branchLabel": undefined,
            "category": "DEPENDENT",
            "cpf": null,
            "fullName": "Dependente Sintético",
            "holderId": "f-person-a",
            "id": "f-person-b",
            "planCode": null,
            "registration": null,
          },
        ],
        "branches": [
          {
            "cnpj": "00000000000100",
            "code": "01",
          },
        ],
        "invoices": [
          {
            "amount": "1234.50",
            "beneficiaryId": "f-person-a",
            "beneficiaryName": "Pessoa Sintética",
            "branchId": "f-branch",
            "category": "HOLDER",
            "holderName": null,
            "id": "f-invoice-a",
            "itemDescription": "Mensalidade",
          },
          {
            "amount": "-0.05",
            "beneficiaryId": null,
            "beneficiaryName": "Dependente Sintético",
            "branchId": null,
            "category": "DEPENDENT",
            "holderName": "Pessoa Sintética",
            "id": "f-invoice-b",
            "itemDescription": "Aditivo",
          },
        ],
        "loans": [
          {
            "bankCode": "001",
            "beneficiaryId": null,
            "companyCnpj": "00000000000100",
            "competence": "2026-09",
            "contractNumber": "C1",
            "cpfNormalized": "00000000000",
            "employeeName": "Pessoa Sintética",
            "endCompetence": "2027-01",
            "id": "f-loan",
            "installmentAmount": "100.00",
            "registration": "100",
            "startCompetence": "2026-01",
          },
        ],
        "prices": [
          {
            "ageBracket": {
              "code": "A",
              "label": "Histórica",
              "maxAge": 58,
              "minAge": 0,
              "sortOrder": 1,
            },
            "companyAmount": "1000.00",
            "employeeAmount": "0.10",
            "id": "f-price-a",
            "planCode": "P1",
            "updatedAt": 2026-09-02T12:00:00.000Z,
            "validFrom": "2026-09-01",
            "validTo": "2026-09-01",
          },
          {
            "ageBracket": {
              "code": "A",
              "label": "Histórica",
              "maxAge": 58,
              "minAge": 0,
              "sortOrder": 1,
            },
            "companyAmount": "0.00",
            "employeeAmount": "20.00",
            "id": "f-price-b",
            "planCode": "P2",
            "updatedAt": 2026-09-02T12:00:00.000Z,
            "validFrom": "2026-01-01",
            "validTo": null,
          },
        ],
        "sources": [
          {
            "competency": "2026-08",
            "fallback": true,
            "name": "Cadastro Unimed",
            "ready": true,
          },
          {
            "competency": "2026-08",
            "fallback": true,
            "name": "Fatura e coparticipação",
            "ready": true,
          },
          {
            "competency": "2026-09",
            "fallback": false,
            "name": "Consignado Digital",
            "ready": true,
          },
        ],
      }
    `);
    // A revisão é o hash do JSON das linhas, incluindo a ordem das chaves.
    expect(revision).toMatchInlineSnapshot(`"be7e6f806b0f91911ccdda61ccd170c324f3b1f8a814896892c4ce1edf0c86d0"`);
  });
});
