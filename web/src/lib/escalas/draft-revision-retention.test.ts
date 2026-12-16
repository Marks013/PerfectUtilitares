import { describe, expect, it, vi } from "vitest";
import { draftRevisionRetention } from "./draft-revision-retention";

const old = new Date("2026-10-01T00:00:00Z"), now = new Date("2026-12-16T00:00:00Z");
const row = (revision: number, extra: Partial<{ status: string; autosave: boolean; createdAt: Date; holiday: number; origin: number }> = {}) => ({
  id: `r${revision}`, revision, status: extra.status ?? "DRAFT", autosave: extra.autosave ?? true, createdAt: extra.createdAt ?? old,
  _count: { holidayWorkHours: extra.holiday ?? 0, policyOrigins: extra.origin ?? 0 },
});

function database(rows: ReturnType<typeof row>[], calendarOrigin: number | null = null) {
  const deleteMany = vi.fn(async () => ({ count: 1 }));
  const db = {
    escalaImportedTeam: { findMany: vi.fn(async () => [{ tenantId: "t", sourceWorkspaceId: "w", sourceRevision: 3 }]) },
    escalaWorkspace: { findMany: vi.fn(async ({ where }: { where: { id?: unknown } }) => where.id ? [] : [{ id: "w", tenantId: "t", revision: 9 }]) },
    escalaRevision: {
      findMany: vi.fn(async () => rows),
      findFirst: vi.fn(async ({ where }: { where: { AND: [unknown, { input: { equals: number } }] } }) =>
        where.AND[1].input.equals === calendarOrigin ? { id: "derived" } : null),
      deleteMany,
    },
  };
  return { db: db as unknown as Parameters<typeof draftRevisionRetention>[0], deleteMany };
}

describe("retenção das revisões intermediárias de rascunho", () => {
  const rows = [
    row(1, { autosave: false }),                 // marco (criação)
    row(2),                                      // intermediária antiga: candidata
    row(3),                                      // equipe importada aponta para ela
    row(4),                                      // base de um marco (5 não é autosave)
    row(5, { autosave: false }),                 // marco (aplicar proposta)
    row(6, { holiday: 1 }),                      // horas de feriado
    row(7, { createdAt: new Date("2026-12-15T00:00:00Z") }), // recente
    row(8, { status: "PUBLISHED" }),             // publicada
    row(9),                                      // revisão atual
  ];

  it("simula por padrão e lista só o que pode ser apagado", async () => {
    const { db, deleteMany } = database(rows);
    const result = await draftRevisionRetention(db, { olderThanDays: 30, now });
    expect(result).toMatchObject({ simulated: true, removed: 0 });
    expect(result.candidates.map(candidate => candidate.revision)).toEqual([2]);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("preserva a revisão usada como origem de calendário por outro planejamento", async () => {
    const { db } = database(rows, 2);
    expect((await draftRevisionRetention(db, { olderThanDays: 30, now })).candidates).toEqual([]);
  });

  it("apaga com --execute conferindo de novo as travas na exclusão", async () => {
    const { db, deleteMany } = database(rows);
    const result = await draftRevisionRetention(db, { olderThanDays: 30, now, execute: true });
    expect(result).toMatchObject({ simulated: false, removed: 1 });
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "r2", tenantId: "t", autosave: true, status: "DRAFT",
      holidayWorkHours: { none: {} }, policyOrigins: { none: {} } } });
  });

  it("exige um prazo explícito", async () => {
    const { db } = database(rows);
    await expect(draftRevisionRetention(db, { olderThanDays: 0, now })).rejects.toThrow(/prazo/);
  });
});
