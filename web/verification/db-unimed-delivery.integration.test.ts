/**
 * Unimed contra o banco real: e-mail (reserva e troca condicional de estado),
 * planilhas autorizadas, sessão do módulo e documento em PDF. As expectativas
 * foram registradas com o Prisma 7.
 */
import { createHash, randomUUID } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { disposableDatabaseUrl, jsonRequest, openSql } from "./db-test-support";

const cookie = vi.hoisted(() => ({ value: "" }));
const smtp = vi.hoisted(() => ({ sendMail: vi.fn() }));
const storage = vi.hoisted(() => ({ bytes: new Uint8Array(), removed: [] as string[], published: [] as string[] }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (cookie.value ? { value: cookie.value } : undefined) }) }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock("@perfectutilitares/smtp", () => ({ default: { createTransport: () => ({ sendMail: smtp.sendMail }) } }));
vi.mock("@/lib/system/resource-capacity", () => ({ assertResourceCapacity: async () => undefined, ResourceCapacityError: class extends Error {} }));
vi.mock("@/lib/pdf/storage", () => ({
  removePdfJobFiles: async (id: string) => void storage.removed.push(id),
  readPdfStorageFile: async () => storage.bytes,
  writeOfficeUpload: async (_stream: unknown, jobId: string) => ({ artifactId: `udbd-in-${jobId}`, sha256: "s", sizeBytes: 4321n, storageKey: `udbd/${jobId}/in` }),
}));
vi.mock("@/lib/pdf/queue", () => ({
  createPdfQueuePublisher: async (jobId: string) => async () => void storage.published.push(jobId),
  PdfQueueUnavailableError: class extends Error {},
}));
vi.mock("@/lib/unimed/documents", () => ({
  UnimedDocumentError: class extends Error {},
  generateUnimedDocument: async () => ({ bytes: new Uint8Array([80, 75]), fileName: "unimed-rn561.docx" }),
}));

import { POST as queueDocument } from "@/app/api/unimed/documents/route";
import { DELETE as revokeDevice } from "@/app/api/unimed/excel/devices/[id]/route";
import { POST as createDevice, GET as listDevices } from "@/app/api/unimed/excel/devices/route";
import { requireUnimedAccess } from "@/lib/unimed/access.server";
import { getUnimedDocumentPdf } from "@/lib/unimed/document-pdf";
import { sendUnimedExclusionEmail } from "@/lib/unimed/email";
import { listUnimedUncertainEmailAttempts, reconcileUnimedEmailDelivery } from "@/lib/unimed/email-reconciliation";
import { authenticateUnimedExcelDevice } from "@/lib/unimed/excel-device";
import { createUnimedModuleSession, revokeUnimedModuleSessionCookie, verifyUnimedModuleSessionCookie } from "@/lib/unimed/module-session";

const TENANT = "udbd-tenant";
const BENEFICIARY = "udbd-person";
let sql: Awaited<ReturnType<typeof openSql>>;
let sessionId = "";

const rows = (text: string, values: unknown[] = []) => sql.rows(text.replaceAll("$T", `'${TENANT}'`), values);

async function cleanUp() {
  await rows(
    `DELETE FROM "AuditLog" WHERE "metadata" ->> 'tenantId' = $T OR "metadata" ->> 'operatorName' LIKE 'Udbd%'
       OR "entityId" IN (SELECT "id" FROM "UnimedExcelDevice" WHERE "tenantId" = $T)`,
  );
  for (const table of ["PdfJob", "UnimedEmailEvent", "UnimedBeneficiary", "UnimedCompetency", "UnimedModuleSession", "UnimedExcelDevice"]) {
    await rows(`DELETE FROM "${table}" WHERE "tenantId" = $T`);
  }
  await rows(`DELETE FROM "Tenant" WHERE "id" = $T`);
  await rows(`DELETE FROM "ApiRateLimitBucket"`);
}

