import { dbFake, uniqueViolation } from "@/test/db-fake";
import { editDraftAbsences } from "../roster/manual-absence";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyTurnoSwap, previewTurnoSwap } from "../shift-catalog/swap";
import type { EscalaInput } from "../types";
import {
  createEscala,
  createEscalaApproved,
  createEscalaMonth,
  addEscalaEmployee,
  changeEscalaAbsence,
  rebaseEscalaApproval,
  generateEscala,
  getEscala,
  getEscalaForOperationalReport,
  getEscalaForRead,
  listEscalas,
  parseEscalaInput,
  saveEscala,
  upgradeEscalaCalendar,
  recheckEscalaGeneration,
  validateEscalaOperational,
} from "./service";
import { preserveLockedAssignments } from "../policy/draft-save-policy";
import { removeEscalaEmployee } from "./service";
import { reopenEscalaPublication } from "./reopen-publication";
import { buildEscalaApprovedPolicy } from "../policy/approved-policy";
import { refreshInformationalCoverage } from "../generation/automatic-coverage";
import { ESCALA_OPERATOR_CAPABILITIES } from "../access/permissions";
import { allowedBranches, branchPermission, escalaActor, requireEscalaPermission, requireEscalaCapability } from "../access/access";
import { addDays, dateRange, dayOfWeek } from "../dates";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { validateEscala } from "../validation/validation";
import { preservePublishedDays, publishedPlanningContext } from "../calendar/continuity";
import { generationScenarioBasis } from "../hours/hours-reference";
import { withFixedRestSlots } from "../rest/fixed-rest";
import { admitCandidateReference, issueCandidateReceipt, selectCandidateReference } from "../solver/candidate-reference.server";
import { scopedMonthDraft } from "./scoped-month-draft";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { changeBranchWeeklyHours, newInput } from "../../../components/escalas/workspace/workspace-model";
import { preparedShiftSignature } from "../generation/preparation";
import { escalaInputSchema } from "../schema";
import { prepareGeneration } from "../generation/generation";
import { signEscalaProposal } from "../solver/proposal-proof";

import { manualCatalogShift, materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
const mocks = vi.hoisted(() => ({
  workspace: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  revision: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  grants: { findUnique: vi.fn(), findMany: vi.fn() },
  audit: { create: vi.fn(), findFirst: vi.fn() },
  importedTeam: { findUnique: vi.fn(), upsert: vi.fn() },
  transaction: vi.fn(),
  solve: vi.fn(),
  peers: vi.fn(),
  interbranchPeers: vi.fn(),
  advisory: vi.fn(),
  catalogEntry: vi.fn(),
  policy: vi.fn(),
  user: vi.fn(),
  session: vi.fn(),
  approval: vi.fn(),
  createApproval: vi.fn(),
  periodApprovals: vi.fn(),
  workforce: vi.fn(),
  municipalHolidays: vi.fn(),
  solverSecretPath: undefined as string | undefined,
  solverSecretDescriptor: undefined as number | undefined,
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
// Cada espião é o do dublê do banco; os que continuam `vi.fn()` recebem a chamada encaminhada no `beforeEach`.
const { models } = dbFake;
Object.assign(mocks.workspace, {
  findFirst: models.EscalaWorkspace.first,
  create: models.EscalaWorkspace.create,
  updateMany: models.EscalaWorkspace.updateAndCount,
});
Object.assign(mocks.revision, { findMany: models.EscalaRevision.all, create: models.EscalaRevision.create });
Object.assign(mocks.grants, { findMany: models.EscalaBranchAccess.all });
Object.assign(mocks.audit, { create: models.AuditLog.create, findFirst: models.AuditLog.first });
Object.assign(mocks.importedTeam, { findUnique: models.EscalaImportedTeam.first, upsert: models.EscalaImportedTeam.upsert });
Object.assign(mocks, {
  transaction: dbFake.transaction,
  policy: models.EscalaModuleAccessPolicy.first,
  user: models.User.first,
  session: models.EscalaModuleSession.first,
  approval: models.EscalaBranchPolicyVersion.first,
  createApproval: models.EscalaBranchPolicyVersion.create,
  periodApprovals: models.EscalaBranchPolicyVersion.all,
  workforce: models.EscalaWorkforce.first,
  municipalHolidays: models.EscalaMunicipalHolidaySettings.first,
});
/** Roteia o que o Prisma 8 lê pela mesma operação: a semana vizinha dentro da transação e a revisão pela chave. */
function routeSharedOperations() {
  const findPeers = (query: { where?: { branchCode?: string | { not?: string } } }) =>
    typeof query.where?.branchCode === "object" && query.where.branchCode.not ? mocks.interbranchPeers(query) : mocks.peers(query);
  // A relação incluída vem sempre como lista no Prisma 8.
  models.EscalaWorkspace.all.mockImplementation(async query => {
    const rows: object[] = await (dbFake.calls.at(-1)?.inTransaction ? findPeers(query) : mocks.workspace.findMany(query));
    return rows?.map(found => ({ revisions: [], ...found }));
  });
  models.EscalaRevision.first.mockImplementation(async query =>
    typeof query.where?.revision === "number" ? mocks.revision.findUnique(query) : mocks.revision.findFirst(query),
  );
  dbFake.execute.mockImplementation(async ({ sql, values }) => (sql.includes("pg_advisory") ? mocks.advisory(sql, ...values) : 1));
}
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: new Proxy(fs.openSync, {
      apply(target, receiver, args) {
        const fd = Reflect.apply(target, receiver, args);
        if (process.platform === "win32" && args[0] === mocks.solverSecretPath) mocks.solverSecretDescriptor = fd;
        return fd;
      },
    }),
    closeSync: new Proxy(fs.closeSync, {
      apply(target, receiver, args) {
        try {
          return Reflect.apply(target, receiver, args);
        } finally {
          if (args[0] === mocks.solverSecretDescriptor) mocks.solverSecretDescriptor = undefined;
        }
      },
    }),
    fstatSync: new Proxy(fs.fstatSync, {
      apply(target, receiver, args) {
        const stats = Reflect.apply(target, receiver, args);
        if (process.platform === "win32" && args[0] === mocks.solverSecretDescriptor) {
          // Windows reports synthetic POSIX mode bits. Emulate the owner-only mode of this fixture alone.
          stats.mode &= ~0o077;
        }
        return stats;
      },
    }),
  };
});
vi.mock("../solver/solver-client", async original => ({ ...(await original<typeof import("../solver/solver-client")>()), solveEscala: mocks.solve }));
vi.mock("../shift-catalog/catalog", async original => ({
  ...(await original<typeof import("../shift-catalog/catalog")>()),
  getTurnoCatalogEntry: mocks.catalogEntry,
  getActiveTurnoCatalogEntry: mocks.catalogEntry,
  findTurnoCatalogCode: async () => null,
}));
vi.mock("../solver/solver-transport", async original => {
  const crypto = await import("node:crypto");
  return {
    ...(await original<typeof import("../solver/solver-transport")>()),
    candidateReferenceSignature: (payload: string) => crypto.createHmac("sha256", "synthetic-receipt-key").update(payload).digest("hex"),
  };
});
const actor = { tenantId: "company-a", userId: "user-a", admin: true, accountSessionId: "test-login" };
const operator = { ...actor, userId: "operator-a", admin: false };

function input(): EscalaInput {
  return {
    schemaVersion: 1,
    branchCode: "02",
    branchName: "Filial 2",
    startDate: "2026-10-26",
    endDate: "2026-11-01",
    defaultWeeklyHours: 42,
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "Instrumento validado no cenário",
      validFrom: "2026-01-01",
      validUntil: "2027-01-01",
      reviewed: true,
      reviewedBy: "Responsável",
      weeklyLimit: 44,
      dailyLimitMinutes: 600,
      compensationAuthorized: true,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      limitContinuousWorkBlocks: false,
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: true,
      nightWorkReviewed: false,
    },
    employees: [
      {
        id: "e1",
        registration: "0001",
        name: "Ana",
        sector: "Reposição",
        role: "Repositor",
        weeklyHours: 42,
        shiftIds: ["day"],
        activeFrom: "2026-10-26",
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: 1,
        sundayRestRule: "CLT_386",
        preferredOffDays: [5, 6],
        historyKnown: false,
        history: [],
      },
    ],
    shifts: [
      {
        id: "day",
        name: "Diurno",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1044, kind: "WORK" },
        ],
      },
    ],
    demands: Array.from({ length: 7 }, (_, index) => ({
      id: `d${index}`,
      date: new Date(Date.UTC(2026, 9, 26 + index)).toISOString().slice(0, 10),
      sector: "Reposição",
      start: 480,
      end: 720,
      minimum: index < 5 ? 1 : 0,
    })),
    assignments: Array.from({ length: 7 }, (_, index) => ({
      employeeId: "e1",
      date: new Date(Date.UTC(2026, 9, 26 + index)).toISOString().slice(0, 10),
      kind: index < 5 ? ("WORK" as const) : ("OFF" as const),
      ...(index < 5 ? { shiftId: "day" } : {}),
    })),
  };
}
/** Complete v2 proposal: Thursday/Sunday rest, Saturday work, unchanged manual staffing minima. */
function generatedInput(): EscalaInput {
  const value = input();
  value.assignments = value.assignments.map(day =>
    day.date === "2026-10-29"
      ? { employeeId: day.employeeId, date: day.date, kind: "OFF" as const }
      : day.date === "2026-10-31"
        ? { ...day, kind: "WORK" as const, shiftId: "day" }
        : day,
  );
  value.demands = value.demands.map(demand => ({ ...demand, minimum: demand.date === "2026-10-29" || demand.date === "2026-11-01" ? 0 : 1 }));
  return value;
}

function row(overrides = {}) {
  return {
    id: "w1",
    tenantId: actor.tenantId,
    branchCode: "02",
    branchName: "Filial 2",
    startDate: "2026-10-26",
    endDate: "2026-11-01",
    revision: 1,
    status: "DRAFT",
    updatedAt: new Date("2026-10-26T12:00:00Z"),
    ...overrides,
  };
}
function version(value = input(), revision = 1, status = "DRAFT") {
  return { input: value, revision, status, createdAt: row().updatedAt };
}

function period(startDate: string, weeks = 1): EscalaInput {
  const value = input();
  value.startDate = startDate;
  value.endDate = addDays(startDate, weeks * 7 - 1);
  value.employees[0].activeFrom = "2020-01-01";
  value.employees[0].historyKnown = true;
  const assignment = (date: string) => ({
    employeeId: "e1",
    date,
    kind: dayOfWeek(date) < 5 ? ("WORK" as const) : ("OFF" as const),
    ...(dayOfWeek(date) < 5 ? { shiftId: "day" } : {}),
  });
  value.employees[0].history = dateRange(addDays(startDate, -21), addDays(startDate, -1)).map(assignment);
  value.assignments = dateRange(value.startDate, value.endDate).map(assignment);
  value.demands = dateRange(value.startDate, value.endDate).map(date => ({
    id: `d-${date}`,
    date,
    sector: "Reposição",
    start: 480,
    end: 720,
    minimum: dayOfWeek(date) < 5 ? 1 : 0,
  }));
  return value;
}

function useCurrent(value: EscalaInput, status = "DRAFT") {
  mocks.workspace.findFirst.mockResolvedValue(row({ branchCode: value.branchCode, startDate: value.startDate, endDate: value.endDate, status }));
  mocks.revision.findUnique.mockResolvedValue(version(value, 1, status));
}

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  routeSharedOperations();
  mocks.workspace.findFirst.mockResolvedValue(row());
  mocks.workspace.findMany.mockResolvedValue([row()]);
  mocks.workspace.create.mockResolvedValue(row());
  mocks.workspace.updateMany.mockResolvedValue(1);
  mocks.revision.findUnique.mockResolvedValue(version());
  mocks.revision.findMany.mockResolvedValue([]);
  mocks.grants.findMany.mockResolvedValue([]);
  vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "synthetic-service-proposal-test-material-00000");
  vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", "0");
  mocks.policy.mockResolvedValue({ tenantId: "company-a", mode: "SCOPED", version: 1 });
  mocks.user.mockImplementation(async ({ where }) => ({
    id: where.id,
    tenantId: where.tenantId,
    status: "ACTIVE",
    role: where.id === "operator-a" ? "OPERATOR" : "ADMIN",
  }));
  mocks.peers.mockResolvedValue([]);
  mocks.interbranchPeers.mockResolvedValue([]);
  mocks.workforce.mockResolvedValue(null);
  mocks.municipalHolidays.mockResolvedValue(null);
  mocks.advisory.mockResolvedValue(1);
  mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments: generatedInput().assignments, wallTimeSeconds: 0.1, message: "Proposta viável" });
});
afterEach(() => vi.unstubAllEnvs());

// These cases exercise the optional coverage advisories, which production keeps off by default.
// Assigned directly: the per-test vi.unstubAllEnvs() cleanup must not switch it off.
process.env.NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES = "1";

