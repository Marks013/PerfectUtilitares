import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { EscalaError } from "@/lib/escalas/errors";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { GET, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), load: vi.fn(), previous: vi.fn(), revision: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.auth }));
vi.mock("@/lib/escalas/service", () => ({ getEscala: mocks.load }));
vi.mock("@/lib/prisma", () => ({ prisma: { escalaWorkspace: { findFirst: mocks.previous }, escalaRevision: { findFirst: mocks.revision } } }));

const actor = { tenantId: "tenant-teste", admin: false, userId: null, moduleSessionId: "sessao-teste" };
const url = (query = "id=rascunho&revision=4") => new Request(`https://example.test/api/escalas/fixed-rest-changes?${query}`);

function fixture(month: string, fixed: number[]) {
  const input = newInput("07", "Filial sintética", month, 42);
  const person = {
    ...newEmployee(42, input.shifts[0].id),
    id: "pessoa",
    registration: "0007",
    name: "Pessoa sintética",
    sector: "Caixa",
    role: "Operador",
    activeFrom: `${month}-01`,
    shiftIds: [],
  };
  input.employees = [{ ...person, offMode: fixed.length ? "FIXED" : "VARIABLE", fixedOffDays: fixed }];
  return input;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ ok: true, actor });
  mocks.load.mockImplementation(
    async () =>
      ({
        input: fixture("2027-01", [6, 5]),
        id: "rascunho",
        revision: 4,
        status: "DRAFT",
        canEdit: true,
        canPublish: false,
        updatedAt: "2027-01-01",
        validation: { valid: true, readyToPublish: true, issues: [], summaries: [], minimumCoverageMargin: 0 },
      }) satisfies EscalaWorkspace,
  );
});

describe("GET /api/escalas/fixed-rest-changes", () => {
  it("compara as folgas fixas com o último mês publicado da filial", async () => {
    mocks.previous.mockResolvedValue({ id: "dezembro", startDate: "2026-12-01", endDate: "2026-12-31" });
    mocks.revision.mockResolvedValue({ input: fixture("2026-12", [6, 0]) });
    const response = await GET(url());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      previous: { startDate: "2026-12-01", endDate: "2026-12-31" },
      changes: { people: 1, changes: [{ registration: "0007", previousDays: ["segunda", "domingo"], days: ["sábado", "domingo"] }] },
    });
    expect(mocks.previous).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: "tenant-teste", id: { not: "rascunho" } }) }),
    );
  });

  it("responde que não há mês publicado anterior quando é o primeiro", async () => {
    mocks.previous.mockResolvedValue(null);
    const response = await GET(url());
    expect(await response.json()).toEqual({ previous: null });
  });

  it("recusa consulta inválida, revisão antiga, acesso negado e métodos de escrita", async () => {
    expect((await GET(url("id=rascunho"))).status).toBe(400);
    expect((await GET(url("id=rascunho&revision=0"))).status).toBe(400);
    expect((await GET(url("id=rascunho&revision=3"))).status).toBe(409);
    mocks.auth.mockResolvedValue({ ok: false, response: Response.json({ error: "x" }, { status: 401 }) });
    expect((await GET(url())).status).toBe(401);
    mocks.load.mockRejectedValue(new EscalaError(403, "ESCALA_BRANCH_FORBIDDEN", "Você não possui acesso a esta filial."));
    mocks.auth.mockResolvedValue({ ok: true, actor });
    expect((await GET(url())).status).toBe(403);
    expect((await POST()).status).toBe(405);
  });
});
