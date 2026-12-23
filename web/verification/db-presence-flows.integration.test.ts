/**
 * Entregas, webhooks e retenção de Presenças contra o banco real: compare-and-swap, lotes e paginação, repetição e datas. As expectativas são literais, foram registradas
 * com o Prisma 7 e devem continuar iguais depois da conversão.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DAY, call, params, json, presenceFixture } from "./db-presence-support";

const actor = vi.hoisted(() => ({ id: "presence-flow-admin", tenantId: "presence-flow-tenant" }));
const mail = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: actor.id, tenantId: actor.tenantId, role: "ADMIN", status: "ACTIVE" } })) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock("@/lib/email/resend", () => ({ sendPresenceInvitationEmail: mail, sendPresenceReminderEmail: mail }));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));

import * as eventRoute from "@/app/api/admin/presencas/[eventId]/route";
import { exchangePresenceAccess } from "@/lib/presence/access";
import { deliverPresenceInvitations, processDuePresenceReminders, retryDuePresenceDeliveries, retryPresenceInvitation } from "@/lib/presence/delivery";
import { updatePresenceConfirmation } from "@/lib/presence/mutations";
import { cleanupPresenceData } from "@/lib/presence/retention";
import { recordPresenceResendEvent } from "@/lib/presence/webhook";

const fixture = presenceFixture(actor);
const { one, total, createEvent, createGuest } = fixture;
const sql = { rows: fixture.rows };
const cuidV1 = z.cuid();

beforeAll(() => fixture.setup());
afterAll(() => fixture.teardown());
describe("entregas, lembretes e webhooks", () => {
  const baseUrl = "https://perfect.example.test";
  const deliveryOf = (guestId: string) => one<any>(`SELECT * FROM "PresenceDelivery" WHERE "guestId" = $1 ORDER BY "createdAt" LIMIT 1`, [guestId]);
  const hook = (id: string, type: string, at: string, message = "presence-message-1") =>
    recordPresenceResendEvent({ webhookId: `presence-hook-${id}`, event: { type, created_at: at, data: { email_id: message } } });

  it("envia uma única vez, repete eventos pendentes e nunca regride o estado", async () => {
    const { body: event } = await createEvent("evento-entregas");
    const { body: ana } = await createGuest(event.id, "ana", "ana@entregas.invalid");
    const { body: semEmail } = await createGuest(event.id, "sem-email");
    const session = await exchangePresenceAccess({ eventSlug: "evento-entregas", guestSlug: "ana", token: new URL(ana.invitationUrl).hash.slice(1) });
    expect(session).not.toBeNull();
    const input = { eventId: event.id, tenantId: actor.tenantId, actorUserId: actor.id, guestIds: [ana.id, ana.id, semEmail.id], requestId: "pedido-1", baseUrl };
    expect(await hook("cedo", "email.delivered", "2026-08-13T12:00:00.000Z")).toEqual({ kind: "PENDING" });
    mail.mockReset();
    mail.mockResolvedValue("presence-message-1");

    const racing = await Promise.all([deliverPresenceInvitations(input), deliverPresenceInvitations(input)]);
    expect(mail).toHaveBeenCalledTimes(1);
    expect(racing.flatMap(result => (result.kind === "OK" ? result.results : [])).filter(result => result.guestId === ana.id)).toHaveLength(2);
    expect(await total("PresenceDelivery", `"eventId" = $1`, [event.id])).toBe(1);
    const delivery = await deliveryOf(ana.id);
    expect(cuidV1.safeParse(delivery.id).success).toBe(true);
    expect(delivery).toMatchObject({ status: "DELIVERED", attemptCount: 1, providerMessageId: "presence-message-1", providerStatus: "delivered", kind: "INVITATION" });
    expect(await one(`SELECT "deliveredAt"::text AS delivered FROM "PresenceDelivery" WHERE "id" = $1`, [delivery.id])).toEqual({ delivered: "2026-08-13 12:00:00" });
    expect(await one(`SELECT "accessVersion" FROM "PresenceGuest" WHERE "id" = $1`, [ana.id])).toEqual({ accessVersion: 2 });
    expect(await total("PresenceGuestSession", `"guestId" = $1 AND "revokedAt" IS NULL`, [ana.id])).toBe(0);
    expect(await total("PresenceActivity", `"entityId" = $1 AND "action" = 'SEND_INVITATION'`, [delivery.id])).toBe(1);
    const again = await deliverPresenceInvitations(input);
    expect(again.kind === "OK" && again.results.find(result => result.guestId === ana.id)).toMatchObject({ status: "SENT", reason: "ALREADY_SENT" });

    expect(await hook("cedo", "email.delivered", "2026-08-13T12:00:00.000Z")).toEqual({ kind: "DUPLICATE" });
    const state = () => one<any>(`SELECT "status","providerStatus","providerEventAt"::text AS at FROM "PresenceDelivery" WHERE "id" = $1`, [delivery.id]);
    expect(await hook("antigo", "email.sent", "2026-08-13T11:00:00.000Z")).toEqual({ kind: "RECORDED" });
    expect(await state()).toEqual({ status: "DELIVERED", providerStatus: "delivered", at: "2026-08-13 12:00:00" });
    await hook("empate-menor", "email.sent", "2026-08-13T12:00:00.000Z");
    expect((await state()).status).toBe("DELIVERED");
    await hook("empate-maior", "email.complained", "2026-08-13T12:00:00.000Z");
    expect(await state()).toEqual({ status: "COMPLAINED", providerStatus: "complained", at: "2026-08-13 12:00:00" });
    await hook("aberto", "email.opened", "2026-08-13T13:00:00.000Z");
    await hook("aberto-antigo", "email.opened", "2026-08-13T12:30:00.000Z");
    await hook("clicado", "email.clicked", "2026-08-13T14:00:00.000Z");
    expect(await one(`SELECT "openedAt"::text AS opened, "clickedAt"::text AS clicked FROM "PresenceDelivery" WHERE "id" = $1`, [delivery.id])).toEqual({
      opened: "2026-08-13 13:00:00",
      clicked: "2026-08-13 14:00:00",
    });
    expect(await total("PresenceWebhookEvent", `"deliveryId" = $1`, [delivery.id])).toBe(7);
  });

  it("desfaz o link numa falha, agenda a repetição e bloqueia o reenvio incerto", async () => {
    const { body: event } = await createEvent("evento-falha");
    const { body: ana } = await createGuest(event.id, "ana", "ana@falha.invalid");
    await exchangePresenceAccess({ eventSlug: "evento-falha", guestSlug: "ana", token: new URL(ana.invitationUrl).hash.slice(1) });
    const guestRow = () => one(`SELECT "tokenHash","shortCodeHash","accessVersion","tokenRevokedAt" FROM "PresenceGuest" WHERE "id" = $1`, [ana.id]);
    const before = await guestRow();
    mail.mockReset();
    mail.mockRejectedValueOnce(new Error("RESEND_TEMPORARY"));
    const sent = await deliverPresenceInvitations({ eventId: event.id, tenantId: actor.tenantId, actorUserId: actor.id, guestIds: [ana.id], requestId: "p", baseUrl });
    expect(sent.kind === "OK" && sent.results[0]!.status).toBe("FAILED");
    expect(await guestRow()).toEqual(before);
    expect(await total("PresenceGuestSession", `"guestId" = $1 AND "revokedAt" IS NULL`, [ana.id])).toBe(1);
    let delivery = await deliveryOf(ana.id);
    expect(delivery).toMatchObject({ status: "FAILED", lastErrorCode: "RESEND_TEMPORARY", attemptCount: 1 });
    expect(await one(`SELECT extract(epoch FROM ("nextAttemptAt" - "lastAttemptAt"))::int AS delay FROM "PresenceDelivery" WHERE "id" = $1`, [delivery.id])).toEqual({ delay: 60 });
    expect(await retryDuePresenceDeliveries({ baseUrl })).toEqual({ processed: 0, sent: 0, failed: 0 });

    mail.mockRejectedValueOnce(new Error("detalhe"));
    expect(await retryDuePresenceDeliveries({ baseUrl, now: new Date(Date.now() + 120_000) })).toEqual({ processed: 1, sent: 0, failed: 1 });
    delivery = await deliveryOf(ana.id);
    expect(delivery).toMatchObject({ status: "FAILED", lastErrorCode: "DELIVERY_FAILED", attemptCount: 2 });
    mail.mockResolvedValue("presence-message-2");
    const manual = { eventId: event.id, deliveryId: delivery.id, tenantId: actor.tenantId, actorUserId: actor.id, baseUrl };
    expect(await retryPresenceInvitation(manual)).toEqual({ kind: "OK", result: { deliveryId: delivery.id, guestId: ana.id, status: "SENT" } });
    expect(await retryPresenceInvitation(manual)).toEqual({ kind: "ALREADY_SENT" });
    await sql.rows(`UPDATE "PresenceDelivery" SET "status" = 'SENDING', "providerMessageId" = NULL, "lastAttemptAt" = '2020-01-01' WHERE "id" = $1`, [delivery.id]);
    expect(await retryPresenceInvitation(manual)).toEqual({ kind: "DELIVERY_BUSY" });
    expect(await retryDuePresenceDeliveries({ baseUrl })).toEqual({ processed: 1, sent: 1, failed: 0 });
    await sql.rows(`UPDATE "PresenceDelivery" SET "status" = 'FAILED', "providerMessageId" = NULL, "createdAt" = '2020-01-01' WHERE "id" = $1`, [delivery.id]);
    expect(await retryPresenceInvitation(manual)).toEqual({ kind: "DELIVERY_UNCONFIRMED" });
    expect(await retryPresenceInvitation({ ...manual, tenantId: "outra" })).toEqual({ kind: "DELIVERY_NOT_FOUND" });
  });

  it("pagina os lembretes, grava em lote sem repetir e conclui o evento uma vez", async () => {
    const reminderAt = new Date(Date.now() - 60_000);
    const { body: event } = await createEvent("evento-lembrete", { reminderAt: reminderAt.toISOString() });
    for (let index = 0; index < 7; index += 1) await createGuest(event.id, `p${index}`, `p${index}@lembrete.invalid`);
    const { body: confirmed } = await createGuest(event.id, "confirmado", "ok@lembrete.invalid");
    await updatePresenceConfirmation({ eventId: event.id, guestId: confirmed.id }, { status: "CONFIRMED", adultCount: 1, childCount: 0 });
    await createGuest(event.id, "sem-email");
    // Uma linha que já existe não é duplicada.
    const first = await one<any>(`SELECT "id" FROM "PresenceGuest" WHERE "eventId" = $1 AND "guestSlug" = 'p3'`, [event.id]);
    await sql.rows(
      `INSERT INTO "PresenceDelivery" ("id","eventId","guestId","idempotencyKey","kind","updatedAt") VALUES ('presence-reminder-existing',$1,$2,$3,'REMINDER',now())`,
      [event.id, first.id, `reminder:${reminderAt.toISOString()}:${first.id}`],
    );
    mail.mockReset();
    mail.mockImplementation(async () => `presence-reminder-${mail.mock.calls.length}`);
    expect(await processDuePresenceReminders({ baseUrl, guestPageSize: 3 })).toEqual({ events: 1, sent: 7, failed: 0 });
    expect(await total("PresenceDelivery", `"eventId" = $1 AND "kind" = 'REMINDER' AND "status" = 'SENT'`, [event.id])).toBe(7);
    expect((await one<any>(`SELECT "reminderProcessedAt" IS NOT NULL AS done FROM "PresenceEvent" WHERE "id" = $1`, [event.id]))!.done).toBe(true);
    expect(await processDuePresenceReminders({ baseUrl })).toEqual({ events: 0, sent: 0, failed: 0 });
    // Alterar o lembrete reabre o processamento.
    await eventRoute.PATCH(call("PATCH", "/x", { reminderAt: new Date(Date.now() - 30_000).toISOString() }), params({ eventId: event.id }));
    expect(await one(`SELECT "reminderProcessedAt" FROM "PresenceEvent" WHERE "id" = $1`, [event.id])).toEqual({ reminderProcessedAt: null });
  });
});

describe("retenção", () => {
  it("apaga somente o vencido e arquivado, e a exclusão exige arquivamento", async () => {
    await cleanupPresenceData();
    const { body: event } = await createEvent("evento-retencao", { status: "DRAFT" });
    const { body: kept } = await createEvent("evento-mantido");
    const { body: guest } = await createGuest(kept.id, "ana");
    const now = new Date();
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    await sql.rows(`UPDATE "PresenceEvent" SET "status" = 'ARCHIVED', "retentionUntil" = $2 WHERE "id" = $1`, [event.id, ago(0)]);
    for (const [id, expires, revoked] of [
      ["expired", ago(1_000), null],
      ["revoked-old", ago(-DAY), ago(8 * DAY)],
      ["revoked-new", ago(-DAY), ago(DAY)],
      ["live", ago(-DAY), null],
    ]) {
      await sql.rows(
        `INSERT INTO "PresenceGuestSession" ("id","guestId","sessionHash","accessVersion","expiresAt","revokedAt") VALUES ($1,$2,$1,1,$3,$4)`,
        [`presence-session-${id}`, guest.id, expires, revoked],
      );
    }
    for (const [id, createdAt] of [
      ["unlinked-old", ago(2 * DAY)],
      ["unlinked-new", ago(DAY / 2)],
    ]) {
      await sql.rows(`INSERT INTO "PresenceWebhookEvent" ("id","providerMessageId","type","occurredAt","createdAt") VALUES ($1,'x','email.sent',$2,$2)`, [
        `presence-hook-${id}`,
        createdAt,
      ]);
    }
    await sql.rows(`INSERT INTO "PresenceCoverPhoto" ("id","tenantId","bytes","createdAt") VALUES ('presence-old-cover',$1,'\\x00',$2)`, [actor.tenantId, ago(2 * DAY)]);

    expect(await cleanupPresenceData(now)).toEqual({ sessions: 2, webhookEvents: 1, events: 1, photos: 1 });
    expect((await sql.rows<any>(`SELECT "id" FROM "PresenceGuestSession" WHERE "guestId" = $1 ORDER BY 1`, [guest.id])).map(row => row.id)).toEqual([
      "presence-session-live",
      "presence-session-revoked-new",
    ]);

    const remove = () => eventRoute.DELETE(call("DELETE", "/x"), params({ eventId: kept.id }));
    expect(((await (await remove()).json()) as any).error.code).toBe("EVENT_DELETE_REQUIRES_ARCHIVE");
    await sql.rows(`UPDATE "PresenceEvent" SET "status" = 'ARCHIVED' WHERE "id" = $1`, [kept.id]);
    expect((await remove()).status).toBe(200);
    expect(await total("PresenceEvent", `"id" = $1`, [kept.id])).toBe(0);
  });
});
