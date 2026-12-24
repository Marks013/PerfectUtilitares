import { createHash } from "node:crypto";
import { and, db, type ModelFields, type Transaction } from "@/lib/db";
import { isLockUnavailable, requireRecord } from "@/lib/db-errors";
import { textArray } from "@/lib/db-sql";
import { type EscalaActor, lockEscalaAccess, requireEscalaCapability } from "../access/access";
import { readEscalaApprovedPolicy } from "../policy/approved-policy";
import { EscalaError } from "../errors";
import { parseWorkforceDraftState } from "../workforce/global-workforce-draft";
import { escalaWorkforceSnapshotSchema } from "../workforce/global-workforce-domain";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { escalaInputSchema } from "../schema";
import type { EscalaAssignment, EscalaEmployee, EscalaShift } from "../types";
import { lockGlobalTurnoCatalog } from "./catalog";
import type { CatalogMaintenanceOperation, CatalogMaintenancePreview, CatalogMaintenanceResult } from "./catalog-maintenance-contracts";
import type { TurnoClockMarks } from "./contracts";
import { markingKey, markingsFromShift, minutesClock, readTurnoClockMarks } from "./domain";
import { readImportedClockMarks } from "./export-clock-integrity";
import { z } from "zod";

const FIRST_CODE = 1500;
const LAST_CODE = 2_000_000_000;
const MAX_CATALOG_ENTRIES = 5000;
const REFERENCE_BATCH = 8;
const MAX_NON_REVISION_ROWS = 2000;
const MAX_PIN_CACHE = 512;
// Only clock geometries and global codes, never rosters, names, assignments or permissions.
const validatedPins = new Map<string, Pins>();
const MAX_REFERENCE_BATCH_BYTES = 128 * 1024 * 1024;
const MAX_CHANGES = 250;
const UNVERIFIED = "Não foi possível conferir todos os vínculos e históricos do catálogo. Nenhum horário pode ser alterado.";
const ACTIVE_SOLVES = ["CREATED", "RUNNING", "CANCEL_REQUESTED"] as const satisfies readonly ModelFields["EscalaSolveOperation"]["state"][];
const importedTeam = z.strictObject({ version: z.literal(1), employees: escalaInputSchema.shape.employees, shifts: escalaInputSchema.shape.shifts });

type CatalogRow = { id: string; code: number; markings: TurnoClockMarks; archivedAt: string | null };
type Pins = { codes: Set<number>; markings: Set<string> };
type ReferencePins = Pins & { publishedMarkings: Set<string> };
type Change = CatalogMaintenancePreview["changes"][number] & { id: string };

async function requireAdministrator(actor: EscalaActor, tx: Transaction) {
  if (!actor.admin || !actor.userId) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente a administração pode manter o catálogo de horários.");
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
}

function pinId(pins: Pins, id: string | undefined) {
  const match = /^catalog-(\d+)(?:$|[-_.:])/.exec(id ?? "");
  if (match && Number(match[1]) >= FIRST_CODE) pins.codes.add(Number(match[1]));
}

function pinUsedShifts(pins: Pins, shifts: readonly EscalaShift[], ids: ReadonlySet<string>) {
  const found = new Set<string>();
  for (const shift of shifts) {
    // Persisted catalog-prefixed IDs reserve the code even for a local definition.
    pinId(pins, shift.id);
    if (!ids.has(shift.id)) continue;
    if (found.has(shift.id)) return UNVERIFIED;
    found.add(shift.id);
    const marks = markingsFromShift(shift);
    if (marks.ok) pins.markings.add(markingKey(marks.markings));
  }
  if ([...ids].some(id => !found.has(id) && !/^catalog-\d+(?:$|[-_.:])/.test(id))) return UNVERIFIED;
}

