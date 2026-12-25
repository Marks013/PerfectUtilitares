import { randomUUID } from "node:crypto";
import { and, db, or, type DatabaseExecutor, type Transaction } from "@/lib/db";
import { isWriteConflict, requireRecord } from "@/lib/db-errors";
import { textArray } from "@/lib/db-sql";
import { getEscala } from "../workspace/service-read";
import { parseEscalaInput } from "../workspace/service-shared";
import { lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { isAdministrativeEscalaSector } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { isPayrollPeriod, planningCompetence } from "../calendar/planning-calendar";
import type { EscalaInput } from "../types";
import type { TurnoCatalogEntryDto, TurnoCatalogPageDto, TurnoCatalogSyncRequest, TurnoCatalogSyncSource, TurnoCatalogSyncResult } from "./contracts";
import {
  allocateInitialCatalog,
  appendCatalogEntries,
  clockMinutes,
  fitsTurnoWorkBlockLimit,
  markingsFromShift,
  minutesClock,
  markingKey,
  readTurnoClockMarks,
  TURNO_WORK_BLOCK_LIMIT_CLOCK,
  turnoClockMealIssue,
} from "./domain";
import { requirePayrollReferenceCutoverComplete } from "./payroll-reference-cutover";

type CatalogRow = {
  code: number;
  firstIn: number;
  firstOut: number;
  secondIn: number;
  secondOut: number;
  archivedAt?: Date | null;
};

const clockColumns = ["code", "firstIn", "firstOut", "secondIn", "secondOut", "archivedAt"] as const;
const sequenceId = "global";

/** Tenant writes take the access lock first, then serialize shared catalog changes here. */
export async function lockGlobalTurnoCatalog(tx: Transaction) {
  const key = "escalas-shift-catalog:global";
  await tx.execute(tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.affectedCount().build());
}

function rowMarkings(row: CatalogRow) {
  const marks = [row.firstIn, row.firstOut, row.secondIn, row.secondOut].map(minutesClock);
  if (marks.some(value => value === null)) throw new EscalaError(500, "TURNO_CATALOG_CORRUPT", "O catálogo contém um horário inválido.");
  return marks as [string, string, string, string];
}

function toEntry(row: CatalogRow): TurnoCatalogEntryDto {
  const markings = rowMarkings(row);
  return { code: row.code, markings, name: markings.join(" "), ...(row.archivedAt ? { archived: true as const } : {}) };
}

function toMinutes(markings: TurnoCatalogEntryDto["markings"]) {
  return markings.map(value => clockMinutes(value) as number) as [number, number, number, number];
}

async function withTransactionRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= 2 || !isWriteConflict(error)) throw error;
    }
  }
}

export async function listTurnoCatalog(
  _actor: EscalaActor,
  search: string,
  cursor: number,
  requestedLimit: number,
  activeOnly = false,
): Promise<TurnoCatalogPageDto> {
  const pageSize = Math.min(100, Math.max(1, requestedLimit));
  const typed = search.trim().slice(0, 48);
  const normalized = /^\d{2}:\d{2}[\s/–—-]/u.test(typed) ? typed.replace(/\s*[/–—-]\s*|\s+/gu, " ") : typed;
  const query = normalized.replace(/[\\%_]/g, "\\$&");
  const pattern = `%${query}%`;
  const rows = await db.query(
    db.raw.sql`
    SELECT "code", "firstIn", "firstOut", "secondIn", "secondOut", "archivedAt"
    FROM "GlobalShiftCatalogEntry"
    WHERE "code" > ${cursor}
      AND (NOT ${activeOnly} OR "archivedAt" IS NULL)
      AND (
        ${query} = ''
        OR CAST("code" AS TEXT) ILIKE ${pattern} ESCAPE E'\\\\'
        OR (
          LPAD(("firstIn" / 60)::TEXT, 2, '0') || ':' || LPAD(("firstIn" % 60)::TEXT, 2, '0') || ' ' ||
          LPAD(("firstOut" / 60)::TEXT, 2, '0') || ':' || LPAD(("firstOut" % 60)::TEXT, 2, '0') || ' ' ||
          LPAD(("secondIn" / 60)::TEXT, 2, '0') || ':' || LPAD(("secondIn" % 60)::TEXT, 2, '0') || ' ' ||
          LPAD(("secondOut" / 60)::TEXT, 2, '0') || ':' || LPAD(("secondOut" % 60)::TEXT, 2, '0')
        ) ILIKE ${pattern} ESCAPE E'\\\\'
      )
    ORDER BY "code" ASC
    LIMIT ${pageSize + 1}
  `
      .returnsRow({
        code: "pg/int4@1",
        firstIn: "pg/int4@1",
        firstOut: "pg/int4@1",
        secondIn: "pg/int4@1",
        secondOut: "pg/int4@1",
        archivedAt: { codecId: "pg/timestamp-date@1", nullable: true },
      })
      .build(),
  );
  const hasMore = rows.length > pageSize;
  const entries = rows.slice(0, pageSize).map(toEntry);
  return { entries, nextCursor: hasMore ? String(entries.at(-1)?.code ?? "") : null, pageSize };
}

