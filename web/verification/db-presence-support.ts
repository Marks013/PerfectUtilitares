/** Apoio das verificações de Presenças: semeia pelo `pg` e cria dados pelas próprias rotas. */
import * as guestsRoute from "@/app/api/admin/presencas/[eventId]/convidados/route";
import * as giftsRoute from "@/app/api/admin/presencas/[eventId]/presentes/route";
import * as eventsRoute from "@/app/api/admin/presencas/route";
import { disposableDatabaseUrl, openSql } from "./db-test-support";

export const ORIGIN = "http://localhost";
export const DAY = 86_400_000;
export const startsAt = new Date(Math.floor(Date.now() / 1_000) * 1_000 + 40 * DAY);
export const deadline = new Date(startsAt.getTime() - 5 * DAY);
/** Como o PostgreSQL mostra um `timestamp` gravado em UTC. */
export const stamp = (date: Date) => date.toISOString().replace("T", " ").replace("Z", "").replace(/\.?0+$/, "");

export function call(method: string, path: string, body?: unknown) {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
export const params = <T>(value: T) => ({ params: Promise.resolve(value) });
export const json = async (response: Response) => ({ status: response.status, body: (await response.json()) as Record<string, any> });

export function presenceFixture(actor: { id: string; tenantId: string }) {
  let client: Awaited<ReturnType<typeof openSql>>;
  const rows = <Row = Record<string, unknown>>(text: string, values: unknown[] = []) => client.rows<Row>(text, values);
  const one = async <Row = Record<string, unknown>>(text: string, values: unknown[] = []) => (await rows<Row>(text, values))[0];
  const total = async (table: string, where = "true", values: unknown[] = []) =>
    (await one<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`, values))!.n;
  const cleanUp = async () => {
    await rows(`DELETE FROM "PresenceWebhookEvent" WHERE "id" LIKE 'presence-hook%'`);
    await rows(`DELETE FROM "Tenant" WHERE "id" = $1`, [actor.tenantId]);
    await rows(`DELETE FROM "User" WHERE "id" = $1`, [actor.id]);
  };

  return {
    rows,
    one,
    total,
    async setup() {
      disposableDatabaseUrl();
      process.env.AUTH_SECRET = "presence-characterization-secret";
      delete process.env.APP_URL;
      delete process.env.AUTH_URL;
      client = await openSql();
      await cleanUp();
      await rows(`INSERT INTO "Tenant" ("id","name","slug","updatedAt") VALUES ($1,'Presenças',$1,now())`, [actor.tenantId]);
      await rows(`INSERT INTO "User" ("id","tenantId","email","name","passwordHash","role","updatedAt") VALUES ($1,$2,$1 || '@presence.invalid','Admin','x','ADMIN',now())`, [
        actor.id,
        actor.tenantId,
      ]);
    },
    async teardown() {
      await cleanUp();
      await client.close();
    },
    async createEvent(slug: string, extra: Record<string, unknown> = {}) {
      return json(
        await eventsRoute.POST(
          call("POST", "/api/admin/presencas", {
            eventSlug: slug,
            title: "Formatura",
            startsAt: startsAt.toISOString(),
            confirmationDeadline: deadline.toISOString(),
            status: "PUBLISHED",
            ...extra,
          }),
        ),
      );
    },
    async createGuest(eventId: string, guestSlug: string, email?: string) {
      const body = { name: `Pessoa ${guestSlug}`, guestSlug, ...(email ? { email } : {}) };
      return json(await guestsRoute.POST(call("POST", "/x", body), params({ eventId })));
    },
    async createGift(eventId: string, title: string, extra: Record<string, unknown> = {}) {
      return json(await giftsRoute.POST(call("POST", "/x", { title, ...extra }), params({ eventId })));
    },
    async revision(eventId: string) {
      return (await one<{ r: number }>(`SELECT "publicRevision" AS r FROM "PresenceEvent" WHERE "id" = $1`, [eventId]))!.r;
    },
  };
}
