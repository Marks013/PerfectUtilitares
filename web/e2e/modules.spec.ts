import { expect, test, type Page } from "./fixtures";
import { waitForHydration } from "./hydration";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { calculateUnimed } from "../src/lib/unimed/calculation";
import type { UnimedCalculationInput } from "../src/lib/unimed/types";
import { loginAsAdmin } from "./admin-session";

const enabled = process.env.E2E_MUTATION === "1";
const adminEmail = process.env.ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD;
const mailCaptureUrl = process.env.E2E_RESEND_CAPTURE_URL;
const unimedAdminPassword = process.env.E2E_UNIMED_ADMIN_PASSWORD;
const unimedStandardPassword = process.env.E2E_UNIMED_STANDARD_PASSWORD;

async function login(page: Page) {
  await loginAsAdmin(page);
}

test.beforeEach(() => {
  test.skip(!enabled, "Module E2E runs only against an isolated database");
  test.skip(!adminEmail || !adminPassword, "Admin credentials are required");
});

test("presence event customization, private invitation and report work together", async ({
  page,
}) => {
  test.skip(process.env.EVENTS_ENABLED !== "true", "Events is temporarily disabled");
  test.setTimeout(120_000);
  await login(page);
  const origin = new URL(page.url()).origin;
  const reminderAt = new Date(Date.now() + 15 * 86_400_000);
  const retentionUntil = new Date(Date.now() + 210 * 86_400_000);
  const slug = `evento-e2e-${Date.now()}`;

  await page.goto("/admin/presencas");
  await expect(page.getByRole("heading", { name: "Convites", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Atualizar", exact: true })).toBeEnabled();
  const newEvent = page.getByRole("button", { name: "Novo evento", exact: true });
  if (await newEvent.isVisible()) await newEvent.click();
  const create = page.getByRole("form", { name: "Novo evento" });
  await create.getByLabel("Nome do evento", { exact: true }).fill("Celebração E2E");
  await create.getByRole("button", { name: "Estilo" }).click();
  await create.getByRole("button", { name: "Encontro", exact: true }).click();
  await create.getByRole("button", { name: "Opções" }).click();
  await create.getByLabel("Traje sugerido").fill("Esporte fino");
  await expect(page.getByLabel("Prévia do convite", { exact: true })).toContainText("Esporte fino");
  await create.getByLabel("Endereço curto").fill(slug);
  const creation = page.waitForResponse((response) =>
    response.url().endsWith("/api/admin/presencas") &&
    response.request().method() === "POST",
  );
  await create.getByRole("button", { name: "Criar evento" }).click();
  const created = await creation;
  expect(created.status()).toBe(201);
  const event = await created.json();
  await expect(page.getByRole("heading", { name: "Celebração E2E", level: 2 })).toBeVisible();
  await page.getByText("Meus eventos", { exact: true }).click();
  await expect(page.getByRole("button", { name: /Celebração E2E/, pressed: true })).toHaveCount(1);
  await page.getByText("Meus eventos", { exact: true }).click();
  await expect(page.getByLabel("Prévia do convite", { exact: true })).toContainText("Esporte fino");
  await expect(page.getByRole("combobox", { name: "Situação do evento" })).toHaveValue("DRAFT");
  await page.getByRole("button", { name: "Ampliar prévia" }).click();
  const preview = page.getByRole("dialog", { name: "Prévia ampliada" });
  await expect(preview).toContainText("Esporte fino");
  await page.keyboard.press("Escape");
  await expect(preview).not.toBeVisible();

  const guestCreated = await page.request.post(
    `/api/admin/presencas/${event.id}/convidados`,
    {
      headers: { origin },
      data: {
        name: "Convidada E2E",
        email: "convidada@example.test",
        guestSlug: "convidada-e2e",
        companionLimit: 2,
      },
    },
  );
  expect(guestCreated.status()).toBe(201);
  const guest = await guestCreated.json();
  expect(guest.invitationUrl).toContain(
    `/presenca/${slug}/convidada-e2e#c_`,
  );
  expect(guest.shortUrl).toMatch(/\/p\/p_[A-Za-z0-9_-]{16}$/);
  expect(new URL(guest.shortUrl).origin).toBe(origin);

  const categoryCreated = await page.request.post(
    `/api/admin/presencas/${event.id}/categorias-presentes`,
    {
      headers: { origin },
      data: { name: "Cozinha", emoji: "🍳" },
    },
  );
  expect(categoryCreated.status()).toBe(201);
  const category = await categoryCreated.json();

  const markedGift = await page.request.post(
    `/api/admin/presencas/${event.id}/presentes`,
    {
      headers: { origin },
      data: {
        title: "Jogo de panelas",
        emoji: "🍲",
        reservedManually: true,
      },
    },
  );
  expect(markedGift.status()).toBe(201);
  const markedGiftData = await markedGift.json();
  const movedGift = await page.request.patch(
    `/api/admin/presencas/${event.id}/presentes/${markedGiftData.id}`,
    {
      headers: { origin },
      data: { categoryId: category.id },
    },
  );
  expect(movedGift.status()).toBe(200);
  expect((await movedGift.json()).categoryId).toBe(category.id);

  const linkedGift = await page.request.post(
    `/api/admin/presencas/${event.id}/presentes`,
    {
      headers: { origin },
      data: {
        title: "Liquidificador",
        emoji: "🥤",
        categoryId: category.id,
        reservedByGuestId: guest.id,
      },
    },
  );
  expect(linkedGift.status()).toBe(201);

  const configured = await page.request.patch(
    `/api/admin/presencas/${event.id}`,
    {
      headers: { origin },
      data: {
        status: "PUBLISHED",
        theme: {
          preset: "GARDEN",
          cover: "WEDDING",
          accent: "GREEN",
          welcomeTitle: "Vamos celebrar juntos",
          dressCode: "Esporte fino",
          signature: "Com carinho, os anfitriões",
          layout: "PORTRAIT",
        },
        reminderAt: reminderAt.toISOString(),
        retentionUntil: retentionUntil.toISOString(),
      },
    },
  );
  expect(configured.status()).toBe(200);

  const report = await page.request.get(
    `/api/admin/presencas/${event.id}/relatorio?status=ALL`,
  );
  expect(report.status()).toBe(200);
  expect(report.headers()["content-type"]).toContain("text/csv");
  expect(await report.text()).toContain("Convidada E2E");

  await page.goto(guest.shortUrl);
  await expect(page.getByRole("heading", { name: "Celebração E2E" })).toBeVisible();
  await expect(page.getByText("Vamos celebrar juntos")).toBeVisible();
  await expect(page.getByText("Esporte fino")).toBeVisible();
  await expect(page.getByText("Com carinho, os anfitriões")).toBeVisible();
  await expect(page.getByText("Olá, Convidada E2E.")).toBeVisible();
  await expect(page.locator("header img")).toHaveAttribute(
    "src",
    /wedding\.webp/,
  );
  await expect(page.getByRole("heading", { name: "Cozinha" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Jogo de panelas" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Escolhido" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Liberar" })).toBeVisible();
  await expect(page.getByText("Você ainda não respondeu ao convite.")).toBeVisible();

  await page.getByRole("button", { name: "Adicionar adulto" }).click();
  await page
    .getByRole("button", { name: "Confirmar presença", exact: true })
    .click();
  await expect(page.getByText(/Presença confirmada para 1 pessoa/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Presença confirmada" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.getByRole("button", { name: "Desconfirmar presença" }).click();
  await expect(page.getByText("Sua presença está desconfirmada.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Presença desconfirmada" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test("disabled Events blocks access and hides the administrator menu", async ({ page }) => {
  test.skip(process.env.EVENTS_ENABLED === "true", "Events is explicitly enabled");
  await login(page);
  await page.goto("/admin/usuarios");
  await expect(page.getByRole("navigation", { name: "Administração", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Convites e eventos", exact: true })).toHaveCount(0);
  for (const path of ["/admin/presencas", "/api/admin/presencas", "/presenca/teste/convidado", "/p/teste", "/api/webhooks/resend"]) {
    const response = await page.request.get(path);
    expect(response.status()).toBe(503);
    expect(await response.json()).toMatchObject({ code: "EVENTS_DISABLED" });
  }
});

test("password reset reaches the isolated email transport", async ({ page }) => {
  test.skip(!mailCaptureUrl, "Isolated email capture is required");
  await page.goto("/login");
  await fetch(mailCaptureUrl!, { method: "DELETE" });
  const origin = new URL(page.url()).origin;
  const response = await page.request.post("/api/password-reset/request", {
    headers: { origin },
    data: { email: adminEmail },
  });
  expect(response.status()).toBe(200);

  await expect
    .poll(async () => {
      const messages = await fetch(mailCaptureUrl!).then((result) => result.json());
      return messages.length;
    })
    .toBe(1);

  const messages = await fetch(mailCaptureUrl!).then((result) => result.json());
  expect(messages[0]).toMatchObject({
    from: "Perfect E2E <no-reply@example.test>",
    to: adminEmail,
  });
  expect(messages[0].html).toContain("/convite/");
});

test("photo endpoint processes real image bytes and dimensions", async ({ page }) => {
  await login(page);
  const origin = new URL(page.url()).origin;
  const source = await sharp({
    create: {
      width: 32,
      height: 48,
      channels: 3,
      background: { r: 40, g: 120, b: 200 },
    },
  })
    .png()
    .toBuffer();

  const response = await page.request.post("/api/fotos/processar", {
    headers: { origin },
    multipart: {
      file: { name: "portrait.png", mimeType: "image/png", buffer: source },
      format: "jpeg",
      quality: "90",
    },
  });
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("image/jpeg");

  const output = await response.body();
  const metadata = await sharp(output).metadata();
  expect(metadata).toMatchObject({ format: "jpeg", width: 354, height: 472 });
  const { data: borderPixel } = await sharp(output)
    .extract({ left: 20, top: 2, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  expect(Math.max(...borderPixel)).toBeLessThan(20);

  const reprocessed = await page.request.post("/api/fotos/processar", {
    headers: { origin },
    multipart: {
      file: { name: "portrait.png", mimeType: "image/png", buffer: source },
      format: "png",
      quality: "82",
      brightness: "1.1",
      contrast: "0.9",
      addBorder: "false",
    },
  });
  expect(reprocessed.status()).toBe(200);
  const reprocessedMetadata = await sharp(await reprocessed.body()).metadata();
  expect(reprocessedMetadata).toMatchObject({
    format: "png",
    width: 354,
    height: 472,
  });

  const batch = await page.request.post("/api/fotos/lote", {
    headers: { origin },
    multipart: {
      files: { name: "portrait-a.png", mimeType: "image/png", buffer: source },
      format: "jpeg",
      quality: "88",
    },
  });
  expect(batch.status()).toBe(200);
  expect(batch.headers()["content-type"]).toBe("application/zip");
  expect((await batch.body()).byteLength).toBeGreaterThan(0);
});

test("Jornada opens validation directly and preserves administrative tabs", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/dashboard");
  const entry = page.getByRole("link", { name: "Validador de Jornada", exact: true });
  if (!await entry.isVisible()) await page.getByRole("button", { name: "Menu", exact: true }).click();
  await entry.click();
  await expect(page).toHaveURL(/\/jornada\/validar(?:\?|$)/, { timeout: 30_000 });
  const tabs = page.getByRole("navigation", { name: "Ferramentas de Jornada" });
  await expect(page.getByRole("heading", { name: "Validar jornada", exact: true })).toBeVisible();
  await expect(tabs).toHaveCount(0);
  await loginAsAdmin(page);
  await page.goto("/jornada/validar");
  for (const name of ["Validar", "Regras", "Códigos", "Histórico"]) {
    await expect(tabs.getByRole("link", { name, exact: true })).toBeVisible();
  }
  await expect(tabs.getByRole("link", { name: "Validar", exact: true })).toHaveAttribute("aria-current", "page");
  await tabs.getByRole("link", { name: "Regras", exact: true }).click();
  // The isolated development server compiles this route on its first visit.
  await expect(page).toHaveURL(/\/jornada\/regras(?:\?|$)/, { timeout: 30_000 });
  await expect(tabs.getByRole("link", { name: "Regras", exact: true })).toHaveAttribute("aria-current", "page");
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ["Validar", "Regras", "Códigos", "Histórico"]) {
    await expect(tabs.getByRole("link", { name, exact: true })).toBeVisible();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("salary adjustment uses its own standard lock and keeps dark contrast", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(
    !unimedAdminPassword || !unimedStandardPassword,
    "Isolated Unimed passwords are required",
  );
  await page.setExtraHTTPHeaders({ "x-forwarded-for": "203.0.113.77" });
  await page.goto("/dashboard");
  await expect(
    page.getByRole("link", { name: "Reajuste", exact: true }),
  ).toBeVisible();
  await page.goto("/reajuste-salarial");
  await expect(page).toHaveURL(/\/reajuste-salarial\/acesso(?:\?|$)/);
  await expect(
    page.getByRole("heading", { name: "Reajuste salarial", exact: true }),
  ).toBeVisible();

  const origin = new URL(page.url()).origin;
  const lockedGeneration = await page.request.post(
    "/api/reajuste-salarial/gerar",
    {
      headers: { origin },
      multipart: { percentage: "4,42" },
    },
  );
  expect(lockedGeneration.status()).toBe(401);

  const adminPasswordAttempt = await page.request.post(
    "/api/reajuste-salarial/access/session",
    {
      headers: { origin },
      data: { password: unimedAdminPassword },
    },
  );
  expect(adminPasswordAttempt.status()).toBe(401);

  const unlock = await page.request.post(
    "/api/reajuste-salarial/access/session",
    {
      headers: { origin },
      data: { password: unimedStandardPassword },
    },
  );
  expect(unlock.status()).toBe(200);
  await page.goto("/reajuste-salarial");
  await expect(
    page.getByRole("heading", {
      name: "Antecipação e Reajuste Salarial",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Competências da antecipação", exact: true }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Reajuste Salarial", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Relação de empregados FPRE131", exact: true }),
  ).toBeVisible();

  const visualAudit = await page.evaluate(() => {
    function luminance(color: string) {
      const channels = color
        .match(/[\d.]+/g)
        ?.slice(0, 3)
        .map(Number)
        .map((value) => {
          const normalized = value / 255;
          return normalized <= 0.03928
            ? normalized / 12.92
            : ((normalized + 0.055) / 1.055) ** 2.4;
        });
      if (!channels || channels.length !== 3) return 0;
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    }
    function contrast(foreground: string, background: string) {
      const lighter = Math.max(luminance(foreground), luminance(background));
      const darker = Math.min(luminance(foreground), luminance(background));
      return (lighter + 0.05) / (darker + 0.05);
    }
    const heading = document.querySelector("h1");
    const hero = heading?.closest("header");
    const headingStyle = heading ? getComputedStyle(heading) : null;
    const heroStyle = hero ? getComputedStyle(hero) : null;
    const pureWhitePanels = [...document.querySelectorAll("main *")].filter(
      (element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.width * rect.height > 1_000 &&
          getComputedStyle(element).backgroundColor === "rgb(255, 255, 255)"
        );
      },
    ).length;
    return {
      heroContrast:
        headingStyle && heroStyle
          ? contrast(headingStyle.color, heroStyle.backgroundColor)
          : 0,
      pureWhitePanels,
    };
  });
  expect(visualAudit.heroContrast).toBeGreaterThanOrEqual(4.5);
  expect(visualAudit.pureWhitePanels).toBe(0);

  const revokedSession = page.waitForResponse((response) =>
    response.url().endsWith("/api/reajuste-salarial/access/session") &&
    response.request().method() === "DELETE",
  );
  await page.getByRole("button", {
    name: "Bloquear módulo de reajuste salarial",
  }).click();
  expect((await revokedSession).status()).toBe(200);
  await expect(page).toHaveURL(/\/reajuste-salarial\/acesso(?:\?|$)/);
});

test("Unimed unlock creates a real session and reads configuration", async ({
  page,
}) => {
  // The isolated runner compiles these four routes on first access.
  if (process.env.E2E_MUTATION === "1") test.setTimeout(120_000);
  test.skip(!unimedAdminPassword, "Isolated Unimed password is required");
  await page.goto("/unimed/acesso");
  const origin = new URL(page.url()).origin;
  const unlock = await page.request.post("/api/unimed/access/session", {
    headers: { origin },
    data: { password: unimedAdminPassword },
  });
  expect(unlock.status()).toBe(200);

  const configuration = await page.request.get("/api/unimed/configuration");
  expect(configuration.status()).toBe(200);
  await expect(configuration.json()).resolves.toMatchObject({
    ageBrackets: expect.any(Array),
    planPrices: expect.any(Array),
    addonPrices: expect.any(Array),
    reasons: expect.any(Array),
  });

  const navigation = await page.goto("/unimed/configuracoes");
  expect(navigation?.status()).toBe(200);
  await expect(page.locator("body")).not.toContainText(
    "Digite a senha do modulo Unimed para continuar",
  );
});

test("Unimed calculates a manual dependent from birth and inclusion dates", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!unimedAdminPassword, "Isolated Unimed password is required");
  await page.goto("/unimed/acesso");
  const origin = new URL(page.url()).origin;
  const unlock = await page.request.post("/api/unimed/access/session", {
    headers: { origin },
    data: { password: unimedAdminPassword },
  });
  expect(unlock.status()).toBe(200);

  const calculationRequests: Array<Record<string, unknown>> = [];
  const documentRequests: Array<Record<string, unknown>> = [];
  let documentStatusPolls = 0;
  await page.route("**/api/unimed/beneficiaries?**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        beneficiaries: [
          {
            id: "beneficiary-e2e",
            registration: "4954",
            fullName: "Titular E2E",
            cpf: "12345678901",
            birthDate: "1990-01-01",
            inclusionDate: "2026-08-01",
            category: "HOLDER",
            relationship: null,
            planCode: "01",
            planName: "Unimed",
            accommodation: "Enfermaria",
            hasAddon: false,
            branch: { code: "MATRIZ", name: "Matriz" },
            pricing: {
              status: "RESOLVED",
              age: 36,
              ageBracketCode: "34-38",
              planCode: "01",
              companyAmount: "210.00",
              employeeAmount: "61.26",
            },
            dependents: [],
          },
        ],
        pricingContext: {
          referenceDate: "2026-08-20",
          dataCompetency: { year: 2026, month: 8 },
          billingClosure: "OPEN",
          addonPrices: [{ code: "FUNERAL", label: "Funeral", amount: "6.12" }],
        },
      }),
    });
  });
  await page.route("**/api/unimed/calculation", async (route) => {
    const request = route.request().postDataJSON() as Record<string, unknown>;
    calculationRequests.push(request);
    const manualDependents = request.manualDependents as Array<{
      clientId: string;
      birthDate: string;
      inclusionDate?: string;
      hasAddon: boolean;
    }>;
    const officialInput = {
      reasonCode: Number(request.reasonCode),
      exclusionDate: String(request.exclusionDate),
      planEnrollmentDate: String(request.planEnrollmentDate),
      billingClosure: "OPEN",
      holder: {
        invoicePlanAmount: 210,
        payrollPlanAmount: 61.26,
        addonAmount: 0,
      },
      dependents: manualDependents.map((dependent) => ({
        clientId: dependent.clientId,
        planEnrollmentDate:
          dependent.inclusionDate ?? String(request.planEnrollmentDate),
        invoicePlanAmount: 150.5,
        addonAmount: dependent.hasAddon ? 6.12 : 0,
      })),
    } satisfies UnimedCalculationInput;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        calculation: calculateUnimed(officialInput),
        officialInput,
        payrollLoans: null,
      }),
    });
  });
  await page.route("**/api/unimed/documents**", async (route) => {
    if (route.request().method() === "POST") {
      documentRequests.push(
        route.request().postDataJSON() as Record<string, unknown>,
      );
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          job: { id: "unimed-document-e2e", progress: 0, status: "QUEUED" },
        }),
      });
      return;
    }
    documentStatusPolls += 1;
    if (documentStatusPolls <= 2) {
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          job: {
            id: "unimed-document-e2e",
            progress: documentStatusPolls === 1 ? 25 : 70,
            status: "RUNNING",
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/pdf",
      body: Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF"),
    });
  });

  await page.goto("/unimed");
  await waitForHydration(page.locator("#unimed-reason"), page.getByLabel("Pesquisar beneficiário"));
  await page.locator("#unimed-reason").selectOption("1");
  await page.locator("#unimed-enrollment").fill("2026-08-01");
  await page.locator("#unimed-exclusion").fill("2026-08-20");
  await page.getByLabel("Pesquisar beneficiário").fill("4954");
  await page.getByRole("button", { name: "Buscar agora" }).click();
  await page.getByRole("button", { name: /Titular E2E/ }).click();
  await page.locator("summary").filter({ hasText: /^Valores e dependentes$/ }).click();
  await page.getByRole("button", { name: "Adicionar dependente" }).click();

  const manualDependent = page.locator("details").last();
  await manualDependent.locator("summary").click();
  await manualDependent.getByLabel("Nome").fill("Dependente manual E2E");
  await manualDependent.getByLabel("CPF").fill("11144477735");
  await manualDependent.getByLabel("Data de nascimento").fill("2010-01-01");
  await manualDependent.getByLabel("Inclusão no plano").fill("2026-08-10");
  await manualDependent.getByLabel("Acessório Funeral").check();

  await expect
    .poll(() => calculationRequests.at(-1))
    .toMatchObject({
      reasonCode: 1,
      planEnrollmentDate: "2026-08-01",
      manualDependents: [
        {
          fullName: "Dependente manual E2E",
          birthDate: "2010-01-01",
          inclusionDate: "2026-08-10",
          hasAddon: true,
        },
      ],
    });
  await page.waitForTimeout(900);
  expect(calculationRequests.length).toBeLessThanOrEqual(3);
  expect(documentRequests).toHaveLength(0);
  await expect(
    page.getByRole("button", { name: "Recalcular exclusão" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Imprimir duas vias" }),
  ).toBeEnabled();
  const documentButton = page.getByRole("button", {
    name: "Gerar documento obrigatório",
  });
  const popupPromise = page.waitForEvent("popup");
  await documentButton.click();
  const documentPopup = await popupPromise;
  await expect.poll(() => documentRequests.length).toBe(1);
  await expect
    .poll(async () => {
      const label = await page
        .locator('button[aria-busy="true"]')
        .textContent();
      return Number(label?.match(/\((\d+)%\)/)?.[1] ?? 0);
    })
    .toBeGreaterThan(1);
  expect(documentRequests[0]).toMatchObject({
    dependentIds: [],
    manualDependents: [
      {
        fullName: "Dependente manual E2E",
        cpf: "11144477735",
      },
    ],
    reasonCode: 1,
  });
  await expect(
    page.getByRole("button", { name: "Imprimir duas vias" }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Abrir PDF em nova aba" }),
  ).toBeVisible();
  await expect(
    documentPopup.locator('iframe[title="RN-561 - Titular E2E.pdf"]'),
  ).toHaveAttribute("src", /^blob:/);
  const downloadPromise = documentPopup.waitForEvent("download");
  await documentPopup.getByRole("link", {
    name: "Baixar PDF — RN-561 - Titular E2E.pdf",
    exact: true,
  }).click();
  expect((await downloadPromise).suggestedFilename()).toBe("RN-561 - Titular E2E.pdf");
});

test("PDF merge persists, queues, processes and downloads a valid result", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await login(page);
  const origin = new URL(page.url()).origin;
  const create = await page.request.post("/api/pdf/jobs", {
    headers: { origin },
    data: { operation: "MERGE" },
  });
  expect(create.status()).toBe(201);
  const created = await create.json();
  const jobId = created.job.id;

  try {
    const pages = [];
    for (const [index, label] of ["first", "second"].entries()) {
      const document = await PDFDocument.create();
      document.addPage([320, 240]).drawText(`E2E ${label}`, {
        x: 40,
        y: 180,
      });
      const input = Buffer.from(await document.save());
      const upload = await page.request.post(
        `/api/pdf/jobs/${jobId}/files`,
        {
          headers: {
            origin,
            "content-type": "application/pdf",
            "content-length": String(input.length),
            "x-file-name": encodeURIComponent(`${index + 1}-${label}.pdf`),
          },
          data: input,
        },
      );
      expect(upload.status()).toBe(201);
      const uploaded = await upload.json();
      pages.push({
        id: `page-${index + 1}`,
        artifactId: uploaded.artifactId,
        sourcePage: 1,
        rotation: 0,
      });
    }

    const organized = await page.request.patch(
      `/api/pdf/jobs/${jobId}`,
      {
        headers: { origin },
        data: { manifest: { version: 1, pages }, annotations: [] },
      },
    );
    expect(organized.status()).toBe(200);

    const queued = await page.request.post(`/api/pdf/jobs/${jobId}/queue`, {
      headers: { origin },
    });
    expect([200, 202]).toContain(queued.status());

    let job:
      | {
          status: string;
          artifacts: Array<{ id: string; kind: string }>;
        }
      | undefined;
    await expect
      .poll(
        async () => {
          const response = await page.request.get(`/api/pdf/jobs/${jobId}`);
          expect(response.status()).toBe(200);
          job = (await response.json()).job;
          return job?.status;
        },
        { timeout: 90_000, intervals: [250, 500, 1_000] },
      )
      .toBe("SUCCEEDED");

    const output = job?.artifacts.find((artifact) => artifact.kind === "OUTPUT");
    expect(output).toBeTruthy();
    const download = await page.request.get(
      `/api/pdf/jobs/${jobId}/outputs/${output!.id}`,
    );
    expect(download.status()).toBe(200);
    const merged = await PDFDocument.load(await download.body());
    expect(merged.getPageCount()).toBe(2);
  } finally {
    const cleanup = await page.request.delete(`/api/pdf/jobs/${jobId}`, {
      headers: { origin },
    });
    expect(cleanup.status()).toBe(204);
  }
});

test("PDF automatic compression queues and returns a valid document", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await login(page);
  const origin = new URL(page.url()).origin;
  const create = await page.request.post("/api/pdf/jobs", {
    headers: { origin },
    data: { operation: "COMPRESS", options: { quality: "BALANCED" } },
  });
  expect(create.status()).toBe(201);
  const created = await create.json();
  const jobId = created.job.id;

  try {
    const document = await PDFDocument.create();
    const pageOne = document.addPage([595, 842]);
    for (let line = 0; line < 80; line += 1) {
      pageOne.drawText(`PerfectUtilitares E2E compression line ${line + 1}`, {
        x: 40,
        y: 800 - line * 9,
        size: 7,
      });
    }
    const input = Buffer.from(await document.save());
    const upload = await page.request.post(`/api/pdf/jobs/${jobId}/files`, {
      headers: {
        origin,
        "content-type": "application/pdf",
        "content-length": String(input.length),
        "x-file-name": encodeURIComponent("automatic-compression.pdf"),
      },
      data: input,
    });
    expect(upload.status()).toBe(201);

    const queued = await page.request.post(`/api/pdf/jobs/${jobId}/queue`, {
      headers: { origin },
    });
    expect([200, 202]).toContain(queued.status());

    let job:
      | {
          status: string;
          artifacts: Array<{ id: string; kind: string }>;
        }
      | undefined;
    await expect
      .poll(
        async () => {
          const response = await page.request.get(`/api/pdf/jobs/${jobId}`);
          expect(response.status()).toBe(200);
          job = (await response.json()).job;
          return job?.status;
        },
        { timeout: 90_000, intervals: [250, 500, 1_000] },
      )
      .toBe("SUCCEEDED");

    const output = job?.artifacts.find((artifact) => artifact.kind === "OUTPUT");
    expect(output).toBeTruthy();
    const download = await page.request.get(
      `/api/pdf/jobs/${jobId}/outputs/${output!.id}`,
    );
    expect(download.status()).toBe(200);
    expect(download.headers()["content-type"]).toContain("application/pdf");
    const compressed = await PDFDocument.load(await download.body());
    expect(compressed.getPageCount()).toBe(1);
  } finally {
    const cleanup = await page.request.delete(`/api/pdf/jobs/${jobId}`, {
      headers: { origin },
    });
    expect(cleanup.status()).toBe(204);
  }
});
