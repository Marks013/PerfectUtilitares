import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getEscala, parseEscalaInput } from "../service";
import { lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access";
import { isAdministrativeEscalaSector } from "../eligibility";
import { EscalaError } from "../errors";
import { isPayrollPeriod, planningCompetence } from "../planning-calendar";
import type { EscalaInput } from "../types";
import type { TurnoCatalogEntryDto, TurnoCatalogPageDto, TurnoCatalogSyncRequest, TurnoCatalogSyncSource, TurnoCatalogSyncResult } from "./contracts";
import { allocateInitialCatalog, appendCatalogEntries, clockMinutes, fitsTurnoWorkBlockLimit, markingsFromShift, minutesClock, markingKey, readTurnoClockMarks, TURNO_WORK_BLOCK_LIMIT_CLOCK, turnoClockMealIssue } from "./domain";
import type { TurnoSelectionPayload } from "./selection-export";
import { requirePayrollReferenceCutoverComplete } from "./payroll-reference-cutover";
import { readLatestFpre113Confirmation } from "./payroll-reference-confirmation";
import { storeTurnoExportCheckpoints, type TurnoIssuedFormat, type TurnoIssueLine } from "./export-checkpoints";

type CatalogRow = {
  code: number;
  firstIn: number;
  firstOut: number;
  secondIn: number;
  secondOut: number;
  archivedAt?: Date | null;
};

const clockColumns = { code: true, firstIn: true, firstOut: true, secondIn: true, secondOut: true, archivedAt: true } as const;
const sequenceId = "global";

/** Tenant writes take the access lock first, then serialize shared catalog changes here. */
export async function lockGlobalTurnoCatalog(tx: Prisma.TransactionClient) {
  const key = "escalas-shift-catalog:global";
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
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
  return markings.map(value => (clockMinutes(value) as number)) as [number, number, number, number];
}

function retryableTransaction(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error
    && ["P2034", "40001", "40P01"].includes(String(error.code)));
}

async function withTransactionRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await operation(); }
    catch (error) {
      if (attempt >= 2 || !retryableTransaction(error)) throw error;
    }
  }
}

export async function listTurnoCatalog(_actor: EscalaActor, search: string, cursor: number, requestedLimit: number, activeOnly = false): Promise<TurnoCatalogPageDto> {
  const pageSize = Math.min(100, Math.max(1, requestedLimit));
  const typed = search.trim().slice(0, 48);
  const normalized = /^\d{2}:\d{2}[\s/–—-]/u.test(typed) ? typed.replace(/\s*[/–—-]\s*|\s+/gu, " ") : typed;
  const query = normalized.replace(/[\\%_]/g, "\\$&");
  const pattern = `%${query}%`;
  const rows = await prisma.$queryRaw<CatalogRow[]>`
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
  `;
  const hasMore = rows.length > pageSize;
  const entries = rows.slice(0, pageSize).map(toEntry);
  return { entries, nextCursor: hasMore ? String(entries.at(-1)?.code ?? "") : null, pageSize };
}

export async function getTurnoCatalogEntry(_actor: EscalaActor, code: number, db: Pick<Prisma.TransactionClient, "globalShiftCatalogEntry"> = prisma): Promise<TurnoCatalogEntryDto> {
  const row = await db.globalShiftCatalogEntry.findUnique({
    where: { code },
    select: clockColumns,
  });
  if (!row) throw new EscalaError(404, "TURNO_NOT_FOUND", "O código de turno não existe no catálogo global.");
  return toEntry(row);
}

export async function getActiveTurnoCatalogEntry(actor: EscalaActor, code: number, db?: Pick<Prisma.TransactionClient, "globalShiftCatalogEntry">) {
  const entry = await getTurnoCatalogEntry(actor, code, db);
  if (entry.archived) throw new EscalaError(409, "TURNO_ARCHIVED", "Este turno está arquivado. Restaure o mesmo código antes de uma nova atribuição.");
  return entry;
}

/** Small ordered lookup for an administrator editing an existing training link. */
export async function listTrainingCatalogClocks(db: Pick<Prisma.TransactionClient, "globalShiftCatalogEntry">, codes?: number[]) {
  if (codes && !codes.length) return [];
  const rows = await db.globalShiftCatalogEntry.findMany({
    where: { archivedAt: null, ...(codes ? { code: { in: codes } } : {}) },
    select: clockColumns, orderBy: { code: "asc" }, take: codes ? codes.length : 500,
  });
  return rows.map(toEntry);
}