export async function getTurnoCatalogEntry(_actor: EscalaActor, code: number, executor: DatabaseExecutor = db): Promise<TurnoCatalogEntryDto> {
  const row = await executor.orm.public.GlobalShiftCatalogEntry.select(...clockColumns).first({ code });
  if (!row) throw new EscalaError(404, "TURNO_NOT_FOUND", "O código de turno não existe no catálogo global.");
  return toEntry(row);
}

export async function getActiveTurnoCatalogEntry(actor: EscalaActor, code: number, executor?: DatabaseExecutor) {
  const entry = await getTurnoCatalogEntry(actor, code, executor);
  if (entry.archived) throw new EscalaError(409, "TURNO_ARCHIVED", "Este turno está arquivado. Restaure o mesmo código antes de uma nova atribuição.");
  return entry;
}

/** Small ordered lookup for an administrator editing an existing training link. */
export async function listTrainingCatalogClocks(executor: DatabaseExecutor, codes?: number[]) {
  if (codes && !codes.length) return [];
  const active = executor.orm.public.GlobalShiftCatalogEntry.where({ archivedAt: null })
    .select(...clockColumns)
    .orderBy(entry => entry.code.asc());
  // Without codes the editor needs every active clock: a fixed cap would hide the newest ones.
  const rows = await (codes ? active.where(entry => entry.code.in(codes)).limit(codes.length) : active).all();
  return rows.map(toEntry);
}

export async function findTurnoCatalogMarkings(
  _actor: EscalaActor,
  markings: TurnoCatalogEntryDto["markings"],
  executor: DatabaseExecutor = db,
): Promise<{ code: number; archived: boolean } | null> {
  const [firstIn, firstOut, secondIn, secondOut] = toMinutes(markings);
  const row = await executor.orm.public.GlobalShiftCatalogEntry.select("code", "archivedAt").first({ firstIn, firstOut, secondIn, secondOut });
  return row ? { code: row.code, archived: Boolean(row.archivedAt) } : null;
}

export async function findTurnoCatalogCode(actor: EscalaActor, markings: TurnoCatalogEntryDto["markings"]): Promise<number | null> {
  return (await findTurnoCatalogMarkings(actor, markings))?.code ?? null;
}

