/**
 * Administração de Presenças contra o banco real: compare-and-swap, escritas em lote, unicidade e datas. As expectativas são literais, foram registradas
 * com o Prisma 7 e devem continuar iguais depois da conversão.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { openSql } from "./db-test-support";
import { DAY, ORIGIN, startsAt, deadline, stamp, call, params, json, presenceFixture } from "./db-presence-support";

const actor = vi.hoisted(() => ({ id: "presence-admin", tenantId: "presence-tenant", skipCoverCheck: false }));
const mail = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: actor.id, tenantId: actor.tenantId, role: "ADMIN", status: "ACTIVE" } })) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock("@/lib/email/resend", () => ({ sendPresenceInvitationEmail: mail, sendPresenceReminderEmail: mail }));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));
// Permite chegar à chave estrangeira da capa, como numa limpeza simultânea.
vi.mock("@/lib/presence/cover-access", async original => {
  const real = await original<typeof import("@/lib/presence/cover-access")>();
  return { ...real, checkCover: async (tenantId: string, id?: string) => (actor.skipCoverCheck ? null : real.checkCover(tenantId, id)) };
});

import * as categoryRoute from "@/app/api/admin/presencas/[eventId]/categorias-presentes/[categoryId]/route";
import * as categoriesRoute from "@/app/api/admin/presencas/[eventId]/categorias-presentes/route";
import * as linkRoute from "@/app/api/admin/presencas/[eventId]/convidados/[guestId]/renovar-link/route";
import * as guestRoute from "@/app/api/admin/presencas/[eventId]/convidados/[guestId]/route";
import * as giftRoute from "@/app/api/admin/presencas/[eventId]/presentes/[giftId]/route";
import * as giftsRoute from "@/app/api/admin/presencas/[eventId]/presentes/route";
import * as reportRoute from "@/app/api/admin/presencas/[eventId]/relatorio/route";
import * as eventRoute from "@/app/api/admin/presencas/[eventId]/route";
import * as coversRoute from "@/app/api/admin/presencas/capas/route";
import * as templatesRoute from "@/app/api/admin/presencas/modelos/route";
import * as eventsRoute from "@/app/api/admin/presencas/route";
import * as guestCoverRoute from "@/app/api/presenca/[eventSlug]/[guestSlug]/capa/route";
import * as shortLinkRoute from "@/app/p/[code]/route";
import { exchangePresenceAccess } from "@/lib/presence/access";
import { releasePresenceGift, reservePresenceGift, updatePresenceConfirmation } from "@/lib/presence/mutations";
import { resolvePresenceSession } from "@/lib/presence/session";
import { readPresenceState } from "@/lib/presence/state";
import { getPresenceCookieName, hashPresenceSecret } from "@/lib/presence/tokens";

const fixture = presenceFixture(actor);
const { one, total, createEvent, createGuest, createGift, revision } = fixture;
const sql = { rows: fixture.rows };
const cuidV1 = z.cuid();

beforeAll(() => fixture.setup());
afterAll(() => fixture.teardown());
const patchGift = async (eventId: string, giftId: string, body: unknown) => json(await giftRoute.PATCH(call("PATCH", "/x", body), params({ eventId, giftId })));
const patchGuest = async (eventId: string, guestId: string, body: unknown) => json(await guestRoute.PATCH(call("PATCH", "/x", body), params({ eventId, guestId })));

async function uploadCover() {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
  const response = await coversRoute.POST(
    new Request(`${ORIGIN}/api/admin/presencas/capas`, { method: "POST", headers: { origin: ORIGIN, "content-type": "image/png" }, body: png }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

describe("eventos", () => {
  it("cria com cuid v1, atividade, datas em UTC e responde 409 ao endereço e à capa indisponíveis", async () => {
    const created = await createEvent("evento-criacao", { description: "", venueName: "Salão", theme: undefined });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({
      id: expect.any(String),
      eventSlug: "evento-criacao",
      title: "Formatura",
      startsAt: startsAt.toISOString(),
      confirmationDeadline: deadline.toISOString(),
      status: "PUBLISHED",
    });
    expect(cuidV1.safeParse(created.body.id).success).toBe(true);
    expect(
      await one(
        `SELECT "startsAt"::text AS starts, "retentionUntil"::text AS retention, "description", "venueName", "reminderAt", "coverPhotoId",
                "publicRevision", "timeZone", "createdById", "theme" ->> 'preset' AS preset,
                abs(extract(epoch FROM ("updatedAt" - (now() AT TIME ZONE 'UTC')))) < 60 AS utc
         FROM "PresenceEvent" WHERE "id" = $1`,
        [created.body.id],
      ),
    ).toEqual({
      starts: stamp(startsAt),
      retention: stamp(new Date(startsAt.getTime() + 180 * DAY)),
      description: null,
      venueName: "Salão",
      reminderAt: null,
      coverPhotoId: null,
      publicRevision: 0,
      timeZone: "America/Sao_Paulo",
      createdById: actor.id,
      preset: "CELEBRATION",
      utc: true,
    });
    expect(await sql.rows(`SELECT "action","entityType","actorUserId","entityId","guestId" FROM "PresenceActivity" WHERE "eventId" = $1`, [created.body.id])).toEqual([
      { action: "CREATE", entityType: "PresenceEvent", actorUserId: actor.id, entityId: null, guestId: null },
    ]);

    const duplicate = await createEvent("evento-criacao");
    expect([duplicate.status, duplicate.body.error.code]).toEqual([409, "EVENT_SLUG_EXISTS"]);
    actor.skipCoverCheck = true;
    const theme = { preset: "NIGHT", cover: "NONE", accent: "BLUE", welcomeTitle: null, coverPhotoId: "cmissingcover000000000000" };
    const lost = await createEvent("evento-sem-capa", { theme });
    actor.skipCoverCheck = false;
    expect([lost.status, lost.body.error.code]).toEqual([409, "COVER_NOT_AVAILABLE"]);
    expect(await total("PresenceEvent", `"eventSlug" = 'evento-sem-capa'`)).toBe(0);
  });

  it("edita com revisão, auditoria e validade dos links, e lista e detalha no mesmo formato", async () => {
    const { body: event } = await createEvent("evento-edicao", { description: "Antes", venueAddress: "Rua A" });
    const { body: standard } = await createGuest(event.id, "padrao");
    const manual = await createGuest(event.id, "manual");
    await sql.rows(`UPDATE "PresenceGuest" SET "accessExpiresAt" = '2099-01-01' WHERE "id" = $1`, [manual.body.id]);
    const moved = new Date(startsAt.getTime() + DAY);
    const before = await revision(event.id);

    const response = await eventRoute.PATCH(call("PATCH", "/x", { startsAt: moved.toISOString(), description: "" }), params({ eventId: event.id }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: event.id,
      eventSlug: "evento-edicao",
      title: "Formatura",
      startsAt: moved.toISOString(),
      confirmationDeadline: deadline.toISOString(),
      status: "PUBLISHED",
      publicRevision: before + 1,
      updatedAt: expect.any(String),
    });
    expect(await one(`SELECT "description","venueAddress","reminderProcessedAt" FROM "PresenceEvent" WHERE "id" = $1`, [event.id])).toEqual({
      description: null,
      venueAddress: "Rua A",
      reminderProcessedAt: null,
    });
    expect(await sql.rows(`SELECT "guestSlug","accessExpiresAt"::text AS expires FROM "PresenceGuest" WHERE "eventId" = $1 ORDER BY 1`, [event.id])).toEqual([
      { guestSlug: "manual", expires: "2099-01-01 00:00:00" },
      { guestSlug: standard.guestSlug, expires: stamp(new Date(moved.getTime() + DAY)) },
    ]);
    expect(await one(`SELECT "metadata","entityId" FROM "PresenceActivity" WHERE "eventId" = $1 AND "action" = 'UPDATE'`, [event.id])).toEqual({
      metadata: { status: "PUBLISHED" },
      entityId: event.id,
    });
    const taken = await eventRoute.PATCH(call("PATCH", "/x", { eventSlug: "evento-criacao" }), params({ eventId: event.id }));
    expect(((await taken.json()) as any).error.code).toBe("EVENT_SLUG_EXISTS");
    expect(await revision(event.id)).toBe(before + 1);

    const list = (await (await eventsRoute.GET(call("GET", "/api/admin/presencas?limit=1000"))).json()) as any[];
    expect(list.find(item => item.id === event.id)).toEqual({
      id: event.id,
      eventSlug: "evento-edicao",
      title: "Formatura",
      startsAt: moved.toISOString(),
      confirmationDeadline: deadline.toISOString(),
      status: "PUBLISHED",
      publicRevision: before + 1,
      _count: { guests: 2, gifts: 0 },
    });
  });

  it("detalha contagens, últimos envios, análises e exporta o CSV ordenado", async () => {
    const { body: event } = await createEvent("evento-detalhe");
    const { body: bia } = await createGuest(event.id, "bia", "bia@presence.invalid");
    const { body: ana } = await createGuest(event.id, "ana");
    await updatePresenceConfirmation({ eventId: event.id, guestId: bia.id }, { status: "CONFIRMED", adultCount: 2, childCount: 1 });
    const category = (await (await categoriesRoute.POST(call("POST", "/x", { name: "Cozinha" }), params({ eventId: event.id }))).json()) as any;
    const { body: cups } = await createGift(event.id, "Copos", { quantity: 2, categoryId: category.id });
    const { body: pans } = await createGift(event.id, "Panelas", { reservedByGuestId: bia.id });
    await reservePresenceGift({ eventId: event.id, guestId: bia.id }, cups.id);
    for (const [index, status] of ["SENT", "DELIVERED"].entries()) {
      await sql.rows(
        `INSERT INTO "PresenceDelivery" ("id","eventId","guestId","idempotencyKey","status","createdAt","updatedAt","providerStatus","sentAt")
         VALUES ($1,$2,$3,$1,$4::"PresenceDeliveryStatus",$5,$5,'delivered',$5)`,
        [`presence-detail-${index}`, event.id, bia.id, status, `2026-01-0${index + 1} 10:00:00`],
      );
    }

    const detail = (await (await eventRoute.GET(call("GET", "/x"), params({ eventId: event.id }))).json()) as any;
    expect(Object.keys(detail).sort()).toEqual(
      [
        ..."id eventSlug title description startsAt confirmationDeadline venueName venueAddress timeZone status theme".split(" "),
        ..."publicRevision reminderAt reminderProcessedAt retentionUntil createdAt updatedAt guests giftCategories gifts _count analytics".split(" "),
      ].sort(),
    );
    expect(detail._count).toEqual({ guests: 2, gifts: 2, deliveries: 2 });
    expect(detail.guests.map((guest: any) => [guest.id, guest._count, guest.deliveries.map((item: any) => item.status)])).toEqual([
      [ana.id, { reservedGifts: 0 }, []],
      [bia.id, { reservedGifts: 2 }, ["DELIVERED"]],
    ]);
    expect(detail.giftCategories).toEqual([{ id: category.id, name: "Cozinha", emoji: "🏠", position: 0, _count: { gifts: 1 } }]);
    expect(detail.gifts).toEqual([
      expect.objectContaining({ id: cups.id, categoryId: category.id, position: 0, reservedByGuest: { id: bia.id, name: "Pessoa bia" }, reservedCount: 1, availableCount: 1 }),
      expect.objectContaining({ id: pans.id, categoryId: null, position: 1, reservedByGuest: { id: bia.id, name: "Pessoa bia" }, reservedCount: 1 }),
    ]);
    expect(detail.gifts[0]).not.toHaveProperty("_count");
    expect(detail.analytics).toEqual({
      rsvp: { PENDING: 1, CONFIRMED: 1, DECLINED: 0, expectedAttendance: 3, adultsExpected: 2, childrenExpected: 1 },
      responseRate: 50,
      gifts: { active: 2, reserved: 2 },
      deliveries: { SENT: 1, DELIVERED: 1 },
    });

    const csv = await (await reportRoute.GET(call("GET", "/x?status=ALL"), params({ eventId: event.id }))).text();
    const lines = csv.split("\r\n").slice(1);
    expect(lines[0]).toBe('"Pessoa ana";"";"Aguardando";"0";"0";"0";"";"";"";"";"";"";""');
    expect(lines[1]).toMatch(
      /^"Pessoa bia";"bia@presence\.invalid";"Confirmado";"2";"1";"3";"[^"]+Z";"Copos \| Panelas";"Convite";"Entregue";"Entregue ao servidor de destino";"2026-01-02T10:00:00\.000Z";""$/,
    );
    const confirmed = await (await reportRoute.GET(call("GET", "/x?status=CONFIRMED"), params({ eventId: event.id }))).text();
    expect(confirmed.split("\r\n")).toHaveLength(2);

    const state = await readPresenceState({ eventId: event.id, guestId: bia.id });
    expect(state?.guest).toEqual({ guestSlug: "bia", name: "Pessoa bia", rsvpStatus: "CONFIRMED", adultCount: 2, childCount: 1, respondedAt: expect.any(String) });
    expect(state?.gifts).toEqual([
      {
        id: cups.id,
        categoryId: category.id,
        emoji: "🎁",
        title: "Copos",
        description: null,
        externalUrl: null,
        position: 0,
        quantity: 2,
        category: { id: category.id, name: "Cozinha", emoji: "🏠", position: 0 },
        reservedManually: false,
        reservedCount: 1,
        availableCount: 1,
        unlimited: false,
        reserved: false,
        reservedByMe: true,
      },
      expect.objectContaining({ id: pans.id, category: null, reservedCount: 1, reserved: true, reservedByMe: true }),
    ]);
    expect(await readPresenceState({ eventId: event.id, guestId: "cunknownguest000000000000" })).toBeNull();
  });
});

describe("modelos e capas", () => {
  it("grava NULL sem conteúdo, protege a versão aberta e traduz unicidade e chave estrangeira", async () => {
    const theme = { preset: "NIGHT", cover: "NONE", accent: "BLUE", welcomeTitle: null };
    const content = { description: "Festa", venueName: "Jardim", venueAddress: "Rua B" };
    const write = async (method: "POST" | "PATCH" | "DELETE", body: unknown) => {
      const response = await templatesRoute[method](call(method, "/x", body));
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const created = await write("POST", { name: "Jardim", theme, content: null });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ id: expect.any(String), name: "Jardim", theme: expect.objectContaining({ preset: "NIGHT" }), content: null, updatedAt: expect.any(String) });
    expect(await one(`SELECT "content" IS NULL AS empty FROM "PresenceInvitationTemplate" WHERE "id" = $1`, [created.body.id])).toEqual({ empty: true });
    expect((await write("POST", { name: "Jardim", theme, content })).body.error.code).toBe("TEMPLATE_EXISTS");

    const identity = { id: created.body.id, updatedAt: created.body.updatedAt };
    const racing = await Promise.all([1, 2, 3, 4].map(index => write("PATCH", { ...identity, name: `Versão ${index}`, theme, content })));
    expect(racing.map(result => result.status).sort()).toEqual([200, 409, 409, 409]);
    const saved = racing.find(result => result.status === 200)!.body;
    expect(saved.content).toEqual(content);
    expect((await write("DELETE", identity)).status).toBe(409);

    actor.skipCoverCheck = true;
    const coverTheme = { ...theme, coverPhotoId: "cmissingcover000000000000" };
    expect((await write("PATCH", { id: saved.id, updatedAt: saved.updatedAt, name: "Outra", theme: coverTheme, content })).body.error.code).toBe("COVER_NOT_AVAILABLE");
    expect((await write("POST", { name: "Outra", theme: coverTheme, content })).body.error.code).toBe("COVER_NOT_AVAILABLE");
    actor.skipCoverCheck = false;

    expect((await write("POST", { name: "Segundo", theme, content: null })).status).toBe(201);
    const list = (await (await templatesRoute.GET()).json()) as any[];
    expect(list.map(item => item.name)).toEqual(["Segundo", saved.name]);
    expect((await write("DELETE", { id: saved.id, updatedAt: saved.updatedAt })).body).toEqual({ deleted: true });
  });

  it("limita capas sem uso mesmo com envios simultâneos e devolve os mesmos bytes", async () => {
    const first = await uploadCover();
    expect(first.status).toBe(201);
    expect(cuidV1.safeParse(first.body.id).success).toBe(true);
    await sql.rows(
      `INSERT INTO "PresenceCoverPhoto" ("id","tenantId","bytes") SELECT 'presence-cover-' || n, $1, '\\x00'::bytea FROM generate_series(1, 21) AS n`,
      [actor.tenantId],
    );
    const racing = await Promise.all([1, 2, 3, 4].map(() => uploadCover()));
    expect(racing.map(result => result.status).sort()).toEqual([201, 201, 409, 409]);
    expect(racing.find(result => result.status === 409)!.body.error.code).toBe("COVER_PENDING_LIMIT");

    const stored = await one<{ bytes: Buffer }>(`SELECT "bytes" FROM "PresenceCoverPhoto" WHERE "id" = $1`, [first.body.id]);
    const image = await coversRoute.GET(call("GET", `/api/admin/presencas/capas?id=${first.body.id}`));
    expect(Buffer.from(await image.arrayBuffer())).toEqual(stored!.bytes);

    const theme = { preset: "NIGHT", cover: "NONE", accent: "BLUE", welcomeTitle: null, coverPhotoId: first.body.id };
    const { body: event } = await createEvent("evento-capa", { theme });
    const { body: guest } = await createGuest(event.id, "lia");
    const session = await (await shortLinkRoute.GET(call("GET", "/p/x"), params({ code: new URL(guest.shortUrl).pathname.split("/")[2]! }))).headers;
    const cookie = session.get("set-cookie")!.split(";")[0]!;
    const served = await guestCoverRoute.GET(
      new Request(`${ORIGIN}/x?id=${first.body.id}`, { headers: { cookie } }),
      params({ eventSlug: "evento-capa", guestSlug: "lia" }),
    );
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer())).toEqual(stored!.bytes);
    // Tema sem foto solta o vínculo.
    await eventRoute.PATCH(call("PATCH", "/x", { theme: { ...theme, coverPhotoId: undefined } }), params({ eventId: event.id }));
    expect(await one(`SELECT "coverPhotoId" FROM "PresenceEvent" WHERE "id" = $1`, [event.id])).toEqual({ coverPhotoId: null });
  });
});

describe("convidados e sessões", () => {
  it("é único por evento, revoga credenciais ao trocar o e-mail e não sobrescreve troca simultânea", async () => {
    const { body: event } = await createEvent("evento-convidados");
    const { body: ana, status } = await createGuest(event.id, "ana", " ANA@presence.invalid ");
    expect(status).toBe(201);
    expect(ana.email).toBe("ana@presence.invalid");
    const token = new URL(ana.invitationUrl).hash.slice(1);
    const stored = await one<any>(`SELECT "tokenHash","shortCodeHash","accessExpiresAt"::text AS expires FROM "PresenceGuest" WHERE "id" = $1`, [ana.id]);
    expect(stored).toEqual({
      tokenHash: hashPresenceSecret(token),
      shortCodeHash: hashPresenceSecret(new URL(ana.shortUrl).pathname.split("/")[2]!),
      expires: stamp(new Date(startsAt.getTime() + DAY)),
    });
    expect((await createGuest(event.id, "ana")).body.error.code).toBe("GUEST_EXISTS");
    expect((await createGuest(event.id, "ana-2", "ana@presence.invalid")).body.error.code).toBe("GUEST_EXISTS");
    expect(await sql.rows(`SELECT "action","entityType","actorUserId","guestId","eventId" FROM "PresenceActivity" WHERE "guestId" = $1`, [ana.id])).toEqual([
      { action: "CREATE", entityType: "PresenceGuest", actorUserId: actor.id, guestId: ana.id, eventId: event.id },
    ]);

    const session = await exchangePresenceAccess({ eventSlug: "evento-convidados", guestSlug: "ana", token });
    const request = new Request(`${ORIGIN}/x`, { headers: { cookie: `${session!.cookieName}=${session!.sessionToken}` } });
    await sql.rows(`UPDATE "PresenceGuestSession" SET "lastSeenAt" = '2020-01-01' WHERE "guestId" = $1`, [ana.id]);
    expect(await resolvePresenceSession(request, "evento-convidados", "ana")).toEqual({
      sessionId: expect.any(String),
      guestId: ana.id,
      eventId: event.id,
      eventStatus: "PUBLISHED",
      publicRevision: 0,
      confirmationOpen: true,
      expiresAt: session!.expiresAt,
    });
    expect((await one<any>(`SELECT "lastSeenAt" > '2025-01-01' AS touched FROM "PresenceGuestSession" WHERE "guestId" = $1`, [ana.id]))!.touched).toBe(true);
    // Uma sessão vencida do convidado é removida quando outra é criada.
    await sql.rows(`UPDATE "PresenceGuestSession" SET "expiresAt" = '2020-01-01' WHERE "guestId" = $1`, [ana.id]);
    await exchangePresenceAccess({ eventSlug: "evento-convidados", guestSlug: "ana", token });
    expect(await total("PresenceGuestSession", `"guestId" = $1`, [ana.id])).toBe(1);
    expect(await exchangePresenceAccess({ eventSlug: "outro", guestSlug: "ana", token })).toBeNull();

    for (const [index, deliveryStatus] of ["PENDING", "SENT"].entries()) {
      await sql.rows(
        `INSERT INTO "PresenceDelivery" ("id","eventId","guestId","idempotencyKey","status","providerMessageId","updatedAt")
         VALUES ($1,$2,$3,$1,$4::"PresenceDeliveryStatus",$5,now())`,
        [`presence-guest-${index}`, event.id, ana.id, deliveryStatus, index ? "provider-guest" : null],
      );
    }
    const renamed = await patchGuest(event.id, ana.id, { name: "Ana Maria", email: "ANA@presence.invalid" });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toEqual({
      id: ana.id,
      name: "Ana Maria",
      email: "ana@presence.invalid",
      guestSlug: "ana",
      rsvpStatus: "PENDING",
      adultCount: 0,
      childCount: 0,
      accessExpiresAt: new Date(startsAt.getTime() + DAY).toISOString(),
      tokenRevokedAt: null,
      respondedAt: null,
    });
    const before = await revision(event.id);
    const changed = await patchGuest(event.id, ana.id, { email: "nova@presence.invalid" });
    expect(changed.status).toBe(200);
    expect(changed.body.tokenRevokedAt).toEqual(expect.any(String));
    expect(await one(`SELECT "accessVersion","shortCodeHash","tokenHash" = $2 AS kept FROM "PresenceGuest" WHERE "id" = $1`, [ana.id, stored.tokenHash])).toEqual({
      accessVersion: 2,
      shortCodeHash: null,
      kept: false,
    });
    expect(await total("PresenceGuestSession", `"guestId" = $1 AND "revokedAt" IS NULL`, [ana.id])).toBe(0);
    expect(await sql.rows(`SELECT "status","lastErrorCode" FROM "PresenceDelivery" WHERE "guestId" = $1 ORDER BY "id"`, [ana.id])).toEqual([
      { status: "FAILED", lastErrorCode: "RECIPIENT_CHANGED" },
      { status: "SENT", lastErrorCode: null },
    ]);
    expect(await revision(event.id)).toBe(before + 1);
    expect(await total("PresenceActivity", `"guestId" = $1 AND "action" = 'UPDATE' AND "entityId" = $1`, [ana.id])).toBe(2);

    // Troca de e-mail confirmada por outra transação enquanto a edição aguarda a linha.
    for (const [current, concurrent] of [
      ["nova@presence.invalid", "intrusa@presence.invalid"],
      [null, "intrusa2@presence.invalid"],
    ]) {
      await sql.rows(`UPDATE "PresenceGuest" SET "email" = $2 WHERE "id" = $1`, [ana.id, current]);
      const other = await openSql();
      await other.rows("BEGIN");
      await other.rows(`UPDATE "PresenceGuest" SET "email" = $2 WHERE "id" = $1`, [ana.id, concurrent]);
      const pending = patchGuest(event.id, ana.id, { email: "final@presence.invalid" });
      await new Promise(resolve => setTimeout(resolve, 500));
      await other.rows("COMMIT");
      await other.close();
      const blocked = await pending;
      expect([blocked.status, blocked.body.error.code]).toEqual([409, "GUEST_CHANGED"]);
      expect(await one(`SELECT "email" FROM "PresenceGuest" WHERE "id" = $1`, [ana.id])).toEqual({ email: concurrent });
    }
    expect(await revision(event.id)).toBe(before + 1);

    await createGuest(event.id, "rui", "rui@presence.invalid");
    expect((await patchGuest(event.id, ana.id, { email: "rui@presence.invalid" })).body.error.code).toBe("GUEST_EXISTS");
    expect((await patchGuest(event.id, ana.id, { guestSlug: "rui" })).body.error.code).toBe("GUEST_EXISTS");

    const reissued = await linkRoute.POST(call("POST", "/x"), params({ eventId: event.id, guestId: ana.id }));
    const links = (await reissued.json()) as { invitationUrl: string; shortUrl: string };
    expect(await one(`SELECT "accessVersion","tokenHash","tokenRevokedAt" FROM "PresenceGuest" WHERE "id" = $1`, [ana.id])).toEqual({
      accessVersion: 3,
      tokenHash: hashPresenceSecret(new URL(links.invitationUrl).hash.slice(1)),
      tokenRevokedAt: null,
    });
    expect(await total("PresenceActivity", `"guestId" = $1 AND "action" = 'REISSUE_LINK'`, [ana.id])).toBe(1);
    const short = await shortLinkRoute.GET(call("GET", "/p/x"), params({ code: new URL(links.shortUrl).pathname.split("/")[2]! }));
    expect(short.headers.get("set-cookie")).toContain(getPresenceCookieName("evento-convidados", "ana"));

    const gone = await guestRoute.DELETE(call("DELETE", "/x"), params({ eventId: event.id, guestId: ana.id }));
    expect(gone.status).toBe(200);
    expect(await total("PresenceGuest", `"id" = $1`, [ana.id])).toBe(0);
    expect(await total("PresenceActivity", `"eventId" = $1 AND "action" = 'DELETE' AND "entityId" = $2`, [event.id, ana.id])).toBe(1);
    expect(await revision(event.id)).toBe(before + 2);
  });
});

describe("presentes e categorias", () => {
  it("numera em ordem mesmo com criações simultâneas, reordena e respeita a capacidade sob bloqueio", async () => {
    const { body: event } = await createEvent("evento-presentes");
    const eventId = event.id as string;
    const { body: ana } = await createGuest(eventId, "ana");
    const { body: bia } = await createGuest(eventId, "bia");
    const created = await Promise.all([1, 2, 3].map(index => createGift(eventId, `Item ${index}`)));
    expect(created.map(result => result.status)).toEqual([201, 201, 201]);
    expect(created.map(result => result.body.position).sort()).toEqual([0, 1, 2]);
    expect(await revision(eventId)).toBe(3);

    const orderedIds = created.map(result => result.body.id as string).reverse();
    const reordered = await giftsRoute.PATCH(call("PATCH", "/x", { orderedIds }), params({ eventId }));
    expect(await reordered.json()).toEqual({ reordered: 3 });
    expect((await sql.rows<any>(`SELECT "id" FROM "PresenceGift" WHERE "eventId" = $1 ORDER BY "position"`, [eventId])).map(row => row.id)).toEqual(orderedIds);
    expect(await revision(eventId)).toBe(4);
    const giftId = orderedIds[0]!;

    const reserved = await patchGift(eventId, giftId, { reservedByGuestId: ana.id });
    expect(reserved.status).toBe(200);
    expect(reserved.body).toMatchObject({ reservedByGuest: { id: ana.id, name: "Pessoa ana" }, reservedCount: 1, availableCount: 0, reservedManually: false });
    expect((await patchGift(eventId, giftId, { reservedByGuestId: ana.id })).status).toBe(200);
    expect(await total("PresenceGiftReservation", `"giftId" = $1`, [giftId])).toBe(1);
    expect((await patchGift(eventId, giftId, { reservedByGuestId: bia.id })).body.error.code).toBe("GIFT_CAPACITY_TOO_SMALL");
    const remove = () => giftRoute.DELETE(call("DELETE", "/x"), params({ eventId, giftId }));
    expect((await remove()).status).toBe(409);

    const cleared = await patchGift(eventId, giftId, { clearReservation: true, title: "Livre" });
    expect(cleared.body).toEqual(expect.objectContaining({ title: "Livre", reservedCount: 0, availableCount: 1, reservedAt: null }));
    expect(await one(`SELECT "version","reservedByGuestId" FROM "PresenceGift" WHERE "id" = $1`, [giftId])).toEqual({ version: 1, reservedByGuestId: null });
    expect((await patchGift(eventId, giftId, { reservedManually: true })).body.reservedAt).toEqual(expect.any(String));
    expect((await patchGift(eventId, giftId, { reservedManually: false })).body.reservedAt).toBeNull();
    // Sem nenhum campo a gravar, a resposta continua sendo o presente atual.
    const untouched = await patchGift(eventId, giftId, { clearReservation: false });
    expect([untouched.status, untouched.body.title, untouched.body.reservedCount]).toEqual([200, "Livre", 0]);
    expect((await remove()).status).toBe(200);
    expect(await total("PresenceGift", `"id" = $1`, [giftId])).toBe(0);

    // Duas pessoas e uma única unidade: só uma leva.
    const target = orderedIds[1]!;
    const race = await Promise.all([ana, bia].map(guest => reservePresenceGift({ eventId, guestId: guest.id }, target)));
    expect(race.map(result => result.ok).sort()).toEqual([false, true]);
    expect(race.find(result => !result.ok)).toEqual({ ok: false, code: "CONFLICT" });
    await patchGift(eventId, target, { quantity: null });
    const winner = race[0]!.ok ? ana : bia;
    const loser = race[0]!.ok ? bia : ana;
    expect((await reservePresenceGift({ eventId, guestId: loser.id }, target)).ok).toBe(true);
    const unchanged = await revision(eventId);
    expect(await reservePresenceGift({ eventId, guestId: loser.id }, target)).toEqual({ ok: true, value: { revision: unchanged } });
    expect(await releasePresenceGift({ eventId, guestId: winner.id }, target)).toEqual({ ok: true, value: { revision: unchanged + 1 } });
    expect(await one(`SELECT "version","reservedByGuestId","reservedAt" IS NOT NULL AS dated FROM "PresenceGift" WHERE "id" = $1`, [target])).toEqual({
      version: 3,
      reservedByGuestId: loser.id,
      dated: true,
    });
    expect((await releasePresenceGift({ eventId, guestId: loser.id }, target)).ok).toBe(true);
    expect(await one(`SELECT "version","reservedByGuestId","reservedAt" FROM "PresenceGift" WHERE "id" = $1`, [target])).toEqual({
      version: 4,
      reservedByGuestId: null,
      reservedAt: null,
    });
    expect(await releasePresenceGift({ eventId, guestId: loser.id }, target)).toEqual({ ok: true, value: { revision: unchanged + 2 } });
  });

  it("recusa o presente além do limite sem deixar a revisão avançar", async () => {
    const { body: event } = await createEvent("evento-limite");
    await sql.rows(
      `INSERT INTO "PresenceGift" ("id","eventId","title","position","updatedAt") SELECT 'presence-limit-' || n, $1, 'x', n, now() FROM generate_series(1, 1000) AS n`,
      [event.id],
    );
    const refused = await createGift(event.id, "Mais um");
    expect([refused.status, refused.body.error.code]).toEqual([409, "GIFT_LIMIT_REACHED"]);
    expect(await revision(event.id)).toBe(0);
    const orderedIds = (await sql.rows<{ id: string }>(`SELECT "id" FROM "PresenceGift" WHERE "eventId" = $1 ORDER BY "position" DESC`, [event.id])).map(row => row.id);
    // O esquema exige cuid; identificadores sintéticos não passam pela reordenação.
    await sql.rows(`UPDATE "PresenceGift" SET "id" = 'c' || lpad("position"::text, 24, '0') WHERE "eventId" = $1`, [event.id]);
    const renamed = orderedIds.map(id => `c${id.replace("presence-limit-", "").padStart(24, "0")}`);
    const reordered = await giftsRoute.PATCH(call("PATCH", "/x", { orderedIds: renamed }), params({ eventId: event.id }));
    expect(await reordered.json()).toEqual({ reordered: 1000 });
    expect(await one(`SELECT "id","position" FROM "PresenceGift" WHERE "eventId" = $1 ORDER BY "position" LIMIT 1`, [event.id])).toEqual({ id: renamed[0], position: 0 });
    expect(await revision(event.id)).toBe(1);
  });

  it("mantém categorias únicas, ordenadas e solta os presentes ao excluir", async () => {
    const { body: event } = await createEvent("evento-categorias");
    const eventId = event.id as string;
    const add = async (name: string) => {
      const response = await categoriesRoute.POST(call("POST", "/x", { name }), params({ eventId }));
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const kitchen = await add("Cozinha");
    const room = await add("Quarto");
    expect([kitchen.status, kitchen.body.position, room.body.position]).toEqual([201, 0, 1]);
    expect(kitchen.body).toEqual({ id: expect.any(String), name: "Cozinha", emoji: "🏠", position: 0, _count: { gifts: 0 } });
    expect((await add("  cozinha ")).body.error.code).toBe("GIFT_CATEGORY_EXISTS");
    expect(await revision(eventId)).toBe(2);

    const { body: gift } = await createGift(eventId, "Panela", { categoryId: kitchen.body.id });
    const rename = (name: string) => categoryRoute.PATCH(call("PATCH", "/x", { name }), params({ eventId, categoryId: kitchen.body.id }));
    expect(((await (await rename("QUARTO")).json()) as any).error.code).toBe("GIFT_CATEGORY_EXISTS");
    expect(await (await rename("Copa")).json()).toEqual({ id: kitchen.body.id, name: "Copa", emoji: "🏠", position: 0, _count: { gifts: 1 } });
    const orderedIds = [room.body.id, kitchen.body.id];
    expect(await (await categoriesRoute.PATCH(call("PATCH", "/x", { orderedIds }), params({ eventId }))).json()).toEqual({ reordered: 2 });
    expect((await sql.rows<any>(`SELECT "id" FROM "PresenceGiftCategory" WHERE "eventId" = $1 ORDER BY "position"`, [eventId])).map(row => row.id)).toEqual(orderedIds);
    expect((await categoryRoute.DELETE(call("DELETE", "/x"), params({ eventId, categoryId: kitchen.body.id }))).status).toBe(200);
    expect(await one(`SELECT "categoryId" FROM "PresenceGift" WHERE "id" = $1`, [gift.id])).toEqual({ categoryId: null });
    expect(await total("PresenceActivity", `"eventId" = $1 AND "entityType" = 'PresenceGiftCategory'`, [eventId])).toBe(4);
  });
});

