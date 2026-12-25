import type { Request } from "@playwright/test";
import sharp from "sharp";
import { loginAsAdmin } from "./admin-session";
import { expect, type Page, test } from "./fixtures";
import { waitForHydration } from "./hydration";

const enabled = process.env.E2E_MUTATION === "1";

test.beforeEach(() => {
  test.skip(!enabled, "Presence E2E runs only against an isolated database");
  test.skip(process.env.EVENTS_ENABLED !== "true", "Events is temporarily disabled");
});

type Sent = { method: string; path: string; body: Record<string, unknown> | null };

/** Every write the page sends to the presence API, in order. */
function recordWrites(page: Page) {
  const sent: Sent[] = [];
  page.on("request", (request: Request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" || !/^\/api\/(admin\/presencas|presenca)/.test(url.pathname)) return;
    const binary = url.pathname.endsWith("/capas");
    sent.push({ method: request.method(), path: url.pathname, body: binary || !request.postData() ? null : request.postDataJSON() });
  });
  return {
    async next(method: string, path: RegExp) {
      await expect.poll(() => sent.some(item => item.method === method && path.test(item.path)), { message: `${method} ${path}` }).toBe(true);
      return sent.splice(
        sent.findIndex(item => item.method === method && path.test(item.path)),
        1,
      )[0];
    },
  };
}

function confirmDialog(page: Page, label: string) {
  return page.getByRole("alertdialog").getByRole("button", { name: label, exact: true }).click();
}

async function createEvent(page: Page, title: string, slug: string) {
  const origin = new URL(page.url()).origin;
  const startsAt = new Date(Date.now() + 40 * 86_400_000);
  const response = await page.request.post("/api/admin/presencas", {
    headers: { origin },
    data: {
      title,
      eventSlug: slug,
      startsAt: startsAt.toISOString(),
      confirmationDeadline: new Date(startsAt.getTime() - 86_400_000).toISOString(),
      status: "DRAFT",
    },
  });
  expect(response.status()).toBe(201);
  return (await response.json()) as { id: string };
}

async function openEvent(page: Page, title: string) {
  await page.getByText("Meus eventos", { exact: true }).click();
  await page.getByRole("button", { name: new RegExp(title) }).click();
  await expect(page.getByRole("heading", { name: title, level: 2 })).toBeVisible();
}

