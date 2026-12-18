import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTurnoCatalogEntry, findTurnoCatalogCode, getActiveTurnoCatalogEntry, listTurnoCatalog, readTurnoManifest, setTurnoCatalogArchived, storeTurnoManifest, syncTurnoCatalog, turnoCatalogStamp } from "./catalog";
vi.mock("../access", async original => ({ ...await original<typeof import("../access")>(),
  requireEscalaCapability: async (actor: { admin: boolean }) => {
    if (!actor.admin) { const { EscalaError } = await import("../errors"); throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administrador define turnos."); }
  }, lockEscalaAccess: async () => undefined }));

type Clock = { firstIn: number; firstOut: number; secondIn: number; secondOut: number };
type Entry = Clock & { code: number; archivedAt?: Date | null };
const state = vi.hoisted(() => ({
  entries: [] as Entry[],
  nextCode: undefined as number | undefined,
  revisions: new Map<string, { revision: number; input: unknown }>(),
  manifest: null as null | { id: string; tenantId: string; payload: unknown; expiresAt: Date; createdByUserId: string | null; createdByAccountSessionId: string | null; createdByModuleSessionId: string | null },
  transaction: vi.fn(),
  getEscala: vi.fn(),
}));
const tx = {
  escalaPayrollShiftReference: { findFirst: vi.fn(async (): Promise<{ code: number } | null> => null) },
  $executeRaw: vi.fn(async () => 0),
  $queryRaw: vi.fn(async (strings?: TemplateStringsArray) => {
    if (strings?.join("").includes('"EscalaWorkspace"')) {
      return [...state.revisions].map(([id, row]) => ({ id, revision: row.revision }));
    }
    return [];
  }),
  escalaRevision: {
    findMany: vi.fn(async ({ where }: { where: { OR: { workspaceId: string; revision: number }[] } }) => where.OR.flatMap(({ workspaceId, revision }) => {
      const row = state.revisions.get(workspaceId);
      return row?.revision === revision ? [{ workspaceId, revision, input: row.input }] : [];
    })),
    findUnique: vi.fn(async ({ where }: { where: { tenantId_workspaceId_revision: { workspaceId: string; revision: number } } }) => {
      const { workspaceId, revision } = where.tenantId_workspaceId_revision;
      const row = state.revisions.get(workspaceId);
      return row?.revision === revision ? { input: row.input } : null;
    }),
  },
  turnoExportManifest: {
    create: vi.fn(async ({ data }: { data: Omit<NonNullable<typeof state.manifest>, "id"> }) => {
      state.manifest = { id: "manifest-1", ...data };
      return { id: "manifest-1" };
    }),
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const row = state.manifest;
      if (!row || Object.entries(where).some(([key, value]) => row[key as keyof typeof row] !== value)) return null;
      return { payload: row.payload, expiresAt: row.expiresAt };
    }),
  },
  globalShiftCatalogSequence: {
    upsert: vi.fn(async ({ create }: { create: { nextCode: number; id: "global" } }) => {
      state.nextCode ??= create.nextCode;
    }),
    findUnique: vi.fn(async () => state.nextCode === undefined ? null : ({ nextCode: state.nextCode })),
    update: vi.fn(async ({ data }: { data: { nextCode: number } }) => {
      state.nextCode = data.nextCode;
    }),
  },
  globalShiftCatalogEntry: {
    findMany: vi.fn(async () => [...state.entries].sort((a, b) => a.code - b.code)),
    findUnique: vi.fn(async ({ where }: { where: { code?: number; firstIn_firstOut_secondIn_secondOut?: Clock } }) => {
      const clock = where.firstIn_firstOut_secondIn_secondOut;
      return state.entries.find(entry => clock ? entry.firstIn === clock.firstIn && entry.firstOut === clock.firstOut
        && entry.secondIn === clock.secondIn && entry.secondOut === clock.secondOut : entry.code === where.code) ?? null;
    }),
    update: vi.fn(async ({ where, data }: { where: { code: number }; data: { archivedAt: Date | null } }) => {
      const entry = state.entries.find(row => row.code === where.code);
      if (!entry) throw new Error("Entry not found");
      entry.archivedAt = data.archivedAt;
      return entry;
    }),
    create: vi.fn(async ({ data }: { data: Entry }) => {
      const rows = state.entries;
      if (rows.some(row => row.code === data.code || row.firstIn === data.firstIn && row.firstOut === data.firstOut
        && row.secondIn === data.secondIn && row.secondOut === data.secondOut)) throw { code: "P2002" };
      rows.push(data);
      return data;
    }),
  },
  auditLog: { create: vi.fn(async () => undefined) },
};
const listRows = vi.fn(async (sql: TemplateStringsArray, cursor: number, activeOnly: boolean, query: string, patternByCode: string, patternByClock: string, limit: number) => {
  expect(sql.join(" ")).toContain('"GlobalShiftCatalogEntry"');
  expect(sql.join(" ")).not.toContain('"tenantId"');
  expect(patternByCode).toEqual(patternByClock);
  return state.entries.filter(row => row.code > cursor && (!activeOnly || !row.archivedAt)
    && (!query || String(row.code).includes(query)
      || [row.firstIn, row.firstOut, row.secondIn, row.secondOut].map(minute =>
        `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`).join(" ").includes(query)))
    .sort((a, b) => a.code - b.code).slice(0, limit);
});
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (callback: (client: typeof tx) => Promise<unknown>) => state.transaction(callback),
    $queryRaw: (...args: Parameters<typeof listRows>) => listRows(...args),
    get turnoExportManifest() { return tx.turnoExportManifest; },
    get globalShiftCatalogEntry() { return tx.globalShiftCatalogEntry; },
  },
}));
vi.mock("../service", () => ({ getEscala: state.getEscala, parseEscalaInput: vi.fn((input: unknown) => input) }));

