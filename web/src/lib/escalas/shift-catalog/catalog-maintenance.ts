import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { type EscalaActor, lockEscalaAccess, requireEscalaCapability } from "../access";
import { readEscalaApprovedPolicy } from "../approved-policy";
import { EscalaError } from "../errors";
import { parseWorkforceDraftState } from "../global-workforce-draft";
import { escalaWorkforceSnapshotSchema } from "../global-workforce-domain";
import { stableEscalaJson } from "../operational-input-policy";
import { escalaInputSchema } from "../schema";
import type { EscalaEmployee, EscalaShift } from "../types";
import type { CatalogMaintenanceOperation, CatalogMaintenancePreview, CatalogMaintenanceResult } from "./catalog-maintenance-contracts";
import type { TurnoClockMarks } from "./contracts";
import { markingKey, markingsFromShift, minutesClock, readTurnoClockMarks } from "./domain";
import { turnoSelectionManifestSchema } from "./flow-contracts";
import { z } from "zod";

const FIRST_CODE = 1500;
const LAST_CODE = 2_000_000_000;
const MAX_CATALOG_ENTRIES = 5000;
const REFERENCE_BATCH = 24;
const MAX_REFERENCE_ROWS = 2000;
const MAX_REFERENCE_BYTES = 128 * 1024 * 1024;
const MAX_CHANGES = 250;
const UNVERIFIED = "Não foi possível conferir todos os vínculos e históricos do catálogo. Nenhum horário pode ser alterado.";
const TOO_LARGE = "Há referências ou mudanças demais para conferir em uma única operação. Nenhum horário foi alterado.";
const ACTIVE_SOLVES = ["CREATED", "RUNNING", "CANCEL_REQUESTED"] as const;
const importedTeam = z.strictObject({ version: z.literal(1), employees: escalaInputSchema.shape.employees, shifts: escalaInputSchema.shape.shifts });
const oldManifest = z.strictObject({
  version: z.literal(1), month: z.number().int().min(1).max(12), year: z.number().int(),
  selections: z.array(z.strictObject({ workspaceId: z.string(), revision: z.number().int().min(1),
    employees: z.array(z.strictObject({ employeeId: z.string(), localShiftId: z.string() })) })),
  rowsHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const selectionManifest = z.strictObject({
  version: z.literal(2), request: turnoSelectionManifestSchema, selectionDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

type CatalogRow = { id: string; code: number; markings: TurnoClockMarks; archivedAt: string | null };
type Pins = { codes: Set<number>; markings: Set<string> };
type Change = CatalogMaintenancePreview["changes"][number] & { id: string };

async function requireAdministrator(actor: EscalaActor, tx: Prisma.TransactionClient) {
  if (!actor.admin || !actor.userId) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente a administração pode manter o catálogo de horários.");
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
}

function pinId(pins: Pins, id: string | undefined) {
  const match = /^catalog-(\d+)(?:$|[-_.:])/.exec(id ?? "");
  if (match) pins.codes.add(Number(match[1]));
}

function pinShifts(pins: Pins, shifts: readonly EscalaShift[]) {
  for (const shift of shifts) {
    pinId(pins, shift.id);
    const marks = markingsFromShift(shift);
    if (marks.ok) pins.markings.add(markingKey(marks.markings));
  }
}

function pinEmployees(pins: Pins, employees: readonly EscalaEmployee[]) {
  for (const employee of employees) {
    for (const choice of employee.manualShiftOverrides ?? []) {
      if (choice.catalogCode !== null) pins.codes.add(choice.catalogCode);
      pins.markings.add(markingKey(choice.markings));
      pinId(pins, choice.shiftId);
    }
    const legacyCode = employee.sourceSchedule?.code;
    if (legacyCode && /^\d+$/.test(legacyCode)) pins.codes.add(Number(legacyCode));
    for (const source of [employee.sourceSchedule?.weekday, employee.sourceSchedule?.saturday]) {
      if (!source) continue;
      const marks = readTurnoClockMarks(source.trim().replace(/\s*[-/]\s*/g, " "));
      if (marks) pins.markings.add(markingKey(marks));
    }
    for (const id of [...employee.shiftIds, ...employee.originalShiftIds ?? [], ...employee.manualShiftBaseIds ?? [],
      ...Object.values(employee.manualShiftByDate ?? {}), employee.fixedImportedShiftId]) pinId(pins, id);
    for (const day of [...employee.history, ...employee.planningHistory ?? [], ...employee.planningFuture ?? []]) pinId(pins, day.shiftId);
  }
}

function referenceKey(workspaceId: string, revision: number) {
  return JSON.stringify([workspaceId, revision]);
}

function maintenancePlan(rows: readonly CatalogRow[], pins: Pins, operation: CatalogMaintenanceOperation) {
  const changes: Change[] = [];
  const movable: CatalogRow[] = [];
  const reserved = new Set<number>();
  for (const row of rows) {
    const used = pins.codes.has(row.code) || pins.markings.has(markingKey(row.markings));
    if (used || (row.archivedAt && operation !== "DELETE_UNUSED")) reserved.add(row.code);
    else movable.push(row);
  }
  if (operation === "DELETE_UNUSED") {
    for (const row of movable) changes.push({ id: row.id, code: row.code, nextCode: null, markings: row.markings });
  } else {
    if (operation === "BY_TIME") movable.sort((a, b) => markingKey(a.markings).localeCompare(markingKey(b.markings)) || a.code - b.code);
    let slot = FIRST_CODE;
    for (const row of movable) {
      while (reserved.has(slot) || pins.codes.has(slot)) slot++;
      if (row.code !== slot) changes.push({ id: row.id, code: row.code, nextCode: slot, markings: row.markings });
      slot++;
    }
  }
  return { changes, protectedCount: reserved.size };
}

async function readReferences(tx: Prisma.TransactionClient, tenantId: string) {
  const now = new Date();
  if (await tx.escalaSolveOperation.findFirst({
    where: { tenantId, state: { in: [...ACTIVE_SOLVES] }, expiresAt: { gt: now } }, select: { id: true },
  })) return { blockedReason: "Há uma geração de escala em andamento. Aguarde a conclusão e confira novamente." } as const;
  if (await tx.turnoExportManifest.findFirst({ where: { tenantId, expiresAt: { gt: now } }, select: { id: true } })) {
    return { blockedReason: "Há uma prévia de exportação de horários vigente. Aguarde expirar e confira novamente." } as const;
  }

  const digest = createHash("sha256");
  let bytes = 0;
  let count = 0;
  const pins: Pins = { codes: new Set(), markings: new Set() };
  const revisionKeys = new Set<string>();
  async function scan<Row>(source: string, load: (page: { take: number; skip: number }) => Promise<Row[]>,
    visit: (row: Row) => string | undefined) {
    digest.update(`table:${source}\n`);
    for (let skip = 0; ; skip += REFERENCE_BATCH) {
      const rows = await load({ take: REFERENCE_BATCH, skip });
      for (const row of rows) {
        // Store only the digest. JSONB has stable output order; a different serialization
        // between preview and apply safely invalidates the preview instead of ignoring it.
        const serialized = JSON.stringify(row);
        bytes += Buffer.byteLength(serialized);
        if (++count > MAX_REFERENCE_ROWS || bytes > MAX_REFERENCE_BYTES) return TOO_LARGE;
        digest.update(serialized).update("\n");
        const issue = visit(row);
        if (issue) return issue;
      }
      if (rows.length < REFERENCE_BATCH) return;
    }
  }

  const blockedReason = await scan("revisions", page => tx.escalaRevision.findMany({ where: { tenantId }, orderBy: { id: "asc" }, ...page,
    select: { id: true, workspaceId: true, revision: true, status: true, approvedPolicyVersionId: true, input: true } }), row => {
    const parsed = escalaInputSchema.safeParse(row.input);
    if (!parsed.success) return UNVERIFIED;
    revisionKeys.add(referenceKey(row.workspaceId, row.revision));
    pinShifts(pins, parsed.data.shifts);
    pinEmployees(pins, parsed.data.employees);
    for (const day of parsed.data.assignments) pinId(pins, day.shiftId);
  }) ?? await scan("workspaces", page => tx.escalaWorkspace.findMany({ where: { tenantId }, orderBy: { id: "asc" }, ...page,
    select: { id: true, revision: true, workforceState: true } }), row => {
    if (!revisionKeys.has(referenceKey(row.id, row.revision))) return UNVERIFIED;
    try { parseWorkforceDraftState(row.workforceState); }
    catch { return UNVERIFIED; }
  }) ?? await scan("policies", page => tx.escalaBranchPolicyVersion.findMany({ where: { tenantId }, orderBy: { id: "asc" }, ...page,
    select: { id: true, snapshot: true, snapshotHash: true, snapshotSchemaVersion: true, revokedAt: true } }), row => {
    const parsed = readEscalaApprovedPolicy(row.snapshot, row.snapshotHash);
    if (row.snapshotSchemaVersion !== 1 || !parsed.ok) return UNVERIFIED;
    pinShifts(pins, parsed.value.seed.shifts);
    pinEmployees(pins, parsed.value.seed.employees);
    for (const day of parsed.value.seed.assignments) pinId(pins, day.shiftId);
    for (const model of parsed.value.regimeModels) {
      for (const id of [...model.protectedFields.shiftIds, ...model.protectedFields.originalShiftIds ?? []]) pinId(pins, id);
    }
  }) ?? await scan("teams", page => tx.escalaImportedTeam.findMany({ where: { tenantId }, orderBy: { branchCode: "asc" }, ...page,
    select: { branchCode: true, sourceWorkspaceId: true, sourceRevision: true, snapshot: true } }), row => {
    const parsed = importedTeam.safeParse(row.snapshot);
    if (!parsed.success) return UNVERIFIED;
    pinShifts(pins, parsed.data.shifts);
    pinEmployees(pins, parsed.data.employees);
  }) ?? await scan("workforce", async () => {
    const row = await tx.escalaWorkforce.findUnique({ where: { tenantId }, select: { revision: true, snapshot: true } });
    return row ? [row] : [];
  }, row => {
    const parsed = escalaWorkforceSnapshotSchema.safeParse(row.snapshot);
    if (!parsed.success) return UNVERIFIED;
    for (const entry of parsed.data.catalogs) pinShifts(pins, entry.shifts);
    pinEmployees(pins, parsed.data.people.map(person => person.employee));
  }) ?? await scan("manifests", page => tx.turnoExportManifest.findMany({ where: { tenantId }, orderBy: { id: "asc" }, ...page,
    select: { id: true, payload: true, expiresAt: true } }), row => {
    if (row.expiresAt > now) return "Há uma prévia de exportação de horários vigente. Aguarde expirar e confira novamente.";
    const selected = selectionManifest.safeParse(row.payload);
    if (selected.success) {
      const { request } = selected.data;
      for (const code of request.filters.catalogCodes) pins.codes.add(code);
      if (request.mode === "CATALOG") for (const code of request.codes) pins.codes.add(code);
    } else if (!oldManifest.safeParse(row.payload).success) return UNVERIFIED;
    // Expired known formats cannot be downloaded. Remaining source revisions were
    // scanned above; removed sources must not block maintenance indefinitely.
  });
  if (blockedReason) return { blockedReason } as const;
  // Explicit code references are retained even if no current catalog row carries that code.
  // This also prevents a previously orphaned reference from binding to a different geometry.
  return { pins, digest: digest.digest("hex"), blockedReason: null } as const;
}

async function snapshot(tx: Prisma.TransactionClient, actor: EscalaActor, operation: CatalogMaintenanceOperation) {
  const { tenantId } = actor;
  await tx.$queryRaw`SELECT "tenantId" FROM "ShiftCatalogSequence" WHERE "tenantId" = ${tenantId} FOR UPDATE`;
  const sequence = await tx.shiftCatalogSequence.findUnique({ where: { tenantId }, select: { nextCode: true } });
  const entries = await tx.shiftCatalogEntry.findMany({ where: { tenantId }, orderBy: { code: "asc" }, take: MAX_CATALOG_ENTRIES + 1,
    select: { id: true, code: true, firstIn: true, firstOut: true, secondIn: true, secondOut: true, archivedAt: true } });
  const catalog: CatalogRow[] = [];
  const blocked = (blockedReason: string, protectedCount = entries.length) => ({ blockedReason, protectedCount, previewId: "", changes: [] as Change[] });
  if (entries.length > MAX_CATALOG_ENTRIES) return blocked(TOO_LARGE);
  for (const entry of entries) {
    const values = [entry.firstIn, entry.firstOut, entry.secondIn, entry.secondOut].map(minutesClock);
    const markings = values.includes(null) ? null : readTurnoClockMarks(values.join(" "));
    if (!markings || entry.code < FIRST_CODE || entry.code > LAST_CODE) return blocked(UNVERIFIED);
    catalog.push({ id: entry.id, code: entry.code, markings, archivedAt: entry.archivedAt?.toISOString() ?? null });
  }
  if ((catalog.at(-1)?.code ?? FIRST_CODE - 1) >= (sequence?.nextCode ?? FIRST_CODE)) return blocked(UNVERIFIED);

  const references = await readReferences(tx, tenantId);
  if (references.blockedReason !== null) return blocked(references.blockedReason);
  const { changes, protectedCount } = maintenancePlan(catalog, references.pins, operation);
  if (changes.length > MAX_CHANGES) return blocked(TOO_LARGE, protectedCount);
  const identity = [tenantId, actor.userId, actor.accountSessionId, actor.accountSecurityVersion];
  const previewId = createHash("sha256").update(stableEscalaJson([identity, operation, catalog, sequence, references.digest, changes])).digest("hex");
  return { previewId, changes, protectedCount, blockedReason: null };
}

function withCatalogLock<T>(actor: EscalaActor, work: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireAdministrator(actor, tx);
    return work(tx);
  }, { timeout: 35_000 });
}

export async function previewCatalogMaintenance(actor: EscalaActor, operation: CatalogMaintenanceOperation): Promise<CatalogMaintenancePreview> {
  return withCatalogLock(actor, async tx => {
    const { changes, ...preview } = await snapshot(tx, actor, operation);
    return { ...preview, operation, changes: changes.map(({ code, nextCode, markings }) => ({ code, nextCode, markings })) };
  });
}

export async function applyCatalogMaintenance(actor: EscalaActor, operation: CatalogMaintenanceOperation, previewId: string): Promise<CatalogMaintenanceResult> {
  return withCatalogLock(actor, async tx => {
    const { previewId: current, changes, blockedReason } = await snapshot(tx, actor, operation);
    if (blockedReason) throw new EscalaError(409, "TURNO_MAINTENANCE_BLOCKED", blockedReason);
    const stale = () => new EscalaError(409, "TURNO_MAINTENANCE_STALE", "O catálogo ou seus vínculos mudaram. Confira uma nova prévia.");
    if (current !== previewId) throw stale();
    if (!changes.length) return { changedCount: 0 };

    const { tenantId } = actor;
    if (operation === "DELETE_UNUSED") {
      const deleted = await tx.shiftCatalogEntry.deleteMany({ where: { tenantId, id: { in: changes.map(change => change.id) } } });
      if (deleted.count !== changes.length) throw stale();
    } else {
      // The current code range was verified above. Temporary negative INTEGER codes
      // avoid collisions during permutations without changing IDs or clock geometry.
      for (const [index, change] of changes.entries()) {
        await tx.shiftCatalogEntry.update({ where: { id: change.id, tenantId, code: change.code }, data: { code: -index - 1 } });
      }
      for (const [index, change] of changes.entries()) {
        if (change.nextCode === null) throw stale();
        await tx.shiftCatalogEntry.update({ where: { id: change.id, tenantId, code: -index - 1 }, data: { code: change.nextCode } });
      }
    }
    await tx.auditLog.create({ data: {
      userId: actor.userId, action: "UPDATE", entity: "EscalaShiftCatalog", entityId: tenantId,
      metadata: { tenantId, operation, changes: changes.map(({ id, code, nextCode, markings }) => ({
        id, code, nextCode, markings: [...markings],
      })) },
    } });
    return { changedCount: changes.length };
  });
}
