import { describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { draftRevisionRetention } from "./draft-revision-retention";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const old = new Date("2026-10-01T00:00:00Z"),
  now = new Date("2026-12-16T00:00:00Z");
const row = (revision: number, extra: Partial<{ status: string; autosave: boolean; createdAt: Date; holiday: number; origin: number }> = {}) => ({
  id: `r${revision}`,
  revision,
  status: extra.status ?? "DRAFT",
  autosave: extra.autosave ?? true,
  createdAt: extra.createdAt ?? old,
  holidayWorkHours: extra.holiday ?? 0,
  policyOrigins: extra.origin ?? 0,
});

function database(rows: ReturnType<typeof row>[], calendarOrigin: number | null = null) {
  dbFake.reset();
  const { EscalaImportedTeam, EscalaWorkspace, EscalaRevision } = dbFake.models;
  EscalaImportedTeam.all.mockResolvedValue([{ tenantId: "t", sourceWorkspaceId: "w", sourceRevision: 3 }]);
  EscalaWorkspace.all.mockResolvedValue([{ id: "w", tenantId: "t", revision: 9 }]);
  EscalaRevision.all.mockResolvedValue(rows);
  // The calendar origin lookup carries the JSON path and the revision as raw SQL parameters.
  const pinned = `"{planningCalendarSource,revision}","${calendarOrigin}"`;
  EscalaRevision.first.mockImplementation(async ({ where }) => (JSON.stringify(where).includes(pinned) ? { id: "derived" } : null));
  EscalaRevision.deleteAndCount.mockResolvedValue(1);
  return { deleteMany: EscalaRevision.deleteAndCount };
}

describe("retenção das revisões intermediárias de rascunho", () => {
  const rows = [
    row(1, { autosave: false }), // marco (criação)
    row(2), // intermediária antiga: candidata
    row(3), // equipe importada aponta para ela
    row(4), // base de um marco (5 não é autosave)
    row(5, { autosave: false }), // marco (aplicar proposta)
    row(6, { holiday: 1 }), // horas de feriado
    row(7, { createdAt: new Date("2026-12-15T00:00:00Z") }), // recente
    row(8, { status: "PUBLISHED" }), // publicada
    row(9), // revisão atual
  ];

  it("simula por padrão e lista só o que pode ser apagado", async () => {
    const { deleteMany } = database(rows);
    const result = await draftRevisionRetention(db, { olderThanDays: 30, now });
    expect(result).toMatchObject({ simulated: true, removed: 0 });
    expect(result.candidates.map(candidate => candidate.revision)).toEqual([2]);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("preserva a revisão usada como origem de calendário por outro planejamento", async () => {
    database(rows, 2);
    expect((await draftRevisionRetention(db, { olderThanDays: 30, now })).candidates).toEqual([]);
  });

  it("apaga com --execute conferindo de novo as travas na exclusão", async () => {
    const { deleteMany } = database(rows);
    const result = await draftRevisionRetention(db, { olderThanDays: 30, now, execute: true });
    expect(result).toMatchObject({ simulated: false, removed: 1 });
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "r2", tenantId: "t", autosave: true, status: "DRAFT", holidayWorkHours: { none: {} }, policyOrigins: { none: {} } },
    });
  });

  it("exige um prazo explícito", async () => {
    database(rows);
    await expect(draftRevisionRetention(db, { olderThanDays: 0, now })).rejects.toThrow(/prazo/);
  });
});
