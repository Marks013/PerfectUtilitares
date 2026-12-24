/**
 * PDF (rotas, fila, processamento, retenção e worker) e vagas de planilha contra
 * o banco real. As expectativas são literais: foram registradas com o Prisma 7 e
 * devem continuar iguais depois da conversão.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { disposableDatabaseUrl, jsonRequest, openSql } from "./db-test-support";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  cookie: vi.fn(),
  runOperation: vi.fn(),
  processJob: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: mocks.cookie, set: vi.fn() }) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", () => ({ captureException: vi.fn(), captureMessage: vi.fn(), init: vi.fn(), close: vi.fn(), flush: vi.fn() }));
vi.mock("@/lib/system/resource-capacity", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/system/resource-capacity")>()),
  assertResourceCapacity: vi.fn(async () => undefined),
}));
vi.mock("@/lib/pdf/compression-worker-revision", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/pdf/compression-worker-revision")>()),
  pdfWorkerHeartbeatPath: () => `${process.env.PDF_STORAGE_DIR}/heartbeat.json`,
}));
vi.mock("@/lib/pdf/operation-runner", () => ({ runPdfOperation: mocks.runOperation }));
vi.mock("@/lib/pdf/processor", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/pdf/processor")>();
  mocks.processJob.mockImplementation(original.processPdfJob);
  return { processPdfJob: mocks.processJob };
});
vi.mock("@/lib/auth/password-recovery-worker", () => ({ registerPasswordRecoveryWorker: vi.fn(async () => undefined) }));
vi.mock("@/lib/auth/invitation-retention", () => ({ cleanupExpiredAccountInvitations: vi.fn() }));
vi.mock("@/lib/escalas/revisions/operational-retention", () => ({ cleanupExpiredEscalaOperations: vi.fn() }));
vi.mock("@/lib/seo/web-vitals-retention", () => ({ runWebVitalsRetention: vi.fn(async () => undefined) }));

import { GET as getInput } from "@/app/api/pdf/jobs/[id]/inputs/[artifactId]/route";
import { GET as getOutput } from "@/app/api/pdf/jobs/[id]/outputs/[artifactId]/route";
import { GET as getZip } from "@/app/api/pdf/jobs/[id]/outputs/zip/route";
import { POST as uploadFile } from "@/app/api/pdf/jobs/[id]/files/route";
import { POST as queueJob } from "@/app/api/pdf/jobs/[id]/queue/route";
import { DELETE as deleteJob, GET as getJob, PATCH as patchJob } from "@/app/api/pdf/jobs/[id]/route";
import { POST as createJob } from "@/app/api/pdf/jobs/route";
import { getPdfOwnerContext } from "@/lib/pdf/access";
import { createPdfDraftWithCapacity, PdfPublicCapacityError, reservePdfJobForQueue } from "@/lib/pdf/capacity";
import { reconcileInterruptedPdfJobs } from "@/lib/pdf/interrupted-jobs";
import { processPdfJob } from "@/lib/pdf/processor";
import { createPdfQueuePublisher, getPdfQueue, getPdfQueueJobId, PDF_PROCESSING_QUEUE, stopPdfQueue } from "@/lib/pdf/queue";
import { cleanupCompletedPdfJobInputs, cleanupDeletedPdfFiles, cleanupExpiredPdfJobs } from "@/lib/pdf/retention";
import { withWorkbookCapacity } from "@/lib/spreadsheets/workbook-capacity";

const MERGE_MANIFEST = { version: 1, pages: [{ id: "page-1", artifactId: "pdfdb-in-1", sourcePage: 1, rotation: 0 }] };
const HOUR = 3_600_000;
let sql: Awaited<ReturnType<typeof openSql>>;
let storageDir = "";
let createdQueueSchema = false;
let ownerHash = "";

type Row = Record<string, unknown>;
type JobSeed = Partial<{
  operation: string;
  status: string;
  principalKey: string;
  ownerSessionHash: string | null;
  userId: string | null;
  inputBytes: bigint;
  options: unknown;
  expiresIn: number;
  startedIn: number;
  updatedIn: number;
  recoveryAttempt: number;
}>;

const stamp = (offset: number) => new Date(Date.now() + offset).toISOString().replace("Z", "");

async function seedJob(id: string, seed: JobSeed = {}) {
  await sql.rows(
    `INSERT INTO "PdfJob" ("id","operation","status","principalKey","ownerSessionHash","userId","inputBytes","options","expiresAt","startedAt","updatedAt","recoveryAttempt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      id,
      seed.operation ?? "MERGE",
      seed.status ?? "DRAFT",
      seed.principalKey ?? "pdfdb:principal-key",
      seed.ownerSessionHash === undefined ? (seed.userId ? null : ownerHash) : seed.ownerSessionHash,
      seed.userId ?? null,
      String(seed.inputBytes ?? 0n),
      seed.options === undefined ? null : JSON.stringify(seed.options),
      stamp(seed.expiresIn ?? HOUR),
      seed.startedIn === undefined ? null : stamp(seed.startedIn),
      stamp(seed.updatedIn ?? 0),
      seed.recoveryAttempt ?? 0,
    ],
  );
}

async function seedArtifact(id: string, jobId: string, kind = "INPUT", sizeBytes = 10n, mimeType = "application/pdf") {
  await sql.rows(
    `INSERT INTO "PdfArtifact" ("id","jobId","kind","storageKey","originalName","mimeType","sizeBytes","sha256")
     VALUES ($1,$2,$3,$4,$5,$6,$7,'hash')`,
    [id, jobId, kind, `${jobId}/${id}.pdf`, `${id}.pdf`, mimeType, String(sizeBytes)],
  );
}

const jobRow = async (id: string, columns = `"status"`) => (await sql.rows<Row>(`SELECT ${columns} FROM "PdfJob" WHERE "id" = $1`, [id]))[0];
const context = (id: string, artifactId = "") => ({ params: Promise.resolve({ id, artifactId }) });
const request = (method: string, url: string, body?: unknown) =>
  new Request(`http://localhost:3002${url}`, {
    method,
    headers: { Origin: "http://localhost:3002", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const asGuest = () => {
  mocks.auth.mockResolvedValue(null);
  mocks.cookie.mockReturnValue({ value: "pdfdb-owner-token" });
};
const asUser = (role: "ADMIN" | "OPERATOR", id = "pdfdb-user") => {
  mocks.auth.mockResolvedValue({ user: { id, role, status: "ACTIVE" } });
  mocks.cookie.mockReturnValue(undefined);
};
const secondsFromNow = async (id: string, column: string) =>
  Number((await jobRow(id, `extract(epoch FROM ("${column}" - (now() AT TIME ZONE 'UTC')))::int AS seconds`))?.seconds);
const deliveries = () => sql.rows<Row>(`SELECT * FROM pgboss.job WHERE name = $1 ORDER BY created_on`, [PDF_PROCESSING_QUEUE]);

async function cleanUp() {
  await sql.rows(`DELETE FROM "PdfJob"`);
  await sql.rows(`DELETE FROM "PdfFileDeletion"`);
  await sql.rows(`DELETE FROM "ApiRateLimitBucket"`);
  await sql.rows(`DELETE FROM "AuditLog" WHERE "entity" = 'PdfJob'`);
}

beforeAll(async () => {
  disposableDatabaseUrl();
  storageDir = await mkdtemp(path.join(tmpdir(), "pdfdb-"));
  process.env.PDF_STORAGE_DIR = storageDir;
  sql = await openSql();
  createdQueueSchema = !(await sql.rows(`SELECT 1 FROM information_schema.schemata WHERE schema_name = 'pgboss'`)).length;
  const installer = new PgBoss({ connectionString: disposableDatabaseUrl() });
  await installer.start();
  await installer.stop({ graceful: false });
  await getPdfQueue();
  await cleanUp();
  await sql.rows(`DELETE FROM "User" WHERE "id" = 'pdfdb-user'`);
  await sql.rows(
    `INSERT INTO "Tenant" ("id","name","slug","updatedAt") VALUES ('pdfdb-tenant','PDF','pdfdb-tenant',now()) ON CONFLICT DO NOTHING`,
  );
  await sql.rows(
    `INSERT INTO "User" ("id","tenantId","email","name","passwordHash","role","updatedAt")
     VALUES ('pdfdb-user','pdfdb-tenant','pdf@db.invalid','PDF','x','OPERATOR',now())`,
  );
  asGuest();
  ownerHash = (await getPdfOwnerContext()).ownerSessionHash as string;
});

beforeEach(async () => {
  await cleanUp();
  await sql.rows(`DELETE FROM pgboss.job`);
  asGuest();
});

afterAll(async () => {
  await cleanUp();
  await sql.rows(`DELETE FROM "User" WHERE "id" = 'pdfdb-user'`);
  await sql.rows(`DELETE FROM "Tenant" WHERE "id" = 'pdfdb-tenant'`);
  await stopPdfQueue();
  if (createdQueueSchema) await sql.rows(`DROP SCHEMA pgboss CASCADE`);
  await sql.close();
  await rm(storageDir, { recursive: true, force: true });
});

describe("admissão", () => {
  const draft = (principalKey: string) => ({
    expiresAt: new Date(Date.now() + HOUR),
    isAuthenticated: false,
    operation: "MERGE" as const,
    ownerSessionHash: ownerHash,
    principalKey,
    tenantId: null,
    userId: null,
  });

  it("o bloqueio por principal deixa passar só dois rascunhos públicos concorrentes", async () => {
    await seedJob("pdfdb-old", { principalKey: "pdfdb:public-principal", expiresIn: -HOUR });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => createPdfDraftWithCapacity(draft("pdfdb:public-principal"))));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(2);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toBeInstanceOf(PdfPublicCapacityError);
  });

  it("devolve o trabalho completo, com os padrões do banco, e respeita a sessão", async () => {
    const response = await createJob(jsonRequest("/api/pdf/jobs", { operation: "MERGE" }));
    const { job } = (await response.json()) as { job: Row & { id: string } };
    expect(response.status).toBe(201);
    expect(job.id).toMatch(/^c[a-z0-9]{24}$/);
    expect(job).toMatchObject({ status: "DRAFT", progress: 0, inputBytes: "0", outputBytes: "0", options: null, errorCode: null, startedAt: null });
    expect(Object.keys(job).sort()).toEqual(
      "completedAt createdAt errorCode errorMessage expiresAt id inputBytes operation options outputBytes progress startedAt status updatedAt".split(" "),
    );
    expect(await jobRow(job.id, `"ownerSessionHash","userId","tenantId","recoveryAttempt"`)).toEqual({
      ownerSessionHash: ownerHash,
      userId: null,
      tenantId: null,
      recoveryAttempt: 0,
    });
  });

  it("enfileira o trabalho e grava a entrega na mesma transação", async () => {
    await seedJob("pdfdb-q1", { inputBytes: 5n });
    await seedArtifact("pdfdb-in-1", "pdfdb-q1");
    const publish = await createPdfQueuePublisher("pdfdb-q1", { key: "pdfdb:principal-key", tier: "public" });
    const reserve = () => reservePdfJobForQueue({ isAuthenticated: false, jobId: "pdfdb-q1", principalKey: "pdfdb:principal-key" }, publish);
    const results = await Promise.all([reserve(), reserve(), reserve()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await jobRow("pdfdb-q1", `"status","progress"`)).toEqual({ status: "QUEUED", progress: 0 });
    expect(Math.abs((await secondsFromNow("pdfdb-q1", "expiresAt")) - 86_400)).toBeLessThan(60);
    expect(await deliveries()).toEqual([
      expect.objectContaining({
        id: getPdfQueueJobId("pdfdb-q1"),
        data: { jobId: "pdfdb-q1" },
        group_id: "pdfdb:principal-key",
        group_tier: "public",
        priority: 0,
        retry_limit: 2,
        singleton_key: "pdfdb-q1",
        state: "created",
      }),
    ]);
  });

  it("dá ao lote do Office o prazo e a prioridade próprios, contando os arquivos", async () => {
    await seedJob("pdfdb-office", { operation: "WORD_TO_PDF" });
    for (let index = 0; index < 10; index += 1) await seedArtifact(`pdfdb-office-${index}`, "pdfdb-office");
    const publish = await createPdfQueuePublisher("pdfdb-office", { key: "pdfdb:principal-key", tier: "authenticated" });
    await expect(reservePdfJobForQueue({ isAuthenticated: true, jobId: "pdfdb-office", principalKey: "pdfdb:principal-key" }, publish)).resolves.toBe(true);
    expect(await sql.rows(`SELECT priority, extract(epoch FROM expire_seconds * interval '1 second')::int AS expires FROM pgboss.job`)).toEqual([
      { priority: 1, expires: 2_220 },
    ]);
  });

  it("não admite rascunho vencido, fila cheia em bytes, nem publicação que falhe", async () => {
    await seedJob("pdfdb-expired", { expiresIn: -1_000 });
    const request = { isAuthenticated: true, jobId: "pdfdb-expired", principalKey: "pdfdb:principal-key" };
    const publish = vi.fn(async () => undefined);
    await expect(reservePdfJobForQueue(request, publish)).resolves.toBe(false);
    await expect(reservePdfJobForQueue({ ...request, jobId: "pdfdb-missing" }, publish)).resolves.toBe(false);
    expect(publish).not.toHaveBeenCalled();

    await seedJob("pdfdb-big-1", { status: "RUNNING", inputBytes: 3n * 1024n ** 3n });
    await seedJob("pdfdb-big-2", { status: "QUEUED", inputBytes: 1024n ** 3n });
    await seedJob("pdfdb-next", { inputBytes: 1n });
    await expect(reservePdfJobForQueue({ ...request, jobId: "pdfdb-next" }, publish)).rejects.toMatchObject({ code: "PDF_QUEUE_CAPACITY_REACHED" });
    await sql.rows(`UPDATE "PdfJob" SET "inputBytes" = 0 WHERE "id" = 'pdfdb-next'`);
    const failure = new Error("sem entrega");
    await expect(
      reservePdfJobForQueue({ ...request, jobId: "pdfdb-next" }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await jobRow("pdfdb-next")).toEqual({ status: "DRAFT" });
  });

  it("a rota de envio para a fila audita, conta o uso e devolve o trabalho", async () => {
    asUser("OPERATOR");
    await sql.rows(`DELETE FROM "UserUsageDaily" WHERE "userId" = 'pdfdb-user'`);
    await seedJob("pdfdb-route-q", { userId: "pdfdb-user", inputBytes: 10n, options: { manifest: MERGE_MANIFEST } });
    await seedArtifact("pdfdb-in-1", "pdfdb-route-q");
    const response = await queueJob(request("POST", "/api/pdf/jobs/pdfdb-route-q/queue"), context("pdfdb-route-q"));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ job: { status: "QUEUED", inputBytes: "10", artifacts: [{ id: "pdfdb-in-1" }] } });
    expect(await sql.rows(`SELECT "userId","action","metadata" FROM "AuditLog" WHERE "entityId" = 'pdfdb-route-q'`)).toEqual([
      { userId: "pdfdb-user", action: "PDF_JOB_QUEUED", metadata: { operation: "MERGE", pages: 1 } },
    ]);
    expect(await sql.rows(`SELECT "operation","inputBytes"::text AS bytes FROM "UserUsageDaily" WHERE "userId" = 'pdfdb-user'`)).toEqual([
      { operation: "MERGE", bytes: "10" },
    ]);
    const again = await queueJob(request("POST", "/api/pdf/jobs/pdfdb-route-q/queue"), context("pdfdb-route-q"));
    expect(again.status).toBe(202);
    expect(await deliveries()).toHaveLength(1);
  });
});

describe("acesso ao trabalho", () => {
  const visible = async (id: string) => (await getJob(request("GET", `/api/pdf/jobs/${id}`), context(id))).status;

  beforeEach(async () => {
    await seedJob("pdfdb-mine");
    await seedJob("pdfdb-mine-late", { expiresIn: -HOUR });
    await seedJob("pdfdb-mine-busy", { expiresIn: -HOUR, status: "RUNNING" });
    await seedJob("pdfdb-mine-gone", { status: "EXPIRED" });
    await seedJob("pdfdb-other", { ownerSessionHash: "f".repeat(64) });
    await seedJob("pdfdb-owned", { ownerSessionHash: null, userId: "pdfdb-user" });
  });

  const matrix = () => Promise.all(["mine", "mine-late", "mine-busy", "mine-gone", "other", "owned"].map(id => visible(`pdfdb-${id}`)));

  it("aplica dono, validade e administrador", async () => {
    expect(await matrix()).toEqual([200, 404, 200, 404, 404, 404]);
    asUser("OPERATOR");
    expect(await matrix()).toEqual([404, 404, 404, 404, 404, 200]);
    asUser("ADMIN", "pdfdb-admin");
    expect(await matrix()).toEqual([200, 404, 200, 404, 200, 200]);
    mocks.auth.mockResolvedValue(null);
    mocks.cookie.mockReturnValue(undefined);
    expect(await matrix()).toEqual([404, 404, 404, 404, 404, 404]);
  });

  it("aplica o mesmo filtro pela relação do arquivo", async () => {
    for (const job of ["mine", "mine-late", "other"]) {
      await seedArtifact(`pdfdb-a-${job}`, `pdfdb-${job}`);
      await seedArtifact(`pdfdb-o-${job}`, `pdfdb-${job}`, "OUTPUT");
    }
    const status = async (handler: typeof getInput, job: string, artifact: string) =>
      (await handler(request("GET", "/api/pdf/file"), context(`pdfdb-${job}`, artifact))).status;
    // 410: o registro foi encontrado, mas não há arquivo no armazenamento.
    expect(await status(getInput, "mine", "pdfdb-a-mine")).toBe(410);
    expect(await status(getOutput, "mine", "pdfdb-o-mine")).toBe(410);
    expect(await status(getInput, "mine", "pdfdb-o-mine")).toBe(404);
    expect(await status(getOutput, "mine", "pdfdb-a-mine")).toBe(404);
    expect(await status(getInput, "mine", "pdfdb-a-other")).toBe(404);
    expect(await status(getInput, "other", "pdfdb-a-other")).toBe(404);
    expect(await status(getOutput, "mine-late", "pdfdb-o-mine-late")).toBe(404);
    expect((await getZip(request("GET", "/api/pdf/zip"), context("pdfdb-mine"))).status).toBe(409);
    await sql.rows(`UPDATE "PdfJob" SET "status" = 'SUCCEEDED' WHERE "id" = 'pdfdb-mine'`);
    expect((await getZip(request("GET", "/api/pdf/zip"), context("pdfdb-mine"))).status).toBe(410);
    expect((await getZip(request("GET", "/api/pdf/zip"), context("pdfdb-other"))).status).toBe(404);
  });

  it("exclui o próprio trabalho vencido, mas não o alheio nem o que está processando", async () => {
    const remove = async (id: string) => (await deleteJob(request("DELETE", `/api/pdf/jobs/${id}`), context(id))).status;
    expect(await remove("pdfdb-mine-late")).toBe(204);
    expect(await remove("pdfdb-mine-gone")).toBe(204);
    expect(await remove("pdfdb-other")).toBe(404);
    expect(await remove("pdfdb-mine-busy")).toBe(409);
    expect(await sql.rows(`SELECT "jobId" FROM "PdfFileDeletion" ORDER BY "jobId"`)).toEqual([{ jobId: "pdfdb-mine-gone" }, { jobId: "pdfdb-mine-late" }]);
    asUser("ADMIN", "pdfdb-admin");
    expect(await remove("pdfdb-other")).toBe(204);
  });
});

describe("arquivos do rascunho", () => {
  const upload = (jobId: string, name: string) => {
    const body = "%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF";
    return uploadFile(
      new Request(`http://localhost:3002/api/pdf/jobs/${jobId}/files`, {
        method: "POST",
        headers: { Origin: "http://localhost:3002", "Content-Type": "application/pdf", "Content-Length": String(body.length), "x-file-name": name },
        body,
      }),
      context(jobId),
    );
  };

  it("soma os bytes, cria o arquivo junto e devolve a lista em ordem; depois salva o manifesto", async () => {
    await seedJob("pdfdb-up", { expiresIn: 60_000 });
    expect((await upload("pdfdb-up", "um.pdf")).status).toBe(201);
    const second = await upload("pdfdb-up", "dois.pdf");
    const body = (await second.json()) as { artifactId: string; job: { inputBytes: string; artifacts: Row[] } };
    expect(second.status).toBe(201);
    expect(body.job.artifacts.map(artifact => [artifact.originalName, artifact.kind, artifact.pageCount, artifact.metadata])).toEqual([
      ["um.pdf", "INPUT", null, null],
      ["dois.pdf", "INPUT", null, null],
    ]);
    const size = body.job.artifacts.reduce((total, artifact) => total + Number(artifact.sizeBytes), 0);
    expect(body.job.inputBytes).toBe(String(size));
    expect(await secondsFromNow("pdfdb-up", "expiresAt")).toBeGreaterThan(600);

    const manifest = { version: 1, pages: [{ id: "page-1", artifactId: body.artifactId, sourcePage: 1, rotation: 90 }] };
    const patched = await patchJob(request("PATCH", "/api/pdf/jobs/pdfdb-up", { manifest, annotations: [] }), context("pdfdb-up"));
    expect(patched.status).toBe(200);
    expect(await jobRow("pdfdb-up", `"options"`)).toEqual({ options: { manifest, annotations: [] } });
    expect((await upload("pdfdb-missing", "x.pdf")).status).toBe(404);
  });
});

describe("processamento", () => {
  const output = (id: string, sizeBytes: bigint, extra: Row = {}) => ({
    artifactId: id,
    mimeType: "application/pdf",
    originalName: `${id}.pdf`,
    sha256: "sha",
    sizeBytes,
    storageKey: `pdfdb-run/${id}.pdf`,
    ...extra,
  });

  async function running(operation: string, options?: unknown) {
    const startedAt = new Date();
    await seedJob("pdfdb-run", { operation, status: "RUNNING", options });
    await sql.rows(`UPDATE "PdfJob" SET "startedAt" = $1 WHERE "id" = 'pdfdb-run'`, [startedAt.toISOString().replace("Z", "")]);
    await seedArtifact("pdfdb-in-1", "pdfdb-run");
    return { id: "pdfdb-run", startedAt, recoveryAttempt: 0 };
  }
  const artifacts = () =>
    sql.rows<Row>(`SELECT "id","kind","pageCount","metadata","sizeBytes"::text AS size FROM "PdfArtifact" WHERE "jobId" = 'pdfdb-run' ORDER BY "id"`);

  it("troca as saídas antigas, grava bytes grandes e metadados e conclui", async () => {
    const attempt = await running("COMPRESS", {});
    await seedArtifact("pdfdb-stale", "pdfdb-run", "OUTPUT");
    mocks.runOperation.mockImplementationOnce(async (_job, _inputs, hooks) => {
      await hooks.onProgress(150);
      expect(await jobRow("pdfdb-run", `"progress"`)).toEqual({ progress: 99 });
      return {
        outputs: [output("pdfdb-out-1", 9_007_199_254_740_993n, { metadata: { a: 1, skip: undefined, nested: [null, "x"] } }), output("pdfdb-out-2", 2n)],
        failedInputs: 1,
      };
    });
    await processPdfJob(attempt);
    expect(await artifacts()).toEqual([
      expect.objectContaining({ id: "pdfdb-in-1" }),
      { id: "pdfdb-out-1", kind: "OUTPUT", pageCount: null, metadata: { a: 1, nested: [null, "x"] }, size: "9007199254740993" },
      { id: "pdfdb-out-2", kind: "OUTPUT", pageCount: null, metadata: null, size: "2" },
    ]);
    expect(await jobRow("pdfdb-run", `"status","progress","errorCode","outputBytes"::text AS bytes`)).toEqual({
      status: "SUCCEEDED",
      progress: 100,
      errorCode: "PDF_COMPRESSION_PARTIAL",
      bytes: "9007199254740995",
    });
    expect(Math.abs((await secondsFromNow("pdfdb-run", "completedAt")) ?? 999)).toBeLessThan(60);
  });

  it("conclui mesmo sem saída, para o worker recusar o resultado", async () => {
    const attempt = await running("COMPRESS", {});
    mocks.runOperation.mockResolvedValueOnce({ outputs: [], failedInputs: 0 });
    await processPdfJob(attempt);
    expect(await jobRow("pdfdb-run", `"status","errorCode","outputBytes"::text AS bytes`)).toEqual({ status: "SUCCEEDED", errorCode: null, bytes: "0" });
  });

  it("desfaz as saídas quando a execução deixou de ser a atual", async () => {
    const attempt = await running("JPG_TO_PDF", {});
    mocks.runOperation.mockImplementationOnce(async () => {
      await sql.rows(`UPDATE "PdfJob" SET "status" = 'FAILED' WHERE "id" = 'pdfdb-run'`);
      return { outputs: [output("pdfdb-out-1", 3n, { pageCount: 1 })], failedInputs: 0 };
    });
    await expect(processPdfJob(attempt)).rejects.toThrow();
    expect(await artifacts()).toEqual([expect.objectContaining({ id: "pdfdb-in-1" })]);
    expect(await jobRow("pdfdb-run", `"status","outputBytes"::text AS bytes`)).toEqual({ status: "FAILED", bytes: "0" });
    await processPdfJob(attempt);
    expect(mocks.runOperation).toHaveBeenCalledTimes(1);
  });
});

describe("trabalhos interrompidos", () => {
  const failedDelivery = (jobId: string) => ({
    state: "failed",
    completedOn: new Date(Date.now() - 10 * 60_000),
    data: { jobId },
    groupId: "pdfdb:principal-key",
    groupTier: "public",
  });

  async function stranded(id: string, seed: JobSeed = {}) {
    await seedJob(id, { status: "RUNNING", updatedIn: -10 * 60_000, startedIn: -10 * 60_000, ...seed });
    await seedArtifact(`${id}-in`, id);
  }

  const queueWith = async (find: (id: string) => Promise<unknown[]>, send?: () => Promise<null>) => {
    const boss = await getPdfQueue();
    return { findJobs: (_name: string, query: { id: string }) => find(query.id), send: send ?? boss.send.bind(boss) } as unknown as Parameters<
      typeof reconcileInterruptedPdfJobs
    >[0];
  };

  it("recupera uma vez, com a nova entrega na mesma transação", async () => {
    await stranded("pdfdb-r1");
    const queue = await queueWith(async () => [failedDelivery("pdfdb-r1")]);
    await reconcileInterruptedPdfJobs(queue, undefined);
    expect(await jobRow("pdfdb-r1", `"status","recoveryAttempt","startedAt"`)).toEqual({ status: "QUEUED", recoveryAttempt: 1, startedAt: null });
    expect(await deliveries()).toEqual([
      expect.objectContaining({
        id: getPdfQueueJobId("pdfdb-r1", 1),
        data: { jobId: "pdfdb-r1", recoveryAttempt: 1 },
        group_id: "pdfdb:principal-key",
        retry_limit: 0,
      }),
    ]);
  });

  it("não grava nada quando a entrega não é criada", async () => {
    await stranded("pdfdb-r2");
    const queue = await queueWith(
      async () => [failedDelivery("pdfdb-r2")],
      async () => null,
    );
    await expect(reconcileInterruptedPdfJobs(queue, undefined)).rejects.toThrow("PDF_RECOVERY_NOT_ENQUEUED");
    expect(await jobRow("pdfdb-r2", `"status","recoveryAttempt"`)).toEqual({ status: "RUNNING", recoveryAttempt: 0 });
  });

  it("encerra o que não pode ser recuperado, salvo se a linha mudou depois de lida", async () => {
    await stranded("pdfdb-r3", { recoveryAttempt: 1 });
    await stranded("pdfdb-r4", { recoveryAttempt: 1 });
    await stranded("pdfdb-r5");
    await seedJob("pdfdb-r6", { status: "QUEUED" });
    const queue = await queueWith(async id => {
      if (id === getPdfQueueJobId("pdfdb-r4", 1)) await sql.rows(`UPDATE "PdfJob" SET "updatedAt" = now() AT TIME ZONE 'UTC' WHERE "id" = 'pdfdb-r4'`);
      if (id === getPdfQueueJobId("pdfdb-r5")) await sql.rows(`UPDATE "PdfJob" SET "updatedAt" = now() AT TIME ZONE 'UTC' WHERE "id" = 'pdfdb-r5'`);
      return [failedDelivery(id === getPdfQueueJobId("pdfdb-r5") ? "pdfdb-r5" : "outro")];
    });
    await expect(reconcileInterruptedPdfJobs(queue, undefined)).resolves.toBeUndefined();
    expect(await jobRow("pdfdb-r3", `"status","errorCode"`)).toEqual({ status: "FAILED", errorCode: "PDF_PROCESSING_INTERRUPTED" });
    expect(await jobRow("pdfdb-r4")).toEqual({ status: "RUNNING" });
    expect(await jobRow("pdfdb-r5")).toEqual({ status: "RUNNING" });
    expect(await jobRow("pdfdb-r6")).toEqual({ status: "QUEUED" });
    expect(await deliveries()).toHaveLength(0);
  });

  it("continua depois do cursor", async () => {
    for (let index = 10; index < 61; index += 1) await seedJob(`pdfdb-c${index}`, { status: "QUEUED", updatedIn: -10 * 60_000 });
    const queue = await queueWith(async () => [{ state: "retry" }]);
    await expect(reconcileInterruptedPdfJobs(queue, undefined)).resolves.toBe("pdfdb-c59");
    await expect(reconcileInterruptedPdfJobs(queue, "pdfdb-c59")).resolves.toBeUndefined();
  });
});

describe("retenção", () => {
  it("expira, remove e encerra o processamento parado sem tocar no que está ativo", async () => {
    await seedJob("pdfdb-done", { status: "SUCCEEDED", expiresIn: -1_000 });
    await seedJob("pdfdb-queued", { status: "QUEUED", expiresIn: -1_000 });
    await seedJob("pdfdb-fresh", { status: "SUCCEEDED" });
    await seedJob("pdfdb-busy", { status: "RUNNING", expiresIn: -1_000, startedIn: -7 * HOUR });
    await seedJob("pdfdb-stuck", { status: "RUNNING", startedIn: -7 * HOUR, updatedIn: -7 * HOUR });
    await expect(cleanupExpiredPdfJobs()).resolves.toEqual({ cleaned: 2, scanned: 2 });
    expect(await sql.rows(`SELECT "id" FROM "PdfJob" ORDER BY "id"`)).toEqual([{ id: "pdfdb-busy" }, { id: "pdfdb-fresh" }, { id: "pdfdb-queued" }]);
  });

  it("apaga entradas consumidas e zera os bytes apenas de trabalho concluído", async () => {
    await seedJob("pdfdb-in", { status: "SUCCEEDED", inputBytes: 30n });
    await seedArtifact("pdfdb-in-a", "pdfdb-in");
    await seedArtifact("pdfdb-in-p", "pdfdb-in", "PREVIEW");
    await seedArtifact("pdfdb-in-o", "pdfdb-in", "OUTPUT");
    await expect(cleanupCompletedPdfJobInputs("pdfdb-in")).resolves.toEqual({ removed: 2 });
    expect(await sql.rows(`SELECT "id" FROM "PdfArtifact" WHERE "jobId" = 'pdfdb-in'`)).toEqual([{ id: "pdfdb-in-o" }]);
    expect(await jobRow("pdfdb-in", `"inputBytes"::text AS bytes`)).toEqual({ bytes: "0" });
    await expect(cleanupCompletedPdfJobInputs("pdfdb-in")).resolves.toEqual({ removed: 0 });
    await expect(cleanupCompletedPdfJobInputs("pdfdb-missing")).resolves.toEqual({ removed: 0 });
  });

  it("consome a lista de remoções vencidas", async () => {
    await sql.rows(
      `INSERT INTO "PdfFileDeletion" ("jobId","availableAt") VALUES ('pdfdb-del',(now() AT TIME ZONE 'UTC') - interval '1 minute'),
       ('pdfdb-later',(now() AT TIME ZONE 'UTC') + interval '1 hour')`,
    );
    await cleanupDeletedPdfFiles();
    expect(await sql.rows(`SELECT "jobId" FROM "PdfFileDeletion"`)).toEqual([{ jobId: "pdfdb-later" }]);
  });
});

describe("worker", () => {
  type Delivery = { id: string; data: { jobId: string; recoveryAttempt?: number }; retryCount: number; retryLimit: number; priority?: number; expireInSeconds?: number };
  let handle: (jobs: Delivery[]) => Promise<void>;

  beforeAll(async () => {
    const boss = await getPdfQueue();
    const work = vi.spyOn(boss, "work").mockResolvedValue("worker");
    const once = vi.spyOn(process, "once").mockReturnValue(process);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await import("@/workers/pdf-worker");
    handle = work.mock.calls[0]?.[2] as unknown as typeof handle;
    // O batimento consulta o banco antes de anunciar que está pronto.
    expect(info).toHaveBeenCalledWith("[pdf-worker] pronto para processar documentos");
    work.mockRestore();
    once.mockRestore();
    info.mockRestore();
  });

  const delivery = (jobId: string, recoveryAttempt = 0, extra: Partial<Delivery> = {}): Delivery => ({
    id: getPdfQueueJobId(jobId, recoveryAttempt),
    data: { jobId, recoveryAttempt },
    retryCount: 0,
    retryLimit: 2,
    ...extra,
  });

  it("assume a linha uma vez e a marca como falha quando a saída não presta", async () => {
    await seedJob("pdfdb-w1", { status: "QUEUED" });
    mocks.processJob.mockImplementationOnce(async attempt => {
      expect(await jobRow("pdfdb-w1", `"status","progress"`)).toEqual({ status: "RUNNING", progress: 1 });
      await expect(handle([delivery("pdfdb-w1")])).rejects.toThrow("PDF_PROCESSING_ALREADY_RUNNING");
      await sql.rows(`UPDATE "PdfJob" SET "status" = 'SUCCEEDED' WHERE "id" = $1`, [attempt.id]);
    });
    await expect(handle([delivery("pdfdb-w1")])).rejects.toThrow("não gerou um arquivo válido");
    expect(await jobRow("pdfdb-w1", `"status","errorCode"`)).toEqual({ status: "QUEUED", errorCode: "PDF_OUTPUT_INVALID" });
  });

  it("repete ou encerra conforme a tentativa e ignora entregas que não servem", async () => {
    await seedJob("pdfdb-w2", { status: "QUEUED" });
    mocks.processJob.mockRejectedValueOnce(new Error("falha"));
    await expect(handle([delivery("pdfdb-w2")])).rejects.toThrow();
    expect(await jobRow("pdfdb-w2", `"status","completedAt"`)).toEqual({ status: "QUEUED", completedAt: null });
    mocks.processJob.mockRejectedValueOnce(Object.assign(new Error("inválido"), { code: "INVALID_PDF" }));
    await expect(handle([delivery("pdfdb-w2")])).resolves.toBeUndefined();
    expect(await jobRow("pdfdb-w2", `"status","errorCode"`)).toEqual({ status: "FAILED", errorCode: "INVALID_PDF" });

    const calls = mocks.processJob.mock.calls.length;
    await handle([delivery("pdfdb-w2")]);
    // Entrega de recuperação vencida e prazo do Office em operação comum: ninguém assume.
    await seedJob("pdfdb-w3", { status: "QUEUED", recoveryAttempt: 1, expiresIn: -1_000 });
    await handle([delivery("pdfdb-w3", 1)]);
    await seedJob("pdfdb-w4", { status: "QUEUED" });
    await handle([delivery("pdfdb-w4", 0, { priority: 1, expireInSeconds: 2_400 })]);
    expect(mocks.processJob).toHaveBeenCalledTimes(calls);
    expect(await jobRow("pdfdb-w3")).toEqual({ status: "QUEUED" });
    expect(await jobRow("pdfdb-w4")).toEqual({ status: "QUEUED" });
  });

  it("dá ao Office o prazo do lote ao assumir", async () => {
    await seedJob("pdfdb-w5", { status: "QUEUED", operation: "WORD_TO_PDF" });
    mocks.processJob.mockImplementationOnce(async () => {
      expect(Math.abs((await secondsFromNow("pdfdb-w5", "expiresAt")) - 4_200)).toBeLessThan(60);
    });
    await handle([delivery("pdfdb-w5", 0, { priority: 1, expireInSeconds: 2_400 })]);
    expect(await jobRow("pdfdb-w5")).toEqual({ status: "RUNNING" });
  });
});

describe("vagas de planilha", () => {
  const errors = {
    create: (code: string) => Object.assign(new Error(code), { workbook: true }),
    owns: (error: unknown): error is Error => error instanceof Error && "workbook" in error,
  };

  it("há duas vagas por banco, liberadas ao terminar", async () => {
    const signal = new AbortController().signal;
    let release = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let started = 0;
    const hold = () =>
      withWorkbookCapacity(
        signal,
        async () => {
          started += 1;
          await gate;
          return "ok";
        },
        errors,
      );
    const first = hold();
    const second = hold();
    await vi.waitFor(() => expect(started).toBe(2));
    await expect(hold()).rejects.toThrow("BUSY");
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["ok", "ok"]);
    await expect(hold()).resolves.toBe("ok");
    const failure = new Error("da operação");
    await expect(
      withWorkbookCapacity(
        signal,
        async () => {
          throw failure;
        },
        errors,
      ),
    ).rejects.toBe(failure);
  });
});