describe("canonical scheduling branch service", () => {
  it("rechecks a signed split-week proposal when the adjacent month is published before application", async () => {
    const june = newInput("06", "Filial 6", "2027-06", 42);
    const person = { ...input().employees[0], activeFrom: "2020-01-01", scheduleMode: "UNTIMED" as const, shiftIds: [] };
    june.policy.calendarMode = "MANUAL";
    june.employees = [person];
    useCurrent(june);
    const candidate: EscalaInput = {
      ...june,
      assignments: dateRange("2027-06-01", "2027-06-05").map((date, index) => ({
        employeeId: person.id,
        date,
        kind: index < 2 ? "OFF" : "DUTY",
      })),
    };
    const proof = signEscalaProposal(await recheckEscalaGeneration(actor, "w1", 1), candidate);
    const may = newInput("06", "Filial 6", "2027-05", 42);
    may.employees = [person];
    may.assignments = [
      { employeeId: person.id, date: "2027-05-30", kind: "OFF" },
      { employeeId: person.id, date: "2027-05-31", kind: "DUTY" },
    ];
    mocks.peers.mockResolvedValue([{ revisions: [{ input: may }] }]);
    await expect(saveEscala(actor, "w1", 1, candidate, false, { proposalProof: proof })).rejects.toMatchObject({
      code: "ESCALA_PUBLISHED_CONTINUITY",
      message: expect.stringContaining("4 dias de trabalho e 3 folgas"),
    });
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    may.assignments[0].kind = "DUTY";
    await expect(saveEscala(actor, "w1", 1, candidate, false, { proposalProof: proof })).resolves.toMatchObject({ revision: 2, status: "DRAFT" });
    expect(mocks.revision.create).toHaveBeenCalledOnce();
  });

  it("reads a published holiday snapshot without consulting newer shared settings", async () => {
    const published = input();
    published.policy.holidayDates = ["2026-10-30"];
    useCurrent(published, "PUBLISHED");
    mocks.municipalHolidays.mockResolvedValue({
      revision: 2,
      snapshot: {
        UMUARAMA: { holidayDates: [], closedDates: [] },
        ICARAIMA: { holidayDates: ["2026-10-31"], closedDates: [] },
      },
    });
    expect((await getEscala(actor, "w1", 1)).input.policy.holidayDates).toEqual(["2026-10-30"]);
    expect(mocks.municipalHolidays).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it.each([
    ["01", "2026-10-30", "2026-10-31"],
    ["02", "2026-10-31", "2026-10-30"],
  ])("saves new drafts with only the shared calendar of branch %s", async (branchCode, retained, otherCity) => {
    vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", "1");
    const value = { ...input(), branchCode };
    mocks.municipalHolidays.mockResolvedValue({
      revision: 1,
      snapshot: {
        UMUARAMA: { holidayDates: ["2026-10-30"], closedDates: [] },
        ICARAIMA: { holidayDates: ["2026-10-31"], closedDates: [] },
      },
    });
    const saved = await createEscala(actor, value);
    expect(saved.input.policy.holidayDates).toContain(retained);
    expect(saved.input.policy.holidayDates).not.toContain(otherCity);
    expect(value.policy.holidayDates).not.toContain(retained);
    expect(mocks.municipalHolidays).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: actor.tenantId } }));
  });
  it.each(["ICARAIMA", "UMUARAMA"] as const)("rechecks a signed proposal after the %s calendar changes", async municipality => {
    vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", "1");
    const value = { ...input(), generationMode: "HOURS_ONLY" as const, assignments: [], demands: [] };
    useCurrent(value);
    const proposal = await generateEscala(actor, "w1", 1);
    expect(proposal.proposalProof).toEqual(expect.any(String));
    mocks.municipalHolidays.mockResolvedValue({
      revision: 1,
      snapshot: {
        UMUARAMA: { holidayDates: municipality === "UMUARAMA" ? ["2026-10-29"] : [], closedDates: [] },
        ICARAIMA: { holidayDates: municipality === "ICARAIMA" ? ["2026-10-29"] : [], closedDates: [] },
      },
    });
    const apply = saveEscala(actor, "w1", 1, proposal.proposalInput, false, { proposalProof: proposal.proposalProof });
    if (municipality === "ICARAIMA") {
      await expect(apply).rejects.toMatchObject({ code: "ESCALA_MUNICIPAL_CALENDAR_CHANGED", status: 409 });
      expect(mocks.revision.create).not.toHaveBeenCalled();
    } else {
      await expect(apply).resolves.toMatchObject({ revision: 2 });
    }
  });

  it("applies saved municipal settings to a signed proposal even while registry writes are paused", async () => {
    const saved = { ...input(), generationMode: "HOURS_ONLY" as const, assignments: [], demands: [] };
    useCurrent(saved);
    mocks.municipalHolidays.mockResolvedValue({
      revision: 1,
      snapshot: {
        UMUARAMA: { holidayDates: [], closedDates: [] },
        ICARAIMA: { holidayDates: ["2026-10-31"], closedDates: ["2026-10-31"] },
      },
    });
    const proposal = await generateEscala(actor, "w1", 1);
    expect(proposal.proposalProof).toEqual(expect.any(String));
    expect(proposal.proposalInput.policy).toMatchObject({
      holidayDates: expect.arrayContaining(["2026-10-31"]),
      closedDates: expect.arrayContaining(["2026-10-31"]),
      calendarProvenance: { version: "municipal-shared-v1", municipality: "ICARAIMA" },
    });
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect((await getEscala(actor, "w1", 1)).input.policy.holidayDates).toEqual(saved.policy.holidayDates);
    const applied = await saveEscala(actor, "w1", 1, proposal.proposalInput, false, { proposalProof: proposal.proposalProof });
    expect(applied.input.policy).toEqual(proposal.proposalInput.policy);
  });

  it("freezes generic edits to a published revision", async () => {
    const published = input();
    useCurrent(published, "PUBLISHED");
    await expect(saveEscala(actor, "w1", 1, published)).rejects.toMatchObject({ code: "ESCALA_REOPEN_REQUIRED", status: 409 });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("cannot reopen again after a concurrent change or accept an already open draft", async () => {
    useCurrent(input(), "PUBLISHED");
    const identity = { ...actor };
    mocks.workspace.updateMany.mockResolvedValue(0);
    await expect(reopenEscalaPublication(identity, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION", status: 409 });
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.audit.create).not.toHaveBeenCalled();

    useCurrent(input());
    await expect(reopenEscalaPublication(identity, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_NOT_PUBLISHED", status: 409 });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("rechecks publication authority within the same transaction as reopening", async () => {
    useCurrent(input(), "PUBLISHED");
    // Read the workspace and authorize the request while the account is active.
    const authorized = { id: actor.userId, tenantId: actor.tenantId, role: "ADMIN", status: "ACTIVE", securityVersion: 1 };
    mocks.user
      .mockResolvedValueOnce(authorized)
      .mockResolvedValueOnce(authorized)
      .mockResolvedValueOnce({ ...authorized, status: "INACTIVE" });
    await expect(reopenEscalaPublication({ ...actor }, "w1", 1)).rejects.toMatchObject({ status: 403 });
    expect(mocks.advisory).toHaveBeenCalled();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("upgrades the real service into a separate Sunday draft without transferring approval or writing its source", async () => {
    const source = input();
    source.planningWeekStartsOn = "MONDAY";
    const before = structuredClone(source);
    useCurrent(source);
    mocks.workspace.create.mockResolvedValue(row({ id: "sunday-draft", startDate: "2026-10-25", endDate: "2026-10-31" }));
    const upgraded = await upgradeEscalaCalendar(actor, "w1", 1);
    expect(upgraded.id).toBe("sunday-draft");
    expect(upgraded.input).toMatchObject({
      planningWeekStartsOn: "SUNDAY",
      planningCalendarSource: { workspaceId: "w1", revision: 1 },
      startDate: "2026-10-25",
      endDate: "2026-10-31",
    });
    expect(mocks.revision.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ workspaceId: "sunday-draft", revision: 1, approvedPolicyVersionId: null }) }),
    );
    expect(source).toEqual(before);
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.solve).not.toHaveBeenCalled();
  });
  it("rejects an upgrade whose source changed while waiting for the creation lock", async () => {
    const source = input();
    source.planningWeekStartsOn = "MONDAY";
    useCurrent(source);
    mocks.advisory.mockImplementationOnce(async () => {
      mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
      return 1;
    });
    await expect(upgradeEscalaCalendar(actor, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    expect(mocks.workspace.create).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("rejects a client-supplied calendar origin and mutation of a saved origin", async () => {
    const value: EscalaInput = { ...period("2026-10-25"), planningWeekStartsOn: "SUNDAY", planningCalendarSource: { workspaceId: "source", revision: 1 } };
    await expect(createEscala(actor, value)).rejects.toMatchObject({ code: "ESCALA_CALENDAR_SOURCE_INVALID" });
    useCurrent(value);
    const changed = structuredClone(value);
    changed.planningCalendarSource = { workspaceId: "other", revision: 1 };
    await expect(saveEscala(actor, "w1", 1, changed)).rejects.toMatchObject({ code: "ESCALA_CALENDAR_SOURCE_CHANGED" });
    expect(mocks.workspace.create).not.toHaveBeenCalled();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });
  it("carries real Python-shaped automatic work through client, proposal, save, reload and swap", async () => {
    const folder = mkdtempSync(join(tmpdir(), "escalas-consumer-")),
      secret = join(folder, "secret");
    writeFileSync(secret, "s".repeat(64), { mode: 0o600 });
    mocks.solverSecretPath = secret;
    vi.stubEnv("ESCALAS_SOLVER_SECRET_FILE", secret);
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const value = input();
    value.assignments = [];
    value.demands = [];
    value.employees[0].sourceSchedule = { report: "FPRE136", code: "X", description: "CSV", weekday: "08:00-12:00 / 13:00-17:24", saturday: "08:00-12:00" };
    const pythonDays = generatedInput().assignments;
    expect(pythonDays.every(day => !("locked" in day))).toBe(true);
    const worker = vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: pythonDays, wallTimeSeconds: 1, message: "Synthetic" }));
    vi.stubGlobal("fetch", worker);
    const actual = await vi.importActual<typeof import("../solver/solver-client")>("../solver/solver-client");
    mocks.solve.mockImplementation(actual.solveEscala);
    useCurrent(value);
    try {
      const generated = await generateEscala(actor, "w1", 1);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(generated.proposalInput.assignments.filter(day => day.kind === "WORK").every(day => day.locked === false)).toBe(true);
      expect(pythonDays.every(day => !("locked" in day))).toBe(true);
      const saved = await saveEscala(actor, "w1", 1, generated.proposalInput);
      mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
      mocks.revision.findUnique.mockResolvedValue(version(saved.input, 2));
      const loaded = await getEscala(actor, "w1");
      expect(loaded.input.assignments).toEqual(generated.proposalInput.assignments);
      mocks.catalogEntry.mockResolvedValue({ code: 1500, markings: ["07:00", "11:00", "12:00", "16:24"], name: "Selected" });
      const preview = await previewTurnoSwap(actor, {
        workspaceId: "w1",
        expectedRevision: 2,
        employeeId: "e1",
        catalogCode: 1500,
        effectiveFrom: "2026-10-27",
        effectiveUntil: "2026-10-27",
      });
      expect(preview.canApply).toBe(true);
      expect(preview.affected.map(day => day.date)).toEqual(["2026-10-27"]);
      const changed = await applyTurnoSwap(actor, {
        workspaceId: "w1",
        expectedRevision: 2,
        employeeId: "e1",
        catalogCode: 1500,
        effectiveFrom: "2026-10-27",
        effectiveUntil: "2026-10-27",
        previewId: preview.previewId,
        confirm: true,
      });
      expect(changed.revision).toBe(3);
      expect(changed.input.assignments.find(day => day.date === "2026-10-27")).toMatchObject({ shiftId: preview.affected[0].nextShiftId, locked: false });
    } finally {
      mocks.solverSecretPath = undefined;
      mocks.solverSecretDescriptor = undefined;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true });
    }
  });
  it("binds a newly saved CSV selection to the locked global catalog before the CAS write", async () => {
    const value = input();
    value.generationMode = "HOURS_ONLY";
    value.assignments = [];
    value.demands = [];
    value.employees[0].weeklyHoursMode = "BRANCH";
    value.employees[0].sourceSchedule = { report: "FPRE136", code: "X", description: "CSV", weekday: "08:00-12:00 / 13:00-17:24", saturday: "08:00-12:00" };
    useCurrent(value);
    const next = materializeManualShiftOverrides({
      ...value,
      employees: [
        withManualShiftOverride(value.employees[0], {
          catalogCode: 1500,
          shiftId: "catalog-1500",
          markings: ["07:00", "11:00", "12:00", "16:24"],
          effectiveFrom: "2026-10-27",
          effectiveUntil: "2026-10-29",
        }),
      ],
    });
    mocks.catalogEntry.mockResolvedValue({ code: 1500, markings: ["07:00", "11:00", "12:00", "16:24"], name: "Synthetic" });
    const saved = await saveEscala(actor, "w1", 1, next);
    expect(mocks.catalogEntry).toHaveBeenCalledWith(actor, 1500, expect.objectContaining({ orm: expect.any(Object) }));
    const lockIndex = mocks.advisory.mock.calls.findIndex(([, key]) => key === "escalas-shift-catalog:global");
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(mocks.advisory.mock.invocationCallOrder[lockIndex]).toBeLessThan(mocks.catalogEntry.mock.invocationCallOrder[0]);
    expect(saved.input.employees[0].manualShiftOverrides).toEqual(next.employees[0].manualShiftOverrides);
    expect(mocks.workspace.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "w1", tenantId: actor.tenantId, revision: 1 } }));
    mocks.catalogEntry.mockResolvedValue({ code: 1500, markings: ["08:00", "12:00", "13:00", "17:24"], name: "Different tenant/code binding" });
    await expect(saveEscala(actor, "w1", 1, next)).rejects.toMatchObject({ code: "TURNO_CATALOG_CHANGED" });
    await expect(createEscala(actor, next)).rejects.toMatchObject({ code: "TURNO_CATALOG_CHANGED" });
    expect(mocks.workspace.create).not.toHaveBeenCalled();
    expect(mocks.workspace.updateMany).toHaveBeenCalledTimes(1);
  });
  it("honors a partial manual choice on the next CSV generation with a real roster", async () => {
    let value = generatedInput();
    value.generationMode = "HOURS_ONLY";
    value.demands = [];
    value.employees[0].weeklyHoursMode = "BRANCH";
    value.employees[0].sourceSchedule = { report: "FPRE136", code: "X", description: "CSV", weekday: "08:00-12:00 / 13:00-17:24", saturday: "08:00-12:00" };
    value.employees[0] = withManualShiftOverride(value.employees[0], {
      catalogCode: 1500,
      shiftId: "catalog-1500",
      markings: ["07:00", "11:00", "12:00", "16:24"],
      effectiveFrom: "2026-10-27",
      effectiveUntil: "2026-10-28",
    });
    value = materializeManualShiftOverrides(value);
    useCurrent(value);
    const assignments = value.assignments.map(day =>
      day.kind === "WORK" && day.date >= "2026-10-27" && day.date <= "2026-10-28" ? { ...day, shiftId: "catalog-1500" } : day,
    );
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments, message: "Ready", wallTimeSeconds: 1 });
    const result = await generateEscala(actor, "w1", 1);
    expect(result.proposalInput.assignments).toEqual(assignments);
    expect(result.proposalInput.employees[0].sourceSchedule).toEqual(value.employees[0].sourceSchedule);
    expect(mocks.solve.mock.calls[0][0].employees[0].manualShiftByDate).toEqual({ "2026-10-27": "catalog-1500", "2026-10-28": "catalog-1500" });
    expect(mocks.solve.mock.calls[0][0].employees[0].manualShiftBaseIds).toContain("day");
    expect(result.validation.valid).toBe(true);
  });
  it("generates, saves and reloads a dated catalog choice on a CSV reference without a grid", async () => {
    let value = input();
    value.generationMode = "HOURS_ONLY";
    value.assignments = [];
    value.demands = [];
    value.employees[0].weeklyHoursMode = "BRANCH";
    value.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "X",
      description: "Synthetic CSV",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "08:00-12:00",
    };
    value.employees[0] = withManualShiftOverride(value.employees[0], {
      catalogCode: 1500,
      shiftId: "catalog-1500",
      markings: ["07:00", "11:00", "12:00", "16:24"],
      effectiveFrom: "2026-10-27",
      effectiveUntil: "2026-10-29",
    });
    value = materializeManualShiftOverrides(value);
    useCurrent(value);
    const proposal = await generateEscala(actor, "w1", 1);
    expect(proposal.proposalInput.assignments).toEqual([]);
    expect(proposal.proposalInput.employees[0].manualShiftByDate).toEqual({
      "2026-10-27": "catalog-1500",
      "2026-10-28": "catalog-1500",
      "2026-10-29": "catalog-1500",
    });
    expect(mocks.solve).not.toHaveBeenCalled();
    const saved = await saveEscala(actor, "w1", 1, proposal.proposalInput);
    mocks.revision.findUnique.mockResolvedValue(version(saved.input, 2));
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    const loaded = await getEscala(actor, "w1");
    expect(loaded.input.employees[0].sourceSchedule).toEqual(value.employees[0].sourceSchedule);
    expect((await generateEscala(actor, "w1", 2)).proposalInput.employees[0].manualShiftByDate).toEqual(proposal.proposalInput.employees[0].manualShiftByDate);
    expect(mocks.workspace.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "w1", tenantId: actor.tenantId, revision: 1 } }));
  });
  it("rejects a feasible worker response which ignores an explicit CSV clock", async () => {
    let value = generatedInput();
    value.generationMode = "HOURS_ONLY";
    value.demands = [];
    value.employees[0].weeklyHoursMode = "BRANCH";
    value.employees[0].sourceSchedule = { report: "FPRE136", code: "X", description: "CSV", weekday: "08:00-12:00 / 13:00-17:24", saturday: "08:00-12:00" };
    value.employees[0] = withManualShiftOverride(value.employees[0], {
      catalogCode: 1500,
      shiftId: "catalog-1500",
      markings: ["07:00", "11:00", "12:00", "16:24"],
      effectiveFrom: "2026-10-27",
      effectiveUntil: "2026-10-28",
    });
    value = materializeManualShiftOverrides(value);
    useCurrent(value);
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments: value.assignments, message: "Synthetic", wallTimeSeconds: 1 });
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });
  it.each(["schema", "validation"] as const)("records the service %s boundary with a safe public rejection", async stage => {
    const input = generatedInput();
    input.employees[0].name = "PRIVATE_SERVICE_SENTINEL";
    useCurrent(input);
    const assignments =
      stage === "schema"
        ? [{ employeeId: "e1", date: input.startDate, kind: "OFF", shiftId: "PRIVATE_SERVICE_SENTINEL" }]
        : input.assignments.map(({ employeeId, date }) => ({ employeeId, date, kind: "OFF" }));
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments, message: "PRIVATE_SERVICE_SENTINEL", wallTimeSeconds: 1 });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failure = generateEscala(actor, "w1", 1);
      await expect(failure).rejects.toMatchObject({ code: stage === "schema" ? "SOLVER_INVALID_RESPONSE" : "SOLVER_RULES_INVALID" });
      await expect(failure).rejects.not.toThrow("PRIVATE_SERVICE_SENTINEL");
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "escala_solver_rejected",
          stage: stage === "schema" ? "service-schema" : "service-validation",
          code: stage === "schema" ? "SCHEMA_INVALID" : "RULES_INVALID",
        }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_SERVICE_SENTINEL");
      expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
  it("permits internal publication with unconfirmed compensation while preserving the configured flag", async () => {
    const value = input();
    value.simulation = false;
    value.policy.compensationAuthorized = false;
    useCurrent(value);
    const saved = await saveEscala(actor, "w1", 1, value, true);
    expect(saved.status).toBe("PUBLISHED");
    expect(saved.validation.readyToPublish).toBe(true);
    expect(saved.validation.issues).toContainEqual(expect.objectContaining({ code: "COMPENSATION_REQUIRED", severity: "WARNING" }));
    expect(saved.input.policy.compensationAuthorized).toBe(false);
    expect(mocks.revision.create.mock.calls[0][0].data.input.policy.compensationAuthorized).toBe(false);
  });
  it.each([
    { branchCode: "18", branchName: "Anchieta", name: "11:46–16:10 / 18:10–22:10", start: 706, pause: 970, resume: 1090 },
    { branchCode: "18", branchName: "Anchieta", name: "12:31–17:00 / 18:15–22:10", start: 751, pause: 1020, resume: 1095 },
    { branchCode: "06", branchName: "Big", name: "11:46–16:10 / 18:10–22:10", start: 706, pause: 970, resume: 1090 },
  ])("publishes $branchCode clock $name unchanged and leaves night credit to payroll", async ({ branchCode, branchName, name, start, pause, resume }) => {
    const value = period("2027-01-04");
    value.branchCode = branchCode;
    value.branchName = branchName;
    value.policy.normativeProfile = "CUSTOM";
    value.policy.validUntil = "2027-12-31";
    value.policy.dailyLimitMinutes = 528;
    value.storeClosingMinutes = 1330;
    value.demands = [];
    value.shifts[0] = {
      id: "day",
      name,
      segments: [
        { start, end: pause, kind: "WORK" },
        { start: pause, end: resume, kind: "BREAK" },
        { start: resume, end: 1330, kind: "WORK" },
      ],
    };
    useCurrent(value);
    const saved = await saveEscala(actor, "w1", 1, value, true);
    expect(saved).toMatchObject({ status: "PUBLISHED", input: { shifts: value.shifts, assignments: value.assignments }, validation: { readyToPublish: true } });
    expect(saved.validation.issues).toContainEqual(expect.objectContaining({ code: "NIGHT_CREDIT_PENDING", severity: "WARNING" }));
    const persisted = mocks.revision.create.mock.calls[0][0].data;
    expect(persisted).toMatchObject({ status: "PUBLISHED", input: { shifts: value.shifts, assignments: value.assignments } });
    expect(persisted.input.policy.nightWorkReviewed).toBe(false);
  });
  it.each([
    ["11", "Castelo"],
    ["16", "Multi Atacado"],
  ])("publishes the branch %s transition week with the original hours, one rest and an excess warning", async (branchCode, branchName) => {
    const dates = dateRange("2026-12-13", "2026-12-19");
    const value = { ...input(), ...newInput(branchCode, branchName, "2026-12", 42) };
    value.policy = { ...input().policy, calendarMode: "MANUAL", allowSingleRestDec2026Transition: true };
    value.simulation = true;
    value.scheduleWorkbookDates = dates;
    value.employees = [{ ...input().employees[0], activeFrom: dates[0], activeUntil: dates[6], scheduleMode: "TIMED" }];
    value.shifts = input().shifts;
    value.assignments = dates.map(date =>
      date === "2026-12-16" ? { employeeId: "e1", date, kind: "OFF" } : { employeeId: "e1", date, kind: "WORK", shiftId: "day" },
    );
    useCurrent(value);
    const saved = await saveEscala(actor, "w1", 1, value, true);
    expect(saved).toMatchObject({ status: "PUBLISHED", input: { assignments: value.assignments }, validation: { readyToPublish: true } });
    expect(saved.validation.issues).toContainEqual(
      expect.objectContaining({
        code: "DECEMBER_TRANSITION_EXTRA_HOURS",
        severity: "WARNING",
        actualMinutes: 3024,
        referenceMinutes: 2520,
      }),
    );
  });
  it.each([
    ["0993", "07:00-13:00", 420],
    ["0003", "13:00-19:00", 780],
  ])("publishes Matriz telephone clock %s without recording a nonexistent break", async (code, clock, start) => {
    const dates = dateRange("2026-12-13", "2026-12-19");
    const value = { ...input(), ...newInput("01", "Matriz", "2026-12", 42) };
    value.policy = { ...input().policy, calendarMode: "MANUAL", planningProfile: "FIXED_WEEKEND_ENTRY_ONLY", allowShortMealSimulation: true };
    value.simulation = true;
    value.scheduleWorkbookDates = dates;
    value.employees = [
      {
        ...input().employees[0],
        activeFrom: dates[0],
        activeUntil: dates[6],
        role: "TELEFONISTA",
        scheduleMode: "TIMED",
        simulationDailyMinutes: 360,
        fixedImportedShiftId: "day",
        sourceSchedule: { report: "FPRE136", code, description: "", weekday: clock, saturday: "00:00-00:00" },
      },
    ];
    value.shifts = [{ id: "day", name: "Horário 59231afc", segments: [{ start, end: start + 360, kind: "WORK" }] }];
    value.assignments = dates.map(date =>
      dayOfWeek(date) >= 5 ? { employeeId: "e1", date, kind: "OFF" } : { employeeId: "e1", date, kind: "WORK", shiftId: "day" },
    );
    useCurrent(value);
    const saved = await saveEscala(actor, "w1", 1, value, true);
    expect(saved).toMatchObject({ status: "PUBLISHED", input: { shifts: value.shifts, assignments: value.assignments }, validation: { readyToPublish: true } });
    expect(saved.validation.issues.filter(issue => issue.code === "MATRIZ_CONTINUOUS_PHONE_SHIFT")).toHaveLength(5);
    expect(saved.validation.issues).toContainEqual(expect.objectContaining({ severity: "WARNING", message: expect.stringContaining(`Turno ${code}:`) }));
  });
  it("rechecks a saved Sunday schedule on individual opt-in, publishes it unchanged and blocks on revocation or a third Sunday", async () => {
    vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "1");
    const value = period("2027-01-03", 3);
    value.branchCode = "08";
    value.planningWeekStartsOn = "SUNDAY";
    value.policy.calendarMode = "MANUAL";
    value.demands = [];
    value.employees[0].sex = "F";
    const rests = new Set(["2027-01-05", "2027-01-08", "2027-01-11", "2027-01-14", "2027-01-17", "2027-01-20"]);
    value.assignments = value.assignments.map(({ date, employeeId }) =>
      rests.has(date) ? { date, employeeId, kind: "OFF" } : { date, employeeId, kind: "WORK", shiftId: "day" },
    );
    value.generationBasis = generationScenarioBasis(value);
    useCurrent(value);
    await expect(saveEscala(actor, "w1", 1, value, true)).rejects.toMatchObject({ code: "ESCALA_NOT_READY" });
    const permitted = { ...value, employees: value.employees.map(person => ({ ...person, allowTwoConsecutiveSundays: true })) };
    const combined = { ...permitted, policy: { ...permitted.policy, minWeeklyRestMinutes: 2160 } };
    expect((await saveEscala(actor, "w1", 1, combined)).input.needsRegeneration).toBe(true);
    const draft = await saveEscala(actor, "w1", 1, permitted);
    expect(draft.input.needsRegeneration).not.toBe(true);
    expect(draft.input.generationBasis).toBe(generationScenarioBasis(draft.input));
    expect(draft.input.assignments).toEqual(value.assignments);
    expect(draft.validation.issues).toContainEqual(expect.objectContaining({ code: "INDIVIDUAL_SUNDAY_EXCEPTION", severity: "WARNING" }));
    useCurrent(draft.input);
    vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "0");
    expect((await getEscala(actor, "w1")).input.employees[0].allowTwoConsecutiveSundays).toBe(true);
    await expect(saveEscala(actor, "w1", 1, draft.input, true)).resolves.toMatchObject({ status: "PUBLISHED" });
    vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "1");
    const revoked = { ...draft.input, employees: draft.input.employees.map(person => ({ ...person, allowTwoConsecutiveSundays: undefined })) };
    const checked = await saveEscala(actor, "w1", 1, revoked);
    expect(checked.input.needsRegeneration).not.toBe(true);
    expect(checked.validation.issues).toContainEqual(expect.objectContaining({ code: "SUNDAY_ROTATION", severity: "ERROR", date: "2027-01-10" }));
    const third = {
      ...draft.input,
      assignments: draft.input.assignments.map(day => (day.date === "2027-01-17" ? { ...day, kind: "WORK" as const, shiftId: "day" } : day)),
    };
    expect(validateEscala(third).issues).toContainEqual(expect.objectContaining({ code: "SUNDAY_ROTATION", severity: "ERROR", date: "2027-01-17" }));
  });
  it("recusa a exceção de domingo durante o corte sem interromper o salvamento legado", async () => {
    vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "0");
    const value = input();
    useCurrent(value);
    const newOptIn = { ...value, employees: value.employees.map(person => ({ ...person, allowTwoConsecutiveSundays: true })) };
    await expect(saveEscala(actor, "w1", 1, newOptIn)).rejects.toMatchObject({ code: "ESCALA_EXTENDED_WRITES_PAUSED" });
    await expect(createEscala(actor, newOptIn)).rejects.toMatchObject({ code: "ESCALA_EXTENDED_WRITES_PAUSED" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.workspace.create).not.toHaveBeenCalled();
    await expect(saveEscala(actor, "w1", 1, value)).resolves.toMatchObject({ status: "DRAFT" });
    const payload = mocks.revision.create.mock.calls[0][0].data.input;
    expect(payload.employees[0]).not.toHaveProperty("allowTwoConsecutiveSundays");
  });
  it("publishes the effective 40h FPRE136 load and reopens the saved publication with the same validation", async () => {
    const value = input();
    value.shifts[0].segments[2].end = 1020;
    Object.assign(value.employees[0], {
      weeklyHours: 42,
      weeklyHoursMode: "BRANCH",
      scheduleMode: "TIMED",
      sourceSchedule: { report: "FPRE136", code: "1", description: "40h", weekday: "08:00-12:00 / 13:00-17:00", saturday: "00:00-00:00" },
    });
    useCurrent(value);
    const saved = await saveEscala(actor, "w1", 1, value, true);
    const stored = mocks.revision.create.mock.calls[0][0].data.input;
    expect(stored.employees[0]).toMatchObject({ weeklyHours: 40, weeklyHoursMode: "BRANCH" });
    expect(stored.assignments).toEqual(value.assignments);
    expect(saved.validation.readyToPublish).toBe(true);
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2, status: "PUBLISHED" }));
    mocks.revision.findUnique.mockResolvedValue(version(stored, 2, "PUBLISHED"));
    expect((await getEscala(actor, "w1")).validation).toMatchObject({ valid: true, readyToPublish: true });
    expect(value.employees[0].weeklyHours).toBe(42);
  });
  it("prepares and saves real hours references without a roster or a solver request", async () => {
    const value = input();
    value.generationMode = "HOURS_ONLY";
    value.needsRegeneration = true;
    value.assignments = [{ employeeId: "e1", date: value.startDate, kind: "ABSENCE", locked: true }];
    useCurrent(value);
    const generated = await generateEscala(actor, "w1", 1);
    expect(mocks.solve).not.toHaveBeenCalled();
    expect(generated.proposalInput.assignments).toEqual(value.assignments);
    expect(generated.preparation.generatedCoverageSlots).toBe(0);
    expect(generated.validation.valid).toBe(true);
    expect(generated.validation.readyToPublish).toBe(false);
    expect(generated.validation.summaries).toEqual([]);
    const saved = await saveEscala(actor, "w1", 1, generated.proposalInput);
    expect(saved.input.needsRegeneration).toBe(false);
    expect(saved.validation.valid).toBe(true);
    await expect(saveEscala(actor, "w1", 1, generated.proposalInput, true)).rejects.toMatchObject({ code: "ESCALA_NOT_READY" });
  });
  it.each(["mode", "hours", "team"])("invalidates prepared references after changing %s with no assignments", async field => {
    const value = input();
    value.generationMode = "HOURS_ONLY";
    value.assignments = [];
    value.generationBasis = generationScenarioBasis(value);
    useCurrent(value);
    const next = structuredClone(value);
    if (field === "mode") next.generationMode = "REST_ONLY";
    if (field === "hours") next.defaultWeeklyHours = 44;
    if (field === "team") next.employees.push({ ...next.employees[0], id: "e2", registration: "0002" });
    const saved = await saveEscala(actor, "w1", 1, next);
    expect(saved.input.needsRegeneration).toBe(true);
    expect(saved.input.generationBasis).toBeUndefined();
  });
  it("keeps prepared references valid after editing display labels only", async () => {
    const value = input();
    value.generationMode = "HOURS_ONLY";
    value.assignments = [];
    value.generationBasis = generationScenarioBasis(value);
    useCurrent(value);
    const next = structuredClone(value);
    next.branchName = "Título revisado";
    next.employees[0].name = "Pessoa de teste";
    next.shifts[0].name = "Referência revisada";
    const saved = await saveEscala(actor, "w1", 1, next);
    expect(saved.input.needsRegeneration).not.toBe(true);
    expect(saved.validation.valid).toBe(true);
  });
  it("requires converting an expanded January draft before solving without changing its records", async () => {
    const value = { ...period("2026-12-27", 6), visibleMonth: "2027-01", planningWeekStartsOn: "SUNDAY" as const };
    useCurrent(value);
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_CIVIL_MONTH_REQUIRED" });
    expect(mocks.solve).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("rejects incomplete HOURS_ONLY baselines before calling the solver", async () => {
    const value = input();
    value.generationMode = "HOURS_ONLY";
    value.assignments.pop();
    useCurrent(value);
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_HOURS_BASELINE_INCOMPLETE" });
    expect(mocks.solve).not.toHaveBeenCalled();
  });
  it("does not let a normal save mark December history as optional", async () => {
    const value = {
      ...period("2026-12-01"),
      endDate: "2026-12-31",
      planningWeekStartsOn: "SUNDAY" as const,
      scheduleWorkbookDates: dateRange("2026-12-13", "2026-12-31"),
      assignments: [],
      demands: [],
    };
    useCurrent(value);
    await expect(saveEscala(actor, "w1", 1, { ...value, scheduleWorkbookLegacyPrefixOmitted: true })).rejects.toMatchObject({ code: "ESCALA_WORKBOOK_PERIOD" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("independently rejects a solver changing HOURS_ONLY work and rest classifications", async () => {
    const value = input();
    value.generationMode = "HOURS_ONLY";
    useCurrent(value);
    mocks.solve.mockResolvedValue({
      status: "FEASIBLE",
      message: "Changed",
      wallTimeSeconds: 1,
      assignments: value.assignments.map(day => (day.date === value.startDate ? { ...day, kind: "OFF", shiftId: undefined } : day)),
    });
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
  });
  it("rejects edited late work even when a caller marks the draft outdated", async () => {
    const before = input();
    const changed = structuredClone(before);
    changed.needsRegeneration = true;
    changed.shifts[0].segments = changed.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 157, end: segment.end + 157 }));
    await expect(saveEscala(actor, "w1", 1, changed)).rejects.toMatchObject({ code: "ESCALA_CLOSING_EXCEEDED", status: 422 });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("saves a reduced closing as an outdated draft, permits unlocking and refuses publication until corrected", async () => {
    const before = generatedInput();
    before.demands.push(
      ...dateRange(before.startDate, before.endDate).map(date => ({
        id: `outside-morning-${date}`,
        date,
        sector: "Reposição",
        start: 0,
        end: 1020,
        minimum: 0,
      })),
    );
    before.assignments[0].locked = true;
    useCurrent(before);
    const changed = structuredClone(before);
    changed.storeClosingMinutes = 1020;
    changed.assignments[0].locked = false;
    const saved = await saveEscala(actor, "w1", 1, changed);
    expect(saved.input.needsRegeneration).toBe(true);
    expect(saved.input.assignments[0].locked).toBe(false);
    expect(saved.validation.valid).toBe(false);
    expect(saved.validation.issues).toContainEqual(expect.objectContaining({ code: "STORE_CLOSING_EXCEEDED" }));
    expect(mocks.revision.create).toHaveBeenCalledOnce();
    useCurrent(saved.input);
    await expect(saveEscala(actor, "w1", 1, saved.input, true)).rejects.toMatchObject({ code: "ESCALA_NOT_READY", status: 422 });
    expect(mocks.revision.create).toHaveBeenCalledOnce();
    const corrected = structuredClone(saved.input);
    corrected.shifts[0].segments = corrected.shifts[0].segments.map(segment => ({ ...segment, start: segment.start - 24, end: segment.end - 24 }));
    corrected.needsRegeneration = false;
    corrected.demands = corrected.demands.map(demand => (demand.minimum > 0 ? { ...demand, start: demand.start - 24, end: demand.end - 24 } : demand));
    const correctedDraft = await saveEscala(actor, "w1", 1, corrected);
    expect(correctedDraft.input.needsRegeneration).toBe(true); // A caller-supplied false flag does not certify preparation.
    useCurrent(correctedDraft.input);
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments: corrected.assignments, wallTimeSeconds: 0.1, message: "Verified corrected clocks" });
    const generated = await generateEscala(actor, "w1", 1);
    expect(generated.proposalInput.needsRegeneration).toBe(false);
    const result = await saveEscala(actor, "w1", 1, generated.proposalInput, true);
    expect(result.status).toBe("PUBLISHED");
    expect(result.validation.readyToPublish).toBe(true);
  });

  it("checks even an already published late snapshot again before idempotent publication", async () => {
    const value = input();
    value.demands = [];
    value.shifts[0].segments = value.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 157, end: segment.end + 157 }));
    useCurrent(value, "PUBLISHED");
    expect((await getEscala(actor, "w1")).validation.issues.map(issue => issue.code)).not.toContain("STORE_CLOSING_EXCEEDED");
    await expect(saveEscala(actor, "w1", 1, value, true)).rejects.toMatchObject({ code: "ESCALA_NOT_READY" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });

  it("stops before the solver when published overlapping work exceeds the current closing", async () => {
    const current = period("2026-10-26", 2);
    current.demands = [];
    const published = period("2026-11-02");
    published.demands = [];
    published.shifts[0].segments = published.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 157, end: segment.end + 157 }));
    current.assignments = current.assignments.filter(day => day.date < published.startDate);
    useCurrent(current);
    mocks.workspace.findMany.mockResolvedValue([{ revisions: [{ input: published }] }]);
    const original = structuredClone(published);
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({
      code: "ESCALA_CLOSING_PUBLISHED_CONFLICT",
      status: 409,
      message: expect.stringContaining("2026-11-02"),
    });
    expect(mocks.solve).not.toHaveBeenCalled();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(published).toEqual(original);
  });

  it("lets generation read a hidden locked workbook day that used to end after closing", async () => {
    const current = period("2026-10-26", 2);
    current.demands = [];
    const day = "2026-11-02";
    const old = {
      ...current.shifts[0],
      id: "previous-late",
      segments: current.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 157, end: segment.end + 157 })),
    };
    current.shifts.push(old);
    current.assignments = current.assignments.map(assignment => (assignment.date === day ? { ...assignment, shiftId: old.id, locked: true } : assignment));
    current.scheduleWorkbookDates = dateRange("2026-11-03", current.endDate);
    useCurrent(current);
    mocks.solve.mockResolvedValue({ status: "UNKNOWN", assignments: [], wallTimeSeconds: 0.1, message: "Synthetic" });
    const generated = await generateEscala(actor, "w1", 1);
    expect(generated.result.status).toBe("UNKNOWN");
    expect(mocks.solve.mock.calls[0]?.[0].assignments).toContainEqual(current.assignments.find(assignment => assignment.date === day));
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });

  it("generates and applies a December transition without copying separately published 6×1 days", async () => {
    const current = period("2026-12-01");
    const dates = dateRange("2026-12-13", "2026-12-31");
    const absence = { employeeId: "e1", date: "2026-12-09", kind: "ABSENCE" as const, locked: true, absenceSource: "MANUAL" as const };
    const proposalDays = dates.map(date =>
      dayOfWeek(date) === 6 || dayOfWeek(date) === 1
        ? { employeeId: "e1", date, kind: "OFF" as const }
        : { employeeId: "e1", date, kind: "WORK" as const, shiftId: "day" },
    );
    Object.assign(current, {
      branchCode: "08",
      endDate: "2026-12-31",
      planningWeekStartsOn: "SUNDAY",
      scheduleWorkbookDates: dates,
      scheduleWorkbookLegacyPrefixOmitted: true,
      demands: [],
      assignments: [absence, ...proposalDays],
    });

    const legacy = {
      ...period("2026-11-30", 2),
      branchCode: current.branchCode,
      demands: [],
      assignments: [
        { employeeId: "e1", date: "2026-12-05", kind: "WORK" as const, shiftId: "day" },
        { employeeId: "e1", date: absence.date, kind: "OFF" as const },
        { ...proposalDays[0] },
      ],
    };
    const original = structuredClone(legacy);
    useCurrent(current);
    mocks.workspace.findMany.mockResolvedValue([{ revisions: [{ input: legacy }] }]);
    mocks.solve.mockImplementation(async (submitted: EscalaInput) => ({
      status: "FEASIBLE",
      assignments: submitted.assignments,
      wallTimeSeconds: 0.1,
      message: "Synthetic December proposal",
    }));

    const generated = await generateEscala(actor, "w1", 1);
    expect(generated.validation.valid).toBe(true);
    expect(generated.proposalInput.assignments.filter(day => day.date < dates[0])).toEqual([absence]);
    expect(generated.proposalInput.assignments).toContainEqual({ ...proposalDays[0], locked: true });
    expect(generated.proposalProof).toBeTypeOf("string");
    const saved = await saveEscala(actor, "w1", 1, generated.proposalInput, false, { proposalProof: generated.proposalProof });
    expect(saved).toMatchObject({ revision: 2, input: { scheduleWorkbookDates: dates, scheduleWorkbookLegacyPrefixOmitted: true } });
    expect(saved.input.assignments.filter(day => day.date < dates[0])).toEqual([absence]);
    expect(legacy).toEqual(original);
  });

  it("flags a legacy draft with actual work after closing without writing or modifying published history", async () => {
    const value = input();
    value.shifts[0].segments = value.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 180, end: segment.end + 180 }));
    useCurrent(value);
    const draft = await getEscala(actor, "w1");
    expect(draft.input.needsRegeneration).toBe(true);
    expect(draft.input.assignments).toEqual(value.assignments);
    expect(draft.validation.issues).toContainEqual(expect.objectContaining({ code: "SCENARIO_OUTDATED" }));
    expect(value.needsRegeneration).toBeUndefined();
    expect(mocks.revision.create).not.toHaveBeenCalled();
    useCurrent(value, "PUBLISHED");
    expect((await getEscala(actor, "w1")).input.needsRegeneration).toBeUndefined();
  });

  it("persists a closing override and invalidates the old roster even when a client omits the stale flag", async () => {
    const before = input();
    const value = {
      ...before,
      storeClosingMinutes: 1260,
      needsRegeneration: false,
      demands: [...before.demands, { id: "estimate", sector: "Reposição", date: before.startDate, start: 480, end: 720, minimum: 1, estimated: true }],
    };
    const saved = await saveEscala(actor, "w1", 1, value);
    expect(saved.input.storeClosingMinutes).toBe(1260);
    expect(saved.input.needsRegeneration).toBe(true);
    expect(saved.input.assignments).toEqual(before.assignments);
    expect(saved.input.demands).toEqual(before.demands);
    expect(mocks.revision.create.mock.calls[0][0].data.input.storeClosingMinutes).toBe(1260);
  });

  it("persists REST_ONLY and generates the fixed-reference preview without another save", async () => {
    const value = generatedInput();
    value.generationMode = "REST_ONLY";
    value.shifts.push({
      ...structuredClone(value.shifts[0]),
      id: "other",
      segments: value.shifts[0].segments.map(part => ({ ...part, start: part.start + 30, end: part.end + 30 })),
    });
    value.employees[0].shiftIds.push("other");
    const saved = await saveEscala(actor, "w1", 1, value);
    expect(saved.input.generationMode).toBe("REST_ONLY");
    expect(mocks.revision.create.mock.calls[0][0].data.input.generationMode).toBe("REST_ONLY");
    useCurrent(value);
    const result = await generateEscala(actor, "w1", 1);
    expect(result.result.status).toBe("FEASIBLE");
    expect(result.proposalInput.generationMode).toBe("REST_ONLY");
    expect(mocks.solve.mock.calls[0][0].employees[0].shiftIds).toEqual(["day", "other"]);
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
  });

  it("rejects a solver clock substitution on a free REST_ONLY day but allows its locked exception", async () => {
    const value = generatedInput();
    value.generationMode = "REST_ONLY";
    value.demands = [];
    value.shifts.push({
      ...structuredClone(value.shifts[0]),
      id: "other",
      segments: value.shifts[0].segments.map(part => ({ ...part, start: part.start + 30, end: part.end + 30 })),
    });
    value.employees[0].shiftIds.push("other");
    const assignments = structuredClone(value.assignments);
    assignments[0].shiftId = "other";
    useCurrent(value);
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments, wallTimeSeconds: 0.1, message: "Viável" });
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
    value.assignments[0] = { ...assignments[0], locked: true };
    assignments[0].locked = true;
    useCurrent(value);
    expect((await generateEscala(actor, "w1", 1)).result.status).toBe("FEASIBLE");
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });

  it("creates one canonical branch and stores the same identity in its first revision", async () => {
    const value = input();
    value.branchCode = "0008";
    mocks.workspace.create.mockResolvedValue(row({ branchCode: "08" }));
    const result = await createEscala(actor, value);
    expect(result.input.branchCode).toBe("08");
    expect(mocks.workspace.create).toHaveBeenCalledWith({ data: expect.objectContaining({ branchCode: "08", tenantId: actor.tenantId }) });
    expect(mocks.revision.create.mock.calls[0][0].data.input.branchCode).toBe("08");
    expect(value.branchCode).toBe("0008");
  });
  it("reads historical aliases canonically without rewriting their stored snapshots", async () => {
    const original = input();
    original.branchCode = "0002";
    mocks.workspace.findFirst.mockResolvedValue(row({ branchCode: "0002" }));
    mocks.revision.findUnique.mockResolvedValue(version(original));
    expect((await getEscala(actor, "w1")).input.branchCode).toBe("02");
    expect(original.branchCode).toBe("0002");
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("saves an equivalent numeric alias but still rejects another branch", async () => {
    const value = input();
    value.branchCode = "0002";
    expect((await saveEscala(actor, "w1", 1, value)).input.branchCode).toBe("02");
    expect(mocks.revision.create.mock.calls[0][0].data.input.branchCode).toBe("02");
  });
  it("queries the canonical grant without granting more privileges", async () => {
    mocks.grants.findMany.mockResolvedValue([{ tenantId: actor.tenantId, userId: operator.userId, branchCode: "08", role: "VIEWER" }]);
    expect(await branchPermission(operator, "0008")).toEqual({ canEdit: false, canPublish: false });
    expect(mocks.grants.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: actor.tenantId, userId: operator.userId } }));
  });
  it("reports a concurrent duplicate canonical workspace as a recoverable conflict", async () => {
    mocks.workspace.create.mockRejectedValue(uniqueViolation("EscalaWorkspace_tenantId_branchCode_startDate_endDate_key"));
    const value = input();
    value.branchCode = "8";
    await expect(createEscala(actor, value)).rejects.toMatchObject({ status: 409, code: "ESCALA_ALREADY_EXISTS" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("retains published continuity when the imported historical branch has leading zeros", () => {
    const current = period("2026-11-02"),
      previous = period("2026-10-26");
    previous.branchCode = "0002";
    expect(() => publishedPlanningContext(current, [previous])).not.toThrow();
  });
});

describe("Escalas publication continuity", () => {
  it("reconstructs trusted planning history by textual registration and semantic shift, without attendance inference", async () => {
    const current = period("2026-11-02");
    current.employees[0].history = [];
    current.employees[0].historyKnown = false;
    current.employees[0].planningHistory = [{ employeeId: "e1", date: "2026-11-01", kind: "WORK", shiftId: "day" }];
    const previous = period("2026-10-26");
    previous.employees[0].id = "old-person";
    previous.employees[0].shiftIds = ["old-shift"];
    previous.shifts[0].id = "old-shift";
    previous.shifts[0].segments[2].end = 1020;
    for (const item of [...previous.assignments, ...previous.employees[0].history]) {
      item.employeeId = "old-person";
      if (item.shiftId) item.shiftId = "old-shift";
    }
    useCurrent(current);
    mocks.workspace.findMany.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    mocks.solve.mockResolvedValue({ status: "UNKNOWN", assignments: [], wallTimeSeconds: 1, message: "Prazo" });
    const result = await generateEscala(actor, "w1", 1);
    const person = result.proposalInput.employees[0];
    expect(person.history).toEqual([]);
    expect(person.historyKnown).toBe(false);
    expect(person.planningHistory).toHaveLength(7);
    expect(person.planningHistory?.at(-1)).toEqual({ employeeId: "e1", date: "2026-11-01", kind: "OFF" });
    const work = person.planningHistory?.find(item => item.kind === "WORK");
    expect(work?.shiftId).toMatch(/^plan-/);
    expect(result.proposalInput.shifts.find(shift => shift.id === work?.shiftId)?.segments).toEqual(previous.shifts[0].segments);
    expect(mocks.solve.mock.calls[0][0]).toEqual(result.proposalInput);
    expect(mocks.workspace.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: actor.tenantId, branchCode: "02", id: { not: "w1" } }),
        select: {
          startDate: true,
          endDate: true,
          revisions: expect.objectContaining({ where: { tenantId: actor.tenantId, status: "PUBLISHED" }, take: 1, orderBy: { revision: "desc" } }),
        },
      }),
    );
    expect(publishedPlanningContext(current, [previous]).shifts).toEqual(result.proposalInput.shifts);
  });

  it("rejects the seventh contiguous workday across two non-overlapping published periods", async () => {
    const current = period("2026-11-02");
    current.employees[0].history = [];
    current.employees[0].historyKnown = false;
    const previous = period("2026-10-26");
    previous.assignments = previous.assignments.map((item, index) => ({
      employeeId: "e1",
      date: item.date,
      kind: index === 0 ? "OFF" : "WORK",
      ...(index === 0 ? {} : { shiftId: "day" }),
    }));
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_PUBLISHED_CONTINUITY",
      message: expect.stringContaining("02/11/2026"),
    });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });

  it("ignores a neighbor that was reopened as draft, even if it keeps an older published revision", async () => {
    const current = period("2026-11-02");
    current.employees[0].history = [];
    current.employees[0].historyKnown = false;
    const previous = period("2026-10-26");
    previous.assignments = previous.assignments.map((item, index) => ({
      employeeId: "e1",
      date: item.date,
      kind: index === 0 ? "OFF" : "WORK",
      ...(index === 0 ? {} : { shiftId: "day" }),
    }));
    useCurrent(current);
    // The real query filters by workspace status; a reopened neighbor is a DRAFT workspace and is never returned.
    mocks.peers.mockImplementation(async (query: { where: { status?: string } }) =>
      query.where.status === "PUBLISHED" ? [] : [{ revisions: [{ input: previous }] }],
    );
    await expect(saveEscala(actor, "w1", 1, current, true)).resolves.toBeDefined();
    expect(mocks.peers).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "PUBLISHED" }) }));
    expect(mocks.workspace.updateMany).toHaveBeenCalled();
  });

  it("checks a later published period when inserting its preceding week", async () => {
    const current = period("2026-10-26");
    current.assignments = current.assignments.map((item, index) => ({
      employeeId: "e1",
      date: item.date,
      kind: index === 0 ? "OFF" : "WORK",
      ...(index === 0 ? {} : { shiftId: "day" }),
    }));
    const later = period("2026-11-02");
    later.employees[0].history = [];
    later.employees[0].historyKnown = false;
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: later }] }]);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      code: "ESCALA_PUBLISHED_CONTINUITY",
      message: expect.stringContaining("02/11/2026"),
    });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });

  it("preserves protective Sunday rotation from the previous published Sunday", async () => {
    const current = period("2026-11-02");
    current.employees[0].history = [];
    current.employees[0].historyKnown = false;
    current.assignments[4] = { employeeId: "e1", date: "2026-11-06", kind: "OFF" };
    current.assignments[6] = { employeeId: "e1", date: "2026-11-08", kind: "WORK", shiftId: "day" };
    current.demands[4].minimum = 0;
    const previous = period("2026-10-26");
    previous.assignments[4] = { employeeId: "e1", date: "2026-10-30", kind: "OFF" };
    previous.assignments[6] = { employeeId: "e1", date: "2026-11-01", kind: "WORK", shiftId: "day" };
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      code: "ESCALA_PUBLISHED_CONTINUITY",
      message: expect.stringContaining("domingo"),
    });
  });

  it("rejects conflicting published duplicates and respects binding dates, disabled people and textual registrations", () => {
    const current = period("2026-11-02");
    const previous = period("2026-10-26");
    const conflict = structuredClone(previous);
    conflict.assignments[0] = { employeeId: "e1", date: previous.startDate, kind: "OFF" };
    expect(() => publishedPlanningContext(current, [previous, conflict])).toThrow(/divergem/);
    current.employees[0].registration = "1";
    expect(publishedPlanningContext(current, [previous]).employees[0].planningHistory).toBeUndefined();
    current.employees[0].registration = "0001";
    current.employees[0].activeFrom = current.startDate;
    expect(publishedPlanningContext(current, [previous]).employees[0].planningHistory).toBeUndefined();
    current.employees[0].activeFrom = "";
    current.employees[0].planningEnabled = false;
    expect(publishedPlanningContext(current, [previous]).employees[0].planningHistory).toBeUndefined();
    current.employees[0].planningEnabled = true;
    expect(() => publishedPlanningContext(current, [{ ...previous, branchCode: "3" }])).toThrow(/filial/);
  });

  it.each(["work", "off"])("protects inter-shift rest and an occupied %s day at the publication boundary", async kind => {
    const current = period("2026-11-02");
    current.employees[0].history = [];
    const previous = period("2026-10-26");
    previous.shifts.push({
      id: "night",
      name: "Noturno",
      segments: [
        { start: 1200, end: 1440, kind: "WORK" },
        { start: 1440, end: 1500, kind: "BREAK" },
        { start: 1500, end: 1740, kind: "WORK" },
      ],
    });
    previous.employees[0].shiftIds.push("night");
    previous.assignments[6] = { employeeId: "e1", date: "2026-11-01", kind: "WORK", shiftId: "night" };
    // Keep this case about inter-shift rest, not a separate six-day streak.
    if (kind === "work") {
      current.assignments[4] = { employeeId: "e1", date: "2026-11-06", kind: "OFF" };
      current.assignments[5] = { employeeId: "e1", date: "2026-11-07", kind: "WORK", shiftId: "day" };
      current.demands[4].minimum = 0;
      current.demands[5].minimum = 1;
    }
    if (kind === "off") {
      current.assignments[0] = { employeeId: "e1", date: "2026-11-02", kind: "OFF" };
      current.assignments[5] = { employeeId: "e1", date: "2026-11-07", kind: "WORK", shiftId: "day" };
      current.demands[0].minimum = 0;
      current.demands[5].minimum = 1;
    }
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      code: "ESCALA_PUBLISHED_CONTINUITY",
      message: expect.stringContaining(kind === "off" ? "ainda contém trabalho" : "entre jornadas"),
    });
  });

  it("resolves consecutive rest against the previous published Sunday without fabricating attendance", async () => {
    const current = period("2026-11-02");
    current.employees[0].history = [];
    current.employees[0].offPattern = "CONSECUTIVE";
    current.employees[0].offMode = "MIXED";
    current.employees[0].fixedOffDays = [0];
    current.assignments[0] = { employeeId: "e1", date: "2026-11-02", kind: "OFF" };
    current.assignments[5] = { employeeId: "e1", date: "2026-11-07", kind: "WORK", shiftId: "day" };
    current.demands[0].minimum = 0;
    current.demands[5].minimum = 1;
    const previous = period("2026-10-26");
    previous.assignments[6] = { employeeId: "e1", date: "2026-11-01", kind: "WORK", shiftId: "day" };
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      code: "ESCALA_PUBLISHED_CONTINUITY",
      message: expect.stringContaining("consecutivas"),
    });
  });

  it("fails clearly when copied planning shifts exceed the existing 120-shift input limit", () => {
    const current = period("2026-11-02");
    current.shifts = Array.from({ length: 120 }, (_, index) => ({ ...current.shifts[0], id: `shift-${index}` }));
    const previous = period("2026-10-26");
    previous.shifts[0].segments[2].end = 1020;
    expect(() => publishedPlanningContext(current, [previous])).toThrow(/120/);
  });

  it("locks overlapping published civil days when planning 21–20 without copying earlier days", () => {
    const fixture = input();
    const employee = { ...fixture.employees[0], activeFrom: "2026-01-01" };
    const civil = { ...scopedMonthDraft("02", "2027-01"), employees: [employee], shifts: fixture.shifts };
    civil.assignments = [
      { employeeId: employee.id, date: "2027-01-20", kind: "OFF" },
      { employeeId: employee.id, date: "2027-01-21", kind: "WORK", shiftId: fixture.shifts[0].id },
    ];
    const payroll = { ...scopedMonthDraft("02", "2027-02", "PAYROLL_21_20"), employees: [employee], shifts: fixture.shifts };

    expect(preservePublishedDays(payroll, [civil]).assignments).toEqual([{ ...civil.assignments[1], locked: true }]);
    expect(() =>
      preservePublishedDays(
        {
          ...payroll,
          assignments: [{ employeeId: employee.id, date: "2027-01-21", kind: "OFF" }],
        },
        [civil],
      ),
    ).toThrow(expect.objectContaining({ code: "ESCALA_PUBLISHED_OVERLAP" }));
    expect(payroll.assignments).toEqual([]);
    expect(civil.assignments.every(day => !day.locked)).toBe(true);
  });

  it("allows identical assignments in overlapping complete-week periods", async () => {
    const current = period("2026-10-26", 2);
    const previous = period("2026-11-02", 2);
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    const result = await saveEscala(actor, "w1", 1, current, true);
    expect(result.status).toBe("PUBLISHED");
    expect(result.revision).toBe(2);
    expect(mocks.revision.create).toHaveBeenCalledOnce();
  });

  it("rejects divergent published work/off decisions without writes or personal data in the error", async () => {
    const current = period("2026-10-26", 2);
    const previous = period("2026-11-02", 2);
    previous.assignments[0] = { employeeId: "e1", date: "2026-11-02", kind: "OFF" };
    previous.assignments[5] = { employeeId: "e1", date: "2026-11-07", kind: "WORK", shiftId: "day" };
    previous.demands[0].minimum = 0;
    previous.demands[5].minimum = 1;
    expect(validateEscala(current).readyToPublish).toBe(true);
    expect(validateEscala(previous).readyToPublish).toBe(true);
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    const original = JSON.stringify(current);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_PUBLISHED_OVERLAP",
      message: expect.stringContaining("02/11/2026"),
    });
    try {
      await saveEscala(actor, "w1", 1, current, true);
    } catch (error) {
      expect(String(error)).not.toContain("Ana");
      expect(String(error)).toContain("matrícula 0001");
    }
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.audit.create).not.toHaveBeenCalled();
    expect(JSON.stringify(current)).toBe(original);
  });

  it("compares exact textual registrations and semantic segments rather than names, IDs or lock flags", async () => {
    const current = period("2026-10-26", 2);
    const previous = period("2026-11-02", 2);
    const employee = previous.employees[0];
    employee.id = "imported-person";
    employee.name = "Nome atualizado";
    employee.shiftIds = ["imported-shift"];
    previous.shifts[0].id = "imported-shift";
    previous.shifts[0].name = "Outro nome do mesmo turno";
    for (const assignment of [...previous.assignments, ...employee.history]) {
      assignment.employeeId = employee.id;
      if (assignment.shiftId) assignment.shiftId = "imported-shift";
      assignment.locked = true;
    }
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    expect((await saveEscala(actor, "w1", 1, current, true)).status).toBe("PUBLISHED");
    const otherRegistration = structuredClone(previous);
    otherRegistration.employees[0].registration = "1";
    otherRegistration.shifts[0].segments.forEach(segment => {
      segment.start += 60;
      segment.end += 60;
    });
    mocks.peers.mockResolvedValue([{ revisions: [{ input: otherRegistration }] }]);
    expect((await saveEscala(actor, "w1", 1, current, true)).status).toBe("PUBLISHED");
  });

  it("rejects different shift segments even when employee and shift IDs are equal", async () => {
    const current = period("2026-10-26", 2);
    const previous = period("2026-11-02", 2);
    previous.shifts[0].segments.forEach(segment => {
      segment.start += 60;
      segment.end += 60;
    });
    previous.demands.forEach(demand => {
      demand.start += 60;
      demand.end += 60;
    });
    expect(validateEscala(previous).readyToPublish).toBe(true);
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({ code: "ESCALA_PUBLISHED_OVERLAP" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("asks only for neighbors that are published now, using their latest published revision", async () => {
    const current = period("2026-10-26", 2);
    const previous = period("2026-11-02", 2);
    previous.assignments[0] = { employeeId: "e1", date: "2026-11-02", kind: "OFF" };
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ status: "PUBLISHED", revision: 8, revisions: [{ input: previous, revision: 8, status: "PUBLISHED" }] }]);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({ code: "ESCALA_PUBLISHED_OVERLAP" });
    expect(mocks.peers).toHaveBeenCalledWith({
      where: {
        tenantId: "company-a",
        branchCode: "02",
        id: { not: "w1" },
        status: "PUBLISHED",
        startDate: { lte: "2026-11-29" },
        endDate: { gte: "2026-10-05" },
      },
      orderBy: [{ startDate: "asc" }, { id: "asc" }],
      select: {
        startDate: true,
        endDate: true,
        revisions: { where: { tenantId: "company-a", status: "PUBLISHED" }, orderBy: { revision: "desc" }, take: 1, select: { input: true } },
      },
    });
  });

  it("compares declared current history with an earlier published schedule without changing history", async () => {
    const current = period("2026-11-02");
    const previous = period("2026-10-26");
    const record = current.employees[0].history.find(assignment => assignment.date === "2026-10-30");
    if (record) {
      record.kind = "OFF";
      delete record.shiftId;
    }
    expect(validateEscala(current).readyToPublish).toBe(true);
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    const history = JSON.stringify(current.employees[0].history);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      code: "ESCALA_PUBLISHED_OVERLAP",
      message: expect.stringContaining("30/10/2026"),
    });
    expect(JSON.stringify(current.employees[0].history)).toBe(history);
  });

  it("protects the declared history of a later published schedule when approving an earlier period", async () => {
    const current = period("2026-10-26");
    const previous = period("2026-11-02");
    const record = previous.employees[0].history.find(assignment => assignment.date === "2026-10-26");
    if (record) {
      record.kind = "OFF";
      delete record.shiftId;
    }
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      code: "ESCALA_PUBLISHED_OVERLAP",
      message: expect.stringContaining("26/10/2026"),
    });
  });

  it("protects the fixed Monday reservation paired with a published final Sunday off, across different imported IDs", async () => {
    const previous = period("2026-10-26");
    previous.employees[0].offMode = "FIXED";
    previous.employees[0].fixedOffDays = [0, 6];
    previous.employees[0].offPattern = "CONSECUTIVE";
    previous.assignments[0] = { employeeId: "e1", date: "2026-10-26", kind: "OFF" };
    previous.assignments[5] = { employeeId: "e1", date: "2026-10-31", kind: "WORK", shiftId: "day" };
    previous.demands[0].minimum = 0;
    previous.demands[5].minimum = 1;
    expect(validateEscala(previous).readyToPublish).toBe(true);
    const current = period("2026-11-02");
    current.employees[0].history = current.employees[0].history.map(assignment => {
      const published = previous.assignments.find(item => item.date === assignment.date);
      return published ? { ...published } : assignment;
    });
    current.employees[0].id = "future-person";
    current.employees[0].shiftIds = ["future-shift"];
    current.shifts[0].id = "future-shift";
    for (const assignment of [...current.assignments, ...current.employees[0].history]) {
      assignment.employeeId = "future-person";
      if (assignment.shiftId) assignment.shiftId = "future-shift";
    }
    expect(validateEscala(current).readyToPublish).toBe(true);
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ status: "DRAFT", revisions: [{ input: previous }] }]);
    const historical = JSON.stringify(current.employees[0].history);
    await expect(saveEscala(actor, "w1", 1, current, true)).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_PUBLISHED_OVERLAP",
      message: expect.stringContaining("02/11/2026"),
    });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(JSON.stringify(current.employees[0].history)).toBe(historical);
    expect(previous.assignments).toHaveLength(7);
    expect(previous.employees[0].history).toHaveLength(21);
  });

  it("does not compare two historical declarations without a published assignment on that date", async () => {
    const current = period("2026-11-02");
    const previous = period("2026-11-09");
    const record = previous.employees[0].history.find(assignment => assignment.date === "2026-10-26");
    if (record) {
      record.kind = "OFF";
      delete record.shiftId;
    }
    useCurrent(current);
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }, { revisions: [] }]);
    expect((await saveEscala(actor, "w1", 1, current, true)).status).toBe("PUBLISHED");
  });

  it("acquires the parameterized branch lock before reading peers or writing and uses fresh statement snapshots", async () => {
    const events: string[] = [];
    mocks.advisory.mockImplementation(async () => {
      events.push("lock");
      return 1;
    });
    mocks.peers.mockImplementation(async () => {
      events.push("read");
      return [];
    });
    mocks.workspace.updateMany.mockImplementation(async () => {
      events.push("update");
      return 1;
    });
    mocks.interbranchPeers.mockImplementation(async () => {
      events.push("read-other-branch");
      return [];
    });
    await saveEscala(actor, "w1", 1, input(), true);
    expect(events).toEqual(["lock", "lock", "read", "read", "read-other-branch", "read-other-branch", "update"]);
    const [sql, key] = mocks.advisory.mock.calls[1];
    expect(sql).toBe("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))");
    expect(key).toBe('escalas-publication:["company-a","02"]');
    expect(mocks.transaction.mock.calls[0][1]).toEqual({ isolationLevel: "ReadCommitted", timeout: 15000 });
    expect(mocks.workspace.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "w1", tenantId: "company-a", revision: 1 } }));
  });

  it("locks access and checks only training-linked peers when saving an unpublished draft", async () => {
    await saveEscala(actor, "w1", 1, input());
    expect(mocks.advisory).toHaveBeenCalledTimes(1);
    expect(mocks.advisory.mock.calls[0][1]).toBe("escala-access:company-a");
    expect(mocks.peers).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: expect.objectContaining({
          revisions: {
            some: expect.objectContaining({
              tenantId: actor.tenantId,
              RAW: expect.stringContaining("@>"),
              values: expect.arrayContaining(["{trainingTransfers}", '[{"direction":"OUTBOUND"}]']),
            }),
          },
        }),
      }),
    );
  });

  it("fails closed for an unreadable published snapshot and rechecks idempotent publications", async () => {
    useCurrent(input(), "PUBLISHED");
    mocks.peers.mockResolvedValue([{ revisions: [{ input: { schemaVersion: 999 } }] }]);
    await expect(saveEscala(actor, "w1", 1, input(), true)).rejects.toMatchObject({ status: 409, code: "ESCALA_PUBLISHED_OVERLAP" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    mocks.peers.mockResolvedValue([]);
    mocks.workspace.findFirst.mockResolvedValueOnce(row()).mockResolvedValueOnce(null);
    await expect(saveEscala(actor, "w1", 1, input(), true)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
  });
});

describe("Escalas permissions", () => {
  it("requires an active tenant and gives ADMIN access only to the session tenant", async () => {
    expect(() => escalaActor({ user: { id: "a", tenantId: null, role: "ADMIN", status: "ACTIVE" }, expires: "2099" })).toThrow(/empresa/);
    expect(() => escalaActor({ user: { id: "a", tenantId: "a", role: "ADMIN", status: "BLOCKED" }, expires: "2099" })).toThrow(/ativo/);
    expect(escalaActor({ user: { id: "a", tenantId: "a", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" })).toEqual({
      userId: "a",
      tenantId: "a",
      admin: false,
    });
    await expect(branchPermission(actor, "2")).resolves.toEqual({ canEdit: true, canPublish: true });
    expect(mocks.grants.findUnique).not.toHaveBeenCalled();
  });
  it("denies operators without explicit branch grants", async () => {
    mocks.grants.findUnique.mockResolvedValue(null);
    await expect(branchPermission(operator, "2")).rejects.toMatchObject({ status: 403 });
    expect(mocks.grants.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "company-a", userId: operator.userId } }));
    mocks.grants.findUnique.mockResolvedValue({ role: "OTHER" });
    await expect(branchPermission(operator, "2")).rejects.toMatchObject({ status: 403 });
  });
  it.each(["VIEWER", "PLANNER", "APPROVER"])("resolves %s without escalating privileges", async role => {
    mocks.grants.findMany.mockResolvedValue([{ tenantId: actor.tenantId, userId: operator.userId, branchCode: "02", role }]);
    const permission = await branchPermission(operator, "2");
    expect(permission).toEqual({ canEdit: role !== "VIEWER", canPublish: role !== "VIEWER" });
    if (role === "VIEWER") expect(() => requireEscalaPermission(permission, "publish")).toThrow(/publicar/);
    if (role === "VIEWER") expect(() => requireEscalaPermission(permission, "edit")).toThrow(/alterar/);
  });
  it("lists only explicitly granted branches for operators", async () => {
    mocks.grants.findMany.mockResolvedValue([{ tenantId: actor.tenantId, userId: operator.userId, branchCode: "2", role: "PLANNER" }]);
    expect(await allowedBranches(operator)).toEqual(["02"]);
    expect(await allowedBranches(actor)).toBeNull();
    await listEscalas(operator);
    expect(mocks.workspace.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "company-a", branchCode: { in: ["02"] } } }));
  });
});

