/**
 * Catálogo de turnos das Escalas contra o banco real: SQL direto, bloqueios,
 * repetição por conflito, códigos da folha, correções e renumeração. As
 * expectativas foram registradas com o Prisma 7.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { listShiftRegistry, updateTurnoCatalogEntry, deleteTurnoCatalogEntry } from "@/lib/escalas/shift-catalog/catalog-edit";
import { applyCatalogMaintenance, getTurnoCatalogSeal, previewCatalogMaintenance } from "@/lib/escalas/shift-catalog/catalog-maintenance";
import {
  createTurnoCatalogEntry,
  ensureTurnoCatalogMarkings,
  findTurnoCatalogCode,
  findTurnoCatalogMarkings,
  getActiveTurnoCatalogEntry,
  getTurnoCatalogEntry,
  listTrainingCatalogClocks,
  listTurnoCatalog,
  setTurnoCatalogArchived,
  syncTurnoCatalog,
} from "@/lib/escalas/shift-catalog/catalog";
import type { TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { currentTurnoWorkforce } from "@/lib/escalas/shift-catalog/export-workforce";
import { readLatestFpre113Confirmation } from "@/lib/escalas/shift-catalog/payroll-reference-confirmation";
import { applyPayrollReferences, previewPayrollReferences } from "@/lib/escalas/shift-catalog/payroll-reference-copy";
import { buildScheduleReport } from "@/lib/escalas/shift-catalog/schedule-report";
import { getValidatorTurnoClock, listValidatorTurnoClocks, registeredValidatorClocks } from "@/lib/escalas/shift-catalog/validator-registered-clocks";
import { verifyValidatorShiftIntent } from "@/lib/escalas/shift-catalog/validator-swap";
import { readWorkbookCatalog } from "@/lib/escalas/workbook/schedule-workbook-catalog";
import { db, type Transaction } from "@/lib/db";
import { isWriteConflict } from "@/lib/db-errors";
import { openSql } from "./db-test-support";
import { advisoryLock, decemberInput, escalasTenant, expectToWaitForLock, insertWorkspace, seedTenant } from "./db-escalas-support";

const fixture = escalasTenant("escturnos");
const { tenantId, adminId, admin, account, outsider } = fixture;
const uid = (name: string) => `${fixture.slug}-${name}`;
const accessLock = advisoryLock(`escala-access:${tenantId}`);
const catalogLock = advisoryLock("escalas-shift-catalog:global");
const CODIGOS = ["0901", "0902"];
let sql: Awaited<ReturnType<typeof openSql>>;

const inTransaction = <T>(run: (tx: Transaction) => Promise<T>) => db.transaction(run);

// Com o Prisma 7 o adaptador devolvia P2010 aqui e o 409 previsto nunca acontecia.
const expectBusy = (pending: Promise<unknown>, code: string) => expect(pending).rejects.toMatchObject({ status: 409, code });

/** Faz as `failures` primeiras inclusões falharem com conflito de serialização de verdade. A sequência conta apesar do rollback. */
async function withInsertConflicts<T>(failures: number, run: () => Promise<T>) {
  await sql.rows("CREATE SEQUENCE escturnos_conflitos");
  await sql.rows(`CREATE FUNCTION escturnos_conflito() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('escturnos_conflitos') <= TG_ARGV[0]::int THEN RAISE EXCEPTION 'conflito' USING ERRCODE = '40001'; END IF;
      RETURN NEW;
    END $$`);
  await sql.rows(`CREATE TRIGGER escturnos_conflito BEFORE INSERT ON "GlobalShiftCatalogEntry"
    FOR EACH ROW EXECUTE FUNCTION escturnos_conflito('${failures}')`);
  try {
    return await run();
  } finally {
    await sql.rows(`DROP TRIGGER escturnos_conflito ON "GlobalShiftCatalogEntry"`);
    await sql.rows("DROP FUNCTION escturnos_conflito()");
    await sql.rows("DROP SEQUENCE escturnos_conflitos");
  }
}

