import { createHash } from "node:crypto";
import { expect, vi } from "vitest";
import { auth } from "@/auth";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { enforcePersistentRateLimit } from "@/lib/api/security";
import { getEscalaScopedModuleSession } from "@/lib/escalas/access/operator-session-store";
import { dbFake } from "@/test/db-fake";

/**
 * Apoio dos testes das rotas de comando das Escalas: sessão, limite de requisições e banco
 * são dublês; os serviços ficam com a implementação real até o teste substituí-los.
 */
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("next/headers", async original => ({ ...(await original<typeof import("next/headers")>()), headers: async () => new Headers() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(),
}));
vi.mock("@/lib/escalas/access/operator-session-store", async original => ({
  ...(await original<typeof import("@/lib/escalas/access/operator-session-store")>()),
  getEscalaScopedModuleSession: vi.fn(),
}));

export const rate = vi.mocked(enforcePersistentRateLimit);
const signedSession = vi.mocked(auth as unknown as () => Promise<unknown>);
const scopedSession = vi.mocked(getEscalaScopedModuleSession as unknown as () => Promise<unknown>);

export const administrator = { userId: "u1", tenantId: "t1", admin: true };
export const nominalActor = { userId: null, tenantId: "t1", admin: false, moduleSessionId: "operator-session" };

export function draftInput() {
  const input = newInput("02", "Filial sintética", "2026-12", 42);
  input.employees = [{ ...newEmployee(42), id: "e1", registration: "0001", name: "Pessoa sintética", activeFrom: "2026-12-01" }];
  return input;
}

/** Volta ao estado inicial: administrador autenticado, sem limite atingido e banco vazio. */
export function resetCommandTest() {
  dbFake.reset();
  signedSession.mockResolvedValue({ user: { id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" }, expires: "2099" });
  scopedSession.mockResolvedValue(null);
  rate.mockReset();
  rate.mockResolvedValue(null);
}

export function signedOut() {
  signedSession.mockResolvedValue(null);
  scopedSession.mockResolvedValue(null);
}

/** Operador nominal que só consulta a filial 02: toda alteração precisa ser recusada pelo serviço real. */
export function readOnlyOperator() {
  signedSession.mockResolvedValue(null);
  scopedSession.mockResolvedValue({ sessionId: nominalActor.moduleSessionId, principal: { tenantId: nominalActor.tenantId } });
  const { models } = dbFake;
  models.EscalaModuleAccessPolicy.first.mockResolvedValue({ tenantId: "t1", mode: "SCOPED", version: 1 });
  models.EscalaModuleSession.first.mockResolvedValue({
    id: nominalActor.moduleSessionId,
    tenantId: "t1",
    operatorId: "operator",
    createdAt: new Date("2025-01-01"),
    expiresAt: new Date("2099-01-01"),
    revokedAt: null,
    permissionVersion: 1,
    accessPolicyVersion: 1,
    operator: {
      id: "operator",
      tenantId: "t1",
      active: true,
      permissionVersion: 1,
      branchGrants: [{ tenantId: "t1", operatorId: "operator", branchCode: "02", active: true, capabilities: ["workspace.read"] }],
    },
  });
  const input = draftInput();
  const stored = {
    id: "w1",
    tenantId: "t1",
    branchCode: "02",
    branchName: input.branchName,
    startDate: input.startDate,
    endDate: input.endDate,
    revision: 1,
    status: "DRAFT",
    updatedAt: new Date("2026-12-01"),
  };
  models.EscalaWorkspace.first.mockResolvedValue(stored);
  models.EscalaRevision.first.mockResolvedValue({ input, revision: 1, status: "DRAFT", createdAt: stored.updatedAt, approvedPolicyVersionId: null });
}

export function commandRequest(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { origin: "http://localhost", "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export type Bucket = "escalas-write" | "escalas-solver" | "escalas-control";
const BUCKETS = {
  "escalas-write": { limit: 30, windowMs: 60_000 },
  "escalas-solver": { limit: 6, windowMs: 120_000 },
  "escalas-control": { limit: 90, windowMs: 60_000 },
};

/** A chave do limite é por pessoa e sessão, igual em todas as rotas: o balde de escrita é compartilhado. */
export function bucketFor(bucket: Bucket, actor: { tenantId: string; userId: string | null; moduleSessionId?: string } = administrator) {
  const owner = createHash("sha256")
    .update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, undefined]))
    .digest("hex")
    .slice(0, 24);
  return { keyPrefix: `${bucket}:${owner}`, ...BUCKETS[bucket] };
}

export async function errorOf(response: Response) {
  return { status: response.status, code: (await response.json()).error?.code as string | undefined };
}

/** Recusas que valem para qualquer comando: sessão, origem, tipo do corpo, formato e limite. */
export async function expectCommonRefusals(post: (request: Request) => Promise<Response>, path: string, body: Record<string, unknown>, bucket: Bucket) {
  expect(await errorOf(await post(commandRequest(path, body, { origin: "https://foreign.test" })))).toEqual({ status: 403, code: "ORIGIN_NOT_ALLOWED" });
  expect(await errorOf(await post(commandRequest(path, body, { "content-type": "text/plain" })))).toMatchObject({ status: 415 });
  expect(await errorOf(await post(commandRequest(path, body, { "content-length": String(4 * 1024 * 1024 + 1) })))).toMatchObject({ status: 413 });
  expect(await errorOf(await post(commandRequest(path, "{")))).toEqual({ status: 400, code: "INVALID_JSON" });
  expect(await errorOf(await post(commandRequest(path, { ...body, tenantId: "foreign" })))).toEqual({ status: 400, code: "ESCALA_INVALID_COMMAND" });
  expect(rate).not.toHaveBeenCalled();
  rate.mockResolvedValueOnce(Response.json({ error: "limit" }, { status: 429, headers: { "Retry-After": "73" } }) as never);
  const limited = await post(commandRequest(path, body));
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("73");
  expect(rate).toHaveBeenLastCalledWith(expect.any(Request), bucketFor(bucket));
  signedOut();
  expect(await errorOf(await post(commandRequest(path, body)))).toEqual({ status: 401, code: "ESCALA_ACCESS_REQUIRED" });
}