function pinPeopleAndAssignments(
  pins: Pins,
  shifts: readonly EscalaShift[],
  employees: readonly EscalaEmployee[],
  assignments: readonly EscalaAssignment[] = [],
) {
  const ids = new Set<string>();
  const localIds = new Set(shifts.map(shift => shift.id));
  for (const day of assignments) if (day.kind === "WORK" && day.shiftId) ids.add(day.shiftId);
  for (const employee of employees) {
    for (const choice of employee.manualShiftOverrides ?? []) {
      // Payroll codes (below 1500) count as used too: a saved choice still names them.
      if (choice.catalogCode !== null) pins.codes.add(choice.catalogCode);
      pins.markings.add(markingKey(choice.markings));
      ids.add(choice.shiftId);
    }
    for (const source of [employee.sourceSchedule?.weekday, employee.sourceSchedule?.saturday]) {
      if (!source) continue;
      const marks = readImportedClockMarks(source);
      if (marks) pins.markings.add(markingKey(marks));
    }
    for (const id of [
      ...employee.shiftIds,
      ...(employee.originalShiftIds ?? []),
      ...(employee.manualShiftBaseIds ?? []),
      ...Object.values(employee.manualShiftByDate ?? {}),
      employee.fixedImportedShiftId,
    ])
      if (id) ids.add(id);
    for (const day of [...employee.history, ...(employee.planningHistory ?? []), ...(employee.planningFuture ?? [])]) {
      // History may predate the current local shift list; resolve its geometry when possible.
      if (day.kind === "WORK" && day.shiftId && localIds.has(day.shiftId)) ids.add(day.shiftId);
      pinId(pins, day.shiftId);
    }
  }
  for (const id of ids) pinId(pins, id);
  return ids;
}

function referenceKey(workspaceId: string, revision: number) {
  return JSON.stringify([workspaceId, revision]);
}

