import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures";
import { waitForHydration } from "./hydration";
import { createDatabase } from "../src/lib/db";
import { requireRecord } from "../src/lib/db-errors";
import { toDbDecimal } from "../src/lib/db-values";

test("manual dependent calculates through the real API without a beneficiary base for the exclusion month", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const password = process.env.E2E_UNIMED_ADMIN_PASSWORD;
  const databaseUrl = process.env.DATABASE_URL;
  test.skip(!password || !databaseUrl, "Requires the isolated E2E runner");
  // The runner derives the database name and its synthetic administrator from the same run ID.
  const run = /^e2e-general-([a-z0-9]+)-([a-f0-9]{16})@example\.test$/.exec(process.env.ADMIN_EMAIL ?? "");
  const target = databaseUrl && URL.canParse(databaseUrl) ? new URL(databaseUrl) : null;
  if (
    process.env.E2E_MUTATION !== "1" ||
    process.env.E2E_SUITE_PHASE !== "general" ||
    !run ||
    !target?.hostname ||
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    target.pathname !== "/perfectutilitares_e2e_general_" + run[1] + "_" + run[2]
  ) {
    throw new Error("This fixture only runs in the disposable E2E database.");
  }
  const db = createDatabase({ DATABASE_URL: databaseUrl });
  const tables = db.orm.public;
  const id = randomUUID();
  const holderId = `holder-${id}`;
  try {
    const tenant = requireRecord(await tables.Tenant.select("id").first({ slug: "principal" }));
    await tables.UnimedCompetency.create({ id, tenantId: tenant.id, year: 2026, month: 9, status: "ACTIVE" });
    await tables.UnimedBeneficiary.create({
      id: holderId,
      tenantId: tenant.id,
      competencyId: id,
      sourceKey: id,
      registration: "987650",
      fullName: "Titular sintético manual",
      cpf: "52998224725",
      category: "HOLDER",
      planCode: id,
      inclusionDate: "2022-08-01",
      birthDate: null,
      hasAddon: true,
    });
    await tables.UnimedAgeBracket.create({
      id,
      tenantId: tenant.id,
      code: id,
      label: "27 anos",
      minAge: 27,
      maxAge: 27,
      sortOrder: 9000,
    });
    await tables.UnimedPlanPriceVersion.createAll([
      {
        id: `aug-${id}`,
        tenantId: tenant.id,
        ageBracketId: id,
        planCode: id,
        companyAmount: toDbDecimal(310),
        employeeAmount: toDbDecimal(310),
        validFrom: "2026-08-01",
        validTo: "2026-08-31",
      },
      {
        id: `sep-${id}`,
        tenantId: tenant.id,
        ageBracketId: id,
        planCode: id,
        companyAmount: toDbDecimal(341),
        employeeAmount: toDbDecimal(341),
        validFrom: "2026-09-01",
      },
    ]);
    await tables.UnimedBillingSetting.create({
      id,
      tenantId: tenant.id,
      closure: "AUTOMATIC_DAY_25",
      closingDay: 25,
      validFrom: "2026-08-01",
    });
    await page.goto("/unimed/acesso");
    expect(
      (
        await page.request.post("/api/unimed/access/session", {
          headers: { origin: new URL(page.url()).origin },
          data: { password },
        })
      ).status(),
    ).toBe(200);
    await page.goto("/unimed");
    await waitForHydration(page.locator("#unimed-reason"), page.getByLabel("Pesquisar beneficiário"));
    await page.locator("#unimed-reason").selectOption("1");
    await page.locator("#unimed-exclusion").fill("2026-08-26");
    await page.getByLabel("Pesquisar beneficiário").fill("Titular sintético manual");
    await page.getByRole("button", { name: "Buscar agora" }).click();
    await page.getByRole("button", { name: /Titular sintético manual/ }).click();
    await page
      .locator("summary")
      .filter({ hasText: /^Valores e dependentes$/ })
      .click();
    await page.getByRole("button", { name: "Adicionar dependente" }).click();
    const manual = page.locator("details").last();
    if ((await manual.getAttribute("open")) === null) await manual.locator("summary").click();
    await manual.getByLabel("Nome", { exact: true }).fill("Dependente sintético manual");
    await manual.getByLabel("CPF").fill("11144477735");
    await manual.getByLabel("Inclusão no plano", { exact: true }).fill("2026-08-13");
    const calculated = page.waitForResponse(
      response => response.url().endsWith("/api/unimed/calculation") && response.request().postDataJSON()?.manualDependents?.[0]?.birthDate === "1999-02-23",
    );
    await manual.getByLabel("Data de nascimento").fill("1999-02-23");
    const response = await calculated;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({
      calculation: {
        invoiceTotal: "310.00",
        usedProrata: "140.00",
        currentCompetencyRefund: "170.00",
        nextCompetencyRefund: "341.00",
        dependentUsage: [{ usedDays: 14 }],
      },
    });
    await expect(manual.getByLabel("Valor da tabela", { exact: true })).toHaveValue("310,00");
    await expect(page.getByRole("alert", { name: "Não foi possível concluir" })).toHaveCount(0);
    await manual.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("manual-real-api.png") });
    await page.getByRole("button", { name: "Limpar formulário" }).click();
    await expect(page.locator("#unimed-exclusion")).toHaveValue("");
    await expect(page.getByText("Dependente sintético manual", { exact: true })).toHaveCount(0);

    // The latest imported base may be newer than the requested exclusion date.
    await tables.UnimedCompetency.where({ id }).updateAll({ month: 10 });
    await tables.UnimedBeneficiary.where({ id: holderId }).updateAll({ birthDate: "1999-02-23", hasAddon: false });
    await page.locator("#unimed-reason").selectOption("5");
    await page.locator("#unimed-exclusion").fill("2026-09-30");
    await page.getByLabel("Pesquisar beneficiário").fill("Titular sintético manual");
    await page.getByRole("button", { name: "Buscar agora" }).click();
    const resigned = page.waitForResponse(result => result.url().endsWith("/api/unimed/calculation") && result.request().postDataJSON()?.reasonCode === 5);
    await page.getByRole("button", { name: /Titular sintético manual/ }).click();
    const resignationResponse = await resigned;
    expect(resignationResponse.status()).toBe(200);
    expect(await resignationResponse.json()).toMatchObject({
      calculation: {
        invoiceTotal: "341.00",
        usedProrata: "341.00",
        currentCompetencyRefund: "0.00",
        nextCompetencyRefund: "341.00",
      },
    });
    await expect(page.getByRole("alert", { name: "Não foi possível concluir" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("resignation-newer-base.png") });
  } finally {
    await tables.UnimedPlanPriceVersion.where(price => price.id.in([`aug-${id}`, `sep-${id}`])).deleteAll();
    await tables.UnimedAgeBracket.where({ id }).deleteAll();
    await tables.UnimedBillingSetting.where({ id }).deleteAll();
    await tables.UnimedBeneficiary.where({ id: holderId }).deleteAll();
    await tables.UnimedCompetency.where({ id }).deleteAll();
    await db.close();
  }
});