beforeAll(async () => {
  disposableDatabaseUrl();
  Object.assign(process.env, {
    DEFAULT_TENANT_SLUG: "unimed-db-delivery",
    UNIMED_ACCESS_COOKIE_SECRET: "v".repeat(48),
    SMTP_USER: "dp@unimed-db.invalid",
    SMTP_PASSWORD: "segredo",
  });
  sql = await openSql();
  await cleanUp();
  await rows(`INSERT INTO "Tenant" ("id", "name", "slug", "updatedAt") VALUES ($T, 'Unimed entrega', 'unimed-db-delivery', now())`);
  await rows(`INSERT INTO "UnimedCompetency" ("id", "tenantId", "year", "month", "status", "updatedAt") VALUES ('udbd-comp', $T, 2026, 9, 'ACTIVE', now())`);
  await rows(
    `INSERT INTO "UnimedBeneficiary" ("id", "tenantId", "competencyId", "sourceKey", "fullName", "cpf", "category", "updatedAt")
     VALUES ('${BENEFICIARY}', $T, 'udbd-comp', 'p1', 'Pessoa Sintética', '00000000000', 'HOLDER', now())`,
  );
  await rows(
    `INSERT INTO "UnimedEmailSetting" ("id", "tenantId", "recipients", "subjectTemplate", "updatedAt")
     VALUES ('udbd-setting', $T, ARRAY['um@unimed-db.invalid','dois@unimed-db.invalid'], 'Solicitação de Coparticipação', now())`,
  );
  await rows(
    `INSERT INTO "UnimedExclusionReason" ("id", "tenantId", "code", "label", "documentKind", "updatedAt") VALUES ('udbd-reason', $T, 2, 'Titular', 'NONE', now())`,
  );
});

afterAll(async () => {
  await cleanUp();
  await sql.close();
});

const sessionRows = () =>
  rows(`SELECT "id", "level", "operatorName", "revokedAt" IS NOT NULL AS revoked FROM "UnimedModuleSession" WHERE "tenantId" = $T ORDER BY "createdAt"`);

describe("sessão do módulo", () => {
  it("limita as sessões ativas, audita, valida e revoga", async () => {
    for (let index = 0; index < 23; index += 1) {
      await rows(
        `INSERT INTO "UnimedModuleSession" ("id", "tenantId", "tokenHash", "level", "operatorName", "expiresAt", "createdAt")
         VALUES ($1, $T, $1, 'ADMIN', 'antiga', (now() AT TIME ZONE 'UTC') + interval '1 day', (now() AT TIME ZONE 'UTC') - interval '1 hour' + $2 * interval '1 second')`,
        [`udbd-old-${index}`, index],
      );
    }
    await rows(
      `INSERT INTO "UnimedModuleSession" ("id", "tenantId", "tokenHash", "level", "operatorName", "expiresAt")
       VALUES ('udbd-expired', $T, 'udbd-expired', 'ADMIN', 'vencida', (now() AT TIME ZONE 'UTC') - interval '1 minute')`,
    );
    const created = await createUnimedModuleSession("ADMIN", "  Udbd    Operadora ");
    const ids = (await sessionRows()).map(row => row.id);
    expect(ids).toHaveLength(20);
    expect(ids).toEqual([...Array.from({ length: 19 }, (_, index) => `udbd-old-${index + 4}`), created.id]);
    sessionId = created.id;
    cookie.value = created.value;

    expect(await verifyUnimedModuleSessionCookie(created.value)).toEqual({
      id: created.id,
      tenantId: TENANT,
      level: "ADMIN",
      operatorName: "Udbd Operadora",
      expiresAt: created.expiresAt,
      role: "ADMIN",
    });
    expect(await requireUnimedAccess("MANAGE_CONFIG")).toMatchObject({ ok: true, moduleSessionId: created.id, tenantId: TENANT, accessLevel: "ADMIN" });
    expect(await rows(`SELECT "action", "metadata" FROM "AuditLog" WHERE "entityId" = $1`, [created.id])).toEqual([
      { action: "LOGIN", metadata: { accessChannel: "UNIMED_MODULE_PASSWORD", accessLevel: "ADMIN", operatorName: "Udbd Operadora" } },
    ]);

    const other = await createUnimedModuleSession("STANDARD", "Udbd Comum");
    expect(await verifyUnimedModuleSessionCookie(other.value)).toMatchObject({ level: "OPERATOR", role: "STANDARD" });
    await revokeUnimedModuleSessionCookie(other.value);
    expect(await verifyUnimedModuleSessionCookie(other.value)).toBeNull();
  });
});

