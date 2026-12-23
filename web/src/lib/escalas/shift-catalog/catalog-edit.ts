import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { EscalaError } from "../errors";
import { lockGlobalTurnoCatalog } from "./catalog";
import { readShiftCodeUsage } from "./catalog-maintenance";
import { SHIFT_CODE_EDIT_ENTITY } from "./code-renumbering";
import type {
  TurnoCatalogDeleteRequest,
  TurnoCatalogEditRequest,
  TurnoCatalogEditableEntry,
  TurnoRegistryFilter,
  TurnoRegistryPageDto,
  TurnoClockMarks,
} from "./contracts";
import {
  clockMinutes,
  fitsTurnoWorkBlockLimit,
  isValidatorIntegrationCode,
  markingKey,
  minutesClock,
  readTurnoClockMarks,
  TURNO_EDITABLE_CATALOG_MAX_CODE,
  TURNO_WORK_BLOCK_LIMIT_CLOCK,
  turnoClockMealIssue,
} from "./domain";
import { requirePayrollReferenceCutoverComplete } from "./payroll-reference-cutover";

type Database = Pick<Prisma.TransactionClient, "globalShiftCatalogEntry" | "escalaPayrollShiftReference">;

async function requireAdministrator(actor: EscalaActor, tx?: Prisma.TransactionClient) {
  if (!actor.admin || !actor.userId) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem alterar códigos e horários.");
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
}

const PAGE_SIZE = 40;
const MAX_REGISTRY_ROWS = 10_000;
const columns = { id: true, code: true, firstIn: true, firstOut: true, secondIn: true, secondOut: true, archivedAt: true } as const;
const notFound = () => new EscalaError(404, "TURNO_NOT_FOUND", "O código de turno não existe.");
const codeInUse = (code: number) => new EscalaError(409, "TURNO_CODE_IN_USE", `O código ${code} já está em uso. Escolha um código livre.`);
const duplicate = (code: number) => new EscalaError(409, "TURNO_DUPLICATE", `Estas marcações já pertencem ao código ${code}.`);
const stale = () => new EscalaError(409, "TURNO_CATALOG_STALE", "O código agora tem outro horário. Atualize a lista antes de continuar.");
const toTuple = (markings: TurnoClockMarks) => {
  const [firstIn, firstOut, secondIn, secondOut] = markings.map(value => clockMinutes(value) as number);
  return { firstIn, firstOut, secondIn, secondOut };
};

async function readEntry(code: number, db: Database): Promise<TurnoCatalogEditableEntry & { id?: string }> {
  if (isValidatorIntegrationCode(code)) {
    const row = await db.escalaPayrollShiftReference.findUnique({ where: { code }, select: { code: true, markings: true } });
    const markings = row && readTurnoClockMarks(row.markings);
    if (!markings) throw notFound();
    return { code, markings, source: "PAYROLL" };
  }
  const row = await db.globalShiftCatalogEntry.findUnique({ where: { code }, select: columns });
  if (!row) throw notFound();
  return { id: row.id, code, markings: catalogMarkings(row), source: "CATALOG", ...(row.archivedAt ? { archived: true as const } : {}) };
}

function catalogMarkings(row: { firstIn: number; firstOut: number; secondIn: number; secondOut: number }) {
  const marks = [row.firstIn, row.firstOut, row.secondIn, row.secondOut].map(minutesClock);
  const markings = marks.includes(null) ? null : readTurnoClockMarks(marks.join(" "));
  if (!markings) throw new EscalaError(500, "TURNO_CATALOG_CORRUPT", "O catálogo contém um horário inválido.");
  return markings;
}

/** Every registered code, payroll and Escalas together, ordered by code. */
export async function listShiftRegistry(actor: EscalaActor, search: string, filter: TurnoRegistryFilter, cursor: number): Promise<TurnoRegistryPageDto> {
  await requireAdministrator(actor);
  const [payroll, catalog] = await Promise.all([
    prisma.escalaPayrollShiftReference.findMany({ select: { code: true, markings: true }, orderBy: { code: "asc" }, take: MAX_REGISTRY_ROWS }),
    prisma.globalShiftCatalogEntry.findMany({ select: columns, orderBy: { code: "asc" }, take: MAX_REGISTRY_ROWS }),
  ]);
  const entries: TurnoCatalogEditableEntry[] = [
    ...payroll.flatMap(row => {
      const markings = readTurnoClockMarks(row.markings);
      return markings ? [{ code: row.code, markings, source: "PAYROLL" as const }] : [];
    }),
    ...catalog.map(row => ({
      code: row.code,
      markings: catalogMarkings(row),
      source: "CATALOG" as const,
      ...(row.archivedAt ? { archived: true as const } : {}),
    })),
  ];
  const typed = search.trim();
  const query = /^\d{2}:\d{2}[\s/–—-]/u.test(typed) ? typed.replace(/\s*[/–—-]\s*|\s+/gu, " ") : typed;
  const found = entries
    .filter(entry => filter === "ALL" || (filter === "ARCHIVED" ? Boolean(entry.archived) : entry.source === filter))
    .filter(entry => !query || String(entry.code).padStart(4, "0").includes(query) || entry.markings.join(" ").includes(query))
    .sort((a, b) => a.code - b.code);
  const rest = found.filter(entry => entry.code > cursor);
  const page = rest.slice(0, PAGE_SIZE);
  return { entries: page, total: found.length, nextCursor: rest.length > page.length ? String(page.at(-1)?.code) : null };
}