export async function findTurnoCatalogMarkings(
  _actor: EscalaActor,
  markings: TurnoCatalogEntryDto["markings"],
  db: Pick<Prisma.TransactionClient, "globalShiftCatalogEntry"> = prisma,
): Promise<{ code: number; archived: boolean } | null> {
  const [firstIn, firstOut, secondIn, secondOut] = toMinutes(markings);
  const row = await db.globalShiftCatalogEntry.findUnique({
    where: { firstIn_firstOut_secondIn_secondOut: { firstIn, firstOut, secondIn, secondOut } },
    select: { code: true, archivedAt: true },
  });
  return row ? { code: row.code, archived: Boolean(row.archivedAt) } : null;
}

export async function findTurnoCatalogCode(actor: EscalaActor, markings: TurnoCatalogEntryDto["markings"]): Promise<number | null> {
  return (await findTurnoCatalogMarkings(actor, markings))?.code ?? null;
}

async function writeCatalogMarkings(
  tx: Prisma.TransactionClient,
  actor: EscalaActor,
  markings: readonly TurnoCatalogEntryDto["markings"][],
  options: { rejectExisting?: true; sourceMonths?: string[]; sourceCount?: number; payrollSource?: boolean } = {},
): Promise<TurnoCatalogSyncResult> {
  const candidates = new Map(markings.map(value => [markingKey(value), value]));
  if (candidates.size === 0 || [...candidates.values()].some(value => !readTurnoClockMarks(value.join(" ")))) {
    throw new EscalaError(422, "TURNO_INVALID_MARKINGS", "Informe marcações válidas na ordem: entrada, saída, retorno e saída final.");
  }
  await lockGlobalTurnoCatalog(tx);
  await tx.globalShiftCatalogSequence.upsert({
    where: { id: sequenceId },
    update: {},
    create: { id: sequenceId, nextCode: 1500 },
  });

  const existing = (await tx.globalShiftCatalogEntry.findMany({
    orderBy: { code: "asc" },
    select: clockColumns,
  })).map(toEntry);
  const sequence = await tx.globalShiftCatalogSequence.findUnique({ where: { id: sequenceId }, select: { nextCode: true } });
  const nextCode = Math.max(sequence?.nextCode ?? 1500, existing.reduce((max, row) => Math.max(max, row.code + 1), 1500));
  const isInitial = existing.length === 0 && nextCode === 1500;
  if (isInitial && (options.payrollSource || options.sourceMonths?.some(month => month !== "2026-12"))) {
    throw new EscalaError(409, "TURNO_INITIAL_DECEMBER_REQUIRED", "O primeiro cadastro deve usar referências aceitas de dezembro de 2026.");
  }

  const existingByKey = new Map(existing.map(entry => [markingKey(entry.markings), entry]));
  for (const key of candidates.keys()) {
    const known = existingByKey.get(key);
    if (known?.archived) throw new EscalaError(409, "TURNO_ARCHIVED", `Estas marcações pertencem ao turno arquivado ${known.code}. Restaure esse código no catálogo.`);
    if (known && options.rejectExisting) throw new EscalaError(409, "TURNO_DUPLICATE", `Estas marcações já existem no turno ${known.code}.`);
  }
  const newMarkings = [...candidates].filter(([key]) => !existingByKey.has(key)).map(([, value]) => value.join(" "));
  if (newMarkings.length) {
    requirePayrollReferenceCutoverComplete();
    const existingPayrollReference = await tx.escalaPayrollShiftReference.findFirst({
      where: { markings: { in: newMarkings } }, select: { code: true },
    });
    if (existingPayrollReference) throw new EscalaError(409, "TURNO_PAYROLL_REFERENCE_EXISTS",
      `Estas marcações já têm o código da folha ${String(existingPayrollReference.code).padStart(4, "0")} em Escalas. Não cadastre um código novo.`);
  }
  const all = isInitial ? allocateInitialCatalog([...candidates.values()])
    : appendCatalogEntries(existing, [...candidates.values()], nextCode);
  const created = all.filter(entry => !existingByKey.has(markingKey(entry.markings)));
  const overLimit = created.find(entry => !fitsTurnoWorkBlockLimit(entry.markings));
  if (overLimit) {
    throw new EscalaError(422, "TURNO_WORK_BLOCK_LIMIT", `O horário ${overLimit.markings.join(" ")} tem um período de trabalho acima do máximo de ${TURNO_WORK_BLOCK_LIMIT_CLOCK}. Divida o período com uma pausa ou reduza o horário.`);
  }
  const mealFailure = created.map(entry => ({ entry, issue: turnoClockMealIssue(entry.markings) })).find(item => item.issue);
  if (mealFailure) throw new EscalaError(422, "TURNO_MEAL_MINIMUM", `Horário ${mealFailure.entry.markings.join(" ")}: ${mealFailure.issue}`);
  const nextSequence = created.reduce((next, entry) => Math.max(next, entry.code + 1), nextCode);
  if (nextSequence > 2_000_000_001) throw new EscalaError(409, "TURNO_CODE_LIMIT", "O catálogo atingiu o limite de códigos de turno.");
  for (const entry of created) {
    const [firstIn, firstOut, secondIn, secondOut] = toMinutes(entry.markings);
    await tx.globalShiftCatalogEntry.create({ data: {
      id: randomUUID(), code: entry.code, firstIn, firstOut, secondIn, secondOut,
    } });
  }
  if (created.length > 0) {
    await tx.auditLog.create({ data: {
      userId: actor.userId,
      action: "UPDATE",
      entity: "EscalaShiftCatalog",
      entityId: sequenceId,
      metadata: { tenantId: actor.tenantId, createdCodes: created.map(entry => entry.code), sourceCount: options.sourceCount ?? 0 },
    } });
  }
  await tx.globalShiftCatalogSequence.update({
    where: { id: sequenceId },
    data: { nextCode: nextSequence, updatedAt: new Date() },
  });
  return {
    entries: all.filter(entry => candidates.has(markingKey(entry.markings))).sort((a, b) => a.code - b.code),
    createdCount: created.length, unchangedCount: candidates.size - created.length,
  };
}

