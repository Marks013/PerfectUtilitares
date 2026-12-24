import { createHash } from "node:crypto";
import { db, type DatabaseExecutor, type Transaction } from "@/lib/db";
import { isLockUnavailable } from "@/lib/db-errors";
import { lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { EscalaError } from "../errors";
import { lockGlobalTurnoCatalog } from "./catalog";
import { minutesClock } from "./domain";
import { findLatestFpre113Observation, FPRE113_CONFIRMATION_ENTITY } from "./payroll-reference-confirmation";
import type { PayrollReferencePreview, PayrollReferenceSupplement } from "./payroll-reference-contracts";
import { payrollReferenceCutoverPaused } from "./payroll-reference-cutover";
import { readFpre113 } from "./payroll-reference-fpre113";
import { planFpre113References, planPayrollReferences } from "./payroll-reference-plan";

const maximumSourceRows = 5000;
const maximumEscalaClocks = 10_000;

async function requireAdministrator(actor: EscalaActor, tx?: Transaction) {
  if (!actor.admin || !actor.userId) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem copiar os códigos da folha.");
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
  return actor.userId;
}

async function lockValidatorSource(tx: Transaction) {
  try {
    await tx.execute(tx.raw.sql`LOCK TABLE "CodigoJornada" IN SHARE MODE NOWAIT`.affectedCount().build());
  } catch (error) {
    if (isLockUnavailable(error)) {
      throw new EscalaError(409, "TURNO_VALIDATOR_BUSY", "O Validador está sendo atualizado. Confira novamente em instantes.");
    }
    throw error;
  }
}

async function buildPreview(
  actor: EscalaActor,
  supplements: readonly PayrollReferenceSupplement[],
  includeValidator: boolean,
  executor: DatabaseExecutor,
  fpre113?: string,
) {
  const orm = executor.orm.public;
  const file = fpre113 === undefined ? undefined : readFpre113(fpre113);
  if (file && supplements.length) throw new EscalaError(422, "TURNO_FPRE113_FORMAT", "Confira os códigos adicionais separadamente do FPRE113.");
  const [source, own, internal, latestObservation] = await Promise.all([
    includeValidator && !file
      ? orm.CodigoJornada.orderBy(row => row.id.asc())
          .limit(maximumSourceRows + 1)
          .select("codigo", "horariosNormalizado")
          .all()
      : [],
    orm.EscalaPayrollShiftReference.orderBy(row => row.code.asc()).all(),
    orm.GlobalShiftCatalogEntry.limit(maximumEscalaClocks + 1)
      .select("code", "firstIn", "firstOut", "secondIn", "secondOut")
      .all(),
    file ? findLatestFpre113Observation(actor.tenantId, executor) : undefined,
  ]);
  if (source.length > maximumSourceRows || internal.length > maximumEscalaClocks) {
    throw new EscalaError(409, "TURNO_PAYROLL_COPY_LIMIT", "O catálogo excede a capacidade da prévia. Nenhum código foi gravado.");
  }
  const known = own.map(({ code, markings, source, linkOnly }) => {
    if (source !== "VALIDATOR_COPY" && source !== "ADMIN_CONFIRMED" && source !== "FPRE113") {
      throw new EscalaError(500, "TURNO_PAYROLL_COPY_DATA", "A origem de um código salvo não pôde ser conferida.");
    }
    return { code, markings, source, linkOnly } as const;
  });
  const escalaClocks = new Map(internal.map(row => [row.code, [row.firstIn, row.firstOut, row.secondIn, row.secondOut].map(minutesClock).join(" ")]));
  const plan = file
    ? planFpre113References(file, known, escalaClocks)
    : planPayrollReferences(
        [
          ...source.map(row => ({ code: row.codigo, markings: row.horariosNormalizado, source: "VALIDATOR_COPY" as const })),
          ...supplements.map(row => ({ ...row, source: "ADMIN_CONFIRMED" as const })),
        ],
        known,
        new Set(escalaClocks.values()),
      );
  const cutoverPaused = payrollReferenceCutoverPaused();
  const fileHash = fpre113 === undefined ? null : createHash("sha256").update(fpre113).digest("hex");
  const previewId = createHash("sha256")
    .update(JSON.stringify([actor.tenantId, actor.userId, includeValidator, cutoverPaused, known, plan, fileHash, latestObservation?.id]))
    .digest("hex");
  const preview: PayrollReferencePreview = { ...plan, previewId, cutoverPaused };
  return { preview, escalaClocks };
}

export async function previewPayrollReferences(
  actor: EscalaActor,
  supplements: readonly PayrollReferenceSupplement[],
  includeValidator: boolean,
  fpre113?: string,
) {
  await requireAdministrator(actor);
  return (await buildPreview(actor, supplements, includeValidator, db, fpre113)).preview;
}

export async function applyPayrollReferences(
  actor: EscalaActor,
  supplements: readonly PayrollReferenceSupplement[],
  includeValidator: boolean,
  previewId: string,
  fpre113?: string,
) {
  await requireAdministrator(actor);
  return db.transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    const userId = await requireAdministrator(actor, tx);
    await lockGlobalTurnoCatalog(tx);
    if (includeValidator && fpre113 === undefined) await lockValidatorSource(tx);
    const { preview, escalaClocks } = await buildPreview(actor, supplements, includeValidator, tx, fpre113);
    if (previewId !== preview.previewId)
      throw new EscalaError(409, "TURNO_PAYROLL_COPY_STALE", "Os códigos mudaram desde a conferência. Abra uma nova prévia.");
    const confirmedCodes = preview.confirmedEscalaCodes;
    // Lines are judged one by one: a rejected line stays out and is reported, the valid ones still count.
    if (confirmedCodes && preview.rejected.length && !confirmedCodes.length && !preview.additions.length) {
      throw new EscalaError(422, "TURNO_FPRE113_REJECTED", "Nenhuma linha do FPRE113 pôde ser aproveitada. Corrija as pendências e envie o arquivo de novo.");
    }
    if (preview.additions.length) {
      const copied = await tx.orm.public.EscalaPayrollShiftReference.createAndCount(preview.additions);
      if (copied !== preview.additions.length)
        throw new EscalaError(409, "TURNO_PAYROLL_COPY_STALE", "Nem todos os códigos puderam ser copiados. Confira novamente.");
    }
    const metadata = {
      codes: preview.additions.map(row => row.code),
      exportOnly: preview.additions.filter(row => row.linkOnly).map(row => row.code),
      skipped: preview.rejected.length,
    };
    if (confirmedCodes) {
      const confirmedMarkings = Object.fromEntries(
        confirmedCodes.map(code => {
          const markings = escalaClocks.get(code);
          if (!markings) throw new EscalaError(409, "TURNO_PAYROLL_COPY_STALE", "Os horários de Escalas mudaram durante a conferência.");
          return [code, markings];
        }),
      );
      await tx.orm.public.AuditLog.create({
        userId,
        action: "CREATE",
        entity: FPRE113_CONFIRMATION_ENTITY,
        entityId: preview.previewId,
        metadata: { ...metadata, tenantId: actor.tenantId, confirmedCodes, confirmedMarkings },
      });
    } else if (preview.additions.length) {
      await tx.orm.public.AuditLog.create({ userId, action: "CREATE", entity: "EscalaPayrollShiftReference", entityId: preview.previewId, metadata });
    }
    return { copied: preview.additions.length, skipped: preview.rejected.length, ...(confirmedCodes ? { confirmed: confirmedCodes.length } : {}) };
  });
}