describe("Escalas revision service", () => {
  it("rejects malformed snapshots and stores a complete tenant-scoped first revision atomically", async () => {
    expect(() => parseEscalaInput({ ...input(), tenantId: "foreign" })).toThrow(/tenantId/);
    expect(parseEscalaInput(input()).employees[0].registration).toBe("0001");
    const result = await createEscala(actor, input());
    expect(result.revision).toBe(1);
    expect(result.validation.readyToPublish).toBe(true);
    expect(mocks.revision.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "company-a",
        workspaceId: "w1",
        revision: 1,
        status: "DRAFT",
        input: { ...input(), branchProfile: { municipality: "ICARAIMA", closesOnSunday: true } },
        createdById: "user-a",
      }),
    });
    const audit = mocks.audit.create.mock.calls[0][0];
    expect(audit.data.metadata).toEqual({ tenantId: "company-a", revision: 1, employeeCount: 1 });
    expect(JSON.stringify(audit)).not.toContain("Ana");
  });
  it("sorts branches naturally before rendering lists", async () => {
    mocks.workspace.findMany.mockResolvedValue([row({ id: "10", branchCode: "10" }), row({ id: "2", branchCode: "2" }), row({ id: "1", branchCode: "1" })]);
    expect((await listEscalas(actor)).map(workspace => workspace.id)).toEqual(["1", "2", "10"]);
  });
  it.each([actor, operator])("hides only replaced December drafts with revoked approvals from $userId's list", async viewer => {
    const old = { startDate: "2026-11-30", endDate: "2027-01-03" };
    const current = { startDate: "2026-12-01", endDate: "2026-12-31" };
    const legacy = (branchCode: string) => row({ ...old, branchCode, id: `legacy-${branchCode}` });
    const replacement = (branchCode: string) => row({ ...current, branchCode, id: `current-${branchCode}` });
    const rows = [
      legacy("06"),
      replacement("06"),
      legacy("07"),
      replacement("07"),
      legacy("08"),
      legacy("11"),
      replacement("11"),
      legacy("18"),
      replacement("18"),
      row(),
    ];
    mocks.grants.findMany.mockResolvedValue(
      ["02", "06", "07", "08", "11", "18"].map(branchCode => ({
        tenantId: actor.tenantId,
        userId: viewer.userId,
        branchCode,
        role: "PLANNER",
      })),
    );
    mocks.workspace.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce([{ id: "legacy-07" }]);
    const revokedAt = new Date("2026-11-24T00:00:00Z");
    mocks.periodApprovals.mockResolvedValue([
      { branchCode: "06", originWorkspaceId: "legacy-06", revokedAt },
      { branchCode: "06", originWorkspaceId: null, revokedAt: null },
      { branchCode: "07", originWorkspaceId: "legacy-07", revokedAt },
      { branchCode: "11", originWorkspaceId: "legacy-11", revokedAt },
    ]);

    const visible = (await listEscalas(viewer)).map(workspace => workspace.id);
    expect(visible).not.toContain("legacy-07");
    expect(visible).toHaveLength(rows.length - 1);
    expect(visible).toEqual(expect.arrayContaining(["current-07", "legacy-06", "legacy-08", "legacy-11", "legacy-18"]));
    expect(mocks.periodApprovals).toHaveBeenCalledExactlyOnceWith({
      where: { tenantId: actor.tenantId, ...old, branchCode: { in: ["06", "07", "11", "18"] } },
      select: { branchCode: true, originWorkspaceId: true, revokedAt: true },
    });
    expect(mocks.workspace.findMany).toHaveBeenNthCalledWith(2, {
      where: {
        tenantId: actor.tenantId,
        id: { in: ["legacy-07", "legacy-11"] },
        status: "DRAFT",
        revisions: {
          some: { policyOrigins: { some: { revokedAt: { not: null } } } },
          none: { OR: [{ status: "PUBLISHED" }, { policyOrigins: { some: { revokedAt: null } } }, { approvedPolicyVersion: { some: { revokedAt: null } } }] },
        },
      },
      select: { id: true },
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("opens current drafts and publications in the granted branch without exposing unapproved historical revisions", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    const approved = row({ revision: 2, status: "PUBLISHED" });
    const draft = row({ id: "draft", revision: 3 });
    const publishedWithoutApproval = row({ id: "legacy", revision: 4, status: "PUBLISHED" });
    const anotherBranch = row({ id: "foreign-branch", branchCode: "07" });
    const otherCompany = row({ id: "foreign-company", tenantId: "company-b" });
    const visibleRows = [approved, draft, publishedWithoutApproval];
    mocks.workspace.findMany.mockResolvedValue(visibleRows);
    mocks.workspace.findFirst.mockImplementation(
      async ({ where }) =>
        [...visibleRows, anotherBranch, otherCompany].find(workspace => workspace.id === where.id && workspace.tenantId === where.tenantId) ?? null,
    );
    mocks.revision.findMany.mockResolvedValue([{ workspaceId: approved.id }]);
    mocks.revision.findUnique.mockImplementation(async ({ where }) => {
      const { workspaceId, revision } = where;
      const match = visibleRows.find(item => item.id === workspaceId);
      return { ...version(baseline, revision, match?.status), approvedPolicyVersionId: workspaceId === approved.id || revision === 1 ? "approval" : null };
    });

    const listed = await listEscalas(scoped);
    expect(listed.map(({ id, revision }) => ({ id, revision }))).toEqual([
      { id: draft.id, revision: 3 },
      { id: publishedWithoutApproval.id, revision: 4 },
      { id: approved.id, revision: 2 },
    ]);
    expect(mocks.workspace.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: actor.tenantId, branchCode: { in: ["02"] } } }));
    await expect(getEscalaForRead(scoped, draft.id)).resolves.toMatchObject({
      id: draft.id,
      revision: 3,
      input: baseline,
      approvedPolicyVersionId: null,
      canEdit: true,
      canPublish: true,
    });
    await expect(getEscalaForRead(scoped, approved.id)).resolves.toMatchObject({ approvedPolicyVersionId: "approval", canEdit: true });
    await expect(getEscalaForRead(scoped, publishedWithoutApproval.id)).resolves.toMatchObject({ status: "PUBLISHED", revision: 4 });
    await expect(getEscala(scoped, draft.id, 3)).resolves.toMatchObject({ canEdit: true, canPublish: true });
    await expect(getEscala(scoped, draft.id, 2)).rejects.toMatchObject({ status: 409, code: "ESCALA_CONFIG_APPROVAL_REQUIRED" });
    await expect(getEscala(scoped, draft.id, 1)).resolves.toMatchObject({ revision: 1, approvedPolicyVersionId: "approval" });
    mocks.revision.findUnique.mockClear();
    await expect(getEscalaForRead(scoped, anotherBranch.id)).rejects.toMatchObject({ status: 403, code: "ESCALA_BRANCH_FORBIDDEN" });
    await expect(getEscalaForRead(scoped, otherCompany.id)).rejects.toMatchObject({ status: 404, code: "ESCALA_NOT_FOUND" });
    expect(mocks.revision.findUnique).not.toHaveBeenCalled();
    expect((await listEscalas(actor)).map(workspace => workspace.id)).toEqual([draft.id, publishedWithoutApproval.id, approved.id]);
    await expect(getEscala(actor, draft.id)).resolves.toMatchObject({ id: draft.id, revision: 3, approvedPolicyVersionId: null, canEdit: true });
  });
  it("allows branch consultation of its unapproved archived publication but never reports a superseded draft", async () => {
    const { scoped, baseline, session } = scopedSavedFixture();
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 3, status: "DRAFT" }));
    mocks.revision.findUnique.mockImplementation(async ({ where }) => {
      const { revision } = where;
      return revision > 3
        ? null
        : { ...version(baseline, revision, revision === 2 ? "PUBLISHED" : "DRAFT"), approvedPolicyVersionId: revision === 2 ? null : "approval" };
    });
    await expect(getEscala(scoped, "w1", 2)).resolves.toMatchObject({
      revision: 2,
      status: "PUBLISHED",
      approvedPolicyVersionId: null,
      canEdit: false,
      canPublish: false,
    });
    await expect(getEscalaForOperationalReport(scoped, "w1", 2)).resolves.toMatchObject({ revision: 2, status: "PUBLISHED", input: baseline });
    await expect(getEscalaForOperationalReport(scoped, "w1", 3)).resolves.toMatchObject({ revision: 3, status: "DRAFT" });
    for (const revision of [1, 4])
      await expect(getEscalaForOperationalReport(scoped, "w1", revision)).rejects.toMatchObject({ status: 409, code: "ESCALA_INVALID_OPERATIONAL_SELECTION" });
    await expect(saveEscala(scoped, "w1", 2, baseline)).rejects.toMatchObject({ status: 409, code: "ESCALA_STALE_REVISION" });
    session.operator.branchGrants[0].branchCode = "07";
    mocks.revision.findUnique.mockClear();
    await expect(getEscalaForOperationalReport(scoped, "w1", 2)).rejects.toMatchObject({ status: 403, code: "ESCALA_BRANCH_FORBIDDEN" });
    expect(mocks.revision.findUnique).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("does not disclose a workspace belonging to another company", async () => {
    mocks.workspace.findFirst.mockResolvedValue(null);
    await expect(getEscala(actor, "foreign-id")).rejects.toMatchObject({ status: 404 });
    expect(mocks.workspace.findFirst).toHaveBeenCalledWith({ where: { id: "foreign-id", tenantId: "company-a" } });
    expect(mocks.revision.findUnique).not.toHaveBeenCalled();
  });
  it("reads an immutable historical revision and fails for an absent version", async () => {
    const result = await getEscala(actor, "w1", 1);
    expect(result.input).toEqual(input());
    expect(mocks.revision.findUnique).toHaveBeenCalledWith({
      where: { tenantId: "company-a", workspaceId: "w1", revision: 1 },
    });
    mocks.revision.findUnique.mockResolvedValue(null);
    await expect(getEscala(actor, "w1", 9)).rejects.toMatchObject({ status: 404 });
  });
  it("reopens, saves and republishes without changing the first published snapshot", async () => {
    const first = version(input(), 1, "PUBLISHED");
    useCurrent(first.input, "PUBLISHED");
    const reopened = await reopenEscalaPublication({ ...actor }, "w1", 1);
    expect(reopened).toMatchObject({ revision: 2, status: "DRAFT", input: first.input });
    expect(mocks.workspace.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "w1", tenantId: "company-a", branchCode: "02", revision: 1, status: "PUBLISHED" },
      }),
    );

    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue(version(reopened.input, 2));
    const adjusted = structuredClone(reopened.input);
    adjusted.employees[0].name = "Ana revisada";
    const saved = await saveEscala(actor, "w1", 2, adjusted);
    expect(saved).toMatchObject({ revision: 3, status: "DRAFT" });

    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 3 }));
    mocks.revision.findUnique.mockResolvedValue(version(saved.input, 3));
    const republished = await saveEscala(actor, "w1", 3, saved.input, true);
    expect(republished).toMatchObject({ revision: 4, status: "PUBLISHED" });
    expect(mocks.revision.create.mock.calls.map(([{ data }]) => [data.revision, data.status])).toEqual([
      [2, "DRAFT"],
      [3, "DRAFT"],
      [4, "PUBLISHED"],
    ]);
    expect(first.input.employees[0].name).toBe("Ana");
  });
  it("persists provisional estimates without treating a legacy global review as a mandatory minimum", async () => {
    const value = input();
    value.policy.coverageReview = "CONFIRMED";
    value.demands = value.demands.map(demand => ({ ...demand, estimated: true }));
    const saved = await saveEscala(actor, "w1", 1, value);
    expect(saved.input.demands.every(demand => demand.estimated === true)).toBe(true);
    const stored = mocks.revision.create.mock.calls[0][0].data.input as EscalaInput;
    expect(stored.demands.every(demand => demand.estimated === true)).toBe(true);
    expect(value.demands.every(demand => demand.estimated === true)).toBe(true);
  });
  it("preserves explicit mandatory minima when a save resets the legacy branch review", async () => {
    const previous = input();
    previous.policy.coverageReview = "CONFIRMED";
    previous.demands = previous.demands.map(demand => ({ ...demand, estimated: false }));
    useCurrent(previous);
    const next = structuredClone(previous);
    next.policy.coverageReview = "SUGGESTED";
    const result = await saveEscala(actor, "w1", 1, next);
    expect(result.input.policy.coverageReview).toBe("SUGGESTED");
    expect(result.input.demands.every(demand => demand.estimated === false)).toBe(true);
    expect(previous.demands.every(demand => demand.estimated === false)).toBe(true);
  });
  it("rejects stale revisions before writes and enforces the transactional compare-and-swap", async () => {
    await expect(saveEscala(actor, "w1", 2, input())).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    expect(mocks.transaction).not.toHaveBeenCalled();
    mocks.workspace.updateMany.mockResolvedValue(0);
    await expect(saveEscala(actor, "w1", 1, input())).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("keeps branch and period identity fixed", async () => {
    await expect(saveEscala(actor, "w1", 1, { ...input(), branchCode: "3" })).rejects.toMatchObject({ code: "ESCALA_IDENTITY_CHANGED" });
  });
  it("publishes only an independently ready snapshot, preserving the approval revision", async () => {
    const result = await saveEscala(actor, "w1", 1, input(), true);
    expect(result).toMatchObject({ revision: 2, status: "PUBLISHED" });
    expect(mocks.revision.create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: "PUBLISHED", revision: 2 }) });
    const pending = input();
    pending.policy.reviewed = false;
    const internal = await saveEscala(actor, "w1", 1, pending, true);
    expect(internal.status).toBe("PUBLISHED");
    expect(internal.input.policy.reviewed).toBe(false);
    expect(internal.validation.issues).toContainEqual(expect.objectContaining({ code: "POLICY_PENDING", severity: "WARNING" }));
    const invalid = input();
    invalid.assignments = [];
    await expect(saveEscala(actor, "w1", 1, invalid, true)).rejects.toMatchObject({ status: 422 });
    mocks.revision.findUnique.mockResolvedValue(version(input(), 1, "PUBLISHED"));
    expect((await saveEscala(actor, "w1", 1, input(), true)).revision).toBe(1);
  });

  it("saves automatic estimates and allows internal publication without any coverage reference", async () => {
    const value = { ...input(), demands: [] };
    useCurrent(value);
    const saved = await saveEscala(actor, "w1", 1, value);
    expect(saved.input.demands.some(demand => demand.estimated === true)).toBe(true);
    expect(saved.input.coverageBasis).toBeDefined();
    expect(saved.input.assignments).toEqual(value.assignments);
    expect(saved.input.policy).toEqual(value.policy);
    expect(saved.input.needsRegeneration).not.toBe(true);

    const published = await saveEscala(actor, "w1", 1, value, true);
    expect(published).toMatchObject({ status: "PUBLISHED", validation: { readyToPublish: true } });
    expect(published.validation.issues).toContainEqual(expect.objectContaining({ code: "COVERAGE_PENDING", severity: "WARNING" }));
  });
  it("preserves locked cells and shift definitions; only approvers can explicitly unlock unchanged assignments", () => {
    const previous = input();
    previous.assignments[0].locked = true;
    const changed = structuredClone(previous);
    changed.assignments[0] = { ...changed.assignments[0], kind: "OFF", shiftId: undefined };
    expect(() => preserveLockedAssignments(previous, changed)).toThrow(/bloqueado/);
    const changedShift = structuredClone(previous);
    changedShift.shifts[0].segments[2].end -= 1;
    expect(() => preserveLockedAssignments(previous, changedShift)).toThrow(/horário/);
    const unlock = structuredClone(previous);
    unlock.assignments[0].locked = false;
    expect(() => preserveLockedAssignments(previous, unlock)).toThrow();
    expect(() => preserveLockedAssignments(previous, unlock, true)).not.toThrow();
    expect(() => preserveLockedAssignments(previous, previous)).not.toThrow();
  });
  it("generates a preview and revalidates it without persisting", async () => {
    useCurrent(generatedInput());
    const optimization = {
      budgetSeconds: 12,
      phases: [
        { objective: "COVERAGE", status: "FEASIBLE", wallTimeSeconds: 0.8, budgetSeconds: 1, incumbentValue: 0, decisionHintStatus: "COMPLETE_DECISIONS" },
      ],
    };
    mocks.solve.mockResolvedValueOnce({
      status: "FEASIBLE",
      assignments: generatedInput().assignments,
      wallTimeSeconds: 1,
      message: "Synthetic candidate",
      optimization,
    });
    const result = await generateEscala(actor, "w1", 1);
    expect(result.result.optimization).toEqual(optimization);
    expect(result.validation.valid).toBe(true);
    expect(result.validation.readyToPublish).toBe(true);
    expect(result.validation.issues.every(issue => issue.severity === "WARNING")).toBe(true);
    expect(result.validation.issues.some(issue => issue.code === "COVERAGE_REVIEW_PENDING")).toBe(true);
    expect(result.proposalInput.assignments).toEqual(generatedInput().assignments);
    expect(mocks.transaction).not.toHaveBeenCalled();
    mocks.solve.mockResolvedValue({
      status: "UNKNOWN",
      assignments: [],
      wallTimeSeconds: 1,
      message: "Prazo encerrado",
      outcome: { kind: "SEARCH_UNFINISHED", reason: "TIMED_OUT" },
    });
    const unfinished = await generateEscala(actor, "w1", 1);
    expect(unfinished.result.outcome).toEqual({ kind: "SEARCH_UNFINISHED", reason: "TIMED_OUT" });
    expect(unfinished).not.toHaveProperty("proposalProof");
    expect(unfinished).not.toHaveProperty("candidateReceipt");
    expect(unfinished.proposalInput.simulation).toBe(true);
    expect(unfinished.proposalInput.assignments).toEqual(generatedInput().assignments);
    expect(unfinished.proposalInput.demands.filter(demand => demand.estimated !== true)).toEqual(generatedInput().demands);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it.each(["stale", "empty"])("uses the published preceding revision for hints even if the same-branch draft is %s", async state => {
    const target = newInput("02", "Filial 2", "2027-01", 42);
    const source = newInput("02", "Filial 2", "2026-12", 42);
    const person = { ...input().employees[0], shiftIds: [target.shifts[0].id], preferredOffDays: [] };
    target.employees = [person];
    source.employees = [{ ...person, shiftIds: [source.shifts[0].id] }];
    source.assignments = ["2026-12-07", "2026-12-14"].map(date => ({
      employeeId: person.id,
      date,
      kind: "WORK",
      shiftId: source.shifts[0].id,
    }));
    useCurrent(target);
    const december = row({ id: "december", startDate: source.startDate, endDate: source.endDate, revision: 4, status: "PUBLISHED" });
    const draft = row({ ...december, id: "draft", revision: 5, status: "DRAFT" });
    const draftInput = { ...source, needsRegeneration: state === "stale", assignments: state === "empty" ? [] : source.assignments };
    mocks.workspace.findMany.mockImplementation(async ({ select }) => (select?.revision ? [draft, december] : []));
    mocks.revision.findUnique.mockImplementation(async ({ where }) => {
      const id = where.workspaceId;
      return id === draft.id ? version(draftInput, 5) : id === december.id ? version(source, 4, "PUBLISHED") : version(target);
    });
    mocks.solve.mockResolvedValueOnce({ status: "UNKNOWN", assignments: [], wallTimeSeconds: 0.01, message: "Synthetic calculation" });
    const result = await generateEscala(actor, "w1", 1);
    expect(mocks.workspace.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: actor.tenantId, branchCode: "02", startDate: { lte: "2026-12-01" }, endDate: { gte: "2026-12-31" } },
      }),
    );
    const [, options] = mocks.solve.mock.calls[0];
    expect(options.monthlyHints.clocks.get(person.id)).toBe(preparedShiftSignature(target.shifts[0]));
    expect(result.proposalInput.assignments).toEqual([]);
    expect(result.proposalInput.employees[0].preferredOffDays).toEqual([]);
    expect(result).not.toHaveProperty("monthlyHints");
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("passes skipped GLOBAL COVERAGE telemetry for the returned candidate without persisting", async () => {
    const value = generatedInput();
    useCurrent(value);
    const optimization = {
      budgetSeconds: 12,
      phases: [
        {
          objective: "COVERAGE",
          searchScope: "GLOBAL",
          status: "UNKNOWN",
          wallTimeSeconds: 0,
          budgetSeconds: 0,
          preparationSeconds: 0.27,
          incumbentValue: 0,
          searchSkippedReason: "PREPARATION_EXHAUSTED",
          decisionHintStatus: "COMPLETE_DECISIONS",
        },
      ],
    };
    mocks.solve.mockResolvedValueOnce({ status: "FEASIBLE", assignments: value.assignments, wallTimeSeconds: 1, message: "Synthetic candidate", optimization });
    const result = await generateEscala(actor, "w1", 1);
    expect(result.result.optimization).toEqual(optimization);
    expect(result.proposalInput.assignments).toEqual(value.assignments);
    expect(result.validation.valid).toBe(true);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("omits discarded skipped GLOBAL COVERAGE telemetry when an authenticated reference is retained", async () => {
    const value = generatedInput();
    value.policy.calendarMode = "MANUAL";
    value.demands = value.demands.map(demand => ({ ...demand, estimated: true }));
    useCurrent(value);
    mocks.solve.mockResolvedValueOnce({ status: "FEASIBLE", assignments: value.assignments, wallTimeSeconds: 1, message: "First candidate" });
    const first = await generateEscala(actor, "w1", 1);
    const changed = value.assignments.map((day): EscalaInput["assignments"][number] =>
      day.date === "2026-10-28"
        ? { employeeId: day.employeeId, date: day.date, kind: "OFF" }
        : day.date === "2026-10-29"
          ? { ...day, kind: "WORK", shiftId: "day" }
          : day,
    );
    mocks.solve.mockResolvedValueOnce({
      status: "FEASIBLE",
      assignments: changed,
      wallTimeSeconds: 1,
      message: "Discarded candidate",
      optimization: {
        budgetSeconds: 12,
        phases: [
          {
            objective: "COVERAGE",
            searchScope: "GLOBAL",
            status: "UNKNOWN",
            wallTimeSeconds: 0,
            budgetSeconds: 0,
            preparationSeconds: 0.27,
            incumbentValue: 0,
            searchSkippedReason: "DEADLINE",
            decisionHintStatus: "NO_TIME",
          },
        ],
      },
    });
    const second = await generateEscala(actor, "w1", 1, { comparisonReference: { input: first.proposalInput, receipt: first.candidateReceipt } });
    expect(second.comparison).toMatchObject({ admission: "ADMITTED", selection: "REFERENCE_RETAINED" });
    expect(second.result.outcome).toEqual({ kind: "REFERENCE_RETAINED" });
    expect(second.proposalInput).toEqual(first.proposalInput);
    expect(second.result).not.toHaveProperty("optimization");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("retains the full unsaved candidate at the service boundary when a lower total hides role loss", async () => {
    const value = input();
    value.policy.calendarMode = "MANUAL";
    value.employees = ["a", "b"].map(id => ({
      ...value.employees[0],
      id,
      registration: id,
      name: "Synthetic",
      sector: "Store",
      role: id === "a" ? "Fiscal" : "Zelador",
    }));
    value.assignments = value.employees.flatMap(person =>
      Array.from({ length: 7 }, (_, day) => {
        const off = (person.id === "a" ? [1, 6] : [2, 6]).includes(day);
        return {
          employeeId: person.id,
          date: addDays(value.startDate, day),
          kind: off ? ("OFF" as const) : ("WORK" as const),
          ...(!off ? { shiftId: "day" } : {}),
        };
      }),
    );
    value.demands = [
      { id: "fiscal", date: "2026-10-27", sector: "Store", role: "Fiscal", start: 480, end: 720, minimum: 2, estimated: true },
      { id: "zelador", date: "2026-10-27", sector: "Store", role: "Zelador", start: 480, end: 540, minimum: 1, estimated: true },
    ];
    useCurrent(value);
    mocks.solve.mockResolvedValueOnce({ status: "FEASIBLE", assignments: value.assignments, wallTimeSeconds: 1, message: "First candidate" });
    const first = await generateEscala(actor, "w1", 1);
    const changed = value.assignments.map((day): EscalaInput["assignments"][number] => {
      if (day.date === "2026-10-27")
        return day.employeeId === "a" ? { ...day, kind: "WORK", shiftId: "day" } : { employeeId: day.employeeId, date: day.date, kind: "OFF" };
      if (day.date === "2026-10-28")
        return day.employeeId === "b" ? { ...day, kind: "WORK", shiftId: "day" } : { employeeId: day.employeeId, date: day.date, kind: "OFF" };
      return day;
    });
    mocks.solve.mockResolvedValueOnce({
      status: "FEASIBLE",
      assignments: changed,
      wallTimeSeconds: 1,
      message: "Lower total",
      optimization: {
        budgetSeconds: 12,
        phases: [
          { objective: "COVERAGE", status: "FEASIBLE", wallTimeSeconds: 0.8, budgetSeconds: 1, incumbentValue: 300, decisionHintStatus: "COMPLETE_DECISIONS" },
        ],
      },
    });
    const second = await generateEscala(actor, "w1", 1, { comparisonReference: { input: first.proposalInput, receipt: first.candidateReceipt } });
    expect(second.comparison).toMatchObject({ admission: "ADMITTED", selection: "REFERENCE_RETAINED", reason: "ROLE_TIME_COVERAGE" });
    expect(second.proposalInput).toEqual(first.proposalInput);
    expect(second.result.assignments).toEqual(first.proposalInput.assignments);
    expect(second.result.optimization).toBeUndefined();
    expect(second.preparation).toEqual(first.preparation);
    expect(second.preparation.generatedCoverageSlots).toBe(second.proposalInput.demands.filter(demand => demand.estimated).length);
    expect(second.preparation.includedEmployees).toBe(second.proposalInput.employees.filter(person => person.planningEnabled !== false).length);
    expect(second.preparation.untimedEmployees).toBe(0);
    expect(second.validation.valid).toBe(true);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("round-trips an authenticated unsaved candidate through the real service without another saved revision", async () => {
    const value = generatedInput();
    useCurrent(value);
    const first = await generateEscala(actor, "w1", 1);
    expect(first.candidateReceipt).toMatchObject({ workspaceId: "w1", revision: 1, version: 1 });
    const second = await generateEscala(actor, "w1", 1, { comparisonReference: { input: first.proposalInput, receipt: first.candidateReceipt } });
    expect(second.comparison).toMatchObject({ admission: "ADMITTED" });
    expect(second.proposalInput.shifts).toEqual(first.proposalInput.shifts);
    expect(second.candidateReceipt?.inputHash).toBe(first.candidateReceipt?.inputHash);
    expect(mocks.solve.mock.calls[1][1]).not.toHaveProperty("comparisonReference");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("rejects an altered prior snapshot before invoking the processor", async () => {
    useCurrent(generatedInput());
    const first = await generateEscala(actor, "w1", 1);
    const changed = structuredClone(first.proposalInput);
    changed.shifts[0].segments[0].start++;
    mocks.solve.mockClear();
    await expect(generateEscala(actor, "w1", 1, { comparisonReference: { input: changed, receipt: first.candidateReceipt } })).rejects.toMatchObject({
      code: "ESCALA_COMPARISON_REFERENCE_INVALID",
    });
    expect(mocks.solve).not.toHaveBeenCalled();
  });
  it("continues generation with an objective notice when an authenticated receipt has expired", async () => {
    useCurrent(generatedInput());
    const first = await generateEscala(actor, "w1", 1);
    if (!first.candidateReceipt) throw new Error("Expected a server-issued candidate receipt");
    const clock = vi.spyOn(Date, "now").mockReturnValue(first.candidateReceipt.expiresAt + 1);
    try {
      const second = await generateEscala(actor, "w1", 1, { comparisonReference: { input: first.proposalInput, receipt: first.candidateReceipt } });
      expect(second.result.status).toBe("FEASIBLE");
      expect(second.comparison).toMatchObject({ admission: "EXPIRED", selection: "NOT_USED" });
    } finally {
      clock.mockRestore();
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("freezes the original input before preparation and carries operation controls separately", async () => {
    const value = generatedInput();
    value.needsRegeneration = true;
    value.employees[0].sourceSchedule = { report: "FPRE136", code: "X", description: "CSV", weekday: "08:00-12:00 / 13:00-17:24", saturday: "08:00-12:00" };
    const original = structuredClone(value),
      controller = new AbortController();
    useCurrent(value);
    mocks.solve.mockResolvedValue({ status: "UNKNOWN", assignments: [], wallTimeSeconds: 1, message: "Snapshot check" });
    const result = await generateEscala(actor, "w1", 1, { signal: controller.signal });
    const [prepared, options] = mocks.solve.mock.calls[0];
    expect(options.signal).toBe(controller.signal);
    expect(options.qualityReference.demands).toEqual(original.demands);
    expect(options.qualityReference.shifts).toEqual(original.shifts);
    expect(options.qualityReference.assignments).toEqual(original.assignments);
    expect(options.qualityReference.needsRegeneration).toBe(true);
    expect(options.qualityReference.employees[0].sourceSchedule).toEqual(original.employees[0].sourceSchedule);
    expect(options.qualityReference).not.toBe(prepared);
    expect(options.qualityReference.demands).not.toBe(prepared.demands);
    expect(options.qualityReference.shifts).not.toBe(prepared.shifts);
    expect(value).toEqual(original);
    expect(result.result.status).toBe("UNKNOWN");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a generated response when another editor changed the revision", async () => {
    const clean = generatedInput();
    useCurrent(clean);
    mocks.solve.mockImplementationOnce(async () => {
      mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
      mocks.revision.findUnique.mockResolvedValue(version(clean, 2));
      return { status: "FEASIBLE", assignments: clean.assignments, wallTimeSeconds: 0.1, message: "Proposta viável" };
    });
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    expect(mocks.solve).toHaveBeenCalledTimes(1);
  });
  it("rejects a feasible response with an unassigned day even when missing days are draft pendings", async () => {
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments: input().assignments.slice(1), wallTimeSeconds: 0.1, message: "Concluído" });
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "SOLVER_RESPONSE_INCOMPLETE" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("generates one joint preview with documentary warnings and proposed coverage, without approving or persisting", async () => {
    const value = input();
    value.assignments = [];
    value.demands = [];
    value.policy.reviewed = false;
    value.policy.source = "";
    value.policy.reviewedBy = "";
    useCurrent(value);
    const result = await generateEscala(actor, "w1", 1);
    expect(mocks.solve).toHaveBeenCalledTimes(1);
    expect(mocks.solve.mock.calls[0]).toHaveLength(2);
    expect(mocks.solve.mock.calls[0][1]).toMatchObject({ qualityReference: { demands: value.demands, assignments: value.assignments } });
    expect(result.preparation).toMatchObject({ includedEmployees: 1, untimedEmployees: 0 });
    expect(result.preparation.generatedCoverageSlots).toBeGreaterThan(0);
    expect(result.proposalInput.policy).toMatchObject({ reviewed: false, source: "", reviewedBy: "", coverageReview: "SUGGESTED" });
    expect(result.validation.valid).toBe(true);
    expect(result.validation.readyToPublish).toBe(true);
    expect(result.validation.issues.every(issue => issue.severity === "WARNING")).toBe(true);
    expect(result.validation.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "POLICY_PENDING" }), expect.objectContaining({ code: "COVERAGE_REVIEW_PENDING" })]),
    );
    expect(result.validation.issues.some(issue => issue.code === "DAY_PENDING" || issue.code === "COVERAGE_PENDING")).toBe(false);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("identifies incomplete setup before contacting the solver", async () => {
    const empty = input();
    empty.employees = [];
    empty.assignments = [];
    mocks.revision.findUnique.mockResolvedValue(version(empty));
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ status: 422, code: "ESCALA_SETUP_REQUIRED" });
    expect(mocks.solve).not.toHaveBeenCalled();
  });
  it("generates rest rotation for an untimed manager without requiring a fictitious shift", async () => {
    const value = generatedInput();
    value.employees[0] = { ...value.employees[0], scheduleMode: "UNTIMED", shiftIds: [] };
    value.shifts = [];
    value.demands = [];
    value.assignments = value.assignments.map(item => ({ employeeId: item.employeeId, date: item.date, kind: item.kind === "WORK" ? "DUTY" : item.kind }));
    useCurrent(value);
    mocks.solve.mockResolvedValue({ status: "OPTIMAL", assignments: value.assignments, wallTimeSeconds: 0.1, message: "Concluído" });
    const result = await generateEscala(actor, "w1", 1);
    expect(result.validation.readyToPublish).toBe(true);
    expect(result.validation.summaries[0]).toMatchObject({ workDays: 5, offDays: 2, workedMinutes: 0 });
  });
  it.each(["excluded", "inactive", "no-shift"])("rejects %s setup before contacting Python", async scenario => {
    const value = input();
    if (scenario === "excluded") {
      value.employees[0].planningEnabled = false;
      value.assignments = [];
    }
    if (scenario === "inactive") {
      value.employees[0].activeFrom = "2027-01-01";
      value.assignments = [];
    }
    if (scenario === "no-shift") value.employees[0].shiftIds = [];
    useCurrent(value);
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_SETUP_REQUIRED", status: 422 });
    expect(mocks.solve).not.toHaveBeenCalled();
  });
  it("retains the explicit holiday-rest restriction but permits a 42h draft without fabricating compensation", async () => {
    const cct = input();
    cct.policy.normativeProfile = "SINDECOMU_SUPERMARKETS_2026_2027";
    useCurrent(cct);
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_CCT_HOLIDAY_REST", status: 422 });
    const extended = input();
    extended.policy.compensationAuthorized = false;
    extended.assignments = extended.assignments.map(day =>
      day.date === "2026-10-29"
        ? { employeeId: day.employeeId, date: day.date, kind: "OFF" as const }
        : day.date === "2026-10-31"
          ? { ...day, kind: "WORK" as const, shiftId: "day" }
          : day,
    );
    extended.demands = extended.demands.map(demand => ({ ...demand, minimum: demand.date === "2026-10-29" || demand.date === "2026-11-01" ? 0 : 1 }));
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments: extended.assignments, wallTimeSeconds: 0.1, message: "Synthetic valid v2 proposal" });
    useCurrent(extended);
    const proposal = await generateEscala(actor, "w1", 1);
    expect(proposal.proposalInput.simulation).toBe(true);
    expect(proposal.proposalInput.policy.compensationAuthorized).toBe(false);
    expect(proposal.validation.valid).toBe(true);
    expect(proposal.validation.readyToPublish).toBe(true);
    expect(proposal.validation.issues.every(issue => issue.severity === "WARNING")).toBe(true);
    expect(proposal.validation.issues).toContainEqual(expect.objectContaining({ code: "COVERAGE_REVIEW_PENDING", severity: "WARNING" }));
    expect(proposal.validation.issues.some(issue => issue.code === "COMPENSATION_REQUIRED" && issue.severity === "WARNING")).toBe(true);
    expect(mocks.solve).toHaveBeenCalledOnce();
  });
  it("does not misclassify unsupported non-worked holidays as a staffing impossibility", async () => {
    const holiday = generatedInput();
    holiday.policy.holidayRestAllowed = false;
    holiday.policy.holidayDates = ["2026-10-28"];
    mocks.revision.findUnique.mockResolvedValue(version(holiday));
    const proposal = await generateEscala(actor, "w1", 1);
    expect(proposal.proposalInput.policy.authorizedHolidayDates).toEqual([]);
    expect(proposal.validation.issues.some(issue => issue.code === "HOLIDAY_WORK" && issue.severity === "WARNING")).toBe(true);
    expect(proposal.validation.readyToPublish).toBe(true);
    expect(proposal.validation.issues.every(issue => issue.severity === "WARNING")).toBe(true);
    expect(mocks.solve).toHaveBeenCalledOnce();
  });
  it("identifies a fixed rest conflicting with an open holiday before contacting the solver", async () => {
    const value = generatedInput();
    value.policy.holidayRestAllowed = false;
    value.policy.holidayDates = ["2026-10-29"];
    value.employees[0] = { ...value.employees[0], offMode: "FIXED", fixedOffDays: [3, 6] };
    useCurrent(value);
    const proposal = await generateEscala(actor, "w1", 1);
    expect(proposal.result).toMatchObject({
      status: "INFEASIBLE",
      outcome: { kind: "PROVEN_INFEASIBLE", scope: "SCENARIO" },
      conflicts: [{ code: "FIXED_REST_ON_OPEN_HOLIDAY", target: "team", employeeId: "e1", date: "2026-10-29" }],
    });
    expect(proposal).not.toHaveProperty("proposalProof");
    expect(proposal.proposalInput.assignments).toEqual(value.assignments);
    expect(mocks.solve).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("saves a signed Matriz proposal with personal rest and preserves its recorded absence under the old policy marker", async () => {
    const value = { ...generatedInput(), branchCode: "01", branchName: "Matriz", generationMode: "DAYS_AND_HOURS" as const };
    value.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    value.employees[0].weeklyHoursMode = "BRANCH";
    value.employees[0].scheduleMode = "TIMED";
    Object.assign(value.employees[0], { offMode: "FIXED", fixedOffDays: [3, 6] });
    const absence = { employeeId: "e1", date: "2026-10-30", kind: "ABSENCE" as const, absenceSource: "MANUAL" as const, locked: true };
    const complete = value.assignments.map(day => (day.date === absence.date ? absence : day));
    value.assignments = [absence];
    value.policy.holidayRestAllowed = false;
    value.demands = value.demands.filter(day => day.date !== absence.date).map(day => ({ ...day, end: 690 }));
    useCurrent(value);
    let solved = complete;
    mocks.solve.mockImplementation(async (candidate: EscalaInput) => {
      const shiftId = candidate.employees[0].shiftIds[0];
      expect(candidate.shifts.find(shift => shift.id === shiftId)?.segments).toEqual([
        { start: 456, end: 690, kind: "WORK" },
        { start: 690, end: 810, kind: "BREAK" },
        { start: 810, end: 1080, kind: "WORK" },
      ]);
      solved = complete.map(day => (day.kind === "WORK" ? { ...day, shiftId } : day));
      return { status: "FEASIBLE", assignments: solved, wallTimeSeconds: 0.1, message: "Proposta" };
    });
    const proposal = await generateEscala(actor, "w1", 1);
    expect(proposal.validation.valid).toBe(true);
    expect(proposal.proposalInput.employees[0].fixedOffDays).toEqual([3, 6]);
    expect(proposal.proposalInput.assignments).toContainEqual(expect.objectContaining({ date: "2026-10-31", kind: "WORK" }));
    expect(proposal.proposalInput.assignments).toContainEqual(absence);
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(proposal.proposalProof).toEqual(expect.any(String));
    const saved = await saveEscala(actor, "w1", 1, proposal.proposalInput, false, { proposalProof: proposal.proposalProof });
    expect(saved).toMatchObject({ status: "DRAFT", revision: 2 });
    expect(saved.input.assignments).toEqual(solved);
  });
  it("permits internal publication with documentary warnings but still rejects operational violations", async () => {
    const pending = { ...input(), simulation: true };
    pending.policy.compensationAuthorized = false;
    useCurrent(pending);
    const saved = await saveEscala(actor, "w1", 1, pending, true);
    expect(saved.status).toBe("PUBLISHED");
    expect(saved.input.policy.compensationAuthorized).toBe(false);
    expect(saved.validation.issues).toContainEqual(expect.objectContaining({ code: "COMPENSATION_REQUIRED", severity: "WARNING" }));
    const writes = mocks.workspace.updateMany.mock.calls.length;
    const invalid = structuredClone(pending);
    invalid.policy.dailyLimitMinutes = 480;
    await expect(saveEscala(actor, "w1", 1, invalid, true)).rejects.toMatchObject({ status: 422, code: "ESCALA_NOT_READY" });
    expect(mocks.workspace.updateMany).toHaveBeenCalledTimes(writes);
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
    expect(mocks.audit.create).toHaveBeenCalledTimes(1);
  });
  it("never returns a hard-invalid solved proposal for application", async () => {
    mocks.solve.mockResolvedValue({
      status: "FEASIBLE",
      assignments: input().assignments.map(item => ({ employeeId: item.employeeId, date: item.date, kind: "OFF" })),
      wallTimeSeconds: 0.1,
      message: "Resposta inconsistente",
    });
    await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "SOLVER_RULES_INVALID" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("clears the persisted regeneration marker only for a successful verified proposal", async () => {
    const stale = { ...generatedInput(), needsRegeneration: true };
    useCurrent(stale);
    const completed = await generateEscala(actor, "w1", 1);
    expect(completed.proposalInput.needsRegeneration).toBe(false);
    expect(completed.validation.issues.some(issue => issue.code === "SCENARIO_OUTDATED")).toBe(false);
    expect(stale.needsRegeneration).toBe(true);
    mocks.solve.mockResolvedValue({ status: "UNKNOWN", assignments: [], wallTimeSeconds: 1, message: "Prazo encerrado" });
    const unfinished = await generateEscala(actor, "w1", 1);
    expect(unfinished.proposalInput.needsRegeneration).toBe(true);
    expect(unfinished.validation.issues).toContainEqual(expect.objectContaining({ code: "SCENARIO_OUTDATED", severity: "PENDING" }));
    expect(stale.needsRegeneration).toBe(true);
  });
});

describe("Generation conflict explanations", () => {
  it("locates a divergence in the week completed by a published neighbor without changing either grade", async () => {
    const june = newInput("06", "Filial de teste", "2027-06", 42);
    const person = {
      ...input().employees[0],
      name: "Pessoa de teste",
      registration: "0012",
      activeFrom: "2020-01-01",
      scheduleMode: "UNTIMED" as const,
      shiftIds: [],
    };
    june.policy.calendarMode = "MANUAL";
    june.planningWeekStartsOn = "SUNDAY";
    june.employees = [person];
    june.assignments = dateRange("2027-06-01", "2027-06-05").map((date, index) => ({
      employeeId: person.id,
      date,
      kind: index < 2 ? "OFF" : "DUTY",
      locked: false,
    }));
    const may = newInput("06", "Filial de teste", "2027-05", 42);
    may.employees = [person];
    may.assignments = [
      { employeeId: person.id, date: "2027-05-30", kind: "OFF" },
      { employeeId: person.id, date: "2027-05-31", kind: "DUTY" },
    ];
    useCurrent(june);
    mocks.workspace.findMany.mockResolvedValue([{ revisions: [{ input: may }] }]);
    mocks.solve.mockResolvedValue({ status: "INFEASIBLE", assignments: [], wallTimeSeconds: 0.1, message: "Sem solução" });
    const before = structuredClone([june, may]);
    const result = await generateEscala(actor, "w1", 1);
    expect(result.validation.issues.filter(issue => issue.code === "FIVE_BY_TWO")).toContainEqual(
      expect.objectContaining({
        periodStart: "2027-05-30",
        periodEnd: "2027-06-05",
      }),
    );
    expect(result.result.conflicts?.[0]).toMatchObject({
      code: "WEEKLY_CONTINUITY",
      employeeId: person.id,
      date: "2027-06-01",
      target: "roster",
      message: expect.stringContaining("Pessoa de teste (matrícula 0012) · Semana de 30/05/2027 a 05/06/2027"),
    });
    expect([june, may]).toEqual(before);
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it.each(["REST_ONLY", "DAYS_AND_HOURS"] as const)("preserves the infeasible diagnosis and offers clock flexibility only for %s", async generationMode => {
    const value = input();
    value.generationMode = generationMode;
    value.shifts.push({
      ...structuredClone(value.shifts[0]),
      id: "late",
      segments: value.shifts[0].segments.map(part => ({ ...part, start: part.start + 60, end: part.end + 60 })),
    });
    value.employees[0].shiftIds.push("late");
    value.demands = [{ id: "late-coverage", date: value.startDate, sector: "Reposição", start: 1080, end: 1104, minimum: 1, estimated: false }];
    useCurrent(value);
    const before = structuredClone(value);
    const calculation = { status: "INFEASIBLE", assignments: [], wallTimeSeconds: 0.1, message: "Nenhuma solução para a cobertura obrigatória" };
    mocks.solve.mockResolvedValue(calculation);
    const answer = await generateEscala(actor, "w1", 1);
    expect(answer.result).toMatchObject({ ...calculation, message: expect.stringContaining(calculation.message), conflicts: [] });
    if (generationMode === "REST_ONLY") {
      expect(answer.result.message).toContain("os horários de entrada e saída são mantidos");
      expect(answer.result.message).toContain('Se puder flexibilizá-los, selecione "Folgas e horários" e gere novamente.');
    } else {
      expect(answer.result.message).toBe(calculation.message);
    }
    expect(calculation.message).toBe("Nenhuma solução para a cobertura obrigatória");
    expect(answer.proposalInput.generationMode).toBe(generationMode);
    expect(answer.proposalInput.assignments).toEqual(before.assignments);
    expect(answer.proposalInput.employees[0].shiftIds).toEqual(["day", "late"]);
    expect(value).toEqual(before);
    expect(mocks.workspace.create).not.toHaveBeenCalled();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.audit.create).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("explains an infeasible mandatory coverage budget without blaming nonexistent locks or changing the workspace", async () => {
    const value = input();
    value.assignments = [];
    value.demands = dateRange(value.startDate, value.endDate).flatMap(date =>
      value.shifts[0].segments
        .filter(segment => segment.kind === "WORK")
        .map((segment, index) => ({ id: `${date}-${index}`, date, sector: "Reposição", start: segment.start, end: segment.end, minimum: 1, estimated: false })),
    );
    useCurrent(value);
    const before = JSON.stringify(value);
    mocks.solve.mockResolvedValue({ status: "INFEASIBLE", assignments: [], wallTimeSeconds: 0.1, message: "Nenhuma solução" });
    const answer = await generateEscala(actor, "w1", 1);
    expect(answer.result.status).toBe("INFEASIBLE");
    expect(answer.result.conflicts).toContainEqual(
      expect.objectContaining({ code: "COVERAGE_WEEKLY_CAPACITY", target: "coverage", sector: "Reposição", message: expect.stringContaining("58h48") }),
    );
    expect(answer.result.conflicts?.[0].message).toContain("42h00");
    expect(JSON.stringify(value)).toBe(before);
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
});

describe("coverage provenance is preserved across every branch", () => {
  it.each(["02", "07", "LOJA-OUTRA"])("never promotes an estimate while creating branch %s with a legacy global confirmation", async branch => {
    const value = input();
    value.branchCode = branch;
    value.policy.coverageReview = "CONFIRMED";
    value.demands[0].estimated = true;
    value.demands[1].estimated = false;
    const created = await createEscala(actor, value);
    expect(created.input.demands[0].estimated).toBe(true);
    expect(created.input.demands[1].estimated).toBe(false);
    const persisted = mocks.revision.create.mock.calls[0][0].data.input as EscalaInput;
    expect(persisted.demands[0].estimated).toBe(true);
    expect(persisted.demands[1].estimated).toBe(false);
  });
  it.each(["CONFIRMED", "SUGGESTED"] as const)("never promotes an estimate when saving a legacy revision as %s", async review => {
    const previous = input();
    previous.policy.coverageReview = "CONFIRMED";
    previous.demands[0].estimated = true;
    previous.demands[1].estimated = false;
    useCurrent(previous);
    const next = structuredClone(previous);
    next.policy.coverageReview = review;
    const saved = await saveEscala(actor, "w1", 1, next);
    expect(saved.input.demands.filter(demand => demand.estimated !== true)).toEqual(previous.demands.filter(demand => demand.estimated !== true));
    expect(saved.input.demands.some(demand => demand.estimated === true)).toBe(true);
    if (review === "CONFIRMED") expect(saved.input.coverageBasis).toMatch(/^coverage-v2:/);
    else expect(saved.input.needsRegeneration).toBe(true);
    expect(previous.demands[0].estimated).toBe(true);
    expect(previous.demands[1].estimated).toBe(false);
  });
});

describe("Shared operational provenance", () => {
  const shared = { tenantId: "company-a", userId: null, admin: false, moduleSessionId: "operational-session" };
  it.each([false, true])("keeps the first payroll cycle independent of civil approval, revoked=%s", async revoked => {
    const seed = scopedMonthDraft("02", "2027-01", "CALENDAR_MONTH", "Filial sintética");
    const civil = {
      ...seed,
      defaultWeeklyHours: 42 as const,
      storeClosingMinutes: 1170,
      policy: { ...seed.policy, validUntil: "2027-03-31", reviewed: true, reviewedBy: "Responsável sintético", compensationAuthorized: true },
    };
    const employee = { ...input().employees[0], activeFrom: "2026-01-01", scheduleMode: "UNTIMED" as const, shiftIds: [] };
    civil.employees = [employee];
    civil.assignments = [{ employeeId: employee.id, date: "2027-01-25", kind: "DUTY" }];
    mocks.workspace.findFirst.mockResolvedValue(null);
    mocks.peers.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "civil-reference", revision: 4, status: "DRAFT" }]);
    mocks.revision.findUnique.mockResolvedValue({ ...version(civil, 4), approvedPolicyVersionId: revoked ? "civil-only-policy" : null });
    if (revoked)
      mocks.approval.mockImplementation(async ({ where }) =>
        where.id === "civil-only-policy" ? { id: "civil-only-policy", tenantId: actor.tenantId, revokedAt: new Date() } : null,
      );
    const created = await createEscalaMonth(actor, "02", "2027-02", { periodMode: "PAYROLL_21_20" });
    expect(created).toMatchObject({
      approvedPolicyVersionId: null,
      input: {
        startDate: "2027-01-21",
        endDate: "2027-02-20",
        periodMode: "PAYROLL_21_20",
        defaultWeeklyHours: revoked ? 40 : 42,
        assignments: [],
        policy: { reviewed: false, reviewedBy: "", compensationAuthorized: false },
      },
    });
    expect(created.input.storeClosingMinutes).toBe(revoked ? undefined : 1170);
    expect(created.monthlyInheritance).toBeUndefined();
    expect(mocks.createApproval).not.toHaveBeenCalled();
  });

  it.each([
    { periodMode: "CALENDAR_MONTH", month: "2027-01", startDate: "2027-01-01", endDate: "2027-01-31" },
    { periodMode: "PAYROLL_21_20", month: "2027-02", startDate: "2027-01-21", endDate: "2027-02-20" },
  ] as const)("uses the exact approved $periodMode draft when the operator sends CREATE_MONTH directly", async ({ periodMode, month, startDate, endDate }) => {
    const fixture = input();
    const payroll = periodMode === "PAYROLL_21_20";
    const january = {
      ...scopedMonthDraft("02", month, periodMode),
      shifts: fixture.shifts,
      employees: fixture.employees.map(person => ({ ...person, historyKnown: false, history: [], scheduleMode: "TIMED" as const })),
    };
    january.policy.dailyLimitMinutes = 480;
    const built = buildEscalaApprovedPolicy({
      input: january,
      version: 1,
      selectedSeedAssignments: [],
      provenance: { tenantId: actor.tenantId, approvedById: actor.userId, approvedAt: "2026-11-13T12:00:00.000Z", origin: null },
      regimeModelSelections: [{ id: "model", label: "Modelo autorizado", employeeId: "e1" }],
    });
    if (!built.ok) throw new Error("Invalid approval fixture");
    mocks.approval.mockResolvedValue({ ...built.value, id: "jan-explicit", approvedAt: new Date(built.value.approvedAt), revokedAt: null });
    mocks.session.mockResolvedValue({
      id: shared.moduleSessionId,
      tenantId: actor.tenantId,
      operatorId: "named",
      permissionVersion: 1,
      accessPolicyVersion: 1,
      createdAt: new Date(Date.now() - 1000),
      expiresAt: new Date(Date.now() + 60000),
      revokedAt: null,
      operator: {
        id: "named",
        tenantId: actor.tenantId,
        active: true,
        permissionVersion: 1,
        branchGrants: [
          {
            tenantId: actor.tenantId,
            operatorId: "named",
            branchCode: "02",
            active: true,
            capabilities: [...ESCALA_OPERATOR_CAPABILITIES],
          },
        ],
      },
    });
    mocks.workspace.findFirst.mockResolvedValue(null);
    const selected = payroll ? { approvedPolicyVersionId: "jan-explicit" } : {};
    const created = await createEscalaMonth(shared, "02", month, { periodMode, ...selected });
    expect(created).toMatchObject({ canEdit: true, canPublish: true, approvedPolicyVersionId: "jan-explicit" });
    expect(created.input.policy.dailyLimitMinutes).toBe(480);
    expect(created.input).toMatchObject({ startDate, endDate });
    expect(created.input.periodMode).toBe(payroll ? periodMode : undefined);
    expect(created.input.visibleMonth).toBe(payroll ? undefined : month);
    expect(mocks.createApproval).not.toHaveBeenCalled();
    expect(mocks.approval).toHaveBeenCalledWith({
      where: {
        tenantId: actor.tenantId,
        branchCode: "02",
        startDate,
        endDate,
        visibleMonth: payroll ? null : month,
        ...(payroll
          ? {
              id: selected.approvedPolicyVersionId,
              RAW: expect.any(String),
              values: [{ column: "snapshot" }, "{configuration,periodMode}", JSON.stringify(periodMode)],
            }
          : {}),
      },
      orderBy: [{ revokedAt: { sort: "asc", nulls: "first" } }, { version: "desc" }],
      select: { id: true, revokedAt: true },
    });
    if (payroll) {
      mocks.workspace.create.mockClear();
      await expect(createEscalaMonth(shared, "02", month, { periodMode, approvedPolicyVersionId: "another-period" })).rejects.toMatchObject({
        code: "ESCALA_CONFIG_APPROVAL_REQUIRED",
      });
      expect(mocks.workspace.create).not.toHaveBeenCalled();
      await expect(createEscalaMonth(shared, "07", month, { periodMode })).rejects.toMatchObject({ status: 403 });
    }
  });

  it.each([
    { month: "2027-01", configuration: "revoked" },
    { month: "2027-02", configuration: "revoked" },
    { month: "2027-02", configuration: "absent" },
  ])("keeps monthly operator creation distinct for $configuration policy in $month", async ({ month, configuration }) => {
    const revoked = configuration === "revoked";
    mocks.session.mockResolvedValue({
      id: shared.moduleSessionId,
      tenantId: actor.tenantId,
      operatorId: "named",
      permissionVersion: 1,
      accessPolicyVersion: 1,
      createdAt: new Date(Date.now() - 1000),
      expiresAt: new Date(Date.now() + 60000),
      revokedAt: null,
      operator: {
        id: "named",
        tenantId: actor.tenantId,
        active: true,
        permissionVersion: 1,
        branchGrants: [
          {
            tenantId: actor.tenantId,
            operatorId: "named",
            branchCode: "02",
            active: true,
            capabilities: [...ESCALA_OPERATOR_CAPABILITIES],
          },
        ],
      },
    });
    mocks.workspace.findFirst.mockResolvedValue(null);
    const target = scopedMonthDraft("02", month);
    const revokedAt = new Date("2026-12-01T12:00:00Z");
    mocks.approval.mockImplementation(async ({ where }) => (revoked && where.revokedAt !== null ? { id: "revoked-target", revokedAt } : null));
    if (revoked) {
      await expect(createEscalaMonth(shared, "02", month)).rejects.toMatchObject({ status: 409, code: "ESCALA_CONFIG_REVOKED" });
      expect(mocks.workspace.create).not.toHaveBeenCalled();
      expect(mocks.createApproval).not.toHaveBeenCalled();
      expect(mocks.revision.create).not.toHaveBeenCalled();
    }
    const created = await createEscalaMonth(revoked ? actor : shared, "02", month);
    expect(created).toMatchObject({ canEdit: true, approvedPolicyVersionId: null, input: { visibleMonth: month } });
    expect(mocks.revision.create).toHaveBeenCalledWith({ data: expect.objectContaining({ approvedPolicyVersionId: null }) });

    // Existing drafts are reopened, not recreated, even for a blocked new operator creation.
    mocks.workspace.create.mockClear();
    mocks.revision.create.mockClear();
    useCurrent(target);
    await expect(createEscalaMonth(shared, "02", month)).resolves.toMatchObject({ openedExisting: true, input: { visibleMonth: month } });
    expect(mocks.workspace.create).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  function mockPriorWorkbookWithWorkforce(source: "PUBLISHED" | "DRAFT" | "STALE_DRAFT" = "PUBLISHED", observedOnly = false) {
    const seed = input();
    const december = scopedMonthDraft("02", "2026-12");
    december.defaultWeeklyHours = 42;
    december.policy.weeklyLimit = 42;
    december.policy.dailyLimitMinutes = 504;
    december.policy.compensationAuthorized = true;
    december.policy.collectiveAgreement = {
      source: "Acordo sintético",
      validFrom: "2026-12-01",
      validUntil: "2027-12-01",
      reviewed: true,
      reviewedBy: "Responsável sintético",
    };
    december.needsRegeneration = false;
    december.scheduleWorkbookDates = dateRange("2026-12-13", "2026-12-31");
    const window = { effectiveFrom: "2026-12-13", effectiveUntil: "2026-12-31", catalogCode: null };
    const selection = { ...window, shiftId: "published-42", markings: ["08:00", "12:00", "13:00", "17:24"] as [string, string, string, string] };
    const clock = manualCatalogShift(selection);
    const imported = manualCatalogShift({ ...window, shiftId: "imported-44", markings: ["08:00", "12:00", "13:00", "16:20"] });
    const employee = {
      ...seed.employees[0],
      weeklyHours: 44 as const,
      weeklyHoursMode: "BRANCH" as const,
      scheduleMode: "TIMED" as const,
      preferredOffDays: [],
      shiftIds: [imported.id],
      fixedImportedShiftId: imported.id,
      sourceSchedule: {
        report: "FPRE136" as const,
        code: "0044",
        description: "Referência sintética 44h",
        weekday: "08:00-12:00 / 13:00-16:20",
        saturday: "08:00-12:00 / 13:00-16:20",
      },
    };
    const fixed = observedOnly
      ? { ...employee, offMode: "VARIABLE" as const, fixedOffDays: [] }
      : withFixedRestSlots(employee, [
          { enabled: true, weekday: 0 },
          { enabled: false, weekday: null },
        ]);
    december.employees = [withManualShiftOverride(fixed, selection)];
    december.shifts = [imported, clock];
    december.assignments = december.scheduleWorkbookDates.map(date => {
      const base = { employeeId: employee.id, date };
      if (date === "2026-12-25") return { ...base, kind: "HOLIDAY" };
      if (date === "2026-12-28") return { ...base, kind: "ABSENCE", absenceSource: "MANUAL" };
      if ([0, 2].includes(dayOfWeek(date))) return { ...base, kind: "OFF" };
      return { ...base, kind: "WORK", shiftId: clock.id };
    });
    const published = materializeManualShiftOverrides(december);
    const draft: EscalaInput = {
      ...december,
      employees: [employee],
      shifts: [imported],
      assignments: [{ employeeId: employee.id, date: "2026-12-14", kind: "WORK", shiftId: imported.id }],
    };
    mocks.workspace.findFirst.mockResolvedValue(null);
    mocks.workspace.create.mockResolvedValue(row({ startDate: "2027-01-01", endDate: "2027-01-31" }));
    mocks.peers.mockResolvedValueOnce([
      { id: "dec-draft", revision: 8, status: "DRAFT" },
      ...(source === "PUBLISHED" ? [{ id: "dec-published", revision: 7, status: "PUBLISHED" }] : []),
    ]);
    mocks.revision.findUnique.mockImplementation(async ({ where }) => {
      const current = where.workspaceId === "dec-draft";
      const draftInput = source === "PUBLISHED" ? draft : { ...published, needsRegeneration: source === "STALE_DRAFT" };
      return { ...(current ? version(draftInput, 8) : version(published, 7, "PUBLISHED")), approvedPolicyVersionId: null };
    });
    mocks.workforce.mockResolvedValue({
      revision: 1,
      snapshot: {
        version: 1,
        people: [{ branchCode: "02", dismissedFrom: null, employee: { ...employee, id: "global-e1" } }],
        catalogs: [{ branchCode: "02", shifts: [imported] }],
        absences: [{ registration: employee.registration, startDate: "2027-01-12", endDate: "2027-01-12", source: "FPHI105" }],
      },
    });
    return { clock, imported };
  }

  it.each(["PUBLISHED", "DRAFT"] as const)("prepares January from a compatible partial workbook with status %s", async source => {
    const { clock } = mockPriorWorkbookWithWorkforce(source);
    const created = await createEscalaMonth(actor, "02", "2027-01");
    expect(created.monthlyInheritance).toMatchObject({ sourceMonth: "2026-12", sourceStatus: source, clocks: 1, fixedRest: 1, restPreferences: 1 });
    expect(mocks.audit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            monthlyInheritance: expect.objectContaining({
              sourceStatus: source,
              workspaceId: source === "PUBLISHED" ? "dec-published" : "dec-draft",
              revision: source === "PUBLISHED" ? 7 : 8,
            }),
          }),
        }),
      }),
    );
    const saved: EscalaInput = mocks.revision.create.mock.calls[0][0].data.input;
    const [person] = saved.employees;
    expect(person).toMatchObject({ fixedOffDays: [0], preferredOffDays: [2] });
    expect(saved.shifts.find(shift => shift.id === person.fixedImportedShiftId)?.segments).toEqual(clock.segments);
    expect(person.manualShiftOverrides).toBeUndefined();
    expect(saved.scheduleWorkbookDates).toBeUndefined();
    expect(saved.assignments.filter(day => day.kind === "ABSENCE")).toEqual([expect.objectContaining({ date: "2027-01-12", employeeId: person.id })]);
    expect(saved.assignments.filter(day => day.date === "2027-01-01")).toEqual([{ date: "2027-01-01", employeeId: person.id, kind: "HOLIDAY" }]);
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
    expect(mocks.revision.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ revision: 1, status: "DRAFT" }) }));
    expect(created.input.assignments).toEqual(saved.assignments);
    expect(saved.assignments.every(day => day.date.startsWith("2027-01"))).toBe(true);
    expect(saved.assignments.some(day => day.kind === "WORK")).toBe(false);
  });

  it("saves a confirmed fixed weekday from an official December grade without a personal rest setting", async () => {
    mockPriorWorkbookWithWorkforce("PUBLISHED", true);
    const created = await createEscalaMonth(actor, "02", "2027-01");
    expect(created.monthlyInheritance).toMatchObject({ sourceMonth: "2026-12", sourceStatus: "PUBLISHED", fixedRest: 1 });
    const saved: EscalaInput = mocks.revision.create.mock.calls[0][0].data.input;
    expect(saved.employees[0]).toMatchObject({
      offMode: "MIXED",
      fixedOffDays: [2],
      fixedRestSlots: [
        { enabled: true, weekday: 2 },
        { enabled: false, weekday: null },
      ],
    });
    expect(saved.assignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ date: "2027-01-06", kind: "OFF", locked: false, monthlyCarry: true }),
        expect.objectContaining({ date: "2027-01-12", kind: "ABSENCE" }),
      ]),
    );
  });

  it("creates January Matriz with the published 8h24 clock and protected weekend rests, ready for the rest-only processor", async () => {
    const prior = scopedMonthDraft("01", "2026-12", undefined, "MATRIZ");
    Object.assign(prior, {
      generationMode: "REST_ONLY",
      defaultWeeklyHours: 42,
      needsRegeneration: false,
      scheduleWorkbookDates: dateRange("2026-12-13", "2026-12-31"),
    });
    Object.assign(prior.policy, {
      dailyLimitMinutes: 504,
      planningProfile: "FIXED_WEEKEND_ENTRY_ONLY",
      compensationAuthorized: false,
      allowSingleRestDec2026Transition: true,
    });
    const window = { effectiveFrom: "2026-12-13", effectiveUntil: "2026-12-31", catalogCode: null };
    const payroll = manualCatalogShift({ ...window, shiftId: "fpre-44", markings: ["08:00", "12:00", "14:00", "18:00"] });
    const published = manualCatalogShift({ ...window, shiftId: "prior-42", markings: ["07:36", "11:30", "13:30", "18:00"] });
    const employee = {
      ...input().employees[0],
      activeFrom: "2020-01-01",
      history: [],
      scheduleMode: "TIMED" as const,
      weeklyHours: 42 as const,
      weeklyHoursMode: "BRANCH" as const,
      shiftIds: [payroll.id],
      fixedImportedShiftId: payroll.id,
      sourceSchedule: { report: "FPRE136" as const, code: "0144", description: "Base de teste", weekday: "08:00-12:00 / 14:00-18:00", saturday: "08:00-12:00" },
    };
    prior.employees = [{ ...employee, shiftIds: [published.id], originalShiftIds: [published.id], fixedImportedShiftId: published.id }];
    prior.shifts = [published];
    prior.assignments = (prior.scheduleWorkbookDates ?? []).map(date =>
      date === "2026-12-25"
        ? { date, employeeId: employee.id, kind: "HOLIDAY" }
        : dayOfWeek(date) >= 5
          ? { date, employeeId: employee.id, kind: "OFF" }
          : { date, employeeId: employee.id, kind: "WORK", shiftId: published.id },
    );
    const original = structuredClone(prior);
    mocks.workspace.findFirst.mockResolvedValue(null);
    mocks.workspace.create.mockResolvedValue(row({ branchCode: "01", startDate: "2027-01-01", endDate: "2027-01-31" }));
    mocks.peers.mockResolvedValueOnce([{ id: "dec-matriz", revision: 47, status: "PUBLISHED" }]);
    mocks.revision.findUnique.mockResolvedValue({ ...version(prior, 47, "PUBLISHED"), approvedPolicyVersionId: null });
    mocks.workforce.mockResolvedValue({
      revision: 1,
      snapshot: {
        version: 1,
        people: [{ branchCode: "01", dismissedFrom: null, employee }],
        catalogs: [{ branchCode: "01", shifts: [payroll] }],
        absences: [],
      },
    });

    const created = await createEscalaMonth(actor, "01", "2027-01");
    expect(created.monthlyInheritance).toMatchObject({ sourceMonth: "2026-12", sourceStatus: "PUBLISHED", clocks: 1, fixedRest: 1 });
    const saved: EscalaInput = mocks.revision.create.mock.calls[0][0].data.input;
    expect(saved.policy.compensationAuthorized).toBe(false);
    expect(saved.policy.allowSingleRestDec2026Transition).toBeUndefined();
    expect(saved.assignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ date: "2027-01-02", kind: "OFF", monthlyCarry: true }),
        expect.objectContaining({ date: "2027-01-03", kind: "OFF", monthlyCarry: true }),
      ]),
    );
    const prepared = prepareGeneration(saved, { officialFpre136EmployeeIds: created.workforce?.officialFpre136EmployeeIds }).input;
    expect(prepared.shifts.find(shift => shift.id === prepared.employees[0].fixedImportedShiftId)?.segments).toEqual(published.segments);
    expect(prior).toEqual(original);
  });

  it("does not infer individual settings from a draft that needs recalculation", async () => {
    const { imported } = mockPriorWorkbookWithWorkforce("STALE_DRAFT");
    const created = await createEscalaMonth(actor, "02", "2027-01");
    expect(created.monthlyInheritance).toBeUndefined();
    expect(created.input.employees[0]).toMatchObject({ fixedOffDays: [], preferredOffDays: [], fixedImportedShiftId: imported.id });
  });

  it("opens a monthly draft without importing protected settings for an operator with only create and read access", async () => {
    const { imported } = mockPriorWorkbookWithWorkforce("DRAFT");
    mocks.session.mockResolvedValue({
      id: shared.moduleSessionId,
      tenantId: actor.tenantId,
      operatorId: "named",
      permissionVersion: 1,
      accessPolicyVersion: 1,
      createdAt: new Date(Date.now() - 1000),
      expiresAt: new Date(Date.now() + 60000),
      revokedAt: null,
      operator: {
        id: "named",
        tenantId: actor.tenantId,
        active: true,
        permissionVersion: 1,
        branchGrants: [
          {
            tenantId: actor.tenantId,
            operatorId: "named",
            branchCode: "02",
            active: true,
            capabilities: ["workspace.create", "workspace.read"],
          },
        ],
      },
    });
    const created = await createEscalaMonth(shared, "02", "2027-01");
    expect(created.monthlyInheritance).toBeUndefined();
    const [person] = created.input.employees;
    expect(person).toMatchObject({ fixedOffDays: [], preferredOffDays: [] });
    expect(created.input.shifts.find(shift => shift.id === person.fixedImportedShiftId)?.segments).toEqual(imported.segments);
  });

  it("opens January with authenticated draft configuration and uses the valid publication for the inherited Friday rest", async () => {
    const seed = input();
    const december = {
      ...seed,
      ...scopedMonthDraft("02", "2026-12"),
      defaultWeeklyHours: 42 as const,
      needsRegeneration: false,
      shifts: seed.shifts,
      employees: seed.employees.map(person => ({
        ...person,
        activeFrom: "2020-01-01",
        scheduleMode: "TIMED" as const,
        historyKnown: false,
        history: [],
        offMode: "MIXED" as const,
        fixedOffDays: [4],
      })),
    };
    december.policy.dailyLimitMinutes = 504;
    december.policy.allowSingleRestDec2026Transition = true;
    december.policy.holidayDates = ["2026-12-25"];
    december.policy.closedDates = ["2026-12-25"];
    december.policy.paidHolidayDates = ["2026-12-25"];
    december.assignments = dateRange(december.startDate, december.endDate).map(date => ({
      employeeId: "e1",
      date,
      kind: date === "2026-12-25" ? ("HOLIDAY" as const) : [4, 6].includes(dayOfWeek(date)) ? ("OFF" as const) : ("WORK" as const),
      ...(![4, 6].includes(dayOfWeek(date)) ? { shiftId: seed.shifts[0].id } : {}),
    }));
    const built = buildEscalaApprovedPolicy({
      input: december,
      version: 1,
      provenance: { tenantId: actor.tenantId, approvedById: actor.userId, approvedAt: "2026-11-13T12:00:00.000Z", origin: null },
      selectedSeedAssignments: [],
      regimeModelSelections: [{ id: "model", label: "Modelo aprovado", employeeId: "e1" }],
    });
    if (!built.ok) throw new Error("Invalid approval fixture");
    const parent = { ...built.value, id: "dec-approval", approvedAt: new Date(built.value.approvedAt), revokedAt: null as Date | null };
    const carried = new Map<string, { id: string; revokedAt: null }>();
    mocks.approval.mockImplementation(async ({ where }) => (where.id === parent.id ? parent : (carried.get(where.id) ?? null)));
    mocks.createApproval.mockImplementation(async ({ data }) => {
      const id = data.visibleMonth === "2027-01" ? "jan-derived" : "feb-derived";
      const approval = { ...data, id, revokedAt: null };
      carried.set(id, approval);
      return approval;
    });
    mocks.session.mockResolvedValue({
      id: shared.moduleSessionId,
      tenantId: actor.tenantId,
      operatorId: "named",
      permissionVersion: 1,
      accessPolicyVersion: 1,
      createdAt: new Date(Date.now() - 1000),
      expiresAt: new Date(Date.now() + 60000),
      revokedAt: null,
      operator: {
        id: "named",
        tenantId: actor.tenantId,
        active: true,
        permissionVersion: 1,
        branchGrants: [
          {
            tenantId: actor.tenantId,
            operatorId: "named",
            branchCode: "02",
            active: true,
            capabilities: [...ESCALA_OPERATOR_CAPABILITIES],
          },
        ],
      },
    });
    mocks.workspace.findFirst.mockResolvedValue(null);
    const staleDraft = { ...december, needsRegeneration: true, assignments: [] };
    mocks.peers.mockResolvedValueOnce([
      { id: "dec-draft", revision: 8, status: "DRAFT" },
      { id: "dec-published", revision: 7, status: "PUBLISHED" },
    ]);
    mocks.revision.findUnique.mockImplementation(async ({ where }) => ({
      input: where.workspaceId === "dec-draft" ? staleDraft : december,
      approvedPolicyVersionId: parent.id,
    }));
    const created = await createEscalaMonth(shared, "02", "2027-01");
    expect(created.canEdit).toBe(true);
    expect(created.canPublish).toBe(true);
    expect(created.approvedPolicyVersionId).toBe("jan-derived");
    expect(created.input.defaultWeeklyHours).toBe(42);
    expect(created.input.policy.closedDates).toEqual(["2027-01-01"]);
    expect(created.input.policy).not.toHaveProperty("allowSingleRestDec2026Transition");
    expect(created.input.assignments.filter(day => day.employeeId === "e1" && day.date === "2027-01-01")).toEqual([
      {
        employeeId: "e1",
        date: "2027-01-01",
        kind: "HOLIDAY",
        monthlyCarry: true,
        carriedHolidayRest: true,
      },
    ]);
    expect(created.input.assignments.some(day => day.date === "2027-01-02" && day.kind === "WORK" && day.monthlyCarry)).toBe(true);
    expect(mocks.createApproval).toHaveBeenCalledWith({
      data: expect.objectContaining({
        originWorkspaceId: "dec-draft",
        originRevision: 8,
        approvedAt: parent.approvedAt,
      }),
      select: { id: true },
    });
    mocks.peers.mockResolvedValueOnce([{ id: "jan-draft", revision: 1, status: "DRAFT" }]);
    mocks.revision.findUnique.mockImplementation(async ({ where }) =>
      where.workspaceId === "jan-draft"
        ? { input: created.input, approvedPolicyVersionId: "jan-derived" }
        : { input: december, approvedPolicyVersionId: parent.id },
    );
    const february = await createEscalaMonth(shared, "02", "2027-02");
    expect(february).toMatchObject({
      approvedPolicyVersionId: "feb-derived",
      input: {
        visibleMonth: "2027-02",
        startDate: "2027-02-01",
        endDate: "2027-02-28",
        defaultWeeklyHours: 42,
        policy: { validFrom: "2027-02-01", validUntil: "2027-02-28", reviewed: false },
      },
    });
    expect(mocks.createApproval).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        originWorkspaceId: "jan-draft",
        originRevision: 1,
        approvedAt: parent.approvedAt,
      }),
      select: { id: true },
    });
    parent.revokedAt = new Date();
    await expect(loadEscalaApproval(shared, "jan-derived", undefined, created.input)).rejects.toMatchObject({ code: "ESCALA_CONFIG_REVOKED" });
    await expect(loadEscalaApproval(shared, "feb-derived", undefined, february.input)).rejects.toMatchObject({ code: "ESCALA_CONFIG_REVOKED" });
    mocks.workspace.findFirst.mockResolvedValue(row({ branchCode: "02", startDate: created.input.startDate, endDate: created.input.endDate }));
    mocks.revision.findUnique.mockImplementation(async ({ where }) =>
      where.workspaceId === "dec-draft"
        ? { input: december, approvedPolicyVersionId: parent.id }
        : { ...version(created.input), approvedPolicyVersionId: "jan-derived" },
    );
    const readOnly = await getEscalaForRead(shared, "w1");
    expect(readOnly).toMatchObject({ canEdit: false, canPublish: false, approvedPolicyRevoked: true });
    await expect(createEscalaMonth(shared, "07", "2027-01")).rejects.toMatchObject({ status: 403 });
  });

  it.each([false, true])("creates and saves with a verified named session (reuse imported team: %s)", async reuseImport => {
    const seed = input();
    seed.employees[0].scheduleMode = "TIMED";
    const built = buildEscalaApprovedPolicy({
      input: seed,
      version: 1,
      provenance: { tenantId: actor.tenantId, approvedById: actor.userId, approvedAt: "2026-11-13T12:00:00.000Z", origin: null },
      selectedSeedAssignments: [],
      regimeModelSelections: [{ id: "model", label: "Modelo aprovado", employeeId: "e1" }],
    });
    if (!built.ok) throw new Error("Invalid approval fixture");
    mocks.approval.mockResolvedValue({ ...built.value, id: "approval", approvedAt: new Date(built.value.approvedAt), revokedAt: null });
    mocks.session.mockResolvedValue({
      id: shared.moduleSessionId,
      tenantId: actor.tenantId,
      operatorId: "named",
      permissionVersion: 1,
      accessPolicyVersion: 1,
      createdAt: new Date(Date.now() - 1000),
      expiresAt: new Date(Date.now() + 60000),
      revokedAt: null,
      operator: {
        id: "named",
        tenantId: actor.tenantId,
        active: true,
        permissionVersion: 1,
        branchGrants: [
          {
            tenantId: actor.tenantId,
            operatorId: "named",
            branchCode: "02",
            active: true,
            capabilities: [...ESCALA_OPERATOR_CAPABILITIES],
          },
        ],
      },
    });
    if (reuseImport) {
      const imported = structuredClone(seed);
      imported.employees[0] = { ...imported.employees[0], id: "imported-person", name: "Equipe importada" };
      imported.assignments = [];
      mocks.peers.mockResolvedValueOnce([{ id: "import-workspace" }]);
      mocks.audit.findFirst.mockResolvedValueOnce({
        entityId: "import-workspace",
        metadata: { tenantId: actor.tenantId, revision: 3, adminImport: { purpose: "EMPLOYEES", startDate: imported.startDate, endDate: imported.endDate } },
      });
      mocks.revision.findUnique.mockResolvedValueOnce({
        tenantId: actor.tenantId,
        workspaceId: "import-workspace",
        revision: 3,
        input: imported,
        workspace: { branchCode: "02" },
      });
    }
    const created = await createEscalaApproved(shared, "approval");
    expect(created.canEdit).toBe(true);
    expect(created.canPublish).toBe(true);
    expect(created.teamSeed).toBe(reuseImport ? "LATEST_IMPORT" : "APPROVED_CONFIGURATION");
    expect(created.input.employees[0].id).toBe(reuseImport ? "imported-person" : "e1");
    expect(created.input.policy).toEqual(built.value.snapshot.configuration.policy);
    if (reuseImport)
      expect(mocks.audit.create).toHaveBeenLastCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ importedTeamOrigin: { workspaceId: "import-workspace", revision: 3 } }),
        }),
      });
    expect(mocks.revision.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        createdById: null,
        accessChannel: "ESCALAS_USERNAME_ONLY",
        moduleSessionId: "operational-session",
        tenantId: "company-a",
        approvedPolicyVersionId: "approval",
      }),
    });
    mocks.revision.findUnique.mockResolvedValue({ ...version(created.input), approvedPolicyVersionId: "approval" });
    const unchanged = await saveEscala(shared, "w1", 1, created.input);
    expect(unchanged.revision).toBe(1);
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
    const saved = await saveEscala(shared, "w1", 1, {
      ...created.input,
      employees: created.input.employees.map(person => ({ ...person, name: "Pessoa atualizada" })),
    });
    expect(saved.revision).toBe(2);
    expect(mocks.audit.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        userId: null,
        metadata: expect.objectContaining({
          accessChannel: "ESCALAS_USERNAME_ONLY",
          moduleSessionId: "operational-session",
          tenantId: "company-a",
          previousRevision: 1,
        }),
      }),
    });
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(saved.input, 2), approvedPolicyVersionId: "approval" });
    const added = await addEscalaEmployee(shared, "w1", 2, { regimeModelId: "model", name: "Nova pessoa", registration: "0002" });
    expect(added.revision).toBe(3);
    expect(added.input.employees).toHaveLength(2);
    expect(added.input.employees[0]).toEqual(saved.input.employees[0]);
    expect(added.input.employees[1]).toMatchObject({ weeklyHours: 42, activeFrom: "", historyKnown: false, history: [] });
    expect(added.input.assignments).toEqual(saved.input.assignments);
    await expect(saveEscala(shared, "w1", 1, input(), true)).rejects.toMatchObject({ status: 409, code: "ESCALA_STALE_REVISION" });
  });
  it("never resolves a foreign workspace or revision merely because the browser knows its id", async () => {
    mocks.workspace.findFirst.mockResolvedValue(null);
    await expect(getEscala(shared, "foreign-workspace")).rejects.toMatchObject({ status: 404 });
    expect(mocks.workspace.findFirst).toHaveBeenLastCalledWith({ where: { id: "foreign-workspace", tenantId: "company-a" } });
    expect(mocks.revision.findUnique).not.toHaveBeenCalled();
  });
});