/** Import caller holds the company access lock and verifies the draft revision before registering approved clocks. */
export async function ensureTurnoCatalogMarkings(
  tx: Prisma.TransactionClient,
  actor: EscalaActor,
  markings: readonly TurnoCatalogEntryDto["markings"][],
): Promise<TurnoCatalogSyncResult> {
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
  return markings.length ? writeCatalogMarkings(tx, actor, markings) : { entries: [], createdCount: 0, unchangedCount: 0 };
}

/** `authorize` replaces the administrator check for a caller that proved its own, narrower right (a branch clock for one person). */
export async function createTurnoCatalogEntry(actor: EscalaActor, markings: TurnoCatalogEntryDto["markings"],
  authorize?: (tx: Prisma.TransactionClient) => Promise<void>) {
  return withTransactionRetry(() => prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    if (authorize) await authorize(tx);
    else await requireEscalaCapability(actor, "settings.manage", undefined, tx);
    return (await writeCatalogMarkings(tx, actor, [markings], { rejectExisting: true })).entries[0];
  }));
}

export async function setTurnoCatalogArchived(actor: EscalaActor, code: number, archived: boolean) {
  return withTransactionRetry(() => prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireEscalaCapability(actor, "settings.manage", undefined, tx);
    await lockGlobalTurnoCatalog(tx);
    const entry = await getTurnoCatalogEntry(actor, code, tx);
    if (Boolean(entry.archived) === archived) return entry;
    const row = await tx.globalShiftCatalogEntry.update({
      where: { code },
      data: { archivedAt: archived ? new Date() : null },
      select: clockColumns,
    });
    await tx.auditLog.create({ data: {
      userId: actor.userId, action: "UPDATE", entity: "EscalaShiftCatalog", entityId: sequenceId,
      metadata: { tenantId: actor.tenantId, code, archived },
    } });
    return toEntry(row);
  }));
}

function administrativeOnlyShiftIds(input: EscalaInput): ReadonlySet<string> {
  const administrative = new Set<string>(), usable = new Set<string>();
  const people = new Map(input.employees.map(person => [person.id, person]));
  for (const person of people.values()) {
    const set = isAdministrativeEscalaSector(person.sector) ? administrative : usable;
    for (const id of [...person.shiftIds, ...(person.originalShiftIds ?? []), ...(person.manualShiftBaseIds ?? []),
      ...(person.manualShiftOverrides ?? []).map(choice => choice.shiftId), ...Object.values(person.manualShiftByDate ?? {}),
      person.fixedImportedShiftId]) {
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
    if (workspace.revision !== source.expectedRevision) throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "A revisão mudou. Atualize as referências antes de cadastrar os turnos.");
    if (!workspace.canEdit) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Você não possui permissão para cadastrar turnos desta filial.");
  }

  return withTransactionRetry(() => prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireEscalaCapability(actor, "settings.manage", undefined, tx);
    const lockedWorkspaces = await tx.$queryRaw<{ id: string; revision: number }[]>`
      SELECT "id", "revision"
      FROM "EscalaWorkspace"
      WHERE "tenantId" = ${actor.tenantId} AND "id" IN (${Prisma.join(workspaceIds)})
      ORDER BY "id" ASC
      FOR UPDATE
    `;
    const revisionByWorkspace = new Map(lockedWorkspaces.map(row => [row.id, row.revision]));
    if (workspaceIds.some(id => !revisionByWorkspace.has(id))) {
      throw new EscalaError(404, "ESCALA_NOT_FOUND", "Uma das referências selecionadas não existe nesta empresa.");
    }

    const versions = await tx.escalaRevision.findMany({
      where: { tenantId: actor.tenantId, OR: request.sources.map(source => ({ workspaceId: source.workspaceId, revision: source.expectedRevision })) },
      select: { workspaceId: true, revision: true, input: true },
    });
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
        if (!result.ok) throw new EscalaError(422, `TURNO_${result.reason}`, "Um dos horários não pode ser representado pelas quatro marcações do TXT.");
        candidates.set(markingKey(result.markings), result.markings);
      }
    }
    if (candidates.size === 0) throw new EscalaError(422, "TURNO_EMPTY_SELECTION", "Selecione pelo menos um horário representável.");

    return writeCatalogMarkings(tx, actor, [...candidates.values()], { sourceMonths, sourceCount: request.sources.length, payrollSource });
  }));
}

