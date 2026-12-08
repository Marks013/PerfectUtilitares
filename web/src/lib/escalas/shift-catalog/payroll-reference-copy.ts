import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access";
import { EscalaError } from "../errors";
import { lockGlobalTurnoCatalog } from "./catalog";
import { minutesClock } from "./domain";
import type { PayrollReferencePreview, PayrollReferenceSupplement } from "./payroll-reference-contracts";
import { payrollReferenceCutoverPaused } from "./payroll-reference-cutover";
import { planPayrollReferences } from "./payroll-reference-plan";

const maximumSourceRows = 5000;
const maximumEscalaClocks = 10_000;

async function requireAdministrator(actor: EscalaActor, tx?: Prisma.TransactionClient) {
  if (!actor.admin || !actor.userId) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem copiar os códigos da folha.");
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
  return actor.userId;
}

async function lockValidatorSource(tx: Prisma.TransactionClient) {
  try {
    await tx.$executeRaw`LOCK TABLE "CodigoJornada" IN SHARE MODE NOWAIT`;
  } catch (error) {
    const reason = error as { code?: unknown; meta?: { code?: unknown } } | null;
    if (reason?.code === "55P03" || reason?.meta?.code === "55P03") {
      throw new EscalaError(409, "TURNO_VALIDATOR_BUSY", "O Validador está sendo atualizado. Confira novamente em instantes.");
    }
    throw error;
  }
}

async function buildPreview(actor: EscalaActor, supplements: readonly PayrollReferenceSupplement[], includeValidator: boolean,
  db: Prisma.TransactionClient): Promise<PayrollReferencePreview> {
  const [source, own, internal] = await Promise.all([
    includeValidator ? db.codigoJornada.findMany({ take: maximumSourceRows + 1, orderBy: { id: "asc" },
      select: { codigo: true, horariosNormalizado: true } }) : [],
    db.escalaPayrollShiftReference.findMany({ orderBy: { code: "asc" } }),
    db.globalShiftCatalogEntry.findMany({ take: maximumEscalaClocks + 1, select: { firstIn: true, firstOut: true, secondIn: true, secondOut: true } }),
  ]);
  if (source.length > maximumSourceRows || internal.length > maximumEscalaClocks) {
    throw new EscalaError(409, "TURNO_PAYROLL_COPY_LIMIT", "O catálogo excede a capacidade da prévia. Nenhum código foi gravado.");
  }
  const known = own.map(({ code, markings, source, linkOnly }) => {
    if (source !== "VALIDATOR_COPY" && source !== "ADMIN_CONFIRMED") throw new EscalaError(500, "TURNO_PAYROLL_COPY_DATA", "A origem de um código salvo não pôde ser conferida.");
    return { code, markings, source, linkOnly } as const;
  });
  const plan = planPayrollReferences([
    ...source.map(row => ({ code: row.codigo, markings: row.horariosNormalizado, source: "VALIDATOR_COPY" as const })),
    ...supplements.map(row => ({ ...row, source: "ADMIN_CONFIRMED" as const })),
  ], known, new Set(internal.map(row => [row.firstIn, row.firstOut, row.secondIn, row.secondOut].map(minutesClock).join(" "))));
  const cutoverPaused = payrollReferenceCutoverPaused();
  const previewId = createHash("sha256").update(JSON.stringify([actor.tenantId, actor.userId, includeValidator, cutoverPaused, known, plan])).digest("hex");
  return { ...plan, previewId, cutoverPaused };
}

export async function previewPayrollReferences(actor: EscalaActor, supplements: readonly PayrollReferenceSupplement[], includeValidator: boolean) {
  await requireAdministrator(actor);
  return buildPreview(actor, supplements, includeValidator, prisma);
}

export async function applyPayrollReferences(actor: EscalaActor, supplements: readonly PayrollReferenceSupplement[], includeValidator: boolean, previewId: string) {
  await requireAdministrator(actor);
  return prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    const userId = await requireAdministrator(actor, tx);
    await lockGlobalTurnoCatalog(tx);
    if (includeValidator) await lockValidatorSource(tx);
    const preview = await buildPreview(actor, supplements, includeValidator, tx);
    if (previewId !== preview.previewId) throw new EscalaError(409, "TURNO_PAYROLL_COPY_STALE", "Os códigos mudaram desde a conferência. Abra uma nova prévia.");
    if (!preview.additions.length) return { copied: 0, skipped: preview.rejected.length };
    const result = await tx.escalaPayrollShiftReference.createMany({ data: preview.additions });
    if (result.count !== preview.additions.length) throw new EscalaError(409, "TURNO_PAYROLL_COPY_STALE", "Nem todos os códigos puderam ser copiados. Confira novamente.");
    await tx.auditLog.create({ data: { userId, action: "CREATE", entity: "EscalaPayrollShiftReference", entityId: preview.previewId,
      metadata: { codes: preview.additions.map(row => row.code), exportOnly: preview.additions.filter(row => row.linkOnly).map(row => row.code),
        skipped: preview.rejected.length } } });
    return { copied: result.count, skipped: preview.rejected.length };
  });
}
