import { createHash } from "node:crypto";
import { and, db, or } from "@/lib/db";
import { textArray } from "@/lib/db-sql";
import { requireRecord } from "@/lib/db-errors";
import { chunk, toDbDecimal } from "@/lib/db-values";
import type { ParsedAddress, ParsedBeneficiary, ParsedInvoiceItem } from "@/lib/unimed/importer";
import { canUseUnimed } from "@/lib/unimed/access";
import { publishUnimedBranches } from "@/lib/unimed/publisher-branches";
import { normalizeHeader } from "@/lib/unimed/importer-shared";
import { CORE_IMPORT_SOURCES } from "@/lib/unimed/core-import-sources";
import { detachPayrollLoans, pruneImportBatches, relinkPayrollLoans } from "@/lib/unimed/publisher-maintenance";
import { reconcileUnimedSources, type PreviousUnimedDependentLink } from "@/lib/unimed/reconcile";
import {
  UnimedPublishError,
  dateOnly,
  findOrCreateCompetency,
  hasAddressValue,
  incompleteSummary,
  providedSources,
  readSnapshot,
  requireMapValue,
  snapshotPayload,
  sourceSummary,
  sourceWarningCount,
  type PublishUnimedInput,
  type PublishUnimedResult,
} from "@/lib/unimed/publisher-support";
import { retryUnimedWriteConflicts } from "@/lib/unimed/transaction-retry";

export { UnimedPublishError } from "@/lib/unimed/publisher-support";
export type {
  PublishUnimedInput,
  PublishUnimedResult,
} from "@/lib/unimed/publisher-support";

type CompetencyRetentionCandidate = {
  id: string;
  year: number;
  month: number;
  status: "DRAFT" | "VALIDATING" | "READY" | "ACTIVE" | "PREVIOUS" | "REJECTED";
};

export function planUnimedCompetencyRetention(candidates: CompetencyRetentionCandidate[], importedCompetencyId: string) {
  const chronological = [...candidates].sort((left, right) => right.year - left.year || right.month - left.month);
  const retained = chronological.slice(0, 2);

  return {
    active: retained[0] ?? null,
    previous: retained[1] ?? null,
    expiredIds: chronological.slice(2).map(({ id }) => id),
    importedCompetencyRetained: retained.some(({ id }) => id === importedCompetencyId),
  };
}