export type TurnoManifestPayload = TurnoSelectionPayload | {
  version: 1;
  month: number;
  year: number;
  selections: { workspaceId: string; revision: number; employees: { employeeId: string; localShiftId: string }[] }[];
  rowsHash: string;
};

function manifestOwner(actor: EscalaActor) {
  if (!actor.userId && !actor.moduleSessionId) {
    throw new EscalaError(403, "TURNO_MANIFEST_OWNER_REQUIRED", "A sessão autenticada não pode criar ou consultar este manifesto.");
  }
  return {
    createdByUserId: actor.userId,
    createdByAccountSessionId: actor.accountSessionId ?? null,
    createdByModuleSessionId: actor.moduleSessionId ?? null,
  };
}

export async function turnoCatalogStamp(_actor: EscalaActor, db: Pick<Prisma.TransactionClient, "globalShiftCatalogEntry"> = prisma) {
  const rows = await db.globalShiftCatalogEntry.findMany({ select: clockColumns, orderBy: { code: "asc" } });
  return createHash("sha256").update(JSON.stringify(rows.map(row => [row.code, ...rowMarkings(row), Boolean(row.archivedAt)]))).digest("hex");
}

export async function turnoFileReferenceStamp(actor: EscalaActor, db: Pick<Prisma.TransactionClient,
  "globalShiftCatalogEntry" | "escalaPayrollShiftReference" | "escalaWorkforce"> = prisma) {
  const [catalog, payroll, workforce] = await Promise.all([
    turnoCatalogStamp(actor, db),
    db.escalaPayrollShiftReference.findMany({ select: { code: true, markings: true, linkOnly: true }, orderBy: { code: "asc" } }),
    db.escalaWorkforce.findUnique({ where: { tenantId: actor.tenantId }, select: { revision: true } }),
  ]);
  return createHash("sha256").update(JSON.stringify([catalog, payroll, workforce?.revision])).digest("hex");
}

export async function isTurnoCatalogSealed(db: Pick<Prisma.TransactionClient, "globalShiftCatalogSequence"> = prisma) {
  const sequence = await db.globalShiftCatalogSequence.findUnique({ where: { id: "global" }, select: { sealedAt: true } });
  return Boolean(sequence?.sealedAt);
}

type TurnoFileIssue = {
  format: TurnoIssuedFormat;
  lines: readonly TurnoIssueLine[];
  sources: readonly { workspaceId: string; revision: number }[];
  fpre113Id?: string;
  referenceStamp: string;
  usesGlobalCodes: boolean;
};