function maintenancePlan(rows: readonly CatalogRow[], pins: ReferencePins, operation: CatalogMaintenanceOperation) {
  const changes: Change[] = [];
  const movable: CatalogRow[] = [];
  const reserved = new Set<number>();
  for (const row of rows) {
    const geometry = markingKey(row.markings);
    const used = pins.codes.has(row.code) || pins.publishedMarkings.has(geometry) || (operation === "DELETE_UNUSED" && pins.markings.has(geometry));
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

async function scanRevisions(tx: Transaction, digest: ReturnType<typeof createHash>, pins: ReferencePins, keys: Set<string>) {
  digest.update("table:revisions\n");
  let after = "";
  for (;;) {
    // Snapshot the cache for this query: another preview may evict keys while it runs.
    const known = new Map(validatedPins);
    const rows = await tx.query(
      tx.raw.sql`
      WITH page AS MATERIALIZED (
        SELECT id, "workspaceId", revision, status::text AS status, "approvedPolicyVersionId", input,
          encode(sha256(convert_to(input::text, 'UTF8')), 'hex') AS fingerprint,
          octet_length(input::text) AS bytes
        FROM "EscalaRevision" WHERE id > ${after} ORDER BY id LIMIT ${REFERENCE_BATCH}
      )
      SELECT id, "workspaceId", revision, status, "approvedPolicyVersionId", fingerprint, bytes,
        CASE WHEN fingerprint = ANY(${textArray([...known.keys()])}::text[]) OR sum(bytes) OVER () > ${MAX_REFERENCE_BATCH_BYTES}
          THEN NULL ELSE input END AS input
      FROM page ORDER BY id`
        .returnsRow({
          id: "pg/text@1",
          workspaceId: "pg/text@1",
          revision: "pg/int4@1",
          status: "pg/text@1",
          approvedPolicyVersionId: { codecId: "pg/text@1", nullable: true },
          fingerprint: "pg/text@1",
          bytes: "pg/int4@1",
          input: { codecId: "pg/jsonb@1", nullable: true },
        })
        .build(),
    );
    if (rows.reduce((n, row) => n + row.bytes, 0) > MAX_REFERENCE_BATCH_BYTES) {
      return "Um lote de registros do histórico é grande demais para conferir. Nenhum horário foi alterado.";
    }
    for (const { input, ...meta } of rows) {
      if (!/^[0-9a-f]{64}$/.test(meta.fingerprint)) return UNVERIFIED;
      digest.update(JSON.stringify(meta)).update("\n");
      keys.add(referenceKey(meta.workspaceId, meta.revision));
      let links = known.get(meta.fingerprint);
      if (!links) {
        const parsed = escalaInputSchema.safeParse(input);
        if (!parsed.success) return UNVERIFIED;
        links = { codes: new Set(), markings: new Set() };
        const { shifts, employees, assignments } = parsed.data;
        const issue = pinUsedShifts(links, shifts, pinPeopleAndAssignments(links, shifts, employees, assignments));
        if (issue) return issue;
        if (links.codes.size + links.markings.size <= 1000) {
          known.set(meta.fingerprint, links);
          validatedPins.set(meta.fingerprint, links);
          if (validatedPins.size > MAX_PIN_CACHE) validatedPins.delete(validatedPins.keys().next().value ?? "");
        }
      }
      for (const code of links.codes) pins.codes.add(code);
      const target = meta.status === "PUBLISHED" ? pins.publishedMarkings : pins.markings;
      for (const key of links.markings) target.add(key);
    }
    if (rows.length < REFERENCE_BATCH) return;
    const next = rows.at(-1)?.id;
    if (!next || next === after) return UNVERIFIED;
    after = next;
  }
}

async function readReferences(tx: Transaction) {
  const orm = tx.orm.public;
  const now = new Date();
  if (
    await orm.EscalaSolveOperation.where(operation => and(operation.state.in([...ACTIVE_SOLVES]), operation.expiresAt.gt(now)))
      .select("id")
      .first()
  )
    return { blockedReason: "Há uma geração de escala em andamento. Aguarde a conclusão e confira novamente." } as const;
  // A preview manifest is not a permanent code; changing the catalog invalidates its stamp instead.

  const digest = createHash("sha256");
  let count = 0;
  const pins: ReferencePins = { codes: new Set(), markings: new Set(), publishedMarkings: new Set() };
  const revisionKeys = new Set<string>();
  async function scan<Row>(source: string, load: (page: { take: number; skip: number }) => PromiseLike<Row[]>, visit: (row: Row) => string | undefined) {
    digest.update(`table:${source}\n`);
    for (let skip = 0; ; skip += REFERENCE_BATCH) {
      const rows = await load({ take: REFERENCE_BATCH, skip });
      count += rows.length;
      if (count > MAX_NON_REVISION_ROWS) {
        return "O histórico excede a quantidade de registros que esta operação pode conferir. Nenhum horário foi alterado.";
      }
      // Each page is discarded after validation. Only its contribution to the hash and the protected references survive.
      let batchBytes = 0;
      for (const row of rows) {
        const serialized = JSON.stringify(row);
        batchBytes += Buffer.byteLength(serialized);
        if (batchBytes > MAX_REFERENCE_BATCH_BYTES) {
          return "Um lote de registros do histórico é grande demais para conferir. Nenhum horário foi alterado.";
        }
        digest.update(serialized).update("\n");
        const issue = visit(row);
        if (issue) return issue;
      }
      if (rows.length < REFERENCE_BATCH) return;
    }
  }

  const blockedReason =
    (await scanRevisions(tx, digest, pins, revisionKeys)) ??
    (await scan(
      "workspaces",
      page =>
        orm.EscalaWorkspace.orderBy(row => row.id.asc())
          .offset(page.skip)
          .limit(page.take)
          .select("id", "revision", "workforceState")
          .all(),
      row => {
        if (!revisionKeys.has(referenceKey(row.id, row.revision))) return UNVERIFIED;
        try {
          parseWorkforceDraftState(row.workforceState);
        } catch {
          return UNVERIFIED;
        }
      },
    )) ??
    (await scan(
      "policies",
      page =>
        orm.EscalaBranchPolicyVersion.orderBy(row => row.id.asc())
          .offset(page.skip)
          .limit(page.take)
          .select("id", "snapshot", "snapshotHash", "snapshotSchemaVersion", "revokedAt")
          .all(),
      row => {
        const parsed = readEscalaApprovedPolicy(row.snapshot, row.snapshotHash);
        if (row.snapshotSchemaVersion !== 1 || !parsed.ok) return UNVERIFIED;
        const ids = pinPeopleAndAssignments(pins, parsed.value.seed.shifts, parsed.value.seed.employees, parsed.value.seed.assignments);
        for (const model of parsed.value.regimeModels) {
          for (const id of [...model.protectedFields.shiftIds, ...(model.protectedFields.originalShiftIds ?? [])]) {
            ids.add(id);
            pinId(pins, id);
          }
        }
        return pinUsedShifts(pins, parsed.value.seed.shifts, ids);
      },
    )) ??
    (await scan(
      "teams",
      page =>
        orm.EscalaImportedTeam.orderBy([row => row.tenantId.asc(), row => row.branchCode.asc()])
          .offset(page.skip)
          .limit(page.take)
          .select("branchCode", "sourceWorkspaceId", "sourceRevision", "snapshot")
          .all(),
      row => {
        const parsed = importedTeam.safeParse(row.snapshot);
        if (!parsed.success) return UNVERIFIED;
        return pinUsedShifts(pins, parsed.data.shifts, pinPeopleAndAssignments(pins, parsed.data.shifts, parsed.data.employees));
      },
    )) ??
    (await scan(
      "workforce",
      page =>
        orm.EscalaWorkforce.orderBy(row => row.tenantId.asc())
          .offset(page.skip)
          .limit(page.take)
          .select("revision", "snapshot")
          .all(),
      row => {
        const parsed = escalaWorkforceSnapshotSchema.safeParse(row.snapshot);
        if (!parsed.success) return UNVERIFIED;
        const byBranch = new Map(parsed.data.catalogs.map(catalog => [catalog.branchCode, catalog.shifts]));
        const people = new Map<string, EscalaEmployee[]>();
        for (const item of parsed.data.people) {
          const branchPeople = people.get(item.branchCode) ?? [];
          branchPeople.push(item.employee);
          people.set(item.branchCode, branchPeople);
        }
        for (const branchCode of new Set([...byBranch.keys(), ...people.keys()])) {
          const shifts = byBranch.get(branchCode) ?? [];
          const blocked = pinUsedShifts(pins, shifts, pinPeopleAndAssignments(pins, shifts, people.get(branchCode) ?? []));
          if (blocked) return blocked;
        }
      },
    ));
  if (blockedReason) return { blockedReason } as const;
  // Explicit code references are retained even if no current catalog row carries that code.
  // This also prevents a previously orphaned reference from binding to a different geometry.
  return { pins, digest: digest.digest("hex"), blockedReason: null } as const;
}

/** Keeps saved references still while they are checked and changed. Does not wait behind another writer. */
async function freezeReferences(tx: Transaction, payroll = false) {
  try {
    // A save reads the payroll reference FOR SHARE before writing its revision: lock it out first, so they cannot deadlock.
    if (payroll) await tx.execute(tx.raw.sql`LOCK TABLE "EscalaPayrollShiftReference" IN EXCLUSIVE MODE NOWAIT`.affectedCount().build());
    await tx.execute(
      tx.raw.sql`LOCK TABLE "EscalaSolveOperation", "EscalaWorkspace", "EscalaRevision",
      "EscalaBranchPolicyVersion", "EscalaImportedTeam", "EscalaWorkforce", "TurnoExportManifest"
      IN SHARE ROW EXCLUSIVE MODE NOWAIT`
        .affectedCount()
        .build(),
    );
  } catch (error) {
    if (isLockUnavailable(error)) {
      throw new EscalaError(409, "TURNO_MAINTENANCE_BUSY", "Há outra alteração em andamento. Aguarde a conclusão e tente novamente.");
    }
    throw error;
  }
}

/** Says whether a code or its clock is in any saved schedule, base or approved policy. */
export async function readShiftCodeUsage(tx: Transaction, payroll = false) {
  await freezeReferences(tx, payroll);
  const references = await readReferences(tx);
  if (references.blockedReason !== null) throw new EscalaError(409, "TURNO_MAINTENANCE_BLOCKED", references.blockedReason);
  const { codes, markings, publishedMarkings } = references.pins;
  return (code: number, clock: TurnoClockMarks) => codes.has(code) || markings.has(markingKey(clock)) || publishedMarkings.has(markingKey(clock));
}

async function requireProvisionalSequence(tx: Transaction) {
  const sequence = await tx.orm.public.GlobalShiftCatalogSequence.select("nextCode", "sealedAt").first({ id: "global" });
  if (!sequence) throw new EscalaError(409, "TURNO_CATALOG_STATE_UNAVAILABLE", UNVERIFIED);
  if (sequence.sealedAt)
    throw new EscalaError(
      409,
      "TURNO_CATALOG_SEALED",
      "O catálogo global já foi fechado para exportação. Os códigos são permanentes; arquive o horário para retirá-lo das novas escolhas.",
    );
  return sequence;
}

async function snapshot(
  tx: Transaction,
  actor: EscalaActor,
  operation: CatalogMaintenanceOperation,
  sequence: Awaited<ReturnType<typeof requireProvisionalSequence>>,
) {
  const entries = await tx.orm.public.GlobalShiftCatalogEntry.orderBy(entry => entry.code.asc())
    .limit(MAX_CATALOG_ENTRIES + 1)
    .select("id", "code", "firstIn", "firstOut", "secondIn", "secondOut", "archivedAt")
    .all();
  const catalog: CatalogRow[] = [];
  const blocked = (blockedReason: string, protectedCount = entries.length) => ({
    blockedReason,
    protectedCount,
    previewId: "",
    changes: [] as Change[],
    nextCode: FIRST_CODE,
  });
  if (entries.length > MAX_CATALOG_ENTRIES) {
    return blocked("O catálogo excede a quantidade de horários que esta operação pode conferir. Nenhum horário foi alterado.");
  }
  for (const entry of entries) {
    const values = [entry.firstIn, entry.firstOut, entry.secondIn, entry.secondOut].map(minutesClock);
    const markings = values.includes(null) ? null : readTurnoClockMarks(values.join(" "));
    if (!markings || entry.code < FIRST_CODE || entry.code > LAST_CODE) return blocked(UNVERIFIED);
    catalog.push({ id: entry.id, code: entry.code, markings, archivedAt: entry.archivedAt?.toISOString() ?? null });
  }
  if ((catalog.at(-1)?.code ?? FIRST_CODE - 1) >= sequence.nextCode) return blocked(UNVERIFIED);

  const references = await readReferences(tx);
  if (references.blockedReason !== null) return blocked(references.blockedReason);
  const { changes, protectedCount } = maintenancePlan(catalog, references.pins, operation);
  if (changes.length > MAX_CHANGES) {
    return blocked(`A prévia propõe ${changes.length} alterações. O limite é de ${MAX_CHANGES} por operação. Nenhum horário foi alterado.`, protectedCount);
  }
  if (changes.some(change => (change.nextCode ?? 0) > LAST_CODE)) {
    return blocked("Não há códigos disponíveis para concluir a renumeração. Nenhum horário foi alterado.", protectedCount);
  }
  const identity = [actor.tenantId, actor.userId, actor.accountSessionId, actor.accountSecurityVersion];
  const previewId = createHash("sha256")
    .update(stableEscalaJson([identity, operation, catalog, sequence, references.digest, changes]))
    .digest("hex");
  return { previewId, changes, protectedCount, blockedReason: null, nextCode: sequence.nextCode };
}

function withCatalogLock<T>(actor: EscalaActor, work: (tx: Transaction) => Promise<T>) {
  return db.transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireAdministrator(actor, tx);
      await lockGlobalTurnoCatalog(tx);
      return work(tx);
    },
    { timeout: 35_000 },
  );
}