const marks = (text: string) => text.split(" ") as unknown as TurnoClockMarks;

async function resetCatalog() {
  await sql.rows("BEGIN");
  await sql.rows(`SELECT set_config('escalas.catalog_admin_edit', 'on', true)`);
  await sql.rows(`DELETE FROM "GlobalShiftCatalogEntry"`);
  await sql.rows("COMMIT");
  await sql.rows(`UPDATE "GlobalShiftCatalogSequence" SET "nextCode" = 1500 WHERE "id" = 'global'`);
  await sql.rows(`DELETE FROM "EscalaPayrollShiftReference"`);
  await sql.rows(`DELETE FROM "CodigoJornada" WHERE "codigo" = ANY($1)`, [CODIGOS]);
  await sql.rows(`DELETE FROM "AuditLog" WHERE "entity" IN ('EscalaShiftCodeEdit', 'EscalaFpre113Confirmation')`);
}

const catalog = () =>
  sql.rows<{ code: number; clock: string }>(
    `SELECT "code", concat_ws(' ', "firstIn", "firstOut", "secondIn", "secondOut") AS clock FROM "GlobalShiftCatalogEntry" ORDER BY "code"`,
  );
const nextCode = async () => (await sql.rows<{ n: number }>(`SELECT "nextCode" AS n FROM "GlobalShiftCatalogSequence" WHERE "id" = 'global'`))[0]?.n;

beforeAll(async () => {
  sql = await openSql();
  await resetCatalog();
  await seedTenant(sql, fixture);
  await insertWorkspace(sql, fixture, uid("ws"), decemberInput());
});

afterAll(async () => {
  await resetCatalog();
  await sql.close();
  await db.close();
});