/** Recheck the sources and record the delivered rows under the same locks as the first issue. */
export async function admitTurnoFile(actor: EscalaActor, usedOnly: boolean, issue?: TurnoFileIssue) {
  const check = (sequence: { sealedAt: Date | null; firstIssuedAt: Date | null } | null) => {
    if (!sequence?.sealedAt) throw new EscalaError(409, "TURNO_CATALOG_PREPARATION", "Fixe a numeração ao conferir a seleção da primeira emissão.");
    if (!sequence.firstIssuedAt && !usedOnly) throw new EscalaError(409, "TURNO_INITIAL_USED_ONLY", "A primeira emissão deve conter apenas turnos usados nas escalas selecionadas.");
    return Boolean(sequence.firstIssuedAt);
  };
  const state = { where: { id: "global" }, select: { sealedAt: true, firstIssuedAt: true } } as const;
  if (!issue && check(await prisma.globalShiftCatalogSequence.findUnique(state))) return;
  await prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireEscalaCapability(actor, "export.integration", undefined, tx);
    await lockGlobalTurnoCatalog(tx);
    if (issue) {
      const ids = issue.sources.map(source => source.workspaceId);
      const sources = ids.length ? await tx.escalaWorkspace.findMany({
        where: { tenantId: actor.tenantId, id: { in: ids } }, select: { id: true, revision: true },
      }) : [];
      const fpre113 = await readLatestFpre113Confirmation(actor.tenantId, tx);
      if (fpre113?.id !== issue.fpre113Id || await turnoFileReferenceStamp(actor, tx) !== issue.referenceStamp || issue.sources.some(source =>
        !sources.some(row => row.id === source.workspaceId && row.revision === source.revision))) {
        throw new EscalaError(409, "TURNO_MANIFEST_STALE", "O planejamento ou a referência da folha mudou. Confira a seleção antes de emitir.");
      }
    }
    const emittedAt = new Date();
    if (!issue || issue.usesGlobalCodes) {
      const current = await tx.globalShiftCatalogSequence.findUnique(state);
      if (!check(current) && current?.sealedAt) {
        const firstIssuedAt = new Date(Math.max(emittedAt.getTime(), current.sealedAt.getTime()));
        await tx.globalShiftCatalogSequence.updateMany({ where: { id: "global", firstIssuedAt: null }, data: { firstIssuedAt } });
      }
    }
    if (issue) await storeTurnoExportCheckpoints(tx, { tenantId: actor.tenantId, format: issue.format, lines: issue.lines,
      batchId: randomUUID(), emittedAt });
  });
}

export async function storeTurnoManifest(actor: EscalaActor, payload: TurnoManifestPayload, expiresAt: Date, expectedStamp: string,
  sealCatalog = false): Promise<string> {
  return prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireEscalaCapability(actor, "export.integration", undefined, tx);
    await lockGlobalTurnoCatalog(tx);
    if (await turnoCatalogStamp(actor, tx) !== expectedStamp) {
      throw new EscalaError(409, "TURNO_MANIFEST_STALE", "O catálogo mudou durante a conferência. Gere uma nova prévia antes de baixar.");
    }
    if (sealCatalog) {
      await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      if (!actor.admin || payload.version !== 2 || !payload.request.sources.length
        || payload.request.mode === "CATALOG" && payload.request.scope === "ALL") {
        throw new EscalaError(422, "TURNO_INITIAL_USED_ONLY", "A primeira emissão deve conter apenas turnos usados nas escalas selecionadas.");
      }
      const sources = payload.request.sources;
      const ids = sources.map(source => source.workspaceId);
      const current = await tx.escalaWorkspace.findMany({
        where: { tenantId: actor.tenantId, id: { in: ids } }, select: { id: true, revision: true },
      });
      if (sources.some(source => !current.some(row => row.id === source.workspaceId && row.revision === source.revision))) {
        throw new EscalaError(409, "TURNO_MANIFEST_STALE", "Um planejamento mudou. Confira a seleção novamente antes de fixar os códigos.");
      }
      const sealedAt = new Date();
      const sealed = await tx.globalShiftCatalogSequence.updateMany({ where: { id: "global", sealedAt: null }, data: { sealedAt } });
      if (sealed.count !== 1) {
        throw new EscalaError(409, "TURNO_CATALOG_ALREADY_SEALED", "Os códigos já foram fixados. Confira a seleção novamente.");
      }
      await tx.auditLog.create({ data: { userId: actor.userId, action: "UPDATE", entity: "EscalaShiftCatalog",
        entityId: "global", metadata: { sealedAt: sealedAt.toISOString(), tenantId: actor.tenantId } } });
    }
    const created = await tx.turnoExportManifest.create({
      data: { tenantId: actor.tenantId, ...manifestOwner(actor), payload: payload as Prisma.InputJsonValue, expiresAt },
      select: { id: true },
    });
    return created.id;
  });
}

export async function readTurnoManifest(actor: EscalaActor, manifestId: string) {
  const manifest = await prisma.turnoExportManifest.findFirst({
    where: { id: manifestId, tenantId: actor.tenantId, ...manifestOwner(actor) },
    select: { payload: true, expiresAt: true },
  });
  if (!manifest || manifest.expiresAt <= new Date()) throw new EscalaError(404, "TURNO_MANIFEST_NOT_FOUND", "O manifesto expirou ou não existe.");
  return manifest.payload as unknown as TurnoManifestPayload;
}