/** Removes a code that nothing saved uses. A used code stays: it can be corrected or, in Escalas, archived. */
export async function deleteTurnoCatalogEntry(actor: EscalaActor, request: TurnoCatalogDeleteRequest): Promise<{ code: number }> {
  await requireAdministrator(actor);
  const { code } = request;
  return prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireAdministrator(actor, tx);
      await lockGlobalTurnoCatalog(tx);
      requirePayrollReferenceCutoverComplete();
      const current = await readEntry(code, tx);
      if (markingKey(current.markings) !== markingKey(request.expectedMarkings)) throw stale();
      const used = await readShiftCodeUsage(tx, current.source === "PAYROLL");
      if (used(code, current.markings)) {
        throw new EscalaError(
          409,
          "TURNO_IN_USE",
          `O código ${code} ou o seu horário está em escalas salvas ou na base e não pode ser excluído. ${
            current.source === "CATALOG" ? "Arquive para tirar das novas escolhas, ou altere o código ou o horário." : "Altere o código ou o horário."
          }`,
        );
      }
      if (current.source === "PAYROLL") {
        await tx.escalaPayrollShiftReference.delete({ where: { code } });
      } else {
        // Read by the database guard; it ends with this transaction.
        await tx.$executeRaw`SELECT set_config('escalas.catalog_admin_edit', 'on', true)`;
        await tx.globalShiftCatalogEntry.delete({ where: { id: current.id } });
      }
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: "DELETE",
          entity: "EscalaShiftCodeDelete",
          entityId: String(code),
          metadata: { tenantId: actor.tenantId, registry: current.source, code, markings: [...current.markings] },
        },
      });
      return { code };
    },
    { timeout: 35_000 },
  );
}

/**
 * Corrects one code in place. Saved schedules keep the code and clock they were written with;
 * only the registry that later choices, imports and exports read is changed.
 */
export async function updateTurnoCatalogEntry(actor: EscalaActor, request: TurnoCatalogEditRequest): Promise<TurnoCatalogEditableEntry> {
  await requireAdministrator(actor);
  const { code, nextCode } = request;
  const markings = readTurnoClockMarks(request.markings.join(" "));
  if (!markings) throw new EscalaError(422, "TURNO_INVALID_MARKINGS", "Informe marcações válidas na ordem: entrada, saída, retorno e saída final.");
  const payroll = isValidatorIntegrationCode(code);
  if (payroll !== isValidatorIntegrationCode(nextCode) || (!payroll && nextCode > TURNO_EDITABLE_CATALOG_MAX_CODE)) {
    throw new EscalaError(
      422,
      "TURNO_CODE_RANGE",
      payroll ? "Um código da folha continua entre 1 e 1499." : `Um código de Escalas continua entre 1500 e ${TURNO_EDITABLE_CATALOG_MAX_CODE}.`,
    );
  }
  return prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireAdministrator(actor, tx);
    await lockGlobalTurnoCatalog(tx);
    requirePayrollReferenceCutoverComplete();
    const current = await readEntry(code, tx);
    if (markingKey(current.markings) !== markingKey(request.expectedMarkings)) {
      throw stale();
    }
    const clockChanged = markingKey(current.markings) !== markingKey(markings);
    const { id: _id, ...unchanged } = current;
    if (!clockChanged && code === nextCode) return unchanged;

    if (code !== nextCode) {
      const taken = payroll
        ? await tx.escalaPayrollShiftReference.findUnique({ where: { code: nextCode }, select: { code: true } })
        : await tx.globalShiftCatalogEntry.findUnique({ where: { code: nextCode }, select: { code: true } });
      if (taken) throw codeInUse(nextCode);
    }
    const tuple = toTuple(markings);
    if (clockChanged) {
      const [catalogRow, payrollRow] = await Promise.all([
        tx.globalShiftCatalogEntry.findUnique({ where: { firstIn_firstOut_secondIn_secondOut: tuple }, select: { code: true, archivedAt: true } }),
        tx.escalaPayrollShiftReference.findFirst({ where: { markings: markings.join(" ") }, select: { code: true } }),
      ]);
      if (payrollRow) throw duplicate(payrollRow.code);
      // A payroll code wins over an archived Escalas code with the same clock.
      if (catalogRow && !(payroll && catalogRow.archivedAt)) throw duplicate(catalogRow.code);
      if (!payroll) {
        if (!fitsTurnoWorkBlockLimit(markings))
          throw new EscalaError(422, "TURNO_WORK_BLOCK_LIMIT", `Cada período de trabalho pode ter no máximo ${TURNO_WORK_BLOCK_LIMIT_CLOCK}.`);
        const meal = turnoClockMealIssue(markings);
        if (meal) throw new EscalaError(422, "TURNO_MEAL_MINIMUM", meal);
      }
    }

    if (payroll) {
      await tx.escalaPayrollShiftReference.update({ where: { code }, data: { code: nextCode, markings: markings.join(" ") } });
    } else {
      // Read by the database guard; it ends with this transaction.
      await tx.$executeRaw`SELECT set_config('escalas.catalog_admin_edit', 'on', true)`;
      await tx.globalShiftCatalogEntry.update({ where: { id: current.id }, data: { code: nextCode, ...tuple } });
      await tx.globalShiftCatalogSequence.updateMany({ where: { id: "global", nextCode: { lte: nextCode } }, data: { nextCode: nextCode + 1 } });
    }
    await tx.auditLog.create({
      data: {
        userId: actor.userId,
        action: "UPDATE",
        entity: SHIFT_CODE_EDIT_ENTITY,
        entityId: String(nextCode),
        metadata: {
          tenantId: actor.tenantId,
          registry: current.source,
          previousCode: code,
          code: nextCode,
          previousMarkings: [...current.markings],
          markings: [...markings],
        },
      },
    });
    return { ...unchanged, code: nextCode, markings };
  });
}