async function writeCatalogMarkings(
  tx: Transaction,
  actor: EscalaActor,
  markings: readonly TurnoCatalogEntryDto["markings"][],
  options: { rejectExisting?: true; sourceMonths?: string[]; sourceCount?: number; payrollSource?: boolean } = {},
): Promise<TurnoCatalogSyncResult> {
  const candidates = new Map(markings.map(value => [markingKey(value), value]));
  if (candidates.size === 0 || [...candidates.values()].some(value => !readTurnoClockMarks(value.join(" ")))) {
    throw new EscalaError(422, "TURNO_INVALID_MARKINGS", "Informe marcações válidas na ordem: entrada, saída, retorno e saída final.");
  }
  const orm = tx.orm.public;
  await lockGlobalTurnoCatalog(tx);
  await orm.GlobalShiftCatalogSequence.createAndCount([{ id: sequenceId, nextCode: 1500 }], { onConflict: "skip" });

  const existing = (
    await orm.GlobalShiftCatalogEntry.select(...clockColumns)
      .orderBy(entry => entry.code.asc())
      .all()
  ).map(toEntry);
  const sequence = await orm.GlobalShiftCatalogSequence.select("nextCode").first({ id: sequenceId });
  const nextCode = Math.max(
    sequence?.nextCode ?? 1500,
    existing.reduce((max, row) => Math.max(max, row.code + 1), 1500),
  );
  const isInitial = existing.length === 0 && nextCode === 1500;
  if (isInitial && (options.payrollSource || options.sourceMonths?.some(month => month !== "2026-12"))) {
    throw new EscalaError(409, "TURNO_INITIAL_DECEMBER_REQUIRED", "O primeiro cadastro deve usar referências aceitas de dezembro de 2026.");
  }

  const existingByKey = new Map(existing.map(entry => [markingKey(entry.markings), entry]));
  for (const key of candidates.keys()) {
    const known = existingByKey.get(key);
    if (known?.archived)
      throw new EscalaError(409, "TURNO_ARCHIVED", `Estas marcações pertencem ao turno arquivado ${known.code}. Restaure esse código no catálogo.`);
    if (known && options.rejectExisting) throw new EscalaError(409, "TURNO_DUPLICATE", `Estas marcações já existem no turno ${known.code}.`);
  }
  const newMarkings = [...candidates].filter(([key]) => !existingByKey.has(key)).map(([, value]) => value.join(" "));
  if (newMarkings.length) {
    requirePayrollReferenceCutoverComplete();
    const existingPayrollReference = await orm.EscalaPayrollShiftReference.where(reference => reference.markings.in(newMarkings))
      .select("code")
      .first();
    if (existingPayrollReference)
      throw new EscalaError(
        409,
        "TURNO_PAYROLL_REFERENCE_EXISTS",
        `Estas marcações já têm o código da folha ${String(existingPayrollReference.code).padStart(4, "0")} em Escalas. Não cadastre um código novo.`,
      );
  }
  const all = isInitial ? allocateInitialCatalog([...candidates.values()]) : appendCatalogEntries(existing, [...candidates.values()], nextCode);
  const created = all.filter(entry => !existingByKey.has(markingKey(entry.markings)));
  const overLimit = created.find(entry => !fitsTurnoWorkBlockLimit(entry.markings));
  if (overLimit) {
    throw new EscalaError(
      422,
      "TURNO_WORK_BLOCK_LIMIT",
      `O horário ${overLimit.markings.join(" ")} tem um período de trabalho acima do máximo de ${TURNO_WORK_BLOCK_LIMIT_CLOCK}. Divida o período com uma pausa ou reduza o horário.`,
    );
  }
  const mealFailure = created.map(entry => ({ entry, issue: turnoClockMealIssue(entry.markings) })).find(item => item.issue);
  if (mealFailure) throw new EscalaError(422, "TURNO_MEAL_MINIMUM", `Horário ${mealFailure.entry.markings.join(" ")}: ${mealFailure.issue}`);
  const nextSequence = created.reduce((next, entry) => Math.max(next, entry.code + 1), nextCode);
  if (nextSequence > 2_000_000_001) throw new EscalaError(409, "TURNO_CODE_LIMIT", "O catálogo atingiu o limite de códigos de turno.");
  for (const entry of created) {
    const [firstIn, firstOut, secondIn, secondOut] = toMinutes(entry.markings);
    await orm.GlobalShiftCatalogEntry.create({
      id: randomUUID(),
      code: entry.code,
      firstIn,
      firstOut,
      secondIn,
      secondOut,
    });
  }
  if (created.length > 0) {
    await orm.AuditLog.create({
      userId: actor.userId,
      action: "UPDATE",
      entity: "EscalaShiftCatalog",
      entityId: sequenceId,
      metadata: { tenantId: actor.tenantId, createdCodes: created.map(entry => entry.code), sourceCount: options.sourceCount ?? 0 },
    });
  }
  requireRecord(await orm.GlobalShiftCatalogSequence.where({ id: sequenceId }).updateFirst({ nextCode: nextSequence, updatedAt: new Date() }));
  return {
    entries: all.filter(entry => candidates.has(markingKey(entry.markings))).sort((a, b) => a.code - b.code),
    createdCount: created.length,
    unchangedCount: candidates.size - created.length,
  };
}

