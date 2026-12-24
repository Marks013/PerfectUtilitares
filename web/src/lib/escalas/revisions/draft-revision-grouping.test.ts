import { describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { AUTOSAVE_GROUP_WINDOW_MS, isAutosaveCandidate, replaceGroupedAutosave } from "./draft-revision-grouping";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

type Row = {
  id: string;
  tenantId: string;
  workspaceId: string;
  revision: number;
  status: string;
  autosave: boolean;
  createdById: string | null;
  moduleSessionId: string | null;
  approvedPolicyVersionId: string | null;
  createdAt: Date;
  holidayWorkHours: number;
  policyOrigins: number;
};

/** In-memory revision table with the unique key and the two columns the grouping reads. */
function memoryRevisions(rows: Row[] = [], pinned = false) {
  dbFake.reset();
  const matches = (row: Row, where: Record<string, unknown>) => Object.entries(where).every(([key, value]) => row[key as keyof Row] === value);
  // The row lookup is the only read that counts references; the other one asks whether a planning pins the revision.
  dbFake.models.EscalaRevision.first.mockImplementation(async ({ where, select }) =>
    Object.hasOwn(select as object, "holidayWorkHours")
      ? (rows.find(row => matches(row, where as Record<string, unknown>)) ?? null)
      : pinned
        ? { id: "origin" }
        : null,
  );
  dbFake.models.EscalaRevision.deleteAndCount.mockImplementation(async ({ where }) => {
    const index = rows.findIndex(row => matches(row, where as Record<string, unknown>));
    if (index >= 0) rows.splice(index, 1);
    return index >= 0 ? 1 : 0;
  });
  return { rows };
}

const replace = (input: Parameters<typeof replaceGroupedAutosave>[1]) => db.transaction(tx => replaceGroupedAutosave(tx, input));

const actor = { tenantId: "tenant-a", userId: "user-a", admin: false };
const base = {
  tenantId: "tenant-a",
  workspaceId: "w",
  status: "DRAFT",
  createdById: "user-a",
  moduleSessionId: null,
  approvedPolicyVersionId: "policy-1",
  holidayWorkHours: 0,
  policyOrigins: 0,
};

/** Mirrors the save path: replace the previous autosave when allowed, then append the new revision. */
async function save(memory: ReturnType<typeof memoryRevisions>, revision: number, now: Date, autosave = true, who = actor) {
  if (autosave) await replace({ actor: who, workspaceId: "w", previousRevision: revision - 1, approvalId: "policy-1", now });
  memory.rows.push({ ...base, id: `r${revision}`, revision, autosave, createdById: who.userId, createdAt: now });
}

describe("agrupamento do salvamento automático", () => {
  it("20 edições seguidas geram uma revisão e a numeração do planejamento continua avançando", async () => {
    const memory = memoryRevisions([{ ...base, id: "r1", revision: 1, autosave: false, createdAt: new Date("2026-12-16T10:00:00Z") }]);
    let now = new Date("2026-12-16T10:01:00Z");
    for (let revision = 2; revision <= 21; revision++) {
      await save(memory, revision, now);
      now = new Date(now.getTime() + 20_000);
    }
    expect(memory.rows.map(row => row.revision)).toEqual([1, 21]);
  });

  it("gerar, aplicar, importar e publicar continuam criando revisão própria", async () => {
    const memory = memoryRevisions([{ ...base, id: "r1", revision: 1, autosave: false, createdAt: new Date("2026-12-16T10:00:00Z") }]);
    await save(memory, 2, new Date("2026-12-16T10:00:10Z"));
    await save(memory, 3, new Date("2026-12-16T10:00:20Z"), false);
    await save(memory, 4, new Date("2026-12-16T10:00:30Z"));
    await save(memory, 5, new Date("2026-12-16T10:00:40Z"));
    expect(memory.rows.map(row => row.revision)).toEqual([1, 2, 3, 5]);
    expect(isAutosaveCandidate({ publish: true, optionCount: 0, status: "DRAFT", approvalChanged: false })).toBe(false);
    expect(isAutosaveCandidate({ publish: false, optionCount: 1, status: "DRAFT", approvalChanged: false })).toBe(false);
    expect(isAutosaveCandidate({ publish: false, optionCount: 0, status: "DRAFT", approvalChanged: true })).toBe(false);
    expect(isAutosaveCandidate({ publish: false, optionCount: 0, status: "DRAFT", approvalChanged: false })).toBe(true);
  });

  it("não agrupa outra pessoa, fora da janela, nem revisão referenciada por horas de feriado ou aprovação", async () => {
    const start = new Date("2026-12-16T10:00:00Z");
    const previous = { ...base, id: "r2", revision: 2, autosave: true, createdAt: start };
    for (const [row, who, now] of [
      [previous, { ...actor, userId: "user-b" }, new Date(start.getTime() + 1000)],
      [previous, actor, new Date(start.getTime() + AUTOSAVE_GROUP_WINDOW_MS + 1)],
      [{ ...previous, holidayWorkHours: 1 }, actor, new Date(start.getTime() + 1000)],
      [{ ...previous, policyOrigins: 1 }, actor, new Date(start.getTime() + 1000)],
      [{ ...previous, status: "PUBLISHED" }, actor, new Date(start.getTime() + 1000)],
      [{ ...previous, approvedPolicyVersionId: "policy-0" }, actor, new Date(start.getTime() + 1000)],
    ] as const) {
      const memory = memoryRevisions([{ ...row }]);
      expect(await replace({ actor: who, workspaceId: "w", previousRevision: 2, approvalId: "policy-1", now })).toBe(false);
      expect(memory.rows).toHaveLength(1);
    }
  });

  it("não substitui a revisão que outro planejamento usa como origem do calendário", async () => {
    const start = new Date("2026-12-16T10:00:00Z");
    const memory = memoryRevisions([{ ...base, id: "r2", revision: 2, autosave: true, createdAt: start }], true);
    expect(await replace({ actor, workspaceId: "w", previousRevision: 2, approvalId: "policy-1", now: new Date(start.getTime() + 1000) })).toBe(false);
    expect(memory.rows).toHaveLength(1);
  });
});