export async function publishUnimedImport(input: PublishUnimedInput): Promise<PublishUnimedResult> {
  const provided = providedSources(input);
  if (provided.length === 0) {
    throw new UnimedPublishError("IMPORT_REJECTED", "Envie ao menos uma fonte para importação.");
  }
  if (provided.some(({ data }) => data.rejectedCount > 0)) {
    throw new UnimedPublishError("IMPORT_REJECTED", "A importação contém linhas rejeitadas e não pode ser publicada.");
  }

  const runPublication = () =>
    db.transaction(
      async tx => {
        const orm = tx.orm.public;
        await tx.query(
          tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`unimed:${input.tenantId}`}, 0))::text AS "lock"`
            .returnsRow({ lock: "pg/text@1" })
            .build(),
        );

        const actor = input.userId
          ? await orm.User.where({ id: input.userId, tenantId: input.tenantId, status: "ACTIVE" })
              .select("id", "name", "role")
              .include("unimedAccess", access => access.select("tenantId", "level", "active"))
              .first()
          : null;
        const sessionId = input.moduleSessionId;
        const moduleSession = sessionId
          ? await orm.UnimedModuleSession.where(session =>
              and(
                session.id.eq(sessionId),
                session.tenantId.eq(input.tenantId),
                session.revokedAt.isNull(),
                session.expiresAt.gt(new Date()),
                session.level.in(["MANAGER", "ADMIN"]),
              ),
            )
              .select("id", "level", "operatorName")
              .first()
          : null;
        const validUserActor =
          actor &&
          canUseUnimed(
            {
              role: actor.role,
              accessLevel: actor.unimedAccess?.active && actor.unimedAccess.tenantId === input.tenantId ? actor.unimedAccess.level : null,
            },
            "PUBLISH",
          );
        if (!validUserActor && !moduleSession) {
          throw new UnimedPublishError("INVALID_ACTOR", "O usuário não pode publicar importações desta empresa.");
        }

        const competency = await findOrCreateCompetency(tx, input.tenantId, input.year, input.month);
        const [currentSnapshots, latestCoreBatch] = await Promise.all([
          orm.UnimedImportSnapshot.where(snapshot => and(snapshot.competencyId.eq(competency.id), snapshot.source.in([...CORE_IMPORT_SOURCES])))
            .select("source", "checksum")
            .all(),
          orm.UnimedImportBatch.where(batch =>
            and(
              batch.competencyId.eq(competency.id),
              batch.status.eq("PUBLISHED"),
              batch.sourceResults.some(result => result.source.in([...CORE_IMPORT_SOURCES])),
            ),
          )
            .select("id", "validationSummary")
            .orderBy(batch => batch.createdAt.desc())
            .first(),
        ]);
        const currentChecksums = new Map(currentSnapshots.map(({ source, checksum }) => [source, checksum]));
        const currentMissingSources = CORE_IMPORT_SOURCES.filter(source => !currentChecksums.has(source));
        const matchesCurrentState = provided.every(({ source, data }) => currentChecksums.get(source) === data.checksum);
        if (matchesCurrentState && latestCoreBatch) {
          const stored = latestCoreBatch.validationSummary as unknown as PublishUnimedResult["summary"] | null;
          return {
            idempotent: true,
            ready: currentMissingSources.length === 0,
            missingSources: [...currentMissingSources],
            competencyId: competency.id,
            batchId: latestCoreBatch.id,
            summary: stored ?? incompleteSummary(),
          };
        }

        const idempotencyKey = createHash("sha256")
          .update(input.tenantId)
          .update("\0")
          .update(String(input.year))
          .update("\0")
          .update(String(input.month))
          .update("\0")
          .update(latestCoreBatch?.id ?? "initial")
          .update("\0")
          .update(
            provided
              .map(({ source, data }) => `${source}:${data.checksum}`)
              .sort()
              .join("\0"),
          )
          .digest("hex");

        const batch = await orm.UnimedImportBatch.select("id").create({
          tenantId: input.tenantId,
          competencyId: competency.id,
          requestedById: actor?.id ?? null,
          idempotencyKey,
          status: "VALIDATING",
          sourceCount: provided.length,
          rowCount: provided.reduce((total, { data }) => total + data.rows.length, 0),
          rejectedCount: 0,
          warningCount: provided.reduce((total, { data }) => total + sourceWarningCount(data), 0),
        });

        for (const { source, data } of provided) {
          const values = { checksum: data.checksum, rowCount: data.rows.length, payload: snapshotPayload(data) };
          await orm.UnimedImportSnapshot.upsert({
            create: { tenantId: input.tenantId, competencyId: competency.id, source, ...values },
            update: values,
            conflictOn: ["competencyId", "source"],
          });
        }
        await orm.UnimedImportSourceResult.createAndCount(
          provided.map(({ source, data }) => ({
            batchId: batch.id,
            source,
            fileCount: data.fileCount,
            rowCount: data.rows.length,
            rejectedCount: 0,
            warningCount: sourceWarningCount(data),
            checksum: data.checksum,
            summary: sourceSummary(data),
          })),
        );

        const snapshots = await orm.UnimedImportSnapshot.where(snapshot =>
          and(snapshot.competencyId.eq(competency.id), snapshot.source.in([...CORE_IMPORT_SOURCES])),
        )
          .select("source", "payload")
          .all();
        const snapshotsBySource = new Map(snapshots.map(snapshot => [snapshot.source, snapshot.payload]));
        const missingSources = CORE_IMPORT_SOURCES.filter(source => !snapshotsBySource.has(source));
        if (missingSources.length > 0) {
          const summary = incompleteSummary();
          const storedSummary = {
            ...summary,
            ready: false,
            missingSources,
          };
          requireRecord(
            await orm.UnimedImportBatch.where({ id: batch.id }).updateFirst({
              status: "PUBLISHED",
              publishedById: actor?.id ?? null,
              publishedAt: new Date(),
              finishedAt: new Date(),
              validationSummary: storedSummary,
            }),
          );
          await pruneImportBatches(tx, competency.id);
          await orm.AuditLog.create({
            userId: actor?.id ?? null,
            action: "PUBLISH",
            entity: "UnimedImportSnapshot",
            entityId: competency.id,
            metadata: {
              year: input.year,
              month: input.month,
              ready: false,
              missingSources: [...missingSources],
              sources: provided.map(({ source }) => source),
              accessChannel: moduleSession ? "UNIMED_MODULE_PASSWORD" : "USER",
              accessLevel: moduleSession?.level ?? null,
              moduleSessionId: moduleSession?.id ?? null,
              operatorName: moduleSession?.operatorName ?? actor?.name ?? null,
            },
          });
          return {
            idempotent: false,
            ready: false,
            missingSources,
            competencyId: competency.id,
            batchId: batch.id,
            summary,
          };
        }

        const beneficiaries = readSnapshot<ParsedBeneficiary>(requireMapValue(snapshotsBySource, "BENEFICIARIES"));
        const invoiceItems = readSnapshot<ParsedInvoiceItem>(requireMapValue(snapshotsBySource, "INVOICES"));
        const addressesSource = readSnapshot<ParsedAddress>(requireMapValue(snapshotsBySource, "ADDRESSES"));
        const previousCompetency = await orm.UnimedCompetency.where(row =>
          and(
            row.tenantId.eq(input.tenantId),
            row.id.neq(competency.id),
            row.status.in(["ACTIVE", "PREVIOUS"]),
            or(row.year.lt(input.year), and(row.year.eq(input.year), row.month.lt(input.month))),
          ),
        )
          .select("id")
          .orderBy([row => row.year.desc(), row => row.month.desc()])
          .first();
        const previousDependents = previousCompetency
          ? await orm.UnimedBeneficiary.where(row => and(row.competencyId.eq(previousCompetency.id), row.category.eq("DEPENDENT"), row.holderId.isNotNull()))
              .select("registration", "cpf", "fullName")
              .include("branch", branch => branch.select("code"))
              .include("holder", holder => holder.select("registration", "cpf", "fullName").include("branch", branch => branch.select("code")))
              .all()
          : [];
        const previousLinks: PreviousUnimedDependentLink[] = previousDependents.flatMap(dependent => {
          const holder = dependent.holder;

          if (!holder) {
            return [];
          }

          return [
            {
              dependent: {
                branchCode: dependent.branch?.code ?? "",
                registration: dependent.registration,
                cpf: dependent.cpf,
                fullName: dependent.fullName,
              },
              holder: {
                branchCode: holder.branch?.code ?? "",
                registration: holder.registration,
                cpf: holder.cpf,
                fullName: holder.fullName,
              },
            },
          ];
        });
        const reconciliation = reconcileUnimedSources(beneficiaries.rows, invoiceItems.rows, addressesSource.rows, previousLinks);
        const skippedRows = beneficiaries.skippedCount + invoiceItems.skippedCount + addressesSource.skippedCount;
        const warningCount =
          sourceWarningCount(beneficiaries) +
          sourceWarningCount(invoiceItems) +
          sourceWarningCount(addressesSource) +
          Object.values(reconciliation.warnings).reduce((total, count) => total + count, 0);
        const summary: PublishUnimedResult["summary"] = {
          beneficiaries: reconciliation.beneficiaries.length,
          invoiceItems: reconciliation.invoiceItems.length,
          addresses: reconciliation.beneficiaries.filter(beneficiary => hasAddressValue(beneficiary.address)).length,
          branches: reconciliation.branches.length,
          skippedRows,
          warnings: reconciliation.warnings,
          warningDetails: reconciliation.warningDetails,
          information: reconciliation.information,
        };

        const branchIds = await publishUnimedBranches(tx, input.tenantId, reconciliation.branches);
        await orm.UnimedInvoiceItem.where({ competencyId: competency.id }).deleteAndCount();
        const payrollLoans = await detachPayrollLoans(tx, competency.id);
        await orm.UnimedBeneficiary.where({ competencyId: competency.id }).deleteAndCount();

        for (const beneficiary of reconciliation.beneficiaries) {
          if (!branchIds.has(normalizeHeader(beneficiary.branchCode))) {
            throw new UnimedPublishError("MISSING_BRANCH", `A filial ${beneficiary.branchCode} não possui CNPJ válido.`);
          }
        }
        const beneficiaryRows = reconciliation.beneficiaries.map(beneficiary => ({
          tenantId: input.tenantId,
          competencyId: competency.id,
          branchId: requireMapValue(branchIds, normalizeHeader(beneficiary.branchCode)),
          sourceKey: beneficiary.sourceKey,
          registration: beneficiary.registration,
          fullName: beneficiary.fullName,
          cpf: beneficiary.cpf,
          rg: beneficiary.rg ?? null,
          birthDate: dateOnly(beneficiary.birthDate),
          inclusionDate: dateOnly(beneficiary.inclusionDate),
          category: beneficiary.category,
          relationship: beneficiary.relationship,
          planName: beneficiary.planName,
          planCode: beneficiary.planCode,
          accommodation: beneficiary.accommodation,
          companyCnpj: beneficiary.companyCnpj,
          hasAddon: beneficiary.hasAddon,
        }));
        for (const rows of chunk(beneficiaryRows)) await orm.UnimedBeneficiary.createAndCount(rows);
        const savedBeneficiaries = await orm.UnimedBeneficiary.where({ competencyId: competency.id }).select("id", "sourceKey").all();
        const beneficiaryIds = new Map(savedBeneficiaries.map(beneficiary => [beneficiary.sourceKey, beneficiary.id]));
        const addresses = reconciliation.beneficiaries
          .filter(beneficiary => hasAddressValue(beneficiary.address))
          .map(beneficiary => ({
            beneficiaryId: requireMapValue(beneficiaryIds, beneficiary.sourceKey),
            ...beneficiary.address,
          }));
        for (const rows of chunk(addresses)) await orm.UnimedAddress.createAndCount(rows);
        const linkedDependentIds: string[] = [];
        const linkedHolderIds: string[] = [];
        for (const beneficiary of reconciliation.beneficiaries) {
          if (!beneficiary.holderSourceKey) continue;
          const beneficiaryId = beneficiaryIds.get(beneficiary.sourceKey);
          const holderId = beneficiaryIds.get(beneficiary.holderSourceKey);
          if (!beneficiaryId || !holderId) continue;
          linkedDependentIds.push(beneficiaryId);
          linkedHolderIds.push(holderId);
        }
        if (linkedDependentIds.length > 0) {
          // Um comando só: atualizar titular por titular fazia uma ida ao banco
          // para cada família e era a parte mais lenta da publicação.
          await tx.execute(
            tx.raw.sql`UPDATE "UnimedBeneficiary" AS b SET "holderId" = link."holderId"
          FROM unnest(${textArray(linkedDependentIds)}::text[], ${textArray(linkedHolderIds)}::text[]) AS link("id", "holderId")
          WHERE b."id" = link."id" AND b."competencyId" = ${competency.id}`
              .affectedCount()
              .build(),
          );
        }
        const invoiceRows = reconciliation.invoiceItems.map(item => ({
          tenantId: input.tenantId,
          competencyId: competency.id,
          branchId: branchIds.get(normalizeHeader(item.branchCode)) ?? null,
          beneficiaryId: item.beneficiarySourceKey ? (beneficiaryIds.get(item.beneficiarySourceKey) ?? null) : null,
          sourceKey: item.sourceKey,
          beneficiaryName: item.beneficiaryName,
          holderName: item.holderName,
          category: item.category,
          itemCode: item.itemCode,
          itemDescription: item.itemDescription,
          amount: toDbDecimal(item.amount),
          planCode: item.planCode,
        }));
        for (const rows of chunk(invoiceRows)) await orm.UnimedInvoiceItem.createAndCount(rows);
        await relinkPayrollLoans(tx, competency.id, payrollLoans);

        const chronologicalCompetencies = await orm.UnimedCompetency.where(row =>
          and(row.tenantId.eq(input.tenantId), or(row.id.eq(competency.id), row.status.in(["ACTIVE", "PREVIOUS"]))),
        )
          .select("id", "year", "month", "status")
          .orderBy([row => row.year.desc(), row => row.month.desc()])
          .all();
        const retention = planUnimedCompetencyRetention(chronologicalCompetencies, competency.id);
        const activeCompetency = retention.active;
        if (!activeCompetency || !retention.importedCompetencyRetained) {
          throw new UnimedPublishError("COMPETENCY_OUTSIDE_RETENTION_WINDOW", "A competência informada é anterior às duas bases mantidas pelo sistema.");
        }

        await orm.UnimedCompetency.where(row => and(row.tenantId.eq(input.tenantId), row.status.eq("ACTIVE"), row.id.neq(activeCompetency.id))).updateAndCount({
          status: "PREVIOUS",
        });
        if (activeCompetency.status !== "ACTIVE") {
          requireRecord(await orm.UnimedCompetency.where({ id: activeCompetency.id }).updateFirst({ status: "ACTIVE", activatedAt: new Date() }));
        }

        const retainedPreviousCompetency = retention.previous;
        if (retainedPreviousCompetency && retainedPreviousCompetency.status !== "PREVIOUS") {
          requireRecord(await orm.UnimedCompetency.where({ id: retainedPreviousCompetency.id }).updateFirst({ status: "PREVIOUS" }));
        }

        const expiredCompetencyIds = retention.expiredIds;
        if (expiredCompetencyIds.length > 0) {
          await orm.UnimedCompetency.where(row => row.id.in(expiredCompetencyIds)).deleteAndCount();
        }

        const storedSummary = { ...summary, ready: true, missingSources: [] };
        requireRecord(
          await orm.UnimedImportBatch.where({ id: batch.id }).updateFirst({
            status: "PUBLISHED",
            publishedById: actor?.id ?? null,
            publishedAt: new Date(),
            finishedAt: new Date(),
            warningCount,
            validationSummary: storedSummary,
          }),
        );
        await pruneImportBatches(tx, competency.id);
        await orm.AuditLog.create({
          userId: actor?.id ?? null,
          action: "PUBLISH",
          entity: "UnimedCompetency",
          entityId: competency.id,
          metadata: {
            year: input.year,
            month: input.month,
            sources: provided.map(({ source }) => source),
            accessChannel: moduleSession ? "UNIMED_MODULE_PASSWORD" : "USER",
            accessLevel: moduleSession?.level ?? null,
            moduleSessionId: moduleSession?.id ?? null,
            operatorName: moduleSession?.operatorName ?? actor?.name ?? null,
            ...summary,
          },
        });
        return {
          idempotent: false,
          ready: true,
          missingSources: [],
          competencyId: competency.id,
          batchId: batch.id,
          summary,
        };
      },
      { isolationLevel: "Serializable", timeout: 60_000 },
    );

  return retryUnimedWriteConflicts(runPublication);
}