/** Import caller holds the company access lock and verifies the draft revision before registering approved clocks. */
export async function ensureTurnoCatalogMarkings(
  tx: Transaction,
  actor: EscalaActor,
  markings: readonly TurnoCatalogEntryDto["markings"][],
): Promise<TurnoCatalogSyncResult> {
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
  return markings.length ? writeCatalogMarkings(tx, actor, markings) : { entries: [], createdCount: 0, unchangedCount: 0 };
}

/** `authorize` replaces the administrator check for a caller that proved its own, narrower right (a branch clock for one person). */
export async function createTurnoCatalogEntry(actor: EscalaActor, markings: TurnoCatalogEntryDto["markings"], authorize?: (tx: Transaction) => Promise<void>) {
  return withTransactionRetry(() =>
    db.transaction(async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      if (authorize) await authorize(tx);
      else await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      return (await writeCatalogMarkings(tx, actor, [markings], { rejectExisting: true })).entries[0];
    }),
  );
}

export async function setTurnoCatalogArchived(actor: EscalaActor, code: number, archived: boolean) {
  return withTransactionRetry(() =>
    db.transaction(async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      await lockGlobalTurnoCatalog(tx);
      const entry = await getTurnoCatalogEntry(actor, code, tx);
      if (Boolean(entry.archived) === archived) return entry;
      const [updated] = await tx.orm.public.GlobalShiftCatalogEntry.where({ code })
        .select(...clockColumns)
        .updateAll({ archivedAt: archived ? new Date() : null });
      const row = requireRecord(updated);
      await tx.orm.public.AuditLog.create({
        userId: actor.userId,
        action: "UPDATE",
        entity: "EscalaShiftCatalog",
        entityId: sequenceId,
        metadata: { tenantId: actor.tenantId, code, archived },
      });
      return toEntry(row);
    }),
  );
}

function administrativeOnlyShiftIds(input: EscalaInput): ReadonlySet<string> {
  const administrative = new Set<string>(),
    usable = new Set<string>();
  const people = new Map(input.employees.map(person => [person.id, person]));
  for (const person of people.values()) {
    const set = isAdministrativeEscalaSector(person.sector) ? administrative : usable;
    for (const id of [
      ...person.shiftIds,
      ...(person.originalShiftIds ?? []),
      ...(person.manualShiftBaseIds ?? []),
      ...(person.manualShiftOverrides ?? []).map(choice => choice.shiftId),
      ...Object.values(person.manualShiftByDate ?? {}),
      person.fixedImportedShiftId,
    ]) {
      if (id) set.add(id);
    }
  }
  for (const day of input.assignments) {
    const person = people.get(day.employeeId);
    if (person && day.kind === "WORK" && day.shiftId) {
      (isAdministrativeEscalaSector(person.sector) ? administrative : usable).add(day.shiftId);
    }
  }
  // Explicit standalone references and references shared with an operational sector remain available.
  return new Set([...administrative].filter(id => !usable.has(id)));
}

