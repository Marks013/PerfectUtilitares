import type { ModelAccessor } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/contract/contract.d.ts";
import { and, type DatabaseExecutor, db, not, or, type Transaction } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { fromDateOnly, fromDbDecimal, fromDbList, fromNullableDateOnly, toDateOnly, toDbDecimal, toNullableDateOnly } from "@/lib/db-values";
import { canUseUnimed } from "@/lib/unimed/access";
import { effectiveDocumentKind } from "@/lib/unimed/defaults";
import { unimedAgeBracketSnapshotSchema, unimedConfigurationSchema } from "@/lib/unimed/schema";
import type { UnimedDocumentKind } from "@/lib/unimed/types";
import { getUsageDate } from "@/lib/usage/period";
import type { z } from "zod";

export type UnimedConfigurationInput = z.infer<typeof unimedConfigurationSchema>;

function dateOnly(value: string) {
  return new Date(`${value}T00:00:00.000Z`);
}

function previousDay(value: Date) {
  return new Date(value.getTime() - 24 * 60 * 60 * 1_000);
}

function validToBefore(nextValidFrom: Date | undefined) {
  return nextValidFrom ? previousDay(nextValidFrom) : null;
}

const CONFIGURATION_VERSION_LIMIT = 2;

export class UnimedConfigurationRetentionError extends Error {
  constructor() {
    super("A vigência informada é anterior às duas competências mais recentes e não pode ser mantida.");
    this.name = "UnimedConfigurationRetentionError";
  }
}

export class UnimedCurrentConfigurationRequiredError extends Error {
  constructor() {
    super("Esta vigência futura removeria a configuração que ainda está em uso. Atualize a próxima vigência ou aguarde até ela entrar em vigor.");
    this.name = "UnimedCurrentConfigurationRequiredError";
  }
}

async function configurationRetentionPlan(tx: Transaction, tenantId: string, savedValidFrom: Date) {
  const currentDate = getUsageDate();
  const storedPeriods = await tx.orm.public.UnimedPlanPriceVersion.where({ tenantId })
    .select("validFrom", "validTo")
    .orderBy(price => price.validFrom.desc())
    .distinct("validFrom", "validTo")
    .all();
  const periods = storedPeriods.map(withPeriodDates);
  const dates = [...new Set([savedValidFrom.getTime(), ...periods.map(row => row.validFrom.getTime())])].sort((left, right) => right - left);
  const retainedDates = dates.slice(0, CONFIGURATION_VERSION_LIMIT);
  if (!retainedDates.includes(savedValidFrom.getTime())) throw new UnimedConfigurationRetentionError();
  const current = periods.find(({ validFrom, validTo }) => validFrom <= currentDate && (!validTo || currentDate <= validTo));
  if (current && (savedValidFrom > currentDate || savedValidFrom < current.validFrom) && !retainedDates.includes(current.validFrom.getTime())) {
    throw new UnimedCurrentConfigurationRequiredError();
  }
  return {
    retained: retainedDates.map(value => new Date(value)),
    obsolete: dates.slice(CONFIGURATION_VERSION_LIMIT).map(value => new Date(value)),
    nextPricePeriod: dates
      .map(value => new Date(value))
      .filter(date => date > savedValidFrom)
      .at(-1),
  };
}

async function pruneOldConfigurationVersions(tx: Transaction, tenantId: string, retainedDates: Date[]) {
  const retained = retainedDates.map(toDateOnly);
  const orm = tx.orm.public;
  await orm.UnimedPlanPriceVersion.where(row => and(row.tenantId.eq(tenantId), row.validFrom.notIn(retained))).deleteAndCount();
  await orm.UnimedAddonPriceVersion.where(row => and(row.tenantId.eq(tenantId), row.validFrom.notIn(retained))).deleteAndCount();
  await orm.UnimedBillingSetting.where(row => and(row.tenantId.eq(tenantId), row.validFrom.notIn(retained))).deleteAndCount();
  await orm.UnimedCalculationRuleVersion.where(row => and(row.tenantId.eq(tenantId), row.validFrom.notIn(retained))).deleteAndCount();
}