test("administrator flows send the same data: event, templates, guests, gifts and public answers", async ({ page }) => {
  test.setTimeout(240_000);
  await loginAsAdmin(page);
  const writes = recordWrites(page);
  const stamp = Date.now();
  const title = `Festa ${stamp}`;
  const slug = `festa-${stamp}`;
  const events = /^\/api\/admin\/presencas$/;
  const one = /^\/api\/admin\/presencas\/c[^/]+$/;

  await page.goto("/admin/presencas");
  await expect(page.getByRole("heading", { name: "Convites", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Atualizar", exact: true })).toBeEnabled();
  const newEvent = page.getByRole("button", { name: "Novo evento", exact: true });
  if (await newEvent.isVisible()) await newEvent.click();

  const create = page.getByRole("form", { name: "Novo evento" });
  await waitForHydration(create.getByLabel("Nome do evento", { exact: true }));
  await create.getByLabel("Nome do evento", { exact: true }).fill(title);
  await create.getByLabel("Saudação").fill("Venha celebrar");
  await create.getByLabel("Mensagem do convite").fill("Uma noite para lembrar.");
  await create.getByLabel("Data e hora do evento").fill("2027-05-20T19:30");
  await create.getByLabel("Confirmar até").fill("2027-05-10T18:00");
  await create.getByLabel("Local", { exact: true }).fill("Salão Azul");
  await create.getByLabel("Endereço", { exact: true }).fill("Rua das Flores, 10");
  await create.getByLabel("Assinatura").fill("Com carinho");
  await create.getByRole("button", { name: "Estilo" }).click();
  await create.getByRole("button", { name: "Encontro", exact: true }).click();
  await create.getByRole("button", { name: "Opções" }).click();
  await create.getByLabel("Traje sugerido").fill("Esporte fino");
  await create.getByLabel("Mostrar endereço no Google Maps").check();
  await create.getByLabel("Oferecer confirmação pelo WhatsApp").check();
  await create.getByLabel("WhatsApp do organizador").fill("55 44 99999-0000");
  await expect(create.getByLabel("WhatsApp do organizador")).toHaveValue("5544999990000");
  await create.getByLabel("Endereço curto").fill(slug);

  // A client rule sends the person to the page that has the problem, without a request.
  await create.getByRole("button", { name: "Conteúdo" }).click();
  await create.getByLabel("Confirmar até").fill("2027-06-01T18:00");
  await create.getByRole("button", { name: "Criar evento" }).click();
  await expect(create.getByRole("alert")).toHaveText("Escolha um prazo de confirmação até o início do evento.");
  await create.getByLabel("Confirmar até").fill("2027-05-10T18:00");
  await create.getByRole("button", { name: "Criar evento" }).click();

  const created = await writes.next("POST", events);
  expect(created.body).toMatchObject({
    title,
    eventSlug: slug,
    description: "Uma noite para lembrar.",
    startsAt: "2027-05-20T22:30:00.000Z",
    confirmationDeadline: "2027-05-10T21:00:00.000Z",
    venueName: "Salão Azul",
    venueAddress: "Rua das Flores, 10",
    reminderAt: null,
    retentionUntil: null,
    timeZone: "America/Sao_Paulo",
    status: "DRAFT",
    theme: {
      preset: "ELEGANT",
      cover: "KITCHEN_TEA",
      accent: "PLUM",
      layout: "PORTRAIT",
      welcomeTitle: "Venha celebrar",
      signature: "Com carinho",
      dressCode: "Esporte fino",
      showMap: true,
      whatsappPhone: "5544999990000",
    },
  });
  await expect(page.getByRole("status").filter({ hasText: "Rascunho criado." })).toBeVisible();
  await expect(page.getByRole("heading", { name: title, level: 2 })).toBeVisible();

  // Editing sends only what changed; a background refresh must not wipe what is being typed.
  const editor = page.getByRole("form", { name: "Editar convite" });
  await expect(editor.getByRole("button", { name: "Salvo" })).toBeDisabled();
  await editor.getByRole("button", { name: "Conteúdo" }).click();
  await editor.getByLabel("Nome do evento", { exact: true }).fill(`${title} editada`);
  await expect(page.getByRole("combobox", { name: "Situação do evento" })).toBeDisabled();
  await page.getByRole("button", { name: "Atualizar", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Eventos atualizados." })).toBeVisible();
  await expect(editor.getByLabel("Nome do evento", { exact: true })).toHaveValue(`${title} editada`);
  await editor.getByRole("button", { name: "Salvar alterações" }).click();
  expect((await writes.next("PATCH", one)).body).toEqual({ title: `${title} editada` });
  await expect(page.getByRole("status").filter({ hasText: "Alterações salvas." })).toBeVisible();
  await expect(page.getByRole("heading", { name: `${title} editada`, level: 2 })).toBeVisible();
  await expect(editor.getByRole("button", { name: "Salvo" })).toBeDisabled();

  // Company templates.
  await editor.getByRole("button", { name: "Estilo" }).click();
  await editor.getByText("Meus modelos").click();
  const models = /\/api\/admin\/presencas\/modelos$/;
  await editor.getByRole("button", { name: "Salvar como novo modelo" }).click();
  await expect(editor.getByRole("alert")).toHaveText("Dê ao modelo um nome com pelo menos duas letras.");
  await editor.getByLabel("Nome do modelo").fill(`Modelo ${stamp}`);
  await editor.getByLabel("Incluir textos, local e contato do WhatsApp").check();
  await editor.getByRole("button", { name: "Salvar como novo modelo" }).click();
  const savedModel = (await writes.next("POST", models)).body;
  expect(savedModel?.name).toBe(`Modelo ${stamp}`);
  expect(savedModel?.content).toBeTruthy();
  await expect(editor.getByText("Modelo salvo na biblioteca da empresa.")).toBeVisible();
  await expect(editor.getByLabel("Modelo salvo").locator("option:checked")).toHaveText(`Modelo ${stamp}`);
  await editor.getByRole("button", { name: "Atualizar este modelo" }).click();
  await confirmDialog(page, "Substituir");
  const replaced = (await writes.next("PATCH", models)).body;
  expect(Object.keys(replaced ?? {}).sort()).toEqual(expect.arrayContaining(["id", "name", "updatedAt"]));
  await expect(editor.getByText("Modelo salvo na biblioteca da empresa.")).toBeVisible();
  await editor.getByRole("button", { name: "Excluir modelo" }).click();
  await confirmDialog(page, "Excluir modelo");
  expect(Object.keys((await writes.next("DELETE", models)).body ?? {}).sort()).toEqual(["id", "updatedAt"]);
  await expect(editor.getByText("Modelo excluído.")).toBeVisible();
  // Reopening the library reads it again: another administrator may have changed it.
  await editor.getByRole("button", { name: "Conteúdo" }).click();
  await editor.getByRole("button", { name: "Estilo" }).click();
  const reread = page.waitForRequest(request => request.method() === "GET" && models.test(request.url()), { timeout: 10_000 });
  await editor.getByText("Meus modelos").click();
  await reread;

  // Cover photo.
  const photo = await sharp({ create: { width: 900, height: 600, channels: 3, background: "#7c3aed" } })
    .png()
    .toBuffer();
  await editor.getByLabel("Arquivo de capa").setInputFiles({ name: "capa.png", mimeType: "image/png", buffer: photo });
  await expect(editor.getByText("Foto na prévia.")).toBeVisible();
  await editor.getByRole("button", { name: "Salvar alterações" }).click();
  const themed = (await writes.next("PATCH", one)).body as { theme: { coverPhotoId?: string } };
  expect(themed.theme.coverPhotoId).toBeTruthy();
  await expect(page.getByRole("status").filter({ hasText: "Alterações salvas." })).toBeVisible();

  // Guests.
  await page.getByRole("button", { name: "Convidados", exact: true }).click();
  const addGuest = page.getByRole("region", { name: "Adicionar convidado" });
  await addGuest.getByLabel("Nome").fill("Joana D'Ávila");
  await addGuest.getByLabel("E-mail (opcional)").fill("joana@example.test");
  await page.route("**/api/admin/presencas/*/convidados", route => route.abort("connectionrefused"), { times: 1 });
  await addGuest.getByRole("button", { name: "Gerar convite" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Falha de conexão." })).toBeVisible();
  await expect(addGuest.getByLabel("Nome")).toHaveValue("Joana D'Ávila");
  await writes.next("POST", /\/convidados$/);
  // The re-read after the invite is slow: whatever is typed next must survive it.
  let releaseReads = () => {};
  const readsHeld = new Promise<void>(resolve => {
    releaseReads = resolve;
  });
  const reads = /\/api\/admin\/presencas(\/[^/?]+|\?limit=\d+)$/;
  await page.route(reads, async route => {
    if (route.request().method() === "GET") await readsHeld;
    await route.fallback();
  });
  await addGuest.getByRole("button", { name: "Gerar convite" }).click();
  expect((await writes.next("POST", /\/convidados$/)).body).toEqual({ name: "Joana D'Ávila", email: "joana@example.test", guestSlug: "joana-d-avila" });
  await expect(page.getByRole("textbox", { name: "Link privado do convite" })).toHaveValue(/\/p\/p_/);
  await expect(addGuest.getByLabel("Nome")).toHaveValue("");
  await addGuest.getByLabel("Nome").fill("Próximo convidado");
  releaseReads();
  await expect(addGuest.getByRole("button", { name: "Gerar convite" })).toBeEnabled();
  await expect(addGuest.getByLabel("Nome")).toHaveValue("Próximo convidado");
  await addGuest.getByLabel("Nome").fill("");
  await page.unroute(reads);

  const list = page.getByRole("region", { name: "Lista de convidados" });
  const row = list.getByRole("listitem").filter({ hasText: "Joana" });
  await row.getByText("Editar convite").click();
  await row.getByLabel("Nome").fill("Joana Ávila");
  await row.getByLabel("Identificação do link").fill("Joana Ávila!");
  await row.getByRole("button", { name: "Salvar convite" }).click();
  const guestPath = /\/convidados\/[^/]+$/;
  expect((await writes.next("PATCH", guestPath)).body).toEqual({ name: "Joana Ávila", email: "joana@example.test", guestSlug: "joana-avila" });
  await expect(row.getByText("Joana Ávila", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Não participará", exact: true }).click();
  expect((await writes.next("PATCH", guestPath)).body).toEqual({ rsvpStatus: "DECLINED" });
  await row.getByRole("button", { name: "Aguardar resposta" }).click();
  expect((await writes.next("PATCH", guestPath)).body).toEqual({ rsvpStatus: "PENDING" });
  await row.getByRole("button", { name: "Renovar link" }).click();
  await confirmDialog(page, "Renovar link");
  await writes.next("POST", /\/renovar-link$/);
  await expect(page.getByRole("textbox", { name: "Link privado do convite" })).toHaveValue(/\/p\/p_/);

  // Publish and send.
  await page.getByRole("combobox", { name: "Situação do evento" }).selectOption("PUBLISHED");
  await confirmDialog(page, "Publicar");
  expect((await writes.next("PATCH", one)).body).toEqual({ status: "PUBLISHED" });
  await list.getByRole("button", { name: "Selecionar pendentes com e-mail" }).click();
  await list.getByRole("button", { name: "Enviar selecionados" }).click();
  await confirmDialog(page, "Confirmar envio");
  const delivery = (await writes.next("POST", /\/entregas$/)).body as { requestId: string; guestIds: string[] };
  expect(delivery.requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(delivery.guestIds).toHaveLength(1);
  await expect(page.getByRole("status").filter({ hasText: "1 convite enviado." })).toBeVisible();
  await expect(list.getByText("0 de até 50 selecionados")).toBeVisible();

  // Gifts and categories.
  await page.getByRole("button", { name: "Presentes", exact: true }).click();
  const gifts = page.getByRole("region", { name: "Lista de presentes" });
  const categories = /\/categorias-presentes$/;
  const giftPath = /\/presentes\/[^/]+$/;
  await gifts.getByText("Categorias", { exact: true }).click();
  for (const name of ["Cozinha", "Quarto"]) {
    await gifts.getByRole("button", { name: "Nova categoria" }).click();
    await gifts.getByLabel("Nome da categoria").fill(name);
    await gifts.getByLabel("Ícone").selectOption(name === "Cozinha" ? "🍳" : "🛏️");
    await gifts.getByRole("button", { name: "Criar categoria" }).click();
    expect((await writes.next("POST", categories)).body).toEqual({ name, emoji: name === "Cozinha" ? "🍳" : "🛏️" });
    await expect(gifts.getByText("Categoria adicionada.")).toBeVisible();
    await expect(gifts.getByRole("button", { name: "Nova categoria" })).toBeFocused();
  }
  await gifts.getByRole("button", { name: "Mover Quarto para cima" }).click();
  expect((await writes.next("PATCH", categories)).body?.orderedIds).toHaveLength(2);
  await expect(gifts.getByText("Ordem das categorias atualizada.")).toBeVisible();

  await gifts.getByRole("button", { name: "Novo presente" }).click();
  await gifts.getByLabel("Nome do presente").fill("Panelas");
  await gifts.getByLabel("Disponibilidade").selectOption("UNLIMITED");
  await gifts.getByRole("button", { name: "Adicionar presente" }).click();
  expect((await writes.next("POST", /\/presentes$/)).body).toEqual({
    categoryId: null,
    emoji: "🎁",
    title: "Panelas",
    description: "",
    externalUrl: null,
    quantity: null,
    reservedManually: false,
    reservedByGuestId: null,
    active: true,
  });
  await expect(gifts.getByText("Presente adicionado.")).toBeVisible();
  await expect(gifts.getByRole("button", { name: "Novo presente" })).toBeFocused();

  await gifts.getByRole("button", { name: "Editar Panelas" }).click();
  await gifts.getByLabel("Disponibilidade").selectOption("LIMITED");
  await gifts.getByLabel("Quantidade", { exact: true }).fill("3");
  await gifts.getByLabel("Link (opcional)").fill("https://example.test/panelas");
  await gifts.getByLabel("Descrição (opcional)").fill("Antiaderente");
  await gifts.getByRole("button", { name: "Salvar presente" }).click();
  expect((await writes.next("PATCH", giftPath)).body).toEqual({
    categoryId: null,
    emoji: "🎁",
    title: "Panelas",
    description: "Antiaderente",
    externalUrl: "https://example.test/panelas",
    quantity: 3,
  });
  await expect(gifts.getByText("0 de 3 · 3 disponíveis")).toBeVisible();

  await gifts.getByRole("button", { name: "Ocultar Panelas" }).click();
  expect((await writes.next("PATCH", giftPath)).body).toEqual({ active: false });
  await gifts.getByRole("button", { name: "Exibir Panelas" }).click();
  expect((await writes.next("PATCH", giftPath)).body).toEqual({ active: true });
  await gifts.getByRole("button", { name: "Editar Panelas" }).click();
  await gifts.locator('select[name="reservation"]').selectOption("MARKED");
  await gifts.getByRole("button", { name: "Salvar presente" }).click();
  expect((await writes.next("PATCH", giftPath)).body).toMatchObject({ reservedManually: true, reservedByGuestId: null });
  await gifts.getByRole("button", { name: "Liberar Panelas" }).click();
  await confirmDialog(page, "Liberar");
  expect((await writes.next("PATCH", giftPath)).body).toEqual({ clearReservation: true });
  await expect(gifts.getByText("Escolhas liberadas.")).toBeVisible();

  await gifts.getByRole("button", { name: "Novo presente" }).click();
  await gifts.getByLabel("Nome do presente").fill("Lençol");
  await gifts.locator('select[name="categoryId"]').selectOption({ label: "🛏️ Quarto" });
  await gifts.getByRole("button", { name: "Adicionar presente" }).click();
  expect((await writes.next("POST", /\/presentes$/)).body).toMatchObject({ title: "Lençol", quantity: 1 });
  await gifts.getByRole("button", { name: "Excluir Lençol" }).click();
  await confirmDialog(page, "Excluir");
  await writes.next("DELETE", giftPath);
  await gifts.getByRole("button", { name: "Excluir a categoria Cozinha" }).click();
  await confirmDialog(page, "Excluir");
  await writes.next("DELETE", /\/categorias-presentes\/[^/]+$/);
  await expect(gifts.getByText("Categoria excluída.")).toBeVisible();

  // Public invitation: the guest answers and picks a gift.
  await page.getByRole("button", { name: "Convidados", exact: true }).click();
  await row.getByText("Editar convite").click();
  await row.getByRole("button", { name: "Renovar link" }).click();
  await confirmDialog(page, "Renovar link");
  const link = await page.getByRole("textbox", { name: "Link privado do convite" }).inputValue();
  const guest = await page.context().browser()?.newContext();
  if (!guest) throw new Error("Browser unavailable");
  const invitation = await guest.newPage();
  const answers = recordWrites(invitation);
  await invitation.goto(link);
  await expect(invitation.getByRole("heading", { name: `${title} editada` })).toBeVisible();
  const addAdult = invitation.getByRole("button", { name: "Adicionar adulto" });
  await waitForHydration(addAdult);
  await addAdult.click();
  await addAdult.click();
  await invitation.getByRole("button", { name: "Adicionar criança" }).click();

  // A refresh that brings new data keeps the numbers the guest is still choosing.
  const eventId =
    created.path &&
    ((await page.request.get("/api/admin/presencas?limit=200").then(r => r.json())) as { id: string; eventSlug: string }[]).find(
      item => item.eventSlug === slug,
    )?.id;
  const origin = new URL(page.url()).origin;
  const renamed = await page.request.patch(`/api/admin/presencas/${eventId}`, { headers: { origin }, data: { title: `${title} final` } });
  expect(renamed.status()).toBe(200);
  await invitation.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
  await expect(invitation.getByRole("heading", { name: `${title} final` })).toBeVisible({ timeout: 40_000 });
  await expect(invitation.getByLabel("2 adultos")).toBeVisible();
  await expect(invitation.getByLabel("1 crianças")).toBeVisible();

  const confirmation = /\/confirmacao$/;
  await invitation.getByRole("button", { name: "Confirmar presença", exact: true }).click();
  expect((await answers.next("PATCH", confirmation)).body).toEqual({ status: "CONFIRMED", adultCount: 2, childCount: 1 });
  await expect(invitation.getByText("Presença confirmada.", { exact: true })).toBeVisible();
  await expect(invitation.getByRole("button", { name: "Presença confirmada" })).toBeDisabled();
  await invitation.getByRole("button", { name: "Desconfirmar presença" }).click();
  expect((await answers.next("PATCH", confirmation)).body).toEqual({ status: "DECLINED", adultCount: 0, childCount: 0 });
  await expect(invitation.getByLabel("0 adultos")).toBeVisible();

  await invitation.route("**/presentes/*/reserva", route => route.abort("connectionrefused"), { times: 1 });
  await invitation.getByRole("button", { name: "Escolher" }).click();
  await expect(invitation.getByText("A conexão falhou. Verifique sua internet e tente novamente.")).toBeVisible();
  await invitation.getByRole("button", { name: "Escolher" }).click();
  await expect(invitation.getByText("Presente reservado para você.")).toBeVisible();
  await expect(invitation.getByText("Sua escolha", { exact: true })).toBeVisible();
  await invitation.getByRole("button", { name: "Liberar" }).click();
  await expect(invitation.getByText("Reserva cancelada. O presente está disponível.")).toBeVisible();
  await guest.close();

  // Delete the event.
  await page.getByRole("combobox", { name: "Situação do evento" }).selectOption("ARCHIVED");
  await confirmDialog(page, "Alterar");
  expect((await writes.next("PATCH", one)).body).toEqual({ status: "ARCHIVED" });
  await page.getByRole("button", { name: "Resumo", exact: true }).click();
  await page.getByRole("button", { name: "Excluir evento" }).click();
  await confirmDialog(page, "Excluir definitivamente");
  await writes.next("DELETE", one);
  await expect(page.getByRole("status").filter({ hasText: "Evento excluído." })).toBeVisible();
});

test("a late answer for another event never replaces the one on screen", async ({ page }) => {
  test.setTimeout(90_000);
  await loginAsAdmin(page);
  const stamp = Date.now();
  const first = await createEvent(page, `Primeiro ${stamp}`, `primeiro-${stamp}`);
  await createEvent(page, `Segundo ${stamp}`, `segundo-${stamp}`);
  let release = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route(`**/api/admin/presencas/${first.id}`, async route => {
    await held;
    await route.continue().catch(() => undefined);
  });

  await page.goto("/admin/presencas");
  await expect(page.getByRole("button", { name: "Atualizar", exact: true })).toBeVisible();
  await openEvent(page, `Segundo ${stamp}`);
  await page.getByText("Meus eventos", { exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`Primeiro ${stamp}`) }).click();
  await expect(page.getByText("Carregando eventos…")).toBeVisible();
  await openEvent(page, `Segundo ${stamp}`);
  release();
  await page.waitForTimeout(1_000);
  await expect(page.getByRole("heading", { name: `Segundo ${stamp}`, level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { name: `Primeiro ${stamp}`, level: 2 })).toHaveCount(0);

  // A failed refresh keeps the event on screen and explains why.
  await page.route("**/api/admin/presencas?limit=*", route => route.abort("connectionrefused"), { times: 1 });
  await page.getByRole("button", { name: "Atualizar", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Falha de conexão." })).toBeVisible();
  await expect(page.getByRole("heading", { name: `Segundo ${stamp}`, level: 2 })).toBeVisible();
});

test("an event that fails to load appears by itself once the server answers", async ({ page }) => {
  test.setTimeout(90_000);
  await loginAsAdmin(page);
  const stamp = Date.now();
  const event = await createEvent(page, `Instável ${stamp}`, `instavel-${stamp}`);
  // The first read and its retry fail.
  await page.route(`**/api/admin/presencas/${event.id}`, route => route.abort("connectionrefused"), { times: 2 });
  await page.goto("/admin/presencas");
  await page.getByText("Meus eventos", { exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`Instável ${stamp}`) }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Falha de conexão." })).toBeVisible();
  await expect(page.getByRole("heading", { name: `Instável ${stamp}`, level: 2 })).toBeVisible({ timeout: 20_000 });
});