describe("cadastro global de horários", () => {
  const sync = (expectedRevision = 1, actor = admin) =>
    syncTurnoCatalog(actor, { action: "SYNC", confirm: true, sources: [{ workspaceId: uid("ws"), expectedRevision, localShiftIds: ["s"] }] });

  it("registra a partir de uma revisão conferida e bloqueada", async () => {
    await expect(sync(2)).rejects.toMatchObject({ status: 409, code: "TURNO_REVISION_CONFLICT" });
    await expect(sync(1, outsider)).rejects.toMatchObject({ status: 404 });
    const first = await expectToWaitForLock(`SELECT 1 FROM "EscalaWorkspace" WHERE "id" = '${uid("ws")}' FOR UPDATE`, () => sync());
    expect(first).toEqual({ entries: [{ code: 1500, markings: marks("08:00 12:00 00:00 00:00"), name: "08:00 12:00 00:00 00:00" }], createdCount: 1, unchangedCount: 0 });
    expect(await sync()).toMatchObject({ createdCount: 0, unchangedCount: 1 });
    expect(await nextCode()).toBe(1501);
  });

  it("numera sob o bloqueio global, sem repetir código em cadastros concorrentes", async () => {
    const clocks = ["09:00 13:00 14:00 18:24", "09:00 13:00 14:00 17:00", "07:00 11:00 12:00 16:00"];
    const created = await Promise.all(clocks.map(clock => createTurnoCatalogEntry(admin, marks(clock))));
    expect(created.map(entry => entry!.code).sort()).toEqual([1501, 1502, 1503]);
    await expect(createTurnoCatalogEntry(admin, marks(clocks[0]!))).rejects.toMatchObject({ status: 409, code: "TURNO_DUPLICATE" });
    await expect(createTurnoCatalogEntry(account, marks("06:00 10:00 11:00 15:00"))).rejects.toMatchObject({ status: 403 });
    await expectToWaitForLock(catalogLock, () => createTurnoCatalogEntry(admin, marks("10:00 14:00 00:00 00:00")));
    await expectToWaitForLock(accessLock, () => createTurnoCatalogEntry(admin, marks("11:00 15:00 00:00 00:00")));
    expect(await nextCode()).toBe(1506);
    const audits = await sql.rows(`SELECT "metadata" FROM "AuditLog" WHERE "entity" = 'EscalaShiftCatalog' AND "userId" = $1 ORDER BY "createdAt", "id"`, [adminId]);
    expect(audits).toHaveLength(6);
    expect(audits[0]).toEqual({ metadata: { tenantId, createdCodes: [1500], sourceCount: 1 } });
  });

  it("repete a transação inteira no conflito de serialização, até três vezes", async () => {
    let calls = 0;
    const count = async () => {
      calls += 1;
    };
    const recovered = await withInsertConflicts(2, () => createTurnoCatalogEntry(admin, marks("12:00 16:00 00:00 00:00"), count));
    expect([recovered!.code, calls]).toEqual([1506, 3]);
    calls = 0;
    const failure = await withInsertConflicts(10, () => createTurnoCatalogEntry(admin, marks("13:00 17:00 00:00 00:00"), count).catch(error => error));
    expect(isWriteConflict(failure)).toBe(true);
    expect(calls).toBe(3);
  });

  it("garante as marcações dentro da transação de quem chama", async () => {
    const result = await inTransaction(tx => ensureTurnoCatalogMarkings(tx, admin, [marks("13:00 17:00 00:00 00:00"), marks("12:00 16:00 00:00 00:00")]));
    expect(result).toMatchObject({ createdCount: 1, unchangedCount: 1 });
    await expect(
      inTransaction(async tx => {
        await ensureTurnoCatalogMarkings(tx, admin, [marks("14:00 18:00 00:00 00:00")]);
        throw new Error("desfaz");
      }),
    ).rejects.toThrow("desfaz");
    expect(await nextCode()).toBe(1508);
  });

  it("pesquisa por código e horário, pagina e trata curingas como texto", async () => {
    const codes = async (search: string, cursor = 0, limit = 100, activeOnly = false) =>
      (await listTurnoCatalog(admin, search, cursor, limit, activeOnly)).entries.map(entry => entry.code);
    expect(await codes("")).toEqual([1500, 1501, 1502, 1503, 1504, 1505, 1506, 1507]);
    expect(await codes("150", 1504)).toEqual([1505, 1506, 1507]);
    expect(await codes("1503")).toEqual([1503]);
    expect(await codes("09:00-13:00")).toEqual(await codes("09:00 13:00"));
    expect(await codes("09:00 13:00")).toHaveLength(2);
    for (const wildcard of ["%", "_", "\\", "15_3"]) expect(await codes(wildcard)).toEqual([]);
    const page = await listTurnoCatalog(admin, "", 0, 3);
    expect(page).toMatchObject({ nextCursor: "1502", pageSize: 3 });
    expect(page.entries).toHaveLength(3);
  });

  it("arquiva e restaura o mesmo código", async () => {
    expect(await setTurnoCatalogArchived(admin, 1507, true)).toMatchObject({ code: 1507, archived: true });
    expect(await setTurnoCatalogArchived(admin, 1507, true)).toMatchObject({ archived: true });
    const [row] = await sql.rows(
      `SELECT abs(extract(epoch FROM ("archivedAt" - (now() AT TIME ZONE 'UTC')))) < 60 AS recent FROM "GlobalShiftCatalogEntry" WHERE "code" = 1507`,
    );
    expect(row).toEqual({ recent: true });
    await expect(getActiveTurnoCatalogEntry(admin, 1507)).rejects.toMatchObject({ code: "TURNO_ARCHIVED" });
    expect(await findTurnoCatalogMarkings(admin, marks("13:00 17:00 00:00 00:00"))).toEqual({ code: 1507, archived: true });
    expect(await findTurnoCatalogCode(admin, marks("23:00 23:30 00:00 00:00"))).toBeNull();
    expect((await listTurnoCatalog(admin, "", 1506, 10, true)).entries).toEqual([]);
    expect((await listTurnoCatalog(admin, "", 1506, 10, false)).entries).toHaveLength(1);
    await expect(createTurnoCatalogEntry(admin, marks("13:00 17:00 00:00 00:00"))).rejects.toMatchObject({ code: "TURNO_ARCHIVED" });
    await inTransaction(async tx => {
      expect((await listTrainingCatalogClocks(tx)).map(entry => entry.code)).toEqual([1500, 1501, 1502, 1503, 1504, 1505, 1506]);
      expect((await listTrainingCatalogClocks(tx, [1503, 1507, 1500])).map(entry => entry.code)).toEqual([1500, 1503]);
      expect(await listTrainingCatalogClocks(tx, [])).toEqual([]);
    });
    expect((await setTurnoCatalogArchived(admin, 1507, false)).archived).toBeUndefined();
    await expect(getTurnoCatalogEntry(admin, 1999)).rejects.toMatchObject({ status: 404 });
    await expect(setTurnoCatalogArchived(admin, 1999, true)).rejects.toMatchObject({ status: 404 });
  });

  it("monta o relatório de horários e lê a base de pessoal da empresa", async () => {
    expect((await currentTurnoWorkforce(admin)).size).toBe(0);
    const report = await buildScheduleReport(admin, "2026-12", [{ workspaceId: uid("ws"), revision: 1 }]);
    expect(report.sources).toEqual([{ branchCode: "02", branchName: "Synthetic", revision: 1, published: false }]);
    expect(report.changes[0]).toMatchObject({ registration: "0001", code: "1500", clock: "08:00-12:00" });
  });
});