export async function getTurnoCatalogSeal() {
  const sequence = await db.orm.public.GlobalShiftCatalogSequence.select("sealedAt").first({ id: "global" });
  return sequence?.sealedAt?.toISOString() ?? null;
}

export async function previewCatalogMaintenance(actor: EscalaActor, operation: CatalogMaintenanceOperation): Promise<CatalogMaintenancePreview> {
  return withCatalogLock(actor, async tx => {
    const { previewId, changes, protectedCount, blockedReason } = await snapshot(tx, actor, operation, await requireProvisionalSequence(tx));
    return { previewId, protectedCount, blockedReason, operation, changes: changes.map(({ code, nextCode, markings }) => ({ code, nextCode, markings })) };
  });
}

export async function applyCatalogMaintenance(
  actor: EscalaActor,
  operation: CatalogMaintenanceOperation,
  previewId: string,
): Promise<CatalogMaintenanceResult> {
  return withCatalogLock(actor, async tx => {
    const sequence = await requireProvisionalSequence(tx);
    await freezeReferences(tx);
    const { previewId: current, changes, blockedReason, nextCode } = await snapshot(tx, actor, operation, sequence);
    if (blockedReason) throw new EscalaError(409, "TURNO_MAINTENANCE_BLOCKED", blockedReason);
    const stale = () => new EscalaError(409, "TURNO_MAINTENANCE_STALE", "O catálogo ou seus vínculos mudaram. Confira uma nova prévia.");
    if (current !== previewId) throw stale();
    if (!changes.length) return { changedCount: 0 };

    const { tenantId } = actor;
    if (operation === "DELETE_UNUSED") {
      const ids = changes.map(change => change.id);
      const deleted = await tx.orm.public.GlobalShiftCatalogEntry.where(entry => entry.id.in(ids)).deleteAndCount();
      if (deleted !== changes.length) throw stale();
    } else {
      await tx.execute(tx.raw.sql`SET CONSTRAINTS "GlobalShiftCatalogEntry_code_key" DEFERRED`.affectedCount().build());
      for (const change of changes) {
        if (change.nextCode === null) throw stale();
        requireRecord(await tx.orm.public.GlobalShiftCatalogEntry.where({ id: change.id, code: change.code }).updateFirst({ code: change.nextCode }));
      }
      const updatedNextCode = changes.reduce((max, change) => Math.max(max, (change.nextCode ?? 0) + 1), nextCode);
      if (updatedNextCode > nextCode)
        requireRecord(await tx.orm.public.GlobalShiftCatalogSequence.where({ id: "global" }).updateFirst({ nextCode: updatedNextCode }));
    }
    await tx.orm.public.AuditLog.create({
      userId: actor.userId,
      action: "UPDATE",
      entity: "EscalaShiftCatalog",
      entityId: "global",
      metadata: {
        tenantId,
        operation,
        changes: changes.map(({ id, code, nextCode, markings }) => ({
          id,
          code,
          nextCode,
          markings: [...markings],
        })),
      },
    });
    return { changedCount: changes.length };
  });
}
