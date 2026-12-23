import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncEscalaWorkforceDraft, previewEscalaWorkforceDraft } from "./global-workforce-sync";
import { escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import type { EscalaActor } from "../access/access";
import type { EscalaInput } from "../types";

const mocks = vi.hoisted(() => ({
  tx: {
    escalaWorkspace: { findFirst: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
    escalaRevision: { findUnique: vi.fn(), create: vi.fn() },
    auditLog: { create: vi.fn() },
  },
  read: vi.fn(),
  base: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: (run: (tx: typeof mocks.tx) => unknown) => run(mocks.tx) } }));
vi.mock("../access/access", async original => ({
  ...(await original<typeof import("../access/access")>()),
  lockEscalaAccess: vi.fn(),
  requireEscalaCapability: vi.fn(async () => ({ mode: "SCOPED" })),
}));
vi.mock("../service", () => ({ getEscalaForRead: mocks.read, parseEscalaInput: (input: unknown) => input }));
vi.mock("./global-workforce-draft", async original => ({
  ...(await original<typeof import("./global-workforce-draft")>()),
  readWorkforceForDraft: mocks.base,
}));
vi.mock("../planning-context.server", () => ({ planningContext: async (_actor: unknown, _id: string, input: unknown) => input }));

const day = "2026-12-19";
const shift = { id: "s1", name: "Diurno", segments: [{ start: 480, end: 720, kind: "WORK" as const }] };
const employee = {
  id: "local",
  registration: "0007",
  name: "Pessoa Exemplo",
  role: "Atendente",
  sector: "Caixa",
  weeklyHours: 40 as const,
  scheduleMode: "TIMED" as const,
  shiftIds: ["s1"],
  activeFrom: "2026-12-01",
  offMode: "VARIABLE" as const,
  fixedOffDays: [],
  offPattern: "ANY" as const,
  maxConsecutiveSundays: 1 as const,
  preferredOffDays: [],
  historyKnown: false,
  history: [],
};
const input: EscalaInput = {
  branchCode: "01",
  branchName: "Filial",
  schemaVersion: 1,
  timeZone: "America/Sao_Paulo",
  planningWeekStartsOn: "SUNDAY",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  defaultWeeklyHours: 40,
  policy: {
    source: "Cenário sintético",
    validFrom: "2026-12-01",
    validUntil: "2026-12-31",
    reviewed: true,
    reviewedBy: "Teste",
    weeklyLimit: 40,
    dailyLimitMinutes: 480,
    compensationAuthorized: false,
    minInterShiftMinutes: 660,
    minWeeklyRestMinutes: 2100,
    minMealMinutes: 60,
    maxConsecutiveWorkDays: 5,
    closedDates: [],
    holidayDates: [],
    authorizedHolidayDates: [],
    holidayRestAllowed: false,
    nightWorkReviewed: false,
  },
  demands: [],
  employees: [employee],
  shifts: [shift],
  assignments: [{ employeeId: "local", date: day, kind: "WORK", shiftId: "s1", locked: true }],
};
const snapshot = escalaWorkforceSnapshotSchema.parse({
  version: 1,
  people: [{ branchCode: "01", dismissedFrom: null, employee: { ...employee, id: "global" } }],
  catalogs: [{ branchCode: "01", shifts: [shift] }],
  absences: [{ registration: "0007", startDate: day, endDate: day, source: "FPHI105" }],
});
const actor = { tenantId: "t", userId: "u", admin: true, accountSessionId: "session" } as EscalaActor;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "segredo-sintetico-com-mais-de-32-caracteres");
  mocks.read.mockResolvedValue({ id: "w", revision: 2, status: "DRAFT", input });
  mocks.base.mockResolvedValue({ revision: 3, snapshot });
  mocks.tx.escalaWorkspace.findFirst.mockResolvedValue({ workforceState: null });
  mocks.tx.escalaRevision.findUnique.mockResolvedValue({ status: "DRAFT", input, approvedPolicyVersionId: null });
});

describe("pessoas mantidas na atualização do rascunho", () => {
  it("devolve nome e dias para a tela e grava só a matrícula na auditoria", async () => {
    const preview = await previewEscalaWorkforceDraft(actor, "w", 2);
    expect(preview.skippedPeople).toEqual([expect.objectContaining({ registration: "0007", name: "Pessoa Exemplo", dates: [day] })]);
    await syncEscalaWorkforceDraft(actor, "w", 2, preview.proof);
    expect(mocks.tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.tx.auditLog.create.mock.calls)).not.toContain("Pessoa Exemplo");
  });
});