const actor = (tenantId: string, userId: string | null = "u1", accountSessionId?: string, moduleSessionId?: string) => ({
  userId, tenantId, admin: true, ...(accountSessionId ? { accountSessionId } : {}), ...(moduleSessionId ? { moduleSessionId } : {}),
});
const shift = (id: string, start: number, end: number) => ({ id, name: id, segments: [{ start, end, kind: "WORK" as const }] });
function workspace(id: string, shifts = [shift("a", 480, 720), shift("b", 540, 780)]) {
  return {
    id,
    revision: 3,
    status: "DRAFT",
    canEdit: true,
    input: { visibleMonth: "2026-12", startDate: "2026-11-30", endDate: "2027-01-03", shifts, employees: [] as { id: string; sector: string; shiftIds: string[] }[], assignments: [] },
  };
}
const sync = (workspaceId: string, localShiftIds: string[]) => syncTurnoCatalog(actor("t1"), {
  action: "SYNC",
  sources: [{ workspaceId, expectedRevision: 3, localShiftIds }],
  confirm: true,
});

describe("turn catalog registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.entries = [];
    state.nextCode = undefined;
    state.revisions.clear();
    state.manifest = null;
    state.getEscala.mockImplementation(async (_actor, id: string) => {
      const current = state.revisions.get(id);
      if (current) return { ...workspace(id), revision: current.revision, input: current.input };
      const snapshot = workspace(id);
      state.revisions.set(id, { revision: snapshot.revision, input: snapshot.input });
      return snapshot;
    });
    let tail = Promise.resolve();
    state.transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => {
      const predecessor = tail;
      let release!: () => void;
      tail = new Promise<void>(resolve => { release = resolve; });
      await predecessor;
      try { return await callback(tx); }
      finally { release(); }
    });
  });

  it("sorts a confirmed initial December batch numerically before assigning 1500 onward", async () => {
    const initial = workspace("w1", [shift("late", 540, 780), shift("early", 480, 720)]);
    state.revisions.set("w1", { revision: initial.revision, input: initial.input });
    state.getEscala.mockResolvedValueOnce(initial);
    const result = await sync("w1", ["late", "early"]);
    expect(result.entries.map(entry => [entry.code, entry.markings])).toEqual([
      [1500, ["08:00", "12:00", "00:00", "00:00"]],
      [1501, ["09:00", "13:00", "00:00", "00:00"]],
    ]);
    expect(result.createdCount).toBe(2);
  });

  it("does not register shifts exclusive to AFASTADOS and keeps shared codes immutable", async () => {
    const value = workspace("w1", [shift("shared", 480, 720), shift("admin", 540, 780)]);
    value.input.employees.push({ id: "ignored", sector: " afastados ", shiftIds: ["admin", "shared"] },
      { id: "operational", sector: "Caixa", shiftIds: ["shared"] });
    state.revisions.set("w1", { revision: value.revision, input: value.input });
    const before = structuredClone(value.input);
    await expect(sync("w1", ["admin"])).rejects.toMatchObject({ code: "TURNO_EMPTY_SELECTION" });
    expect(state.nextCode).toBeUndefined();
    const first = await sync("w1", ["admin", "shared"]);
    const second = await sync("w1", ["shared"]);
    expect(first.entries.map(entry => entry.code)).toEqual([1500]);
    expect(second.entries).toEqual(first.entries);
    expect(state.entries).toHaveLength(1);
    expect(value.input).toEqual(before);
  });

  it("continues from the stored counter if the catalog rows have gaps", async () => {
    state.nextCode = 1600;
    const result = await sync("w1", ["a"]);
    expect(result.entries[0].code).toBe(1600);
  });

  it("serializes simultaneous registration of the same marking tuple to one immutable code", async () => {
    const [first, second] = await Promise.all([sync("w1", ["a"]), sync("w1", ["a"])]);
    expect(first.entries[0].code).toBe(1500);
    expect(second.entries[0].code).toBe(1500);
    expect(first.createdCount + second.createdCount).toBe(1);
    expect(state.entries).toHaveLength(1);
  });

  it("rejects a duplicate manual registration even with concurrent submissions", async () => {
    const marks = ["08:00", "12:00", "14:00", "18:24"] as const;
    const [first, second] = await Promise.allSettled([
      createTurnoCatalogEntry(actor("t1"), marks), createTurnoCatalogEntry(actor("t2"), marks),
    ]);
    expect(first).toMatchObject({ status: "fulfilled", value: { code: 1500, markings: marks } });
    expect(second).toMatchObject({ status: "rejected", reason: { code: "TURNO_DUPLICATE" } });
    expect(state.entries).toHaveLength(1);
    expect(state.nextCode).toBe(1501);
  });

  it("accepts an exact 5h block and rejects 5h01 before or after the meal", async () => {
    await expect(createTurnoCatalogEntry(actor("t1"), ["07:00", "12:00", "13:00", "16:24"])).resolves.toMatchObject({ code: 1500 });
    await expect(createTurnoCatalogEntry(actor("t1"), ["07:00", "12:01", "13:01", "16:24"])).rejects.toMatchObject({ code: "TURNO_WORK_BLOCK_LIMIT" });
    await expect(createTurnoCatalogEntry(actor("t1"), ["07:00", "10:23", "11:23", "16:24"])).rejects.toMatchObject({ code: "TURNO_WORK_BLOCK_LIMIT" });
    const reference = workspace("w1", [shift("a", 420, 721)]);
    state.revisions.set("w1", { revision: reference.revision, input: reference.input });
    await expect(sync("w1", ["a"])).rejects.toMatchObject({ code: "TURNO_WORK_BLOCK_LIMIT" });
    expect(state.entries).toHaveLength(1);
    expect(state.nextCode).toBe(1501);
  });

  it("archives and restores the same code without accepting new assignments while archived", async () => {
    const marks = ["08:00", "12:00", "14:00", "18:24"] as const;
    const created = await createTurnoCatalogEntry(actor("t1"), marks);
    await expect(setTurnoCatalogArchived({ ...actor("t1"), admin: false }, created.code, true)).rejects.toMatchObject({ code: "ESCALA_ACTION_FORBIDDEN" });
    await expect(setTurnoCatalogArchived(actor("t2"), created.code, true)).resolves.toEqual({ ...created, archived: true });
    await expect(getActiveTurnoCatalogEntry(actor("t1"), created.code)).rejects.toMatchObject({ code: "TURNO_ARCHIVED" });
    await expect(createTurnoCatalogEntry(actor("t1"), marks)).rejects.toMatchObject({ code: "TURNO_ARCHIVED" });
    await expect(createTurnoCatalogEntry(actor("t1"), ["08:30", "12:30", "14:00", "18:24"])).resolves.toMatchObject({ code: 1501 });
    await expect(setTurnoCatalogArchived(actor("t1"), created.code, false)).resolves.toEqual(created);
    await expect(getActiveTurnoCatalogEntry(actor("t1"), created.code)).resolves.toEqual(created);
  });

  it("retries a transient transaction conflict without allocating a duplicate code", async () => {
    const transaction = state.transaction.getMockImplementation();
    state.transaction.mockImplementationOnce(async () => { throw { code: "P2034" }; });
    const result = await sync("w1", ["a"]);
    expect(result.entries[0].code).toBe(1500);
    expect(state.entries).toHaveLength(1);
    expect(state.transaction).toHaveBeenCalledTimes(2);
    state.transaction.mockImplementation((transaction as NonNullable<typeof transaction>));
  });

  it("reuses the same code by marking geometry across companies and allocates from one counter", async () => {
    const [first, second] = await Promise.all([
      syncTurnoCatalog(actor("t1"), { action: "SYNC", sources: [{ workspaceId: "w1", expectedRevision: 3, localShiftIds: ["a"] }], confirm: true }),
      syncTurnoCatalog(actor("t2"), { action: "SYNC", sources: [{ workspaceId: "w2", expectedRevision: 3, localShiftIds: ["a"] }], confirm: true }),
    ]);
    expect(first.entries[0].code).toBe(1500);
    expect(second.entries[0]).toEqual(first.entries[0]);
    expect(first.createdCount + second.createdCount).toBe(1);
    await expect(findTurnoCatalogCode(actor("t3"), first.entries[0].markings)).resolves.toBe(1500);
    await expect(createTurnoCatalogEntry(actor("t3"), ["07:00", "11:00", "13:00", "17:24"])).resolves.toMatchObject({ code: 1501 });
    expect(state.entries).toHaveLength(2);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(3);
    expect(tx.globalShiftCatalogSequence.upsert).toHaveBeenCalledWith({ where: { id: "global" }, update: {}, create: { id: "global", nextCode: 1500 } });
  });

  it("lists and paginates the shared catalog, hiding archived entries only for new selection", async () => {
    const first = await createTurnoCatalogEntry(actor("t1"), ["07:00", "11:00", "13:00", "17:24"]);
    const second = await createTurnoCatalogEntry(actor("t2"), ["08:00", "12:00", "14:00", "18:24"]);
    await setTurnoCatalogArchived(actor("t1"), first.code, true);
    const operator = { ...actor("t3"), admin: false };
    await expect(listTurnoCatalog(operator, "", 0, 1, true)).resolves.toEqual({ entries: [second], pageSize: 1, nextCursor: null });
    await expect(listTurnoCatalog(actor("t3"), "", 0, 1)).resolves.toEqual({ entries: [{ ...first, archived: true }], pageSize: 1, nextCursor: "1500" });
    await expect(listTurnoCatalog(operator, "1501", 1500, 1, true)).resolves.toMatchObject({ entries: [second] });
    await expect(listTurnoCatalog(operator, "08:00–12:00 / 14:00–18:24", 0, 1, true)).resolves.toMatchObject({ entries: [second] });
    expect(tx.globalShiftCatalogSequence.update).toHaveBeenCalledTimes(2);
  });

  it("rejects a registration source whose revision commits after preflight and before catalog locking", async () => {
    const initial = workspace("w1");
    state.revisions.set("w1", { revision: initial.revision, input: initial.input });
    let signalRead!: () => void;
    let releaseRead!: () => void;
    const readStarted = new Promise<void>(resolve => { signalRead = resolve; });
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    state.getEscala.mockImplementationOnce(async () => {
      signalRead();
      await readGate;
      return initial;
    });

    const registration = sync("w1", ["a"]);
    await readStarted;
    const beforeWrite = (state.revisions.get("w1") as NonNullable<ReturnType<typeof state.revisions.get>>);
    expect(beforeWrite.revision).toBe(3);
    // Model saveEscala's revision CAS and commit while SYNC is between preflight and transaction.
    if (beforeWrite.revision !== 3) throw new Error("CAS lost");
    state.revisions.set("w1", { revision: 4, input: { ...initial.input, shifts: [shift("replacement", 600, 840)] } });
    releaseRead();

    await expect(registration).rejects.toMatchObject({ code: "TURNO_REVISION_CONFLICT" });
    expect(state.entries).toHaveLength(0);
  });

  it("binds manifests to account or operational session identity", async () => {
    const owner = actor("t1", "u1", "account-session-1");
    const payload = { version: 1 as const, month: 12, year: 2026, selections: [], rowsHash: "hash" };
    const manifestId = await storeTurnoManifest(owner, payload, new Date(Date.now() + 60_000), await turnoCatalogStamp(owner));
    expect(state.manifest).toMatchObject({
      createdByUserId: "u1",
      createdByAccountSessionId: "account-session-1",
      createdByModuleSessionId: null,
    });
    await expect(readTurnoManifest(owner, manifestId)).resolves.toEqual(payload);
    await expect(readTurnoManifest(actor("t1", "u2", "account-session-2"), manifestId)).rejects.toMatchObject({ code: "TURNO_MANIFEST_NOT_FOUND" });
    await expect(readTurnoManifest(actor("t1", "u1", "other-session"), manifestId)).rejects.toMatchObject({ code: "TURNO_MANIFEST_NOT_FOUND" });
    await expect(readTurnoManifest(actor("t2", "u1", "account-session-1"), manifestId)).rejects.toMatchObject({ code: "TURNO_MANIFEST_NOT_FOUND" });

    const operationalOwner = actor("t1", null, undefined, "module-session-1");
    const operationalId = await storeTurnoManifest(operationalOwner, payload, new Date(Date.now() + 60_000), await turnoCatalogStamp(operationalOwner));
    await expect(readTurnoManifest(operationalOwner, operationalId)).resolves.toEqual(payload);
    await expect(readTurnoManifest(actor("t1", null, undefined, "module-session-2"), operationalId)).rejects.toMatchObject({ code: "TURNO_MANIFEST_NOT_FOUND" });
  });

  it("does not store a TXT manifest prepared before the schedule codes were rearranged", async () => {
    const owner = actor("t1");
    state.entries = [{ code: 1501, firstIn: 480, firstOut: 720, secondIn: 0, secondOut: 0 }];
    const stamp = await turnoCatalogStamp(owner);
    state.entries = [{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 0, secondOut: 0 }];
    await expect(storeTurnoManifest(owner, { version: 1, month: 12, year: 2026, selections: [], rowsHash: "hash" }, new Date(Date.now() + 60_000), stamp))
      .rejects.toMatchObject({ code: "TURNO_MANIFEST_STALE" });
    expect(state.manifest).toBeNull();
  });

  it("does not bootstrap disposable November references", async () => {
    const november = { ...workspace("w1"), input: { ...workspace("w1").input, visibleMonth: "2026-11" } };
    state.revisions.set("w1", { revision: november.revision, input: november.input });
    state.getEscala.mockResolvedValueOnce(november);
    await expect(sync("w1", ["a"])).rejects.toMatchObject({ code: "TURNO_INITIAL_DECEMBER_REQUIRED" });
    expect(state.entries).toHaveLength(0);
  });

  it("preserves the initial catalog requirement for the accepted civil December planning", async () => {
    const saved = workspace("w1");
    const payroll = { ...saved, input: { ...saved.input, startDate: "2026-11-21", endDate: "2026-12-20",
      visibleMonth: undefined, periodMode: "PAYROLL_21_20" as const } };
    state.revisions.set("w1", { revision: payroll.revision, input: payroll.input });
    state.getEscala.mockResolvedValueOnce(payroll);
    await expect(sync("w1", ["a"])).rejects.toMatchObject({ code: "TURNO_INITIAL_DECEMBER_REQUIRED" });
    expect(state.entries).toHaveLength(0);
  });
});