describe("códigos da folha", () => {
  const copy = async (fpre113?: string, supplements: { code: string; markings: string }[] = []) => {
    const preview = await previewPayrollReferences(admin, supplements, !fpre113 && !supplements.length, fpre113);
    return { preview, apply: () => applyPayrollReferences(admin, supplements, !fpre113 && !supplements.length, preview.previewId, fpre113) };
  };

  it("copia do Validador uma vez, sob o bloqueio da origem", async () => {
    await sql.rows(
      `INSERT INTO "CodigoJornada" ("id", "codigo", "horariosOriginal", "horariosNormalizado", "updatedAt")
       VALUES ($1, '0901', '06:00 12:00', '06:00 12:00 00:00 00:00', now()), ($2, '0902', '13:00 19:00', '13:00 19:00 00:00 00:00', now())`,
      [uid("cj1"), uid("cj2")],
    );
    const { preview, apply } = await copy();
    expect(preview.additions.filter(row => row.code === 901 || row.code === 902).map(row => row.code)).toEqual([901, 902]);
    const writer = await openSql();
    await writer.rows("BEGIN");
    await writer.rows(`LOCK TABLE "CodigoJornada" IN ROW EXCLUSIVE MODE`);
    await expectBusy(apply(), "TURNO_VALIDATOR_BUSY");
    await writer.rows("ROLLBACK");
    await writer.close();
    await expect(applyPayrollReferences(admin, [], true, "0".repeat(64))).rejects.toMatchObject({ code: "TURNO_PAYROLL_COPY_STALE" });
    expect(await apply()).toEqual({ copied: preview.additions.length, skipped: preview.rejected.length });
    await expect(apply()).rejects.toMatchObject({ code: "TURNO_PAYROLL_COPY_STALE" });
    await expect(previewPayrollReferences(account, [], true)).rejects.toMatchObject({ status: 403 });
  });

  it("guarda a conferência do FPRE113 por empresa e a relê pelo caminho do JSON", async () => {
    const file = "codigo;horarios\n1500;08:00 12:00 00:00 00:00\n0903;14:00 20:00";
    const { preview, apply } = await copy(file);
    expect(preview.confirmedEscalaCodes).toEqual([1500]);
    expect(await apply()).toEqual({ copied: 1, skipped: 0, confirmed: 1 });
    const confirmation = await readLatestFpre113Confirmation(tenantId);
    expect([...confirmation!.markingsByCode]).toEqual([[1500, "08:00 12:00 00:00 00:00"]]);
    expect(await readLatestFpre113Confirmation(fixture.foreignTenantId)).toBeUndefined();
  });

  it("entrega os códigos gravados por horário e por duração", async () => {
    expect(await getValidatorTurnoClock(903)).toEqual({
      code: 903,
      name: "14:00 20:00 00:00 00:00",
      markings: marks("14:00 20:00 00:00 00:00"),
      fromValidator: true,
      validatorCodeText: "0903",
    });
    expect(await getValidatorTurnoClock(1200)).toBeNull();
    const sixHours = (await listValidatorTurnoClocks(360)).map(entry => entry.code).filter(code => code > 900 && code < 904);
    expect(sixHours).toEqual([903, 902, 901]);
    const registered = await registeredValidatorClocks([marks("06:00 12:00 00:00 00:00"), marks("15:00 21:00 00:00 00:00")]);
    expect([...registered]).toEqual([["06:00|12:00|00:00|00:00", { code: 901, validatorCodeText: "0901" }]]);
  });

  it("confere a escolha com o registro travado sem esperar pela cópia", async () => {
    const intent = { employeeId: "person", code: 901, markings: marks("06:00 12:00 00:00 00:00") };
    await inTransaction(tx => verifyValidatorShiftIntent(tx, intent));
    await expect(inTransaction(tx => verifyValidatorShiftIntent(tx, { ...intent, markings: marks("07:00 13:00 00:00 00:00") }))).rejects.toMatchObject({
      code: "TURNO_VALIDATOR_CHANGED",
    });
    const writer = await openSql();
    await writer.rows("BEGIN");
    await writer.rows(`LOCK TABLE "EscalaPayrollShiftReference" IN EXCLUSIVE MODE`);
    await expectBusy(inTransaction(tx => verifyValidatorShiftIntent(tx, intent)), "TURNO_VALIDATOR_BUSY");
    await writer.rows("ROLLBACK");
    await writer.close();
  });

  it("casa as marcações da planilha com a folha antes do catálogo", async () => {
    const clocks = ["06:00 12:00 00:00 00:00", "09:00 13:00 14:00 18:24", "16:00 22:00 00:00 00:00"].map(marks);
    const found = await readWorkbookCatalog(new Map(clocks.map(clock => [clock.join("|"), clock])));
    expect([...found]).toEqual([
      [clocks[0]!.join("|"), { code: 901, archived: false }],
      [clocks[1]!.join("|"), { code: 1501, archived: false }],
    ]);
  });
});