function scopedSavedFixture(withDemands = false, baseline = input()) {
  const scoped = { userId: null, tenantId: actor.tenantId, admin: false, moduleSessionId: "named-session" };
  if (!withDemands) baseline.demands = [];
  baseline.employees[0].scheduleMode = "TIMED";
  baseline.assignments = baseline.assignments.map(day => ({ ...day, locked: false }));
  const built = buildEscalaApprovedPolicy({
    input: baseline,
    version: 1,
    provenance: { tenantId: actor.tenantId, approvedById: actor.userId, approvedAt: "2026-11-13T12:00:00.000Z", origin: null },
    selectedSeedAssignments: [],
    regimeModelSelections: [{ id: "model", label: "Approved", employeeId: "e1" }],
  });
  if (!built.ok) throw new Error("Invalid approval fixture");
  const approval = { ...built.value, id: "approval", approvedAt: new Date(built.value.approvedAt), revokedAt: null };
  const session = {
    id: scoped.moduleSessionId,
    tenantId: actor.tenantId,
    operatorId: "named",
    permissionVersion: 1,
    accessPolicyVersion: 1,
    createdAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 60000),
    revokedAt: null as Date | null,
    operator: {
      id: "named",
      tenantId: actor.tenantId,
      active: true,
      permissionVersion: 1,
      branchGrants: [{ tenantId: actor.tenantId, operatorId: "named", branchCode: "02", active: true, capabilities: [...ESCALA_OPERATOR_CAPABILITIES] }],
    },
  };
  mocks.session.mockImplementation(async ({ where }) => (where.id === session.id && where.tenantId === session.tenantId ? session : null));
  mocks.approval.mockImplementation(async ({ where }) =>
    where.tenantId === actor.tenantId && (!where.id || ["approval", "approval-new"].includes(where.id)) ? { ...approval, id: where.id ?? "approval" } : null,
  );
  mocks.workspace.findFirst.mockResolvedValue(row({ branchCode: baseline.branchCode, startDate: baseline.startDate, endDate: baseline.endDate }));
  mocks.revision.findUnique.mockResolvedValue({ ...version(baseline), approvedPolicyVersionId: "approval" });
  return { scoped, baseline, approval, session };
}