describe("planilhas autorizadas", () => {
  it("cria, lista, autentica e revoga uma vez", async () => {
    const response = await createDevice(jsonRequest("/api/unimed/excel/devices", { label: "Planilha DP", expiresInDays: 30, snapshotScope: "FULL" }));
    const { device, token } = (await response.json()) as { device: { id: string; createdAt: string; expiresAt: string }; token: string };
    expect(response.status).toBe(201);
    expect(device).toMatchObject({ label: "Planilha DP", snapshotScope: "FULL", revokedAt: null, lastUsedAt: null });
    expect(Math.abs(Date.parse(device.createdAt) - Date.now())).toBeLessThan(60_000);
    expect(Math.abs(Date.parse(device.expiresAt) - Date.now() - 30 * 86_400_000)).toBeLessThan(60_000);
    expect(
      await rows(`SELECT "createdBy", "tokenHash" = $1 AS hashed FROM "UnimedExcelDevice" WHERE "id" = $2`, [
        createHash("sha256").update(token).digest("hex"),
        device.id,
      ]),
    ).toEqual([{ createdBy: sessionId, hashed: true }]);
    expect(await rows(`SELECT "action", "metadata" ->> 'expiresAt' AS expires FROM "AuditLog" WHERE "entityId" = $1`, [device.id])).toEqual([
      { action: "CREATE", expires: device.expiresAt },
    ]);

    const request = new Request("http://localhost:3002/x", { headers: { authorization: `Bearer ${token}` } });
    expect(await authenticateUnimedExcelDevice(request)).toEqual({ ok: true, deviceId: device.id, tenantId: TENANT, label: "Planilha DP", snapshotScope: "FULL" });
    const used = () => rows(`SELECT "lastUsedAt"::text AS used FROM "UnimedExcelDevice" WHERE "id" = $1`, [device.id]);
    const first = await used();
    expect(first[0]!.used).not.toBeNull();
    await authenticateUnimedExcelDevice(request);
    expect(await used()).toEqual(first);

    const listed = (await (await listDevices()).json()) as { devices: { id: string; lastUsedAt: string | null }[]; canIssueFullScope: boolean };
    expect(listed.canIssueFullScope).toBe(true);
    expect(listed.devices.map(item => [item.id, typeof item.lastUsedAt])).toEqual([[device.id, "string"]]);

    const revoke = () =>
      revokeDevice(new Request(`http://localhost:3002/api/unimed/excel/devices/${device.id}`, { method: "DELETE", headers: { origin: "http://localhost:3002" } }), {
        params: Promise.resolve({ id: device.id }),
      });
    expect((await revoke()).status).toBe(200);
    expect((await revoke()).status).toBe(404);
    expect((await authenticateUnimedExcelDevice(request)).ok).toBe(false);
    expect(await rows(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "entityId" = $1 AND "action" = 'REVOKE'`, [device.id])).toEqual([{ n: 1 }]);
  });
});

function send(idempotencyKey: string) {
  return sendUnimedExclusionEmail({
    accessLevel: "ADMIN",
    tenantId: TENANT,
    beneficiaryId: BENEFICIARY,
    idempotencyKey,
    moduleSessionId: sessionId,
    operatorName: "Udbd Operadora",
  });
}

const accept = (...accepted: string[]) => smtp.sendMail.mockImplementation(async () => ({ accepted }));
const both = () => accept("um@unimed-db.invalid", "dois@unimed-db.invalid");
const event = (key: string) =>
  rows(
    `SELECT "status", "attempts", "subjectSequence" AS sequence, "recipientCount" AS accepted, "rejectedRecipientCount" AS rejected,
            "recipientOutcomes" AS outcomes, "recipientOutcomes" IS NULL AS "sqlNull", "errorCode" AS error, "completedAt" IS NOT NULL AS completed
     FROM "UnimedEmailEvent" WHERE "tenantId" = $T AND "idempotencyKey" = $1`,
    [key],
  );
const auditCount = (action: string) =>
  rows(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "entity" = 'UnimedEmail' AND "metadata" ->> 'tenantId' = $T AND "action" = $1`, [action]);

describe("e-mail", () => {
  it("numera o assunto do dia, envia uma vez por chave e apaga sequências antigas", async () => {
    await rows(`INSERT INTO "UnimedEmailDailySequence" ("id", "tenantId", "day", "count", "updatedAt") VALUES ('udbd-old-day', $T, '2020-01-01', 7, now())`);
    both();
    const key = randomUUID();
    expect(await send(key)).toEqual({ idempotent: false, recipients: 2, rejectedRecipients: 0, subject: "Solicitação de Coparticipação" });
    expect(await send(key)).toEqual({ idempotent: true, recipients: 2, rejectedRecipients: 0, subject: "Solicitação de Coparticipação" });
    expect(smtp.sendMail).toHaveBeenCalledTimes(1);
    expect(smtp.sendMail.mock.calls[0]![0].to).toEqual(["um@unimed-db.invalid", "dois@unimed-db.invalid"]);
    accept("um@unimed-db.invalid");
    const partial = randomUUID();
    expect(await send(partial)).toMatchObject({ recipients: 1, rejectedRecipients: 1, subject: "Solicitação de Coparticipação." });
    expect(await event(partial)).toEqual([
      {
        status: "PARTIAL",
        attempts: 1,
        sequence: 2,
        accepted: 1,
        rejected: 1,
        outcomes: [
          { position: 1, status: "ACCEPTED" },
          { position: 2, status: "NOT_ACCEPTED" },
        ],
        sqlNull: false,
        error: null,
        completed: true,
      },
    ]);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    expect(await rows(`SELECT "day"::text AS day, "count" FROM "UnimedEmailDailySequence" WHERE "tenantId" = $T`)).toEqual([{ day: today, count: 2 }]);
    expect(await auditCount("SEND")).toEqual([{ n: 2 }]);
    await expect(sendUnimedExclusionEmail({ accessLevel: "ADMIN", tenantId: TENANT, beneficiaryId: "outra-pessoa", idempotencyKey: key, moduleSessionId: sessionId, operatorName: "Udbd" })).rejects.toThrow(
      "UNIMED_EMAIL_IDEMPOTENCY_CONFLICT",
    );
  });

  it("registra a recusa e retoma a mesma chave na segunda tentativa", async () => {
    const key = randomUUID();
    accept();
    await expect(send(key)).rejects.toThrow("SMTP_RECIPIENT_ERROR");
    expect((await event(key))[0]).toMatchObject({ status: "FAILED", attempts: 1, sequence: 3, accepted: 0, rejected: 2, error: "SMTP_RECIPIENT_ERROR" });
    both();
    expect(await send(key)).toMatchObject({ idempotent: false, recipients: 2, subject: "Solicitação de Coparticipação.." });
    expect((await event(key))[0]).toMatchObject({ status: "SENT", attempts: 2, sequence: 3, accepted: 2, rejected: 0, error: null });
    expect(await auditCount("SEND_FAILED")).toEqual([{ n: 1 }]);
  });

  it("deixa um único envio vencer pedidos simultâneos e não repete entrega incerta", async () => {
    smtp.sendMail.mockReset();
    smtp.sendMail.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
      return { accepted: ["um@unimed-db.invalid", "dois@unimed-db.invalid"] };
    });
    const key = randomUUID();
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => send(key)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(smtp.sendMail).toHaveBeenCalledTimes(1);

    const uncertain = randomUUID();
    smtp.sendMail.mockRejectedValue(Object.assign(new Error("caiu"), { code: "ESOCKET", command: "DATA" }));
    const silence = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(send(uncertain)).rejects.toThrow("UNIMED_EMAIL_DELIVERY_UNCERTAIN");
    await expect(send(uncertain)).rejects.toThrow("UNIMED_EMAIL_IN_PROGRESS");
    silence.mockRestore();
    expect((await event(uncertain))[0]).toMatchObject({ status: "SENDING", attempts: 1, completed: false });
    expect(await listUnimedUncertainEmailAttempts(TENANT)).toEqual([]);

    await rows(`UPDATE "UnimedEmailEvent" SET "updatedAt" = "updatedAt" - interval '10 minutes', "recipientOutcomes" = '[1]' WHERE "idempotencyKey" = $1`, [uncertain]);
    await expect(send(uncertain)).rejects.toThrow("UNIMED_EMAIL_DELIVERY_UNCERTAIN");
    const listed = await listUnimedUncertainEmailAttempts(TENANT);
    expect(listed).toEqual([{ id: expect.any(String), updatedAt: expect.any(Date), subjectSequence: 5 }]);
    const input = { tenantId: TENANT, moduleSessionId: sessionId, eventId: listed[0]!.id, deliveredRecipients: 0, rejectedRecipients: 2 };
    expect(await reconcileUnimedEmailDelivery(input)).toBe(true);
    expect(await reconcileUnimedEmailDelivery(input)).toBe(false);
    expect((await event(uncertain))[0]).toMatchObject({ status: "FAILED", sqlNull: true, error: "UNIMED_EMAIL_RECONCILED_NOT_DELIVERED", rejected: 2 });
    await expect(send(uncertain)).rejects.toThrow("UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED");
    expect(await auditCount("RECONCILE_DELIVERY")).toEqual([{ n: 1 }]);
  });
});

const jobRows = (id: string) =>
  rows(`SELECT j."status", j."inputBytes"::text AS input, j."errorCode", a."kind", a."sizeBytes"::text AS size, a."originalName", a."storageKey"
        FROM "PdfJob" j LEFT JOIN "PdfArtifact" a ON a."jobId" = j."id" WHERE j."id" = $1`, [id]);

describe("documento em PDF", () => {
  async function queue() {
    const response = await queueDocument(
      jsonRequest("/api/unimed/documents", { beneficiaryId: BENEFICIARY, dependentIds: [], reasonCode: 2, confirmed: true }),
    );
    expect(response.status).toBe(202);
    return ((await response.json()) as { job: { id: string } }).job.id;
  }

  it("enfileira com o artefato de entrada e entrega o PDF uma vez", async () => {
    const id = await queue();
    expect(storage.published).toContain(id);
    expect(await jobRows(id)).toEqual([
      { status: "QUEUED", input: "4321", errorCode: null, kind: "INPUT", size: "4321", originalName: "unimed-rn561.docx", storageKey: `udbd/${id}/in` },
    ]);
    expect(await getUnimedDocumentPdf(TENANT, sessionId, id)).toEqual({ state: "PENDING", job: { id, progress: 0, status: "QUEUED" } });
    expect(await getUnimedDocumentPdf(TENANT, "outra-sessao", id)).toEqual({ state: "NOT_FOUND" });

    const pdf = await PDFDocument.create();
    pdf.addPage();
    storage.bytes = new Uint8Array(await pdf.save());
    await rows(`UPDATE "PdfJob" SET "status" = 'SUCCEEDED' WHERE "id" = $1`, [id]);
    await rows(
      `INSERT INTO "PdfArtifact" ("id", "jobId", "kind", "storageKey", "originalName", "mimeType", "sizeBytes", "sha256")
       VALUES ($1, $2, 'OUTPUT', $1, 'saida.pdf', 'application/pdf', $3, $4)`,
      [`udbd-out-${id}`, id, storage.bytes.byteLength, createHash("sha256").update(storage.bytes).digest("hex")],
    );
    expect(await getUnimedDocumentPdf(TENANT, sessionId, id)).toMatchObject({ state: "READY", fileName: "saida.pdf", cleanupDeferred: false });
    expect(await jobRows(id)).toEqual([]);
  });

  it("apaga o trabalho vencido ou com falha", async () => {
    const expired = await queue();
    await rows(`UPDATE "PdfJob" SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE "id" = $1`, [expired]);
    expect(await getUnimedDocumentPdf(TENANT, sessionId, expired)).toEqual({ state: "GONE" });
    const failed = await queue();
    await rows(`UPDATE "PdfJob" SET "status" = 'FAILED' WHERE "id" = $1`, [failed]);
    expect(await getUnimedDocumentPdf(TENANT, sessionId, failed)).toEqual({ state: "FAILED" });
    expect([...(await jobRows(expired)), ...(await jobRows(failed))]).toEqual([]);
  });
});