async function findOrCreateAgeBracket(tx: Transaction, tenantId: string, bracket: AgeBracket, nextSortOrder: () => number) {
  // Existing rows are stable price identities and retain the legacy
  // definitions for records that predate the dated snapshot.
  const existing = await tx.orm.public.UnimedAgeBracket.select("id").first({ tenantId, code: bracket.code });
  // A ordem é consumida mesmo quando a faixa já existe.
  const sortOrder = nextSortOrder();
  return existing ?? tx.orm.public.UnimedAgeBracket.select("id").create({ tenantId, ...bracket, sortOrder, active: false });
}

export async function saveUnimedConfiguration(tenantId: string, actorIdentity: string | { moduleSessionId: string }, rawInput: UnimedConfigurationInput) {
  const input = unimedConfigurationSchema.parse(rawInput);
  const validFrom = dateOnly(input.validFrom);
  const validFromDay = toDateOnly(validFrom);
  const validTo = toDateOnly(previousDay(validFrom));

  return db.transaction(
    async tx => {
      const orm = tx.orm.public;
      await tx.query(
        tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`unimed-config:${tenantId}`}, 0))::text AS "lock"`.returnsRow({ lock: "pg/text@1" }).build(),
      );

      const userId = typeof actorIdentity === "string" ? actorIdentity : undefined;
      const actor = userId
        ? await orm.User.where({ id: userId, tenantId, status: "ACTIVE" })
            .select("id", "name", "role")
            .include("unimedAccess", access => access.select("tenantId", "level", "active"))
            .first()
        : null;
      const moduleSession =
        typeof actorIdentity === "object"
          ? await orm.UnimedModuleSession.where(session =>
              and(
                session.id.eq(actorIdentity.moduleSessionId),
                session.tenantId.eq(tenantId),
                session.level.eq("ADMIN"),
                session.revokedAt.isNull(),
                session.expiresAt.gt(new Date()),
              ),
            )
              .select("id", "level", "operatorName")
              .first()
          : null;
      if (
        !moduleSession &&
        (!actor ||
          !canUseUnimed(
            {
              role: actor.role,
              accessLevel: actor.unimedAccess?.active && actor.unimedAccess.tenantId === tenantId ? actor.unimedAccess.level : null,
            },
            "MANAGE_CONFIG",
          ))
      ) {
        throw new Error("Usuário sem permissão para configurar o módulo.");
      }

      const retention = await configurationRetentionPlan(tx, tenantId, validFrom);
      const ageBracketSnapshot = [...input.ageBrackets].sort((left, right) => left.sortOrder - right.sortOrder);
      const bracketIds = new Map<string, string>();
      let identityOrder = (await orm.UnimedAgeBracket.where({ tenantId }).aggregate(aggregate => ({ sortOrder: aggregate.max("sortOrder") }))).sortOrder ?? -1;
      for (const bracket of input.ageBrackets) {
        const saved = await findOrCreateAgeBracket(tx, tenantId, bracket, () => ++identityOrder);
        bracketIds.set(bracket.code, saved.id);
      }
      const [futureAddonPrice, nextBillingRow, nextRulesRow] = await Promise.all([
        orm.UnimedAddonPriceVersion.where(row => and(row.tenantId.eq(tenantId), row.validFrom.gt(validFromDay)))
          .select("validFrom")
          .orderBy(row => row.validFrom.asc())
          .first(),
        orm.UnimedBillingSetting.where(row => and(row.tenantId.eq(tenantId), row.validFrom.gt(validFromDay)))
          .select("validFrom")
          .orderBy(row => row.validFrom.asc())
          .first(),
        orm.UnimedCalculationRuleVersion.where(row => and(row.tenantId.eq(tenantId), row.validFrom.gt(validFromDay)))
          .select("validFrom")
          .orderBy(row => row.validFrom.asc())
          .first(),
      ]);
      const futureAddonStart = fromNullableDateOnly(futureAddonPrice?.validFrom) ?? undefined;
      const futureConfigurationStart = fromNullableDateOnly(nextBillingRow?.validFrom) ?? undefined;
      const nextRulesStart = fromNullableDateOnly(nextRulesRow?.validFrom) ?? undefined;
      const nextPlanPeriod = [futureConfigurationStart, retention.nextPricePeriod]
        .filter((period): period is Date => !!period)
        .sort((left, right) => left.getTime() - right.getTime())[0];
      // The next complete configuration also supersedes a renamed add-on.
      const nextAddonPeriod =
        futureAddonStart && (!futureConfigurationStart || futureAddonStart < futureConfigurationStart) ? futureAddonStart : futureConfigurationStart;

      await orm.UnimedPlanPriceVersion.where(row =>
        and(row.tenantId.eq(tenantId), row.validFrom.lt(validFromDay), or(row.validTo.isNull(), row.validTo.gte(validFromDay))),
      ).updateAndCount({ validTo });
      const submittedPrices = input.planPrices.map(price => {
        const ageBracketId = bracketIds.get(price.ageBracketCode);

        if (!ageBracketId) {
          throw new Error(`A faixa etária ${price.ageBracketCode} não foi persistida.`);
        }
        return { ...price, ageBracketId };
      });
      await orm.UnimedPlanPriceVersion.where(row =>
        and(
          row.tenantId.eq(tenantId),
          row.validFrom.eq(validFromDay),
          not(or(...submittedPrices.map(({ ageBracketId, planCode }) => and(row.ageBracketId.eq(ageBracketId), row.planCode.eq(planCode))))),
        ),
      ).deleteAndCount();
      const priceValidTo = toNullableDateOnly(validToBefore(nextPlanPeriod));
      for (const { ageBracketId, ...price } of submittedPrices) {
        const amounts = { companyAmount: toDbDecimal(price.companyAmount), employeeAmount: toDbDecimal(price.employeeAmount), validTo: priceValidTo };
        await orm.UnimedPlanPriceVersion.upsert({
          create: { tenantId, ageBracketId, planCode: price.planCode, validFrom: validFromDay, ...amounts },
          update: amounts,
          conflictOn: ["tenantId", "ageBracketId", "planCode", "validFrom"],
        });
      }

      await orm.UnimedAddonPriceVersion.where(row =>
        and(row.tenantId.eq(tenantId), row.validFrom.lt(validFromDay), or(row.validTo.isNull(), row.validTo.gte(validFromDay))),
      ).updateAndCount({ validTo });
      const addonCodes = input.addonPrices.map(({ code }) => code);
      const sameDayAddons = orm.UnimedAddonPriceVersion.where({ tenantId, validFrom: validFromDay });
      await (addonCodes.length > 0 ? sameDayAddons.where(row => row.code.notIn(addonCodes)) : sameDayAddons).deleteAndCount();
      const addonValidTo = toNullableDateOnly(validToBefore(nextAddonPeriod));
      for (const addon of input.addonPrices) {
        const values = { label: addon.label, amount: toDbDecimal(addon.amount), validTo: addonValidTo };
        await orm.UnimedAddonPriceVersion.upsert({
          create: { tenantId, code: addon.code, validFrom: validFromDay, ...values },
          update: values,
          conflictOn: ["tenantId", "code", "validFrom"],
        });
      }

      await orm.UnimedBillingSetting.where(row =>
        and(row.tenantId.eq(tenantId), row.validFrom.lt(validFromDay), or(row.validTo.isNull(), row.validTo.gte(validFromDay))),
      ).updateAndCount({ validTo });
      const billingValues = {
        closure: input.billingClosure,
        closingDay: input.billingClosure === "AUTOMATIC_DAY_25" ? 25 : null,
        validTo: toNullableDateOnly(validToBefore(futureConfigurationStart)),
        ageBracketSnapshot,
      };
      await orm.UnimedBillingSetting.upsert({
        create: { tenantId, validFrom: validFromDay, ...billingValues },
        update: billingValues,
        conflictOn: ["tenantId", "validFrom"],
      });

      await orm.UnimedCalculationRuleVersion.where(row =>
        and(row.tenantId.eq(tenantId), row.validFrom.lt(validFromDay), or(row.validTo.isNull(), row.validTo.gte(validFromDay))),
      ).updateAndCount({ validTo });
      const ruleValues = {
        annualAdjustment: toDbDecimal(input.annualAdjustmentPercent / 100),
        difference: toDbDecimal(input.differencePercent / 100),
        validTo: toNullableDateOnly(validToBefore(nextRulesStart)),
      };
      await orm.UnimedCalculationRuleVersion.upsert({
        create: { tenantId, validFrom: validFromDay, ...ruleValues },
        update: ruleValues,
        conflictOn: ["tenantId", "validFrom"],
      });

      const emailValues = {
        recipients: input.email.recipients,
        subjectTemplate: input.email.subjectTemplate,
        enabled: input.email.enabled,
      };
      await orm.UnimedEmailSetting.upsert({ create: { tenantId, ...emailValues }, update: emailValues, conflictOn: ["tenantId"] });

      if (input.reasons) {
        for (const reason of input.reasons.map(withEffectiveDocument)) {
          await orm.UnimedExclusionReason.upsert({
            create: { tenantId, ...reason, active: true },
            update: {
              label: reason.label,
              documentKind: reason.documentKind,
              active: true,
            },
            conflictOn: ["tenantId", "code"],
          });
        }
        const submittedCodes = input.reasons.map(reason => reason.code);
        await orm.UnimedExclusionReason.where(row => and(row.tenantId.eq(tenantId), row.code.notIn(submittedCodes))).updateAndCount({ active: false });
      }

      await pruneOldConfigurationVersions(tx, tenantId, retention.retained);
      const removedConfigurationPeriods = retention.obsolete;

      await orm.AuditLog.create({
        userId: actor?.id ?? null,
        action: "UPDATE",
        entity: "UnimedConfiguration",
        entityId: tenantId,
        metadata: {
          accessChannel: moduleSession ? "UNIMED_MODULE_PASSWORD" : "USER",
          accessLevel: moduleSession?.level ?? null,
          moduleSessionId: moduleSession?.id ?? null,
          operatorName: moduleSession?.operatorName ?? actor?.name ?? null,
          validFrom: input.validFrom,
          billingClosure: input.billingClosure,
          ageBrackets: input.ageBrackets.length,
          planPrices: input.planPrices.length,
          addonPrices: input.addonPrices.length,
          reasons: input.reasons?.length ?? null,
          removedConfigurationPeriods: removedConfigurationPeriods.map(date => date.toISOString().slice(0, 10)),
        },
      });

      return {
        validFrom: input.validFrom,
        ageBrackets: input.ageBrackets.length,
        planPrices: input.planPrices.length,
        addonPrices: input.addonPrices.length,
        reasons: input.reasons?.length ?? null,
        removedConfigurationPeriods: removedConfigurationPeriods.map(date => date.toISOString().slice(0, 10)),
      };
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}

/** Colunas `@db.Date` e `Decimal` saem daqui como `Date` e `decimal.js`, como os chamadores esperam. */
function withPeriodDates<T extends { validFrom: string; validTo: string | null }>(row: T) {
  return { ...row, validFrom: fromDateOnly(row.validFrom), validTo: fromNullableDateOnly(row.validTo) };
}

function planPriceFromDb<
  T extends { validFrom: string; validTo: string | null; companyAmount: { toString(): string }; employeeAmount: { toString(): string } },
>(row: T) {
  return { ...withPeriodDates(row), companyAmount: fromDbDecimal(row.companyAmount), employeeAmount: fromDbDecimal(row.employeeAmount) };
}

function addonPriceFromDb<T extends { validFrom: string; validTo: string | null; amount: { toString(): string } }>(row: T) {
  return { ...withPeriodDates(row), amount: fromDbDecimal(row.amount) };
}

function rulesFromDb<T extends { validFrom: string; validTo: string | null; annualAdjustment: { toString(): string }; difference: { toString(): string } }>(
  row: T,
) {
  return { ...withPeriodDates(row), annualAdjustment: fromDbDecimal(row.annualAdjustment), difference: fromDbDecimal(row.difference) };
}

type ValidityRow = Pick<ModelAccessor<Contract, "UnimedPlanPriceVersion", "public">, "tenantId" | "validFrom" | "validTo">;

/** Serve às quatro tabelas versionadas: as colunas de vigência têm os mesmos tipos. */
function activeConfigurationAt(tenantId: string, referenceDate: Date) {
  const day = toDateOnly(referenceDate);
  return (row: ValidityRow) => and(row.tenantId.eq(tenantId), row.validFrom.lte(day), or(row.validTo.isNull(), row.validTo.gte(day)));
}

type AgeBracket = UnimedConfigurationInput["ageBrackets"][number];

function ageBracketSnapshot(value: unknown): AgeBracket[] | undefined {
  if (value == null) return undefined;
  return unimedAgeBracketSnapshotSchema.parse(value);
}

export function unimedPricesWithAgeBracketSnapshot<T extends { ageBracket: Pick<AgeBracket, "code"> }>(prices: T[], value: unknown) {
  const snapshot = ageBracketSnapshot(value);
  if (!snapshot) return prices;
  const byCode = new Map(snapshot.map(bracket => [bracket.code, bracket]));
  return prices.map(price => {
    const bracket = byCode.get(price.ageBracket.code);
    return bracket ? { ...price, ageBracket: { ...price.ageBracket, ...bracket } } : price;
  });
}

async function readAgeBrackets(executor: DatabaseExecutor, tenantId: string, value: unknown) {
  return (
    ageBracketSnapshot(value) ??
    executor.orm.public.UnimedAgeBracket.where({ tenantId, active: true })
      .orderBy(bracket => bracket.sortOrder.asc())
      .all()
  );
}

/** A faixa é obrigatória no banco; o tipo da relação é que admite ausência. */
function withRequiredAgeBracket<T extends { ageBracket: unknown }>(price: T) {
  return { ...price, ageBracket: requireRecord(price.ageBracket as NonNullable<T["ageBracket"]> | null) };
}
export async function getUnimedCalculationConfiguration(tenantId: string, referenceDate = new Date(), transaction?: Transaction) {
  const activeAt = activeConfigurationAt(tenantId, referenceDate);
  const read = async (tx: Transaction) => {
    const orm = tx.orm.public;
    const [planPriceRows, addonPriceRows, billingRow] = await Promise.all([
      orm.UnimedPlanPriceVersion.where(activeAt)
        .include("ageBracket")
        .orderBy([price => price.planCode.asc(), price => price.ageBracket.sortOrder.asc()])
        .all(),
      orm.UnimedAddonPriceVersion.where(activeAt)
        .orderBy(price => price.code.asc())
        .all(),
      orm.UnimedBillingSetting.where(activeAt)
        .orderBy(setting => setting.validFrom.desc())
        .first(),
    ]);
    const planPrices = planPriceRows.map(row => withRequiredAgeBracket(planPriceFromDb(row)));
    const billing = billingRow ? withPeriodDates(billingRow) : null;
    const ageBrackets = await readAgeBrackets(tx, tenantId, billing?.ageBracketSnapshot);
    return {
      ageBrackets,
      planPrices: unimedPricesWithAgeBracketSnapshot(planPrices, billing?.ageBracketSnapshot),
      addonPrices: addonPriceRows.map(addonPriceFromDb),
      billing,
    };
  };
  return transaction ? read(transaction) : db.transaction(read, { isolationLevel: "RepeatableRead" });
}

function withEffectiveDocument<T extends { code: number; documentKind: UnimedDocumentKind }>(reason: T): T {
  return { ...reason, documentKind: effectiveDocumentKind(reason.code, reason.documentKind) };
}

export async function getUnimedConfiguration(tenantId: string, referenceDate = new Date()) {
  const activeAt = activeConfigurationAt(tenantId, referenceDate);
  return db.transaction(
    async tx => {
      const orm = tx.orm.public;
      const [calculation, rules, email, reasons] = await Promise.all([
        getUnimedCalculationConfiguration(tenantId, referenceDate, tx),
        orm.UnimedCalculationRuleVersion.where(activeAt)
          .orderBy(rule => rule.validFrom.desc())
          .first(),
        orm.UnimedEmailSetting.first({ tenantId }),
        orm.UnimedExclusionReason.where({ tenantId, active: true })
          .orderBy(reason => reason.code.asc())
          .all(),
      ]);
      return {
        ...calculation,
        rules: rules ? rulesFromDb(rules) : null,
        email: email ? { ...email, recipients: fromDbList(email.recipients) } : null,
        reasons: reasons.map(withEffectiveDocument),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function getUnimedSnapshotConfiguration(tenantId: string, referenceDate: Date, executor: DatabaseExecutor) {
  const activeAt = activeConfigurationAt(tenantId, referenceDate);
  const orm = executor.orm.public;
  const billingRow = await orm.UnimedBillingSetting.where(activeAt)
    .orderBy(setting => setting.validFrom.desc())
    .first();
  const billing = billingRow ? withPeriodDates(billingRow) : null;
  const ageBrackets = await readAgeBrackets(executor, tenantId, billing?.ageBracketSnapshot);
  const rules = await orm.UnimedCalculationRuleVersion.where(activeAt)
    .orderBy(rule => rule.validFrom.desc())
    .first();
  const reasons = await orm.UnimedExclusionReason.where({ tenantId, active: true })
    .orderBy(reason => reason.code.asc())
    .all();
  return { ageBrackets, billing, rules: rules ? rulesFromDb(rules) : null, reasons: reasons.map(withEffectiveDocument) };
}

export async function getUnimedPriceHistory(tenantId: string, executor?: DatabaseExecutor) {
  return executor
    ? readUnimedPriceHistory(tenantId, executor)
    : db.transaction(tx => readUnimedPriceHistory(tenantId, tx), { isolationLevel: "RepeatableRead" });
}

async function readUnimedPriceHistory(tenantId: string, executor: DatabaseExecutor) {
  const orm = executor.orm.public;
  const periods = await orm.UnimedPlanPriceVersion.where({ tenantId })
    .select("validFrom")
    .orderBy(price => price.validFrom.desc())
    .distinct("validFrom")
    .limit(CONFIGURATION_VERSION_LIMIT)
    .all();
  const validFromDays = periods.map(({ validFrom }) => validFrom);

  if (validFromDays.length === 0) return [];

  const planPriceRows = await orm.UnimedPlanPriceVersion.where(price => and(price.tenantId.eq(tenantId), price.validFrom.in(validFromDays)))
    .include("ageBracket")
    .orderBy([price => price.validFrom.desc(), price => price.planCode.asc(), price => price.ageBracket.sortOrder.asc()])
    .all();
  const addonPriceRows = await orm.UnimedAddonPriceVersion.where(price => and(price.tenantId.eq(tenantId), price.validFrom.in(validFromDays)))
    .orderBy([price => price.validFrom.desc(), price => price.code.asc()])
    .all();
  const billingVersions = await orm.UnimedBillingSetting.where(row => and(row.tenantId.eq(tenantId), row.validFrom.in(validFromDays)))
    .select("validFrom", "ageBracketSnapshot")
    .all();
  const planPrices = planPriceRows.map(row => withRequiredAgeBracket(planPriceFromDb(row)));
  const addonPrices = addonPriceRows.map(addonPriceFromDb);
  const bracketsByDate = new Map(billingVersions.map(row => [fromDateOnly(row.validFrom).getTime(), row.ageBracketSnapshot]));

  return validFromDays.map(fromDateOnly).map((validFrom, index) => {
    const periodPlanPrices = unimedPricesWithAgeBracketSnapshot(
      planPrices.filter(price => price.validFrom.getTime() === validFrom.getTime()),
      bracketsByDate.get(validFrom.getTime()),
    ).sort((left, right) => left.planCode.localeCompare(right.planCode) || left.ageBracket.sortOrder - right.ageBracket.sortOrder);
    const periodAddonPrices = addonPrices.filter(price => price.validFrom.getTime() === validFrom.getTime());

    return {
      status: index === 0 ? ("ACTIVE" as const) : ("PREVIOUS" as const),
      validFrom,
      validTo: periodPlanPrices[0]?.validTo ?? periodAddonPrices[0]?.validTo ?? null,
      planPrices: periodPlanPrices,
      addonPrices: periodAddonPrices,
    };
  });
}