describe("correção e exclusão de códigos", () => {
  const entry = async (code: number) => (await listShiftRegistry(admin, "", "ALL", code - 1)).entries[0]!;

  it("lista folha e catálogo juntos", async () => {
    const page = await listShiftRegistry(admin, "09", "ALL", 0);
    expect(page.entries.map(item => [item.code, item.source])).toEqual(expect.arrayContaining([[901, "PAYROLL"], [1501, "CATALOG"]]));
    await expect(listShiftRegistry(account, "", "ALL", 0)).rejects.toMatchObject({ status: 403 });
  });

  it("troca código e horário no lugar e avança a sequência", async () => {
    const before = await entry(1505);
    const updated = await updateTurnoCatalogEntry(admin, { code: 1505, nextCode: 1600, markings: marks("11:00 14:00 00:00 00:00"), expectedMarkings: before.markings });
    expect(updated).toEqual({ code: 1600, markings: marks("11:00 14:00 00:00 00:00"), source: "CATALOG" });
    expect(await nextCode()).toBe(1601);
    expect((await catalog()).at(-1)).toEqual({ code: 1600, clock: "660 840 0 0" });
    await expect(
      updateTurnoCatalogEntry(admin, { code: 1600, nextCode: 1600, markings: before.markings, expectedMarkings: before.markings }),
    ).rejects.toMatchObject({ code: "TURNO_CATALOG_STALE" });
    await expect(
      updateTurnoCatalogEntry(admin, { code: 1600, nextCode: 1501, markings: updated.markings, expectedMarkings: updated.markings }),
    ).rejects.toMatchObject({ code: "TURNO_CODE_IN_USE" });
    await expect(
      updateTurnoCatalogEntry(admin, { code: 1600, nextCode: 1600, markings: marks("14:00 20:00 00:00 00:00"), expectedMarkings: updated.markings }),
    ).rejects.toMatchObject({ code: "TURNO_DUPLICATE" });

    const payroll = await updateTurnoCatalogEntry(admin, { code: 903, nextCode: 905, markings: marks("14:00 20:30 00:00 00:00"), expectedMarkings: marks("14:00 20:00 00:00 00:00") });
    expect(payroll).toMatchObject({ code: 905, source: "PAYROLL" });
    expect(await sql.rows(`SELECT "code", "markings" FROM "EscalaPayrollShiftReference" WHERE "code" IN (903, 905)`)).toEqual([
      { code: 905, markings: "14:00 20:30 00:00 00:00" },
    ]);
  });

  it("não apaga o que está em uso, não espera outra gravação e apaga o que sobrou", async () => {
    const used = await entry(1500);
    await expect(deleteTurnoCatalogEntry(admin, { code: 1500, expectedMarkings: used.markings })).rejects.toMatchObject({ code: "TURNO_IN_USE" });
    const free = await entry(1600);
    const writer = await openSql();
    await writer.rows("BEGIN");
    await writer.rows(`LOCK TABLE "EscalaWorkspace" IN ROW EXCLUSIVE MODE`);
    await expectBusy(deleteTurnoCatalogEntry(admin, { code: 1600, expectedMarkings: free.markings }), "TURNO_MAINTENANCE_BUSY");
    await writer.rows("ROLLBACK");
    await writer.close();
    expect(await deleteTurnoCatalogEntry(admin, { code: 1600, expectedMarkings: free.markings })).toEqual({ code: 1600 });
    expect(await deleteTurnoCatalogEntry(admin, { code: 905, expectedMarkings: marks("14:00 20:30 00:00 00:00") })).toEqual({ code: 905 });
    expect((await catalog()).map(row => row.code)).not.toContain(1600);
    expect(await sql.rows(`SELECT "entityId" FROM "AuditLog" WHERE "entity" = 'EscalaShiftCodeDelete' AND "userId" = $1 ORDER BY "entityId"`, [adminId])).toEqual([
      { entityId: "1600" },
      { entityId: "905" },
    ]);
  });
});