export async function syncTurnoCatalog(actor: EscalaActor, request: TurnoCatalogSyncRequest): Promise<TurnoCatalogSyncResult> {
  await requireEscalaCapability(actor, "settings.manage");
  if (!request.confirm || request.sources.length === 0) {
    throw new EscalaError(400, "TURNO_CONFIRMATION_REQUIRED", "Confirme a inclusão explícita dos horários selecionados no catálogo da empresa.");
  }
  const workspaceIds = [...new Set(request.sources.map((source: TurnoCatalogSyncSource) => source.workspaceId))].sort();
  const workspaces = new Map(await Promise.all(workspaceIds.map(async id => [id, await getEscala(actor, id)] as const)));
  for (const source of request.sources) {
    const workspace = workspaces.get(source.workspaceId);
    if (!workspace) throw new EscalaError(404, "ESCALA_NOT_FOUND", "Uma das referências selecionadas não existe nesta empresa.");
    if (workspace.revision !== source.expectedRevision)
      throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "A revisão mudou. Atualize as referências antes de cadastrar os turnos.");
    if (!workspace.canEdit) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Você não possui permissão para cadastrar turnos desta filial.");
  }

  return withTransactionRetry(() =>
    db.transaction(async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      const lockedWorkspaces = await tx.query(
        tx.raw.sql`
      SELECT "id", "revision"
      FROM "EscalaWorkspace"
      WHERE "tenantId" = ${actor.tenantId} AND "id" = ANY(${textArray(workspaceIds)}::text[])
      ORDER BY "id" ASC
      FOR UPDATE
    `
          .returnsRow({ id: "pg/text@1", revision: "pg/int4@1" })
          .build(),
      );
      const revisionByWorkspace = new Map(lockedWorkspaces.map(row => [row.id, row.revision]));
      if (workspaceIds.some(id => !revisionByWorkspace.has(id))) {
        throw new EscalaError(404, "ESCALA_NOT_FOUND", "Uma das referências selecionadas não existe nesta empresa.");
      }

      const versions = await tx.orm.public.EscalaRevision.where(version =>
        and(
          version.tenantId.eq(actor.tenantId),
          or(...request.sources.map(source => and(version.workspaceId.eq(source.workspaceId), version.revision.eq(source.expectedRevision)))),
        ),
      )
        .select("workspaceId", "revision", "input")
        .all();
      const inputByRevision = new Map(versions.map(version => [`${version.workspaceId}:${version.revision}`, version.input]));

      const candidates = new Map<string, TurnoCatalogEntryDto["markings"]>();
      const sourceMonths: string[] = [];
      let payrollSource = false;
      for (const source of request.sources) {
        if (revisionByWorkspace.get(source.workspaceId) !== source.expectedRevision) {
          throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "A revisão mudou. Atualize as referências antes de cadastrar os turnos.");
        }
        const stored = inputByRevision.get(`${source.workspaceId}:${source.expectedRevision}`);
        if (stored === undefined) throw new EscalaError(404, "ESCALA_REVISION_NOT_FOUND", "A revisão selecionada não existe nesta empresa.");
        const input = parseEscalaInput(stored);
        const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
        const selected = new Set(source.localShiftIds);
        if (selected.size !== source.localShiftIds.length) throw new EscalaError(400, "TURNO_INVALID_SELECTION", "A seleção contém um turno repetido.");
        const ignored = administrativeOnlyShiftIds(input);
        const allowed = [...selected].filter(id => !ignored.has(id));
        if (allowed.length) {
          const payroll = isPayrollPeriod(input);
          payrollSource ||= payroll;
          sourceMonths.push((payroll ? planningCompetence(input) : input.visibleMonth) ?? input.startDate.slice(0, 7));
        }
        for (const id of allowed) {
          const shift = shifts.get(id);
          if (!shift) throw new EscalaError(404, "TURNO_REFERENCE_NOT_FOUND", "Um dos horários selecionados não pertence à revisão.");
          const result = markingsFromShift(shift);
          if (!result.ok) throw new EscalaError(422, `TURNO_${result.reason}`, "Um dos horários não pode ser representado pelas quatro marcações da folha.");
          candidates.set(markingKey(result.markings), result.markings);
        }
      }
      if (candidates.size === 0) throw new EscalaError(422, "TURNO_EMPTY_SELECTION", "Selecione pelo menos um horário representável.");

      return writeCatalogMarkings(tx, actor, [...candidates.values()], { sourceMonths, sourceCount: request.sources.length, payrollSource });
    }),
  );
}