describe("closed holiday completion without regeneration", () => {
  const christmas = "2026-12-25";
  const newAssignment = { employeeId: "e1", date: christmas, kind: "HOLIDAY" as const };
  function savedDecember() {
    const seed = newInput("02", "Filial sintética", "2026-12", 42);
    seed.policy = { ...seed.policy, holidayDates: ["2026-12-24", christmas], closedDates: [christmas], paidHolidayDates: [christmas] };
    seed.employees = [{ ...input().employees[0], activeFrom: "2026-12-01", shiftIds: [seed.shifts[0].id] }];
    const saved = scopedSavedFixture(false, seed);
    seed.assignments = [
      { employeeId: "e1", date: "2026-12-07", kind: "OFF", locked: true },
      { employeeId: "e1", date: "2026-12-08", kind: "WORK", shiftId: seed.shifts[0].id, locked: false },
      { employeeId: "e1", date: "2026-12-09", kind: "ABSENCE", absenceSource: "MANUAL" },
    ];
    return saved;
  }

  it("validates and saves only the closed holiday with the same approval and manual decisions", async () => {
    const { scoped, baseline } = savedDecember();
    const submitted = { ...baseline, assignments: [...baseline.assignments, newAssignment] };
    const validation = await validateEscalaOperational(scoped, "w1", 1, submitted);
    expect(validation.issues).not.toContainEqual(expect.objectContaining({ code: "HOLIDAY_INVALID" }));
    const saved = await saveEscala(scoped, "w1", 1, submitted);
    expect(saved).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval" });
    expect(saved.input.assignments).toEqual([...baseline.assignments, newAssignment]);
    expect(mocks.revision.create).toHaveBeenCalledWith({ data: expect.objectContaining({ input: saved.input }) });
    expect(mocks.audit.create).toHaveBeenCalledWith({ data: expect.objectContaining({ metadata: expect.objectContaining({ filledClosedHolidays: 1 }) }) });
    expect(mocks.solve).not.toHaveBeenCalled();
  });

  it("does not allow the convenience action to bypass the authorization to edit the roster", async () => {
    const { scoped, baseline, session } = savedDecember();
    const { branchGrants } = session.operator;
    branchGrants[0].capabilities = branchGrants[0].capabilities.filter(action => action !== "schedule.apply");
    const submitted = { ...baseline, assignments: [...baseline.assignments, newAssignment] };
    await expect(saveEscala(scoped, "w1", 1, submitted)).rejects.toMatchObject({ status: 403 });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("rejects the same action for a holiday without a store closure", async () => {
    const { scoped, baseline } = savedDecember();
    const submitted = { ...baseline, assignments: [...baseline.assignments, { ...newAssignment, date: "2026-12-24" }] };
    await expect(saveEscala(scoped, "w1", 1, submitted)).rejects.toMatchObject({ code: "ESCALA_MANUAL_HOLIDAY" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
});

describe("personal rest settings in a branch draft", () => {
  const fixed = (value: EscalaInput) =>
    parseEscalaInput({
      ...value,
      employees: [
        withFixedRestSlots(value.employees[0], [
          { weekday: 1, enabled: true },
          { weekday: 3, enabled: true },
        ]),
      ],
    });

  it.each(["operator", "admin"])("persists both choices with the same approval and an intact roster for %s", async role => {
    const seed = input();
    seed.policy.coverageReview = "CONFIRMED";
    const { scoped, baseline, approval } = scopedSavedFixture(false, seed);
    const editor = role === "operator" ? scoped : actor;
    const planned = fixed(baseline);
    const saved = await saveEscala(editor, "w1", 1, planned);
    expect(saved).toMatchObject({
      revision: 2,
      approvedPolicyVersionId: "approval",
      input: { needsRegeneration: true, policy: baseline.policy, employees: planned.employees, assignments: baseline.assignments },
    });
    expect(mocks.revision.create).toHaveBeenCalledWith({ data: expect.objectContaining({ input: saved.input, approvedPolicyVersionId: "approval" }) });
    expect(approval.snapshot.seed.employees[0].fixedOffDays).toEqual([]);

    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(saved.input, 2), approvedPolicyVersionId: "approval" });
    const rotated = withFixedRestSlots(saved.input.employees[0], [
      { weekday: 1, enabled: false },
      { weekday: 3, enabled: true },
    ]);
    await expect(saveEscala(editor, "w1", 2, { ...saved.input, employees: [rotated] })).resolves.toMatchObject({
      revision: 3,
      approvedPolicyVersionId: "approval",
      input: { employees: [rotated], assignments: baseline.assignments },
    });
  });

  it("requires the correct branch and rechecks employee management while saving", async () => {
    const { scoped, baseline, session } = scopedSavedFixture();
    const grant = session.operator.branchGrants[0];
    grant.branchCode = "03";
    await expect(saveEscala(scoped, "w1", 1, fixed(baseline))).rejects.toMatchObject({ code: "ESCALA_BRANCH_FORBIDDEN" });
    grant.branchCode = "02";
    mocks.advisory.mockImplementationOnce(async () => {
      grant.capabilities = grant.capabilities.filter(capability => capability !== "employee.manage");
      return 1;
    });
    await expect(saveEscala(scoped, "w1", 1, fixed(baseline))).rejects.toMatchObject({ status: 403 });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("protects rest rules in hours-only mode and denies administrative changes mixed with a rest edit", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    await expect(saveEscala(scoped, "w1", 1, { ...fixed(baseline), policy: { ...baseline.policy, maxConsecutiveWorkDays: 4 } })).rejects.toMatchObject({
      code: "ESCALA_PROTECTED_INPUT",
    });
    const seed = input();
    seed.generationMode = "HOURS_ONLY";
    const hours = scopedSavedFixture(false, seed);
    await expect(saveEscala(hours.scoped, "w1", 1, fixed(hours.baseline))).rejects.toMatchObject({ code: "ESCALA_PROTECTED_INPUT" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("stores branch generation settings and approved rest edits without changing individual hours or attendance", async () => {
    const seed = input();
    seed.employees[0].weeklyHoursMode = "INDIVIDUAL";
    const { scoped, baseline } = scopedSavedFixture(false, seed);
    const next = { ...changeBranchWeeklyHours(fixed(baseline), 40), generationMode: "REST_ONLY" as const, storeClosingMinutes: 1170 };
    const saved = await saveEscala(scoped, "w1", 1, next);
    expect(saved).toMatchObject({
      revision: 2,
      approvedPolicyVersionId: "approval",
      input: {
        defaultWeeklyHours: 40,
        generationMode: "REST_ONLY",
        storeClosingMinutes: 1170,
        needsRegeneration: true,
        employees: [{ ...next.employees[0], weeklyHours: baseline.employees[0].weeklyHours }],
        assignments: baseline.assignments,
      },
    });
  });

  it("rechecks generation permission before committing branch generation settings", async () => {
    const { scoped, baseline, session } = scopedSavedFixture();
    const grant = session.operator.branchGrants[0];
    mocks.advisory.mockImplementationOnce(async () => {
      grant.capabilities = grant.capabilities.filter(capability => capability !== "schedule.generate");
      return 1;
    });
    await expect(saveEscala(scoped, "w1", 1, { ...baseline, storeClosingMinutes: 1170 })).rejects.toMatchObject({ status: 403 });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("keeps personal settings when an administrator links a different approval", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    const saved = await saveEscala(scoped, "w1", 1, fixed(baseline));
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(saved.input, 2), approvedPolicyVersionId: "approval" });
    await expect(rebaseEscalaApproval(actor, "w1", 2, "approval-new")).resolves.toMatchObject({
      revision: 3,
      approvedPolicyVersionId: "approval-new",
      input: { employees: saved.input.employees, assignments: baseline.assignments },
    });
  });
});

it("opens a revoked draft for branch consultation and keeps operations blocked", async () => {
  const { scoped, baseline, approval } = scopedSavedFixture();
  mocks.approval.mockResolvedValue({ ...approval, revokedAt: new Date() });
  await expect(getEscalaForRead(scoped, "w1")).resolves.toMatchObject({
    approvedPolicyVersionId: "approval",
    approvedPolicyRevoked: true,
    canEdit: false,
    canPublish: false,
    input: baseline,
  });
  await expect(saveEscala(scoped, "w1", 1, baseline)).rejects.toMatchObject({ code: "ESCALA_CONFIG_REVOKED" });
  await expect(generateEscala(scoped, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_CONFIG_REVOKED" });
  expect(mocks.revision.create).not.toHaveBeenCalled();
  expect(mocks.solve).not.toHaveBeenCalled();
  await expect(getEscalaForRead(actor, "w1")).resolves.toMatchObject({ canEdit: true });
});

it("requires reopening a published revision before generating another proposal", async () => {
  useCurrent(input(), "PUBLISHED");
  await expect(generateEscala(actor, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_REOPEN_REQUIRED" });
  expect(mocks.solve).not.toHaveBeenCalled();
});
describe("revisioned manual absences", () => {
  const day = (date: string) => ({ employeeId: "e1", date, kind: "ABSENCE" as const, absenceSource: "MANUAL" as const });
  const command = { action: "ADD_ABSENCE" as const, employeeId: "e1", startDate: "2026-12-01", endDate: "2026-12-02" };
  const remove = { ...command, action: "REMOVE_ABSENCE" as const };
  function december() {
    const value = { ...period("2026-12-01", 5), endDate: "2026-12-31", visibleMonth: "2026-12", planningWeekStartsOn: "SUNDAY" as const };
    value.assignments = value.assignments.filter(day => day.date <= value.endDate);
    return scopedSavedFixture(false, value);
  }
  it("adds an inclusive range to the current branch, retains approval and feeds the next generation", async () => {
    const { scoped, baseline } = december();
    const original = structuredClone(baseline);
    const saved = await changeEscalaAbsence(scoped, "w1", 1, command);
    const manual = [day(command.startDate), day(command.endDate)];
    expect(saved).toMatchObject({
      status: "DRAFT",
      revision: 2,
      approvedPolicyVersionId: "approval",
      input: { needsRegeneration: true, policy: original.policy, employees: original.employees, assignments: [...original.assignments.slice(2), ...manual] },
    });
    expect(baseline).toEqual(original);
    expect(mocks.audit.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({
          manualAbsence: { ...command, changedDays: 2 },
          previousRevision: 1,
        }),
      }),
    });
    mocks.workspace.findFirst.mockResolvedValue(row({ startDate: baseline.startDate, endDate: baseline.endDate, revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(saved.input, 2), approvedPolicyVersionId: "approval" });
    mocks.solve.mockResolvedValueOnce({ status: "INFEASIBLE", assignments: [], wallTimeSeconds: 0, message: "Cenário sintético" });
    const result = await generateEscala(scoped, "w1", 2);
    expect(mocks.solve).toHaveBeenCalledWith(expect.objectContaining({ assignments: expect.arrayContaining(manual) }), expect.anything());
    expect(result.proposalInput.assignments).toEqual(expect.arrayContaining(manual));
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
  });
  it("removes only manual days for a scoped operator and keeps untouched days", async () => {
    const { scoped, baseline } = december();
    baseline.assignments.splice(0, 3, day("2026-12-01"), day("2026-12-02"), { employeeId: "e1", date: "2026-12-03", kind: "ABSENCE" });
    const saved = await changeEscalaAbsence(scoped, "w1", 1, remove);
    expect(saved.input.assignments).toEqual(baseline.assignments.slice(2));
    expect(saved).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval", input: { needsRegeneration: true } });
  });
  it("moves a nominal operator's manual absence in a single revision or leaves it intact on conflict", async () => {
    const { scoped, baseline } = december();
    baseline.assignments.splice(0, 2, day("2026-12-01"), day("2026-12-02"));
    const edit = {
      ...command,
      action: "UPDATE_ABSENCE" as const,
      previousStartDate: command.startDate,
      previousEndDate: command.endDate,
      startDate: "2026-12-02",
      endDate: "2026-12-03",
    };
    const thirdIndex = baseline.assignments.findIndex(saved => saved.date === edit.endDate);
    const third = baseline.assignments[thirdIndex];
    if (!third) throw new Error("Expected a saved assignment on the destination date");
    third.locked = true;
    await expect(changeEscalaAbsence(scoped, "w1", 1, edit)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(baseline.assignments.slice(0, 2)).toEqual([day("2026-12-01"), day("2026-12-02")]);
    third.locked = false;
    for (const otherAbsence of [day(edit.endDate), { ...day(edit.endDate), absenceSource: undefined }]) {
      baseline.assignments[thirdIndex] = otherAbsence;
      await expect(changeEscalaAbsence(scoped, "w1", 1, edit)).rejects.toMatchObject({
        code: "ESCALA_ABSENCE_CONFLICT",
        message: expect.stringContaining(edit.endDate),
      });
      expect(mocks.revision.create).not.toHaveBeenCalled();
      expect(baseline.assignments.slice(0, 3)).toEqual([day("2026-12-01"), day("2026-12-02"), otherAbsence]);
    }
    baseline.assignments[thirdIndex] = third;
    const saved = await changeEscalaAbsence(scoped, "w1", 1, edit);
    expect(saved.input.assignments.filter(assignment => assignment.kind === "ABSENCE")).toEqual([day("2026-12-02"), day("2026-12-03")]);
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
  });
  it("does not change an existing absence's provenance on repeated manual addition", async () => {
    const { scoped, baseline } = december();
    baseline.assignments.splice(0, 2, day("2026-12-01"), { employeeId: "e1", date: "2026-12-02", kind: "ABSENCE" });
    await expect(changeEscalaAbsence(scoped, "w1", 1, command)).resolves.toMatchObject({ revision: 1, input: { assignments: baseline.assignments } });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("blocks an operator's mixed removal atomically and lets the administrator correct it", async () => {
    const { scoped, baseline } = december();
    baseline.assignments.splice(0, 2, day("2026-12-01"), { employeeId: "e1", date: "2026-12-02", kind: "ABSENCE" });
    await expect(changeEscalaAbsence(scoped, "w1", 1, remove)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_IMPORT_PROTECTED" });
    expect(mocks.transaction).not.toHaveBeenCalled();
    const saved = await changeEscalaAbsence(actor, "w1", 1, remove);
    expect(saved.input.assignments).toEqual(baseline.assignments.slice(2));
  });
  it("blocks foreign branches, published workspaces and stale revisions without a write", async () => {
    const { scoped, baseline, session } = december();
    session.operator.branchGrants[0].branchCode = "07";
    await expect(changeEscalaAbsence(scoped, "w1", 1, command)).rejects.toMatchObject({ status: 403 });
    await expect(changeEscalaAbsence(actor, "w1", 2, command)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    useCurrent(baseline, "PUBLISHED");
    await expect(changeEscalaAbsence(actor, "w1", 1, command)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_DRAFT_REQUIRED" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });
  it("checks access again under the transaction lock", async () => {
    const { scoped, session } = december();
    mocks.advisory.mockImplementationOnce(async () => {
      session.revokedAt = new Date();
      return 1;
    });
    await expect(changeEscalaAbsence(scoped, "w1", 1, command)).rejects.toMatchObject({ code: "ESCALA_ACCESS_REQUIRED" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });
  it("edits an absence in an explicitly reopened draft without changing its original publication", async () => {
    const { scoped, baseline } = december();
    const original = structuredClone(baseline);
    const first = { ...version(baseline, 1, "PUBLISHED"), approvedPolicyVersionId: "approval" };
    const identity = { branchCode: baseline.branchCode, startDate: baseline.startDate, endDate: baseline.endDate };
    mocks.workspace.findFirst.mockResolvedValue(row({ ...identity, status: "PUBLISHED" }));
    mocks.revision.findUnique.mockResolvedValue(first);
    const reopened = await reopenEscalaPublication(actor, "w1", 1);
    expect(reopened).toMatchObject({ revision: 2, status: "DRAFT", input: original });

    mocks.workspace.findFirst.mockResolvedValue(row({ ...identity, revision: 2 }));
    mocks.revision.findUnique.mockImplementation(async ({ where }) =>
      where.revision === 1 ? first : { ...version(reopened.input, 2), approvedPolicyVersionId: "approval" },
    );
    mocks.peers.mockImplementation(async ({ where }) => (where.id?.not === "w1" ? [] : [{ revisions: [{ input: first.input }] }]));
    const adjusted = await changeEscalaAbsence(scoped, "w1", 2, command);
    expect(adjusted).toMatchObject({ revision: 3, status: "DRAFT", approvedPolicyVersionId: "approval" });
    expect(adjusted.input.assignments).toContainEqual(day(command.startDate));
    expect(adjusted.input.assignments).toContainEqual(day(command.endDate));
    expect(mocks.peers).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { not: "w1" }, tenantId: actor.tenantId, branchCode: "02" }),
      }),
    );
    expect(mocks.revision.create.mock.calls.map(([{ data }]) => [data.revision, data.status])).toEqual([
      [2, "DRAFT"],
      [3, "DRAFT"],
    ]);
    await expect(getEscala(actor, "w1", 1)).resolves.toMatchObject({ revision: 1, status: "PUBLISHED", input: original });
    expect(first.input).toEqual(original);
  });
  it("rejects overlapping published assignments by permanent registration", async () => {
    const { scoped, baseline } = december();
    const published = structuredClone(baseline);
    published.employees[0].id = "other-local-id";
    published.employees[0].history = [];
    published.assignments = published.assignments.map(day => ({ ...day, employeeId: "other-local-id" }));
    mocks.peers.mockResolvedValue([{ revisions: [{ input: published }] }]);
    await expect(changeEscalaAbsence(scoped, "w1", 1, command)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });
  it("protects dates outside the month, inactive people, locked work and closed holidays, but not a hand-picked clock", async () => {
    const { scoped, baseline } = december();
    await expect(changeEscalaAbsence(scoped, "w1", 1, { ...command, endDate: "2027-01-01" })).rejects.toMatchObject({ code: "ESCALA_ABSENCE_PERIOD" });
    baseline.employees[0].activeFrom = "2026-12-02";
    baseline.employees[0].history = [];
    await expect(changeEscalaAbsence(scoped, "w1", 1, command)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_EMPLOYEE" });
    baseline.employees[0].activeFrom = "2026-12-01";
    baseline.assignments[1].locked = true;
    await expect(changeEscalaAbsence(scoped, "w1", 1, command)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT" });
    baseline.assignments[1].locked = false;
    baseline.policy.closedDates = ["2026-12-02"];
    await expect(changeEscalaAbsence(scoped, "w1", 1, command)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT" });
    baseline.policy.closedDates = [];
    baseline.employees[0] = withManualShiftOverride(baseline.employees[0], {
      catalogCode: 1500,
      shiftId: "catalog-1500",
      markings: ["08:00", "12:00", "13:00", "17:24"],
      effectiveFrom: "2026-12-02",
      effectiveUntil: "2026-12-02",
    });
    Object.assign(baseline, materializeManualShiftOverrides(baseline));
    expect(mocks.transaction).not.toHaveBeenCalled();
    // Horário escolhido à mão é preferência de dia trabalhado: o afastamento prevalece.
    expect(editDraftAbsences(baseline, command, true).changedDates).toContain("2026-12-02");
  });
  it("does not let SAVE, APPLY_PROPOSAL or VALIDATE erase manual provenance", async () => {
    const { baseline } = december();
    baseline.assignments[0] = day("2026-12-01");
    const altered = structuredClone(baseline);
    delete altered.assignments[0].absenceSource;
    for (const options of [{}, { proposalProof: "untrusted" }]) {
      await expect(saveEscala(actor, "w1", 1, altered, false, options)).rejects.toMatchObject({ code: "ESCALA_PROTECTED_INPUT" });
    }
    await expect(validateEscalaOperational(actor, "w1", 1, altered)).rejects.toMatchObject({ code: "ESCALA_PROTECTED_INPUT" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("keeps approval when a confirmed import changes only the source of an existing absence", async () => {
    const { baseline } = december();
    baseline.assignments[0] = day("2026-12-01");
    const imported = structuredClone(baseline);
    delete imported.assignments[0].absenceSource;
    const verify = vi.fn().mockResolvedValue(undefined);
    const saved = await saveEscala(actor, "w1", 1, imported, false, {
      adminImport: {
        removedAbsenceKeys: [],
        invalidatesApproval: false,
        verify,
        audit: {
          purpose: "ABSENCES",
          fileHash: "file",
          impactHash: "impact",
          startDate: "2026-12-01",
          endDate: "2026-12-05",
          addedPeople: 0,
          removedPeople: 0,
          addedAbsenceDays: 0,
          removedAbsenceDays: 0,
        },
      },
    });
    expect(verify).toHaveBeenCalledOnce();
    expect(saved).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval" });
    expect(saved.input.assignments[0]).toEqual(imported.assignments[0]);
  });
});
function scopedComparisonFixture(legacy = false) {
  const fixture = scopedSavedFixture(true);
  Object.assign(fixture.baseline, generatedInput());
  fixture.baseline.employees[0].scheduleMode = "TIMED";
  fixture.baseline.policy.calendarMode = "MANUAL";
  fixture.baseline.demands = fixture.baseline.demands.map(demand => ({ ...demand, estimated: true }));
  fixture.baseline.assignments = fixture.baseline.assignments.map(day => ({ ...day, locked: false }));
  if (legacy) delete fixture.baseline.assignments[0].locked;
  const built = buildEscalaApprovedPolicy({
    input: fixture.baseline,
    version: 1,
    provenance: { tenantId: actor.tenantId, approvedById: actor.userId, approvedAt: "2026-11-13T12:00:00.000Z", origin: null },
    selectedSeedAssignments: [],
    regimeModelSelections: [{ id: "model", label: "Approved", employeeId: "e1" }],
  });
  if (!built.ok) throw new Error("Invalid comparison approval fixture");
  Object.assign(fixture.approval, built.value, { approvedAt: new Date(built.value.approvedAt) });
  mocks.solve.mockResolvedValue({
    status: "FEASIBLE",
    assignments: structuredClone(fixture.baseline.assignments),
    wallTimeSeconds: 1,
    message: "Synthetic reference",
  });
  const scope = {
    tenantId: fixture.scoped.tenantId,
    owner: JSON.stringify([fixture.scoped.userId, fixture.scoped.moduleSessionId, undefined]),
    workspaceId: "w1",
    revision: 1,
  };
  const worse = () =>
    fixture.baseline.assignments.map(day =>
      day.date === "2026-10-28"
        ? { employeeId: day.employeeId, date: day.date, kind: "OFF" as const, locked: false }
        : day.date === "2026-10-29"
          ? { ...day, kind: "WORK" as const, shiftId: "day" }
          : day,
    );
  return { ...fixture, scope, worse };
}

describe("manual employee removal", () => {
  it.each(["operator", "administrator"])("saves only the roster change and keeps the approval for %s", async role => {
    const { scoped, baseline } = scopedSavedFixture();
    const retained = { ...baseline.employees[0], id: "keep", registration: "0009" };
    baseline.employees.push(retained);
    const keepDay = { ...baseline.assignments[0], employeeId: retained.id };
    baseline.assignments.push(keepDay);
    const before = structuredClone(baseline);
    mocks.revision.findFirst.mockResolvedValue(null);

    const result = await removeEscalaEmployee(role === "operator" ? scoped : actor, "w1", 1, "e1");

    expect(result).toMatchObject({ revision: 2, status: "DRAFT", approvedPolicyVersionId: "approval" });
    expect(result.input).toMatchObject({
      employees: [retained],
      assignments: [keepDay],
      policy: before.policy,
      shifts: before.shifts,
      needsRegeneration: true,
    });
    expect(baseline).toEqual(before);
    expect(mocks.workspace.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: actor.tenantId, id: "w1", revision: 1 } }));
    expect(mocks.revision.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        tenantId: actor.tenantId,
        workspaceId: "w1",
        revision: 2,
        approvedPolicyVersionId: "approval",
        input: expect.objectContaining({ employees: [retained], assignments: [keepDay] }),
      }),
    });
    expect(mocks.audit.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ metadata: expect.objectContaining({ removedEmployeeId: "e1", previousRevision: 1 }) }),
    });
  });

  it("allows an administrator to remove an editable registration from an unapproved draft", async () => {
    const value = input();
    value.assignments = [];
    useCurrent(value);
    mocks.revision.findUnique.mockResolvedValue({ ...version(value), approvedPolicyVersionId: null });

    await expect(removeEscalaEmployee(actor, "w1", 1, "e1")).resolves.toMatchObject({
      revision: 2,
      approvedPolicyVersionId: null,
      input: { employees: [], assignments: [] },
    });
  });

  it("removes the last collaborator of a sector together with its movement priority and keeps the branch-wide one", async () => {
    const value = input();
    value.assignments = [];
    value.demands = [];
    value.employees.push({ ...value.employees[0], id: "e2", registration: "0002", name: "Bia", sector: "Padaria" });
    value.movementPriorities = [
      { startDate: "2026-10-26", endDate: "2026-11-01", sector: "Reposição", level: "HIGH" },
      { startDate: "2026-10-26", endDate: "2026-10-28", sector: "Padaria", level: "LOW" },
      { startDate: "2026-10-29", endDate: "2026-10-30", level: "NORMAL" },
    ];
    useCurrent(value);
    mocks.revision.findUnique.mockResolvedValue({ ...version(value), approvedPolicyVersionId: null });

    const saved = await removeEscalaEmployee(actor, "w1", 1, "e1");

    expect(saved.input.employees.map(person => person.id)).toEqual(["e2"]);
    expect(saved.input.movementPriorities).toEqual([value.movementPriorities[1], value.movementPriorities[2]]);
    // The stored revision is read back through the schema; an orphan priority would make the draft impossible to open.
    expect(escalaInputSchema.safeParse(saved.input).success).toBe(true);
    expect(mocks.revision.create).toHaveBeenCalledOnce();
  });

  it.each(["absence", "holiday", "locked", "legacy"])("protects %s records before saving", async kind => {
    const { scoped, baseline } = scopedSavedFixture();
    const date = baseline.assignments[0].date;
    baseline.assignments[0] =
      kind === "absence" || kind === "holiday"
        ? { employeeId: "e1", date, kind: kind === "absence" ? "ABSENCE" : "HOLIDAY", locked: false }
        : { employeeId: "e1", date, kind: "OFF", ...(kind === "locked" ? { locked: true } : {}) };

    await expect(removeEscalaEmployee(scoped, "w1", 1, "e1")).rejects.toMatchObject({ status: 409, code: "ESCALA_EMPLOYEE_REMOVAL_PROTECTED" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("preserves the published roster when the current revision is a draft", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    const published = structuredClone(baseline);
    published.employees[0].id = "previous-id";
    for (const day of published.assignments) day.employeeId = "previous-id";
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(baseline, 2), approvedPolicyVersionId: "approval" });
    mocks.revision.findFirst.mockResolvedValue({ input: published });

    await expect(removeEscalaEmployee(scoped, "w1", 2, "e1")).rejects.toMatchObject({ status: 409, code: "ESCALA_EMPLOYEE_REMOVAL_PROTECTED" });
    expect(mocks.revision.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { tenantId: actor.tenantId, workspaceId: "w1", status: "PUBLISHED" },
      orderBy: { revision: "desc" },
      select: { input: true },
    });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it.each(["WORK", "ABSENCE", "HOLIDAY"] as const)("protects a neighbour's %s published after the draft", async kind => {
    const { scoped, baseline } = scopedSavedFixture();
    baseline.assignments = [];
    const neighbour = period(addDays(baseline.startDate, -7), 2);
    const person = neighbour.employees[0];
    person.id = "neighbour-local-id";
    person.name = "Nome atualizado em outra proposta";
    person.history = [];
    neighbour.assignments = [{ employeeId: person.id, date: baseline.endDate, kind, ...(kind === "WORK" ? { shiftId: "day" } : {}) }];
    mocks.advisory.mockImplementationOnce(async () => {
      mocks.peers.mockResolvedValue([{ revisions: [{ input: neighbour }] }]);
      return 1;
    });

    await expect(removeEscalaEmployee(scoped, "w1", 1, "e1")).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_EMPLOYEE_REMOVAL_PROTECTED",
      message: expect.stringContaining("dias compartilhados"),
    });
    expect(mocks.peers).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          tenantId: scoped.tenantId,
          branchCode: baseline.branchCode,
          id: { not: "w1" },
          startDate: { lte: baseline.endDate },
          endDate: { gte: addDays(baseline.startDate, -1) },
          revisions: { some: { tenantId: scoped.tenantId, status: "PUBLISHED" } },
        },
      }),
    );
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("protects the fixed rest reserved on the first day by the preceding publication", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    const previous = period(addDays(baseline.startDate, -7));
    Object.assign(previous.employees[0], { offMode: "MIXED", fixedOffDays: [0], offPattern: "CONSECUTIVE" });
    mocks.peers.mockResolvedValue([{ revisions: [{ input: previous }] }]);

    await expect(removeEscalaEmployee(scoped, "w1", 1, "e1")).rejects.toMatchObject({
      code: "ESCALA_EMPLOYEE_REMOVAL_PROTECTED",
      message: expect.stringContaining("dias compartilhados"),
    });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("allows removal when a neighbour's commitments have a different registration or date outside the draft", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    const sameName = period(addDays(baseline.startDate, -7), 2);
    sameName.employees[0].registration = "0002";
    const later = period(addDays(baseline.endDate, 1));
    mocks.peers.mockResolvedValue([{ revisions: [{ input: sameName }] }, { revisions: [{ input: later }] }]);

    await expect(removeEscalaEmployee(scoped, "w1", 1, "e1")).resolves.toMatchObject({
      revision: 2,
      input: { employees: [], assignments: [] },
    });
    expect(mocks.revision.create).toHaveBeenCalledOnce();
  });

  it("rechecks employee management and the revision in the transaction", async () => {
    const { scoped, session } = scopedSavedFixture();
    const grant = session.operator.branchGrants[0];
    mocks.advisory.mockImplementationOnce(async () => {
      grant.capabilities = grant.capabilities.filter(capability => capability !== "employee.manage");
      return 1;
    });
    await expect(removeEscalaEmployee(scoped, "w1", 1, "e1")).rejects.toMatchObject({ status: 403 });
    grant.capabilities = [...ESCALA_OPERATOR_CAPABILITIES];
    mocks.advisory.mockImplementationOnce(async () => {
      mocks.workspace.findFirst.mockResolvedValue(null);
      return 1;
    });
    await expect(removeEscalaEmployee(scoped, "w1", 1, "e1")).rejects.toMatchObject({ status: 409, code: "ESCALA_STALE_REVISION" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("requires the approved branch and keeps ordinary saves subject to the existing policy", async () => {
    const { scoped, baseline, session } = scopedSavedFixture();
    const desired = { ...baseline, employees: [], assignments: [] };
    await expect(saveEscala(scoped, "w1", 1, desired)).rejects.toMatchObject({ status: 403, code: "ESCALA_PROTECTED_INPUT" });
    await expect(saveEscala(scoped, "w1", 1, { ...desired, defaultWeeklyHours: 40 }, false, { serverRemoval: { employeeId: "e1" } })).rejects.toMatchObject({
      status: 403,
      code: "ESCALA_EMPLOYEE_REMOVAL_INVALID",
    });
    session.operator.branchGrants[0].branchCode = "03";
    await expect(removeEscalaEmployee(scoped, "w1", 1, "e1")).rejects.toMatchObject({ status: 403 });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("can enroll a removed registration from the same immutable approval again", async () => {
    const { scoped, baseline, approval } = scopedSavedFixture();
    const registration = baseline.employees[0].registration;
    const removed = await removeEscalaEmployee(scoped, "w1", 1, "e1");
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(removed.input, 2), approvedPolicyVersionId: "approval" });

    const result = await addEscalaEmployee(scoped, "w1", 2, { regimeModelId: "model", name: "Pessoa recadastrada", registration });

    expect(result).toMatchObject({
      revision: 3,
      approvedPolicyVersionId: "approval",
      input: { employees: [{ registration, name: "Pessoa recadastrada" }], assignments: [] },
    });
    expect(result.input.employees[0].id).not.toBe("e1");
    expect(approval.snapshot.seed.employees[0]).toMatchObject({ id: "e1", registration });
  });
});

describe("canonical comparison composed with current operational authority", () => {
  it("preserves imported 6×1 records but does not let a manual edit use the historical Sunday allowance", async () => {
    const draft = period("2026-11-30", 3);
    draft.branchCode = "08";
    draft.scheduleWorkbookDates = dateRange(draft.startDate, draft.endDate);
    draft.employees[0].sex = "F";
    draft.employees[0].history = [{ employeeId: "e1", date: "2026-11-29", kind: "WORK", shiftId: "day" }];
    const candidate = {
      ...draft,
      assignments: draft.assignments.map(day => (day.date === "2026-12-06" ? { ...day, kind: "WORK" as const, shiftId: "day" } : day)),
    };
    useCurrent(draft);
    await expect(saveEscala(actor, "w1", 1, candidate)).rejects.toMatchObject({ status: 422, code: "ESCALA_LEGACY_SUNDAY_EDIT" });
    expect(mocks.transaction).not.toHaveBeenCalled();

    useCurrent(candidate);
    const saved = await saveEscala(actor, "w1", 1, candidate);
    expect(saved.input.assignments).toEqual(candidate.assignments);
    expect(saved.validation.issues.some(issue => issue.code === "SUNDAY_ROTATION")).toBe(false);
  });

  it("keeps implicitly locked Saturdays through preview, comparison, saving and reloading for a branch operator", async () => {
    const draft = period("2026-11-02", 2);
    draft.restRulesVersion = 3;
    draft.policy.calendarMode = "MANUAL";
    const { scoped, baseline } = scopedSavedFixture(true, draft);
    const saturdays = baseline.assignments.filter(day => dayOfWeek(day.date) === 5);
    for (const day of saturdays) delete day.locked;
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments: baseline.assignments, wallTimeSeconds: 0.1, message: "Proposta viável" });

    const first = await generateEscala(scoped, "w1", 1);
    expect(first.validation.valid).toBe(true);
    expect(first.candidateReceipt).toBeDefined();
    const repeated = await generateEscala(scoped, "w1", 1, {
      comparisonReference: { input: first.proposalInput, receipt: first.candidateReceipt },
    });
    expect(repeated.comparison).toMatchObject({ admission: "ADMITTED" });
    expect(repeated.proposalProof).toBeTypeOf("string");
    const saved = await saveEscala(scoped, "w1", 1, repeated.proposalInput, false, { proposalProof: repeated.proposalProof });
    expect(saved).toMatchObject({ revision: 2, validation: { valid: true } });
    expect(saved.input.assignments.filter(day => dayOfWeek(day.date) === 5)).toEqual(saturdays);

    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2, startDate: draft.startDate, endDate: draft.endDate }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(saved.input, 2), approvedPolicyVersionId: "approval" });
    const [operatorView, adminView] = await Promise.all([getEscala(scoped, "w1"), getEscala(actor, "w1")]);
    expect(operatorView).toMatchObject({ revision: 2, validation: { valid: true } });
    expect(adminView.validation).toEqual(operatorView.validation);
  });

  it("rejects generation, a previously signed proposal and publication after the workforce base changes", async () => {
    const { scoped } = scopedComparisonFixture();
    const current = await mocks.workspace.findFirst();
    mocks.workspace.findFirst.mockResolvedValue({
      ...current,
      workforceState: {
        baseRevision: 4,
        managedAbsenceKeys: [],
        managedEmploymentEnds: [],
      },
    });
    const snapshot = { version: 1, catalogs: [{ branchCode: "02", shifts: [] }], people: [], absences: [] };
    mocks.workforce.mockResolvedValue({ revision: 4, snapshot });
    const first = await generateEscala(scoped, "w1", 1);
    expect(first.proposalProof).toBeTypeOf("string");
    if (!first.proposalProof) throw new Error("Expected signed proposal");

    mocks.workforce.mockResolvedValue({ revision: 5, snapshot });
    const stale = { status: 409, code: "ESCALA_WORKFORCE_SYNC_REQUIRED" };
    await expect(getEscalaForRead(scoped, "w1")).resolves.toMatchObject({ revision: 1, workforce: { needsSync: true } });
    await expect(generateEscala(scoped, "w1", 1)).rejects.toMatchObject(stale);
    await expect(saveEscala(scoped, "w1", 1, first.proposalInput, false, { proposalProof: first.proposalProof })).rejects.toMatchObject(stale);
    await expect(saveEscala(actor, "w1", 1, (await getEscala(actor, "w1")).input, true)).rejects.toMatchObject(stale);
    expect(mocks.solve).toHaveBeenCalledTimes(1);
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("shares current approval authority with result delivery without generating, signing or saving", async () => {
    const { scoped, approval } = scopedSavedFixture();
    await expect(recheckEscalaGeneration(scoped, "w1", 1)).resolves.toMatchObject({
      workspaceId: "w1",
      revision: 1,
      approvalId: "approval",
      session: scoped.moduleSessionId,
    });
    mocks.approval.mockResolvedValue({ ...approval, revokedAt: new Date() });
    await expect(recheckEscalaGeneration(scoped, "w1", 1)).rejects.toMatchObject({ status: 409, code: "ESCALA_CONFIG_REVOKED" });
    expect((await mocks.workspace.findFirst()).revision).toBe(1);
    expect(mocks.solve).not.toHaveBeenCalled();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("rejects stale generation delivery before loading the full approval or signing", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(baseline, 2), approvedPolicyVersionId: "approval" });
    await expect(recheckEscalaGeneration(scoped, "w1", 1)).rejects.toMatchObject({ status: 409, code: "ESCALA_STALE_REVISION" });
    expect(mocks.approval).toHaveBeenCalledExactlyOnceWith({
      where: { id: "approval", tenantId: scoped.tenantId },
      select: { revokedAt: true, snapshot: true },
    });
    expect(mocks.solve).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("retains V and emits both proofs for V, then applies V once and rejects edited content", async () => {
    const { scoped, worse } = scopedComparisonFixture();
    const first = await generateEscala(scoped, "w1", 1);
    mocks.solve.mockResolvedValueOnce({
      status: "FEASIBLE",
      assignments: worse(),
      wallTimeSeconds: 1,
      message: "Discarded candidate",
      optimization: { budgetSeconds: 1, phases: [] },
    });
    const second = await generateEscala(scoped, "w1", 1, { comparisonReference: { input: first.proposalInput, receipt: first.candidateReceipt } });
    expect(second.comparison).toMatchObject({ admission: "ADMITTED", selection: "REFERENCE_RETAINED" });
    expect(second.proposalInput).toEqual(first.proposalInput);
    expect(second.result.assignments).toEqual(first.proposalInput.assignments);
    expect(second.validation.valid).toBe(true);
    expect(second.candidateReceipt?.inputHash).toBe(first.candidateReceipt?.inputHash);
    expect(second.result).not.toHaveProperty("optimization");
    expect(second.proposalProof).toBeTypeOf("string");
    if (!second.proposalProof) throw new Error("Expected application proof");
    const changed = structuredClone(second.proposalInput);
    changed.employees[0].name += " edited";
    await expect(saveEscala(scoped, "w1", 1, changed, false, { proposalProof: second.proposalProof })).rejects.toMatchObject({
      code: "ESCALA_PROPOSAL_INVALID",
    });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    const saved = await saveEscala(scoped, "w1", 1, second.proposalInput, false, { proposalProof: second.proposalProof });
    expect(saved.revision).toBe(2);
    expect(mocks.solve).toHaveBeenCalledTimes(2);
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
  });

  it("rejects legacy-protected V after real admission and retention, even though C preserves the record", async () => {
    const { scoped, baseline, scope, worse } = scopedComparisonFixture(true);
    const first = await generateEscala(scoped, "w1", 1);
    const context = mocks.solve.mock.calls[0][0];
    const ruler = mocks.solve.mock.calls[0][1].qualityReference;
    const reference = structuredClone(first.proposalInput);
    reference.assignments[0].locked = false;
    const receipt = issueCandidateReceipt(scope, ruler, context, reference);
    // Prove the negative reaches beyond admission. The canonic guard protects
    // explicit locks; r2 additionally preserves the unknown legacy lock state.
    const admitted = admitCandidateReference({ input: reference, receipt }, scope, ruler, context);
    expect(admitted.comparison.admission).toBe("ADMITTED");
    const candidate = parseEscalaInput({ ...context, assignments: worse(), needsRegeneration: false, generationBasis: generationScenarioBasis(context) });
    expect(selectCandidateReference(admitted, candidate, ruler).comparison.selection).toBe("REFERENCE_RETAINED");
    mocks.solve.mockResolvedValueOnce({ status: "FEASIBLE", assignments: worse(), wallTimeSeconds: 1, message: "Candidate preserves legacy day" });
    await expect(generateEscala(scoped, "w1", 1, { comparisonReference: { input: reference, receipt } })).rejects.toMatchObject({
      status: 403,
      code: "ESCALA_PROTECTED_INPUT",
    });
    expect(mocks.solve).toHaveBeenCalledTimes(2);
    expect(baseline.assignments[0].locked).toBeUndefined();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });

  it.each(["before", "feasible", "infeasible", "retained", "apply"] as const)("denies approval revocation at %s without a revision change", async point => {
    const { scoped, approval, baseline, worse } = scopedComparisonFixture();
    const first = await generateEscala(scoped, "w1", 1);
    const revoked = { ...approval, revokedAt: new Date() };
    const revoke = () => mocks.approval.mockResolvedValue(revoked);
    const reference = { input: first.proposalInput, receipt: first.candidateReceipt };
    mocks.solve.mockClear();
    if (point === "before" || point === "apply") revoke();
    else
      mocks.solve.mockImplementationOnce(async () => {
        revoke();
        return {
          status: point === "infeasible" ? "INFEASIBLE" : "FEASIBLE",
          assignments: point === "infeasible" ? [] : point === "retained" ? worse() : baseline.assignments,
          wallTimeSeconds: 1,
          message: "Synthetic completion",
        };
      });
    const pending =
      point === "apply"
        ? saveEscala(scoped, "w1", 1, first.proposalInput, false, { proposalProof: first.proposalProof })
        : generateEscala(scoped, "w1", 1, { comparisonReference: reference });
    await expect(pending).rejects.toMatchObject({ status: 409, code: "ESCALA_CONFIG_REVOKED" });
    expect((await mocks.workspace.findFirst()).revision).toBe(1);
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.solve).toHaveBeenCalledTimes(point === "before" || point === "apply" ? 0 : 1);
  });

  it("rechecks revoked session for terminal INFEASIBLE independently of signing a proof", async () => {
    const { scoped, session } = scopedComparisonFixture();
    mocks.solve.mockImplementationOnce(async () => {
      session.revokedAt = new Date();
      return { status: "INFEASIBLE", assignments: [], wallTimeSeconds: 1, message: "No candidate" };
    });
    await expect(generateEscala(scoped, "w1", 1)).rejects.toMatchObject({ status: 401, code: "ESCALA_ACCESS_REQUIRED" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });

  it("rechecks approval after APPLY waits for its access lock without changing the workspace revision", async () => {
    const { scoped, approval, session } = scopedComparisonFixture();
    const first = await generateEscala(scoped, "w1", 1);
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => {
      entered = resolve;
    });
    const unlocked = new Promise<void>(resolve => {
      release = resolve;
    });
    mocks.advisory.mockImplementationOnce(async () => {
      entered();
      await unlocked;
      return 1;
    });
    const pending = saveEscala(scoped, "w1", 1, first.proposalInput, false, { proposalProof: first.proposalProof });
    const rejection = expect(pending).rejects.toMatchObject({ status: 409, code: "ESCALA_CONFIG_REVOKED" });
    await reached;
    mocks.approval.mockResolvedValue({ ...approval, revokedAt: new Date() });
    release();
    await rejection;
    expect((await mocks.workspace.findFirst()).revision).toBe(1);
    expect(session.revokedAt).toBeNull();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.audit.create).not.toHaveBeenCalled();
    expect(mocks.solve).toHaveBeenCalledTimes(1);
  });

  it("keeps approval A valid when B exists without revoking A or rebasing the workspace", async () => {
    const { scoped, approval } = scopedComparisonFixture();
    const first = await generateEscala(scoped, "w1", 1);
    const next = { ...approval, id: "approval-new", version: approval.version + 1 };
    mocks.approval.mockImplementation(async ({ where }) => (where.id === "approval" ? approval : where.id === next.id ? next : null));
    const second = await generateEscala(scoped, "w1", 1, { comparisonReference: { input: first.proposalInput, receipt: first.candidateReceipt } });
    expect(second.comparison?.admission).toBe("ADMITTED");
    expect(second.proposalProof).toBeTypeOf("string");
    expect((await mocks.workspace.findFirst()).revision).toBe(1);
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });
});

function accountSaveFixture(role: "APPROVER" | "PLANNER") {
  const { baseline } = scopedSavedFixture();
  baseline.assignments[0].locked = true;
  const account = { userId: "legacy", tenantId: actor.tenantId, admin: false, accountSessionId: "legacy-login" };
  const user = Object.freeze({ id: "legacy", tenantId: actor.tenantId, status: "ACTIVE", role: "OPERATOR", securityVersion: 7 });
  const grant = { tenantId: actor.tenantId, userId: "legacy", branchCode: "02", role };
  mocks.user.mockResolvedValue(user);
  mocks.grants.findMany.mockImplementation(async () => [{ ...grant }]);
  return { account, baseline, user, grant };
}
describe("account grant revalidation on save", () => {
  it("denies an explicit unlock after APPROVER becomes PLANNER before the transaction without changing User", async () => {
    const { account, baseline, user, grant } = accountSaveFixture("APPROVER");
    const current = await getEscala(account, "w1");
    expect(current.canPublish).toBe(true);
    const proposed = structuredClone(current.input);
    proposed.assignments[0].locked = false;
    const beforeUser = { ...user },
      beforeInput = structuredClone(baseline);
    const transaction = mocks.transaction.getMockImplementation();
    mocks.transaction.mockImplementationOnce(async (...args) => {
      grant.role = "PLANNER";
      return transaction?.(...args);
    });
    await expect(saveEscala(account, "w1", 1, proposed)).rejects.toMatchObject({ status: 403, code: "ESCALA_ACTION_FORBIDDEN" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(user).toEqual(beforeUser);
    expect(grant.role).toBe("PLANNER");
    expect(baseline).toEqual(beforeInput);
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.audit.create).not.toHaveBeenCalled();
  });
  it.each(["PLANNER", "APPROVER"] as const)("keeps an ordinary SAVE allowed with final PLANNER authority after starting as %s", async role => {
    const { account, user, grant } = accountSaveFixture(role);
    const current = await getEscala(account, "w1");
    const proposed = structuredClone(current.input);
    proposed.employees[0].name = "Nome atualizado";
    const transaction = mocks.transaction.getMockImplementation();
    mocks.transaction.mockImplementationOnce(async (...args) => {
      grant.role = "PLANNER";
      return transaction?.(...args);
    });
    const saved = await saveEscala(account, "w1", 1, proposed);
    expect(saved).toMatchObject({ revision: 2, input: { employees: [{ name: "Nome atualizado" }] } });
    expect(saved.input.assignments[0].locked).toBe(true);
    expect(user.securityVersion).toBe(7);
    expect(mocks.workspace.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
    expect(mocks.audit.create).toHaveBeenCalledTimes(1);
  });
  it("keeps an unchanged APPROVER allowed to unlock without changing the assignment or history", async () => {
    const { account, baseline } = accountSaveFixture("APPROVER");
    const current = await getEscala(account, "w1"),
      proposed = structuredClone(current.input);
    proposed.assignments[0].locked = false;
    const saved = await saveEscala(account, "w1", 1, proposed);
    expect(saved.revision).toBe(2);
    expect(saved.input.assignments[0]).toEqual({ ...current.input.assignments[0], locked: false });
    expect(saved.input.employees[0].history).toEqual(current.input.employees[0].history);
    expect(baseline.assignments[0].locked).toBe(true);
    expect(mocks.workspace.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
    expect(mocks.audit.create).toHaveBeenCalledTimes(1);
  });
});
describe("approved operational write boundary", () => {
  it.each([false, true])("applies a newly projected holiday only when recognized by the server (forged=%s)", async forged => {
    vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", "1");
    const holiday = "2026-05-01",
      eve = "2026-04-30";
    const baseline = period("2026-04-27");
    baseline.policy.calendarMode = "MANUAL";
    const assignments: EscalaInput["assignments"] = baseline.assignments.map(day => {
      if (day.date === holiday || (forged && day.date === eve)) return { employeeId: day.employeeId, date: day.date, kind: "HOLIDAY" };
      if (day.date === eve) return { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false };
      if (day.date === "2026-05-02") return { ...day, kind: "WORK", shiftId: "day", locked: false };
      return { ...day, locked: false };
    });
    baseline.assignments = baseline.assignments.filter(day => day.date !== holiday && day.date !== eve);
    const { scoped } = scopedSavedFixture(false, baseline);
    mocks.municipalHolidays.mockResolvedValue({
      revision: 1,
      snapshot: {
        UMUARAMA: { holidayDates: [], closedDates: [] },
        ICARAIMA: { holidayDates: [holiday], closedDates: [holiday] },
      },
    });
    mocks.solve.mockResolvedValue({ status: "FEASIBLE", assignments, wallTimeSeconds: 0.1, message: "Synthetic" });
    const operation = generateEscala(scoped, "w1", 1);
    if (forged) {
      await expect(operation).rejects.toMatchObject({ code: "ESCALA_PROTECTED_INPUT" });
      expect(mocks.revision.create).not.toHaveBeenCalled();
      return;
    }
    const proposal = await operation;
    expect(proposal.proposalProof).toBeTypeOf("string");
    expect(proposal.proposalInput.assignments).toContainEqual({ employeeId: "e1", date: holiday, kind: "HOLIDAY" });
    expect((await saveEscala(scoped, "w1", 1, proposal.proposalInput, false, { proposalProof: proposal.proposalProof })).revision).toBe(2);
    expect(mocks.revision.create).toHaveBeenCalledOnce();
  });

  it("sends the authorized manual clock to the solver without enforcing an unused longer reference", async () => {
    let value = input();
    value.branchCode = "08";
    value.branchName = "Loja de teste";
    value.startDate = "2026-12-01";
    value.endDate = "2026-12-31";
    value.visibleMonth = "2026-12";
    value.planningWeekStartsOn = "SUNDAY";
    value.generationMode = "DAYS_AND_HOURS";
    value.policy.dailyLimitMinutes = 504;
    value.shifts[0].segments[2].end = 1068;
    value.demands = [];
    value.assignments = [{ employeeId: "e1", date: "2026-12-24", kind: "ABSENCE", absenceSource: "MANUAL" }];
    value.employees[0] = withManualShiftOverride(
      { ...value.employees[0], activeFrom: value.startDate },
      {
        catalogCode: 1500,
        shiftId: "catalog-1500",
        markings: ["07:00", "11:00", "12:00", "16:24"],
        effectiveFrom: value.startDate,
        effectiveUntil: value.endDate,
      },
    );
    value = materializeManualShiftOverrides(value);
    const { scoped, session } = scopedSavedFixture();
    useCurrent(value);
    const grant = session.operator.branchGrants[0];
    grant.branchCode = "08";
    grant.capabilities = ["workspace.read", "schedule.generate"];
    mocks.solve.mockResolvedValue({ status: "UNKNOWN", assignments: [], wallTimeSeconds: 0.1, message: "Busca sintética" });

    const generated = await generateEscala(scoped, "w1", 1);

    expect(mocks.solve).toHaveBeenCalledOnce();
    const [payload, options] = mocks.solve.mock.calls[0];
    expect(payload.employees[0].manualShiftByDate["2026-12-31"]).toBe("catalog-1500");
    expect(options.preserveImplicitLocks).toBe(true);
    expect(generated.proposalInput.assignments).toEqual(value.assignments);
    grant.branchCode = "07";
    await expect(generateEscala(scoped, "w1", 1)).rejects.toMatchObject({ status: 403 });
    expect(mocks.solve).toHaveBeenCalledOnce();
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("requires apply even when a signed hours-reference proposal keeps identical assignments", async () => {
    const { scoped, baseline, session } = scopedSavedFixture();
    baseline.generationMode = "HOURS_ONLY";
    baseline.assignments = [];
    baseline.needsRegeneration = true;
    const built = buildEscalaApprovedPolicy({
      input: baseline,
      version: 1,
      provenance: { tenantId: actor.tenantId, approvedById: actor.userId, approvedAt: "2026-11-13T12:00:00.000Z", origin: null },
      selectedSeedAssignments: [],
      regimeModelSelections: [{ id: "model", label: "Approved", employeeId: "e1" }],
    });
    if (!built.ok) throw new Error("Invalid hours approval fixture");
    mocks.approval.mockResolvedValue({ ...built.value, id: "approval", approvedAt: new Date(built.value.approvedAt), revokedAt: null });
    session.operator.branchGrants[0].capabilities = ["workspace.read", "workspace.save", "schedule.generate"];
    const proposal = await generateEscala(scoped, "w1", 1);
    expect(proposal.proposalInput.assignments).toEqual(baseline.assignments);
    expect(proposal.proposalInput.needsRegeneration).toBe(false);
    expect(proposal.proposalInput.generationBasis).toBeTypeOf("string");
    await expect(saveEscala(scoped, "w1", 1, proposal.proposalInput, false, { proposalProof: proposal.proposalProof })).rejects.toMatchObject({ status: 403 });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.audit.create).not.toHaveBeenCalled();
    session.operator.branchGrants[0].capabilities.push("schedule.apply");
    const allowed = await generateEscala(scoped, "w1", 1);
    expect((await saveEscala(scoped, "w1", 1, allowed.proposalInput, false, { proposalProof: allowed.proposalProof })).revision).toBe(2);
    expect(mocks.solve).not.toHaveBeenCalled();
  });
  it("rechecks apply inside the final transaction before persisting a genuine proposal", async () => {
    const { scoped, session } = scopedSavedFixture();
    mocks.solve.mockResolvedValue({
      status: "FEASIBLE",
      assignments: generatedInput().assignments.map(day => ({ ...day, locked: false })),
      wallTimeSeconds: 0.1,
      message: "Synthetic",
    });
    const proposal = await generateEscala(scoped, "w1", 1);
    mocks.advisory.mockImplementationOnce(async () => {
      session.operator.branchGrants[0].capabilities = session.operator.branchGrants[0].capabilities.filter(capability => capability !== "schedule.apply");
      return 1;
    });
    await expect(saveEscala(scoped, "w1", 1, proposal.proposalInput, false, { proposalProof: proposal.proposalProof })).rejects.toMatchObject({ status: 403 });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
    expect(mocks.audit.create).not.toHaveBeenCalled();
  });
  it("allows a generation-only grant to preview without granting save or apply", async () => {
    const { scoped, session } = scopedSavedFixture();
    session.operator.branchGrants[0].capabilities = ["workspace.read", "schedule.generate"];
    mocks.solve.mockResolvedValue({
      status: "FEASIBLE",
      assignments: generatedInput().assignments.map(day => ({ ...day, locked: false })),
      wallTimeSeconds: 0.1,
      message: "Synthetic",
    });
    const generated = await generateEscala(scoped, "w1", 1);
    expect(generated.proposalProof).toBeTypeOf("string");
    await expect(saveEscala(scoped, "w1", 1, generated.proposalInput, false, { proposalProof: generated.proposalProof })).rejects.toMatchObject({
      status: 403,
    });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });
  it("applies a genuine server proposal once without rerunning the solver, and rejects edited proposal content", async () => {
    const { scoped } = scopedSavedFixture();
    // Simulate the normalized boundary of solver-client, which explicitly marks new automatic days.
    mocks.solve.mockResolvedValue({
      status: "FEASIBLE",
      assignments: generatedInput().assignments.map(day => ({ ...day, locked: false })),
      wallTimeSeconds: 0.1,
      message: "Synthetic",
    });
    const proposal = await generateEscala(scoped, "w1", 1);
    expect(proposal.proposalProof).toBeTypeOf("string");
    const changed = structuredClone(proposal.proposalInput);
    changed.employees[0].weeklyHours = 40;
    await expect(saveEscala(scoped, "w1", 1, changed, false, { proposalProof: proposal.proposalProof })).rejects.toMatchObject({
      code: "ESCALA_PROPOSAL_INVALID",
    });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    const saved = await saveEscala(scoped, "w1", 1, proposal.proposalInput, false, { proposalProof: proposal.proposalProof });
    expect(saved.revision).toBe(2);
    expect(mocks.solve).toHaveBeenCalledTimes(1);
    expect(mocks.revision.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ approvedPolicyVersionId: "approval" }) });
  });
  it("denies a session revoked during computation before exposing or saving its proposal", async () => {
    const { scoped, session } = scopedSavedFixture();
    mocks.solve.mockImplementationOnce(async () => {
      session.revokedAt = new Date();
      return {
        status: "FEASIBLE",
        assignments: generatedInput().assignments.map(day => ({ ...day, locked: false })),
        wallTimeSeconds: 0.1,
        message: "Synthetic",
      };
    });
    await expect(generateEscala(scoped, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_ACCESS_REQUIRED" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("preserves approved links for an allowed name change but invalidates them after an administrative regime change", async () => {
    const { baseline, scoped } = scopedSavedFixture();
    const renamed = structuredClone(baseline);
    renamed.employees[0].name = "Operational name";
    const saved = await saveEscala(scoped, "w1", 1, renamed);
    expect(saved).toMatchObject({ approvedPolicyVersionId: "approval" });
    const changed = structuredClone(baseline);
    changed.employees[0].weeklyHours = 40;
    const administrative = await saveEscala(actor, "w1", 1, changed);
    expect(administrative).toMatchObject({ approvedPolicyVersionId: null });
    mocks.revision.findUnique.mockResolvedValue({ ...version(administrative.input, 2), approvedPolicyVersionId: null });
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    await expect(getEscala(scoped, "w1")).resolves.toMatchObject({ approvedPolicyVersionId: null, canEdit: true });
  });
  it.each([true, false])("keeps the approved link when an administrator changes only the standing holiday rest (%s)", async granted => {
    const { baseline } = scopedSavedFixture();
    const standing = (value: boolean) => baseline.employees.map((person, index) => (index === 0 && value ? { ...person, holidayRestStanding: true } : person));
    const saved = { ...baseline, employees: standing(!granted) };
    mocks.revision.findUnique.mockResolvedValue({ ...version(saved), approvedPolicyVersionId: "approval" });

    const changed = await saveEscala(actor, "w1", 1, { ...saved, employees: standing(granted) });

    expect(changed).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval" });
    expect(changed.input.employees[0].holidayRestStanding === true).toBe(granted);
    const regime = standing(granted).map(person => ({ ...person, weeklyHours: 40 as const }));
    await expect(saveEscala(actor, "w1", 1, { ...saved, employees: regime })).resolves.toMatchObject({ approvedPolicyVersionId: null });
  });
  it("recalculates submitted admin estimates from the roster and preserves the approved link", async () => {
    const { baseline } = scopedSavedFixture(true);
    const estimated = refreshInformationalCoverage(baseline);
    expect(estimated.coverageBasis).toBeDefined();
    expect(estimated.demands.some(demand => demand.estimated)).toBe(true);
    const submitted = { ...estimated, demands: estimated.demands.map(demand => (demand.estimated ? { ...demand, minimum: demand.minimum + 1 } : demand)) };

    const saved = await saveEscala(actor, "w1", 1, submitted);

    expect(saved).toMatchObject({
      revision: 2,
      approvedPolicyVersionId: "approval",
      input: { assignments: baseline.assignments, demands: estimated.demands, coverageBasis: estimated.coverageBasis },
    });
    expect(saved.input.needsRegeneration).not.toBe(true);
    expect(mocks.revision.create).toHaveBeenCalledWith({ data: expect.objectContaining({ approvedPolicyVersionId: "approval" }) });
  });
  it("invalidates the approved link when an administrator changes a confirmed minimum", async () => {
    const { baseline } = scopedSavedFixture(true);
    const changed = { ...baseline, demands: baseline.demands.map((demand, i) => (i === 0 ? { ...demand, minimum: demand.minimum + 1 } : demand)) };

    const saved = await saveEscala(actor, "w1", 1, changed);

    expect(saved).toMatchObject({ revision: 2, approvedPolicyVersionId: null, input: { demands: expect.arrayContaining([changed.demands[0]]) } });
    expect(mocks.revision.create).toHaveBeenCalledWith({ data: expect.objectContaining({ approvedPolicyVersionId: null }) });
  });
  it("rejects overlapping registrations in the current roster, including enrollments after approval", async () => {
    const { scoped } = scopedSavedFixture();
    const enrollment = { regimeModelId: "model", name: "Nova pessoa", registration: "0002" };
    const duplicate = { status: 422, code: "ESCALA_DUPLICATE_REGISTRATION" };
    await expect(addEscalaEmployee(scoped, "w1", 1, { ...enrollment, registration: " 0001 " })).rejects.toMatchObject(duplicate);
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();

    const added = await addEscalaEmployee(scoped, "w1", 1, enrollment);
    expect(added).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval" });
    expect(added.input.employees).toHaveLength(2);
    expect(added.input.employees[1].registration).toBe("0002");
    mocks.workspace.findFirst.mockResolvedValue(row({ revision: 2 }));
    mocks.revision.findUnique.mockResolvedValue({ ...version(added.input, 2), approvedPolicyVersionId: "approval" });
    await expect(addEscalaEmployee(scoped, "w1", 2, enrollment)).rejects.toMatchObject(duplicate);
    expect(mocks.workspace.updateMany).toHaveBeenCalledTimes(1);
  });
  it("performs an explicit administrative rebase on matching protected people and keeps the old revision intact", async () => {
    scopedSavedFixture();
    const saved = await rebaseEscalaApproval(actor, "w1", 1, "approval-new");
    expect(saved).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval-new", input: { needsRegeneration: true } });
    expect(mocks.revision.create).toHaveBeenCalledTimes(1);
    expect(mocks.revision.create).toHaveBeenCalledWith({ data: expect.objectContaining({ revision: 2, approvedPolicyVersionId: "approval-new" }) });
  });
  it("keeps the training transfer of the draft when linking another approval", async () => {
    const { baseline } = scopedSavedFixture();
    const day = baseline.assignments.find(item => item.kind === "OFF") ?? baseline.assignments[0];
    Object.assign(day, { kind: "OFF", shiftId: undefined, locked: true });
    const linked: EscalaInput = {
      ...baseline,
      trainingTransfers: [
        {
          id: "training-1",
          direction: "OUTBOUND",
          peerWorkspaceId: "peer",
          peerBranchCode: "03",
          employeeId: day.employeeId,
          registration: baseline.employees[0].registration,
          employeeName: baseline.employees[0].name,
          startDate: day.date,
          endDate: day.date,
          days: [{ date: day.date, kind: "OFF" }],
        },
      ],
    };
    mocks.revision.findUnique.mockResolvedValue({ ...version(linked), approvedPolicyVersionId: "approval" });

    const saved = await rebaseEscalaApproval(actor, "w1", 1, "approval-new");

    expect(saved).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval-new" });
    expect(saved.input.trainingTransfers).toEqual(linked.trainingTransfers);
  });
  it.each([false, true])("preserves saved municipal dates at rebase when registry writes are paused (concurrent change: %s)", async concurrent => {
    const { baseline } = scopedSavedFixture();
    const date = baseline.startDate;
    const snapshot = { UMUARAMA: { holidayDates: [], closedDates: [] }, ICARAIMA: { holidayDates: [date], closedDates: [date] } };
    useCurrent(applyLocalHolidayCalendar(baseline, snapshot));
    mocks.municipalHolidays.mockResolvedValueOnce({ revision: 1, snapshot }).mockResolvedValue({
      revision: concurrent ? 2 : 1,
      snapshot: concurrent ? { ...snapshot, ICARAIMA: { holidayDates: [date], closedDates: [] } } : snapshot,
    });
    const rebasing = rebaseEscalaApproval(actor, "w1", 1, "approval-new");
    if (concurrent) {
      await expect(rebasing).rejects.toMatchObject({ code: "ESCALA_MUNICIPAL_CALENDAR_CHANGED" });
      expect(mocks.revision.create).not.toHaveBeenCalled();
      return;
    }
    const saved = await rebasing;
    expect(saved.input.policy).toMatchObject({
      holidayDates: expect.arrayContaining([date]),
      closedDates: expect.arrayContaining([date]),
      calendarProvenance: { municipality: "ICARAIMA", version: "municipal-shared-v1" },
    });
    expect(saved.input.assignments).toEqual(baseline.assignments);
  });
  it("binds an approval to a converted December draft with its origin and protected days intact", async () => {
    const converted = period("2026-12-01", 5);
    converted.endDate = "2026-12-31";
    converted.visibleMonth = "2026-12";
    converted.planningWeekStartsOn = "SUNDAY";
    converted.planningCalendarSource = { workspaceId: "legacy", revision: 3 };
    converted.assignments = converted.assignments.filter(day => day.date <= converted.endDate);
    converted.assignments[0].locked = true;
    converted.demands = converted.demands.filter(day => day.date <= converted.endDate);
    converted.employees[0].scheduleMode = "TIMED";
    const policy = { ...converted.policy, allowSingleRestDec2026Transition: true };
    const built = buildEscalaApprovedPolicy({
      input: { ...converted, policy },
      version: 1,
      selectedSeedAssignments: [],
      regimeModelSelections: [{ id: "model", label: "Approved", employeeId: "e1" }],
      provenance: { tenantId: actor.tenantId, approvedById: actor.userId, approvedAt: "2026-11-13T12:00:00.000Z", origin: { workspaceId: "w1", revision: 1 } },
    });
    if (!built.ok) throw new Error("Invalid converted approval fixture");
    mocks.approval.mockResolvedValue({ ...built.value, id: "approval-new", approvedAt: new Date(built.value.approvedAt), revokedAt: null });
    converted.employees[0].planningHistory = [{ employeeId: "e1", date: "2026-11-30", kind: "WORK", shiftId: "day", locked: true }];
    converted.employees[0].planningFuture = [{ employeeId: "e1", date: "2027-01-01", kind: "OFF", locked: true }];
    useCurrent(converted);

    const saved = await rebaseEscalaApproval(actor, "w1", 1, "approval-new");

    expect(saved).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval-new" });
    const preserved = { planningCalendarSource: converted.planningCalendarSource, employees: converted.employees, assignments: converted.assignments, policy };
    expect(saved.input).toMatchObject(preserved);
    expect(mocks.revision.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        revision: 2,
        approvedPolicyVersionId: "approval-new",
        input: expect.objectContaining({
          ...preserved,
          employees: expect.arrayContaining([expect.objectContaining(converted.employees[0])]),
        }),
      }),
    });
  });
  it("does not turn unknown legacy assignments into unlocked operator work", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    delete baseline.assignments[3].locked;
    mocks.solve.mockResolvedValue({
      status: "FEASIBLE",
      assignments: generatedInput().assignments.map(day => ({ ...day, locked: false })),
      wallTimeSeconds: 0.1,
      message: "Synthetic",
    });
    await expect(generateEscala(scoped, "w1", 1)).rejects.toMatchObject({ code: "ESCALA_PROTECTED_INPUT" });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
  });
  it.each([undefined, true])("saves a nominal manual rest edit while retaining earlier solver protection (%s)", async locked => {
    const { scoped, baseline, session } = scopedSavedFixture();
    const original = baseline.assignments.find(day => day.kind === "WORK");
    if (!original) throw new Error("The draft needs an existing workday");
    original.locked = locked;
    baseline.scheduleWorkbookDates = baseline.assignments.map(day => day.date);
    const change = {
      ...baseline,
      assignments: baseline.assignments.map(day => (day === original ? { ...day, kind: "OFF" as const, shiftId: undefined } : day)),
    };
    const grant = session.operator.branchGrants[0];
    grant.branchCode = "08";
    await expect(saveEscala(scoped, "w1", 1, change)).rejects.toMatchObject({ status: 403 });
    grant.branchCode = baseline.branchCode;
    mocks.advisory.mockImplementationOnce(async () => {
      grant.capabilities = grant.capabilities.filter(capability => capability !== "schedule.apply");
      return 1;
    });
    await expect(saveEscala(scoped, "w1", 1, change)).rejects.toMatchObject({ status: 403 });
    expect(mocks.revision.create).not.toHaveBeenCalled();
    grant.capabilities.push("schedule.apply");
    const saved = await saveEscala(scoped, "w1", 1, change);
    expect(saved).toMatchObject({ revision: 2, status: "DRAFT", approvedPolicyVersionId: "approval" });
    expect(saved.input.assignments).toEqual(change.assignments);
  });

  it("protects holiday markings and published plans from direct manual saves", async () => {
    const baseline = input();
    const original = baseline.assignments.find(day => day.kind === "WORK");
    if (!original) throw new Error("The draft needs an existing workday");
    baseline.policy.holidayDates = [original.date];
    const change = {
      ...baseline,
      assignments: baseline.assignments.map(day => (day === original ? { ...day, kind: "OFF" as const, shiftId: undefined } : day)),
    };
    useCurrent(baseline);
    await expect(saveEscala(actor, "w1", 1, change)).rejects.toMatchObject({ code: "ESCALA_MANUAL_HOLIDAY" });
    useCurrent(baseline, "PUBLISHED");
    await expect(saveEscala(actor, "w1", 1, change)).rejects.toMatchObject({ code: "ESCALA_REOPEN_REQUIRED" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("distinguishes a nominal operator removing a protected absence from changing a closed holiday", async () => {
    const seed = input();
    const [absenceDay, holidayDay] = seed.assignments;
    seed.policy.closedDates = [holidayDay.date];
    seed.policy.holidayDates = [holidayDay.date];
    const { scoped, baseline } = scopedSavedFixture(false, seed);
    baseline.assignments = [
      { employeeId: absenceDay.employeeId, date: absenceDay.date, kind: "ABSENCE", locked: true },
      { employeeId: holidayDay.employeeId, date: holidayDay.date, kind: "HOLIDAY", locked: true },
    ];
    mocks.revision.findUnique.mockResolvedValue({ ...version(baseline), approvedPolicyVersionId: "approval" });
    await expect(saveEscala(scoped, "w1", 1, { ...baseline, assignments: [baseline.assignments[1]] })).rejects.toMatchObject({
      status: 403,
      code: "ESCALA_PROTECTED_INPUT",
    });
    await expect(saveEscala(scoped, "w1", 1, { ...baseline, assignments: [baseline.assignments[0]] })).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_MANUAL_HOLIDAY",
    });
    expect(mocks.workspace.updateMany).not.toHaveBeenCalled();
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });

  it("allows an administrator to protect a rest but not to add protection to a working assignment", async () => {
    const baseline = input();
    const work = baseline.assignments.find(day => day.kind === "WORK");
    if (!work) throw new Error("The draft needs an existing workday");
    const next = (replacement: EscalaInput["assignments"][number]) => ({
      ...baseline,
      assignments: baseline.assignments.map(day => (day === work ? replacement : day)),
    });
    useCurrent(baseline);
    await expect(saveEscala(actor, "w1", 1, next({ ...work, locked: true }))).rejects.toMatchObject({ status: 409, code: "ESCALA_MANUAL_WORK_PROTECTION" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
    const rest = { employeeId: work.employeeId, date: work.date, kind: "OFF" as const, locked: true };
    const saved = await saveEscala(actor, "w1", 1, next(rest));
    expect(saved.input.assignments).toContainEqual(rest);
  });

  it("rejects a direct save that changes days hidden by the imported workbook", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    baseline.scheduleWorkbookDates = [baseline.assignments[1].date];
    const changed = structuredClone(baseline);
    changed.assignments.splice(0, 1);
    await expect(saveEscala(scoped, "w1", 1, changed)).rejects.toMatchObject({ code: "ESCALA_WORKBOOK_PERIOD" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("refreshes the operator's coverage on save while still guarding manually added minimums", async () => {
    const { scoped, baseline } = scopedSavedFixture();
    const manual = {
      id: "manual",
      date: baseline.assignments[0].date,
      sector: baseline.employees[0].sector,
      role: baseline.employees[0].role,
      start: 480,
      end: 540,
      minimum: 1,
    };
    await expect(saveEscala(scoped, "w1", 1, { ...baseline, demands: [manual] })).rejects.toMatchObject({ code: "ESCALA_PROTECTED_INPUT" });

    const saved = await saveEscala(scoped, "w1", 1, baseline);
    expect(saved).toMatchObject({ revision: 2, approvedPolicyVersionId: "approval", input: { assignments: baseline.assignments } });
    expect(saved.input.demands.length).toBeGreaterThan(0);
    expect(saved.input.demands.every(demand => demand.estimated === true)).toBe(true);
  });
  it("rejects an operator assigning an individual Sunday exception through a forged draft", async () => {
    vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "1");
    const { scoped, baseline } = scopedSavedFixture();
    const changed = { ...baseline, employees: baseline.employees.map(person => ({ ...person, allowTwoConsecutiveSundays: true })) };
    await expect(saveEscala(scoped, "w1", 1, changed)).rejects.toMatchObject({ status: 403, code: "ESCALA_PROTECTED_INPUT" });
    expect(mocks.revision.create).not.toHaveBeenCalled();
  });
  it("publishes a checked revision as a nominal operator without granting re-opening or unlock", async () => {
    const { scoped, baseline } = scopedSavedFixture(true);
    await expect(saveEscala(scoped, "w1", 1, baseline, true)).resolves.toMatchObject({ status: "PUBLISHED" });
    expect(mocks.revision.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: "PUBLISHED",
        accessChannel: "ESCALAS_USERNAME_ONLY",
        moduleSessionId: scoped.moduleSessionId,
      }),
    });
    for (const capability of ["workspace.reopen", "workspace.unlock", "workspace.publish"] as const) {
      await expect(requireEscalaCapability(scoped, capability, "03")).rejects.toMatchObject({ status: 403 });
    }
    await expect(requireEscalaCapability(scoped, "workspace.reopen", "02")).rejects.toMatchObject({ status: 403 });
    await expect(requireEscalaCapability(scoped, "workspace.unlock", "02")).rejects.toMatchObject({ status: 403 });
  });
  it("retains legacy per-branch APPROVER publication without administrative powers", async () => {
    const { baseline } = scopedSavedFixture(true);
    const legacy = { userId: "legacy", tenantId: actor.tenantId, admin: false, accountSessionId: "legacy-login" };
    mocks.user.mockResolvedValue({ id: "legacy", tenantId: actor.tenantId, status: "ACTIVE", role: "OPERATOR" });
    mocks.grants.findMany.mockResolvedValue([{ tenantId: actor.tenantId, userId: "legacy", branchCode: "02", role: "APPROVER" }]);
    expect((await saveEscala(legacy, "w1", 1, baseline, true)).status).toBe("PUBLISHED");
    await expect(requireEscalaCapability(legacy, "settings.manage")).rejects.toMatchObject({ status: 403 });
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