describe("manutenção do catálogo", () => {
  it("renumera em permutação com a restrição adiada e recusa prévia velha", async () => {
    expect(await getTurnoCatalogSeal()).toBeNull();
    const preview = await previewCatalogMaintenance(admin, "BY_TIME");
    expect(preview.blockedReason).toBeNull();
    expect(preview.changes.length).toBeGreaterThan(1);
    expect((await previewCatalogMaintenance(admin, "BY_TIME")).previewId).toBe(preview.previewId);
    await expect(applyCatalogMaintenance(admin, "BY_TIME", "0".repeat(64))).rejects.toMatchObject({ code: "TURNO_MAINTENANCE_STALE" });
    const before = await catalog();
    const applied = await expectToWaitForLock(catalogLock, () => applyCatalogMaintenance(admin, "BY_TIME", preview.previewId));
    expect(applied).toEqual({ changedCount: preview.changes.length });
    const after = await catalog();
    const expected = new Map(before.map(row => [row.clock, row.code]));
    for (const change of preview.changes) {
      const clock = change.markings.map(value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))).join(" ");
      expected.set(clock, change.nextCode!);
    }
    expect(new Map(after.map(row => [row.clock, row.code]))).toEqual(expected);
  });

  it("exclui só os horários sem uso", async () => {
    const before = (await catalog()).length;
    const preview = await previewCatalogMaintenance(admin, "DELETE_UNUSED");
    expect(preview.blockedReason).toBeNull();
    expect(preview.changes.length).toBeGreaterThan(0);
    expect(await applyCatalogMaintenance(admin, "DELETE_UNUSED", preview.previewId)).toEqual({ changedCount: preview.changes.length });
    const remaining = await catalog();
    expect(remaining).toHaveLength(before - preview.changes.length);
    expect(remaining.map(row => row.clock)).toContain("480 720 0 0");
  });
});
