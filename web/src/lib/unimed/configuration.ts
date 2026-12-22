import { Prisma, type UnimedDocumentKind } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { canUseUnimed } from "@/lib/unimed/access";
import { effectiveDocumentKind } from "@/lib/unimed/defaults";
import { unimedAgeBracketSnapshotSchema, unimedConfigurationSchema } from "@/lib/unimed/schema";
import { getUsageDate } from "@/lib/usage/period";
import type { z } from "zod";

export type UnimedConfigurationInput = z.infer<
  typeof unimedConfigurationSchema
>;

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
    super(
      "A vigência informada é anterior às duas competências mais recentes e não pode ser mantida.",
    );
    this.name = "UnimedConfigurationRetentionError";
  }
}

export class UnimedCurrentConfigurationRequiredError extends Error {
  constructor() {
    super("Esta vigência futura removeria a configuração que ainda está em uso. Atualize a próxima vigência ou aguarde até ela entrar em vigor.");
    this.name = "UnimedCurrentConfigurationRequiredError";
  }
}

async function configurationRetentionPlan(tx: Prisma.TransactionClient, tenantId: string, savedValidFrom: Date) {
  const currentDate = getUsageDate();
  const periods = await tx.unimedPlanPriceVersion.findMany({
    where: { tenantId },
    select: { validFrom: true, validTo: true },
    distinct: ["validFrom", "validTo"],
    orderBy: { validFrom: "desc" },
  });
  const dates = [...new Set([savedValidFrom.getTime(), ...periods.map(row => row.validFrom.getTime())])]
    .sort((left, right) => right - left);
  const retainedDates = dates.slice(0, CONFIGURATION_VERSION_LIMIT);
  if (!retainedDates.includes(savedValidFrom.getTime())) throw new UnimedConfigurationRetentionError();
  const current = periods.find(({ validFrom, validTo }) =>
    validFrom <= currentDate && (!validTo || currentDate <= validTo));
  if (current && (savedValidFrom > currentDate || savedValidFrom < current.validFrom)
    && !retainedDates.includes(current.validFrom.getTime())) {
    throw new UnimedCurrentConfigurationRequiredError();
  }
  return {
    retained: retainedDates.map(value => new Date(value)),
    obsolete: dates.slice(CONFIGURATION_VERSION_LIMIT).map(value => new Date(value)),
    nextPricePeriod: dates.map(value => new Date(value)).filter(date => date > savedValidFrom).at(-1),
  };
}

async function pruneOldConfigurationVersions(
  tx: Prisma.TransactionClient,
  tenantId: string,
  retainedDates: Date[],
) {
  await Promise.all([
    tx.unimedPlanPriceVersion.deleteMany({
      where: { tenantId, validFrom: { notIn: retainedDates } },
    }),
    tx.unimedAddonPriceVersion.deleteMany({
      where: { tenantId, validFrom: { notIn: retainedDates } },
    }),
    tx.unimedBillingSetting.deleteMany({
      where: { tenantId, validFrom: { notIn: retainedDates } },
    }),
    tx.unimedCalculationRuleVersion.deleteMany({
      where: { tenantId, validFrom: { notIn: retainedDates } },
    }),
  ]);

}

export async function saveUnimedConfiguration(
  tenantId: string,
  actorIdentity: string | { moduleSessionId: string },
  rawInput: UnimedConfigurationInput,
) {
  const input = unimedConfigurationSchema.parse(rawInput);
  const validFrom = dateOnly(input.validFrom);
  const validTo = previousDay(validFrom);

  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`unimed-config:${tenantId}`}, 0))::text AS "lock"`,
      );

      const userId =
        typeof actorIdentity === "string" ? actorIdentity : undefined;
      const actor = userId
        ? await tx.user.findFirst({
            where: { id: userId, tenantId, status: "ACTIVE" },
            select: {
              id: true,
              name: true,
              role: true,
              unimedAccess: {
                select: { tenantId: true, level: true, active: true },
              },
            },
          })
        : null;
      const moduleSession =
        typeof actorIdentity === "object"
          ? await tx.unimedModuleSession.findFirst({
              where: {
                id: actorIdentity.moduleSessionId,
                tenantId,
                level: "ADMIN",
                revokedAt: null,
                expiresAt: { gt: new Date() },
              },
              select: { id: true, level: true, operatorName: true },
            })
          : null;
      if (
        !moduleSession &&
        (!actor ||
          !canUseUnimed(
            {
              role: actor.role,
              accessLevel:
                actor.unimedAccess?.active &&
                actor.unimedAccess.tenantId === tenantId
                  ? actor.unimedAccess.level
                  : null,
            },
            "MANAGE_CONFIG",
          ))
      ) {
        throw new Error("Usuário sem permissão para configurar o módulo.");
      }

      const retention = await configurationRetentionPlan(tx, tenantId, validFrom);
      const ageBracketSnapshot = [...input.ageBrackets].sort((left, right) => left.sortOrder - right.sortOrder);
      const bracketIds = new Map<string, string>();
      let identityOrder = (await tx.unimedAgeBracket.aggregate({
        where: { tenantId }, _max: { sortOrder: true },
      }))._max.sortOrder ?? -1;
      for (const bracket of input.ageBrackets) {
        const saved = await tx.unimedAgeBracket.upsert({
          where: {
            tenantId_code: { tenantId, code: bracket.code },
          },
          create: {
            tenantId,
            ...bracket,
            sortOrder: ++identityOrder,
            active: false,
          },
          // Existing rows are stable price identities and retain the legacy
          // definitions for records that predate the dated snapshot.
          update: {},
          select: { id: true },
        });
        bracketIds.set(bracket.code, saved.id);
      }
      const [futureAddonPrices, nextBilling, nextRules] =
        await Promise.all([
          tx.unimedAddonPriceVersion.findMany({
            where: { tenantId, validFrom: { gt: validFrom } },
            select: { validFrom: true },
            orderBy: { validFrom: "asc" },
            take: 1,
          }),
          tx.unimedBillingSetting.findFirst({
            where: { tenantId, validFrom: { gt: validFrom } },
            select: { validFrom: true },
            orderBy: { validFrom: "asc" },
          }),
          tx.unimedCalculationRuleVersion.findFirst({
            where: { tenantId, validFrom: { gt: validFrom } },
            select: { validFrom: true },
            orderBy: { validFrom: "asc" },
          }),
        ]);
      const futureAddonStart = futureAddonPrices[0]?.validFrom;
      const futureConfigurationStart = nextBilling?.validFrom;
      const nextPlanPeriod = [futureConfigurationStart, retention.nextPricePeriod]
        .filter((period): period is Date => !!period)
        .sort((left, right) => left.getTime() - right.getTime())[0];
      // The next complete configuration also supersedes a renamed add-on.
      const nextAddonPeriod =
        futureAddonStart &&
        (!futureConfigurationStart ||
          futureAddonStart < futureConfigurationStart)
          ? futureAddonStart
          : futureConfigurationStart;

      await tx.unimedPlanPriceVersion.updateMany({
        where: {
          tenantId,
          validFrom: { lt: validFrom },
          OR: [{ validTo: null }, { validTo: { gte: validFrom } }],
        },
        data: { validTo },
      });
      const submittedPrices = input.planPrices.map((price) => {
        const ageBracketId = bracketIds.get(price.ageBracketCode);

        if (!ageBracketId) {
          throw new Error(
            `A faixa etária ${price.ageBracketCode} não foi persistida.`,
          );
        }
        return { ...price, ageBracketId };
      });
      await tx.unimedPlanPriceVersion.deleteMany({
        where: {
          tenantId,
          validFrom,
          NOT: { OR: submittedPrices.map(({ ageBracketId, planCode }) => ({ ageBracketId, planCode })) },
        },
      });
      const priceValidTo = validToBefore(nextPlanPeriod);
      for (const { ageBracketId, ...price } of submittedPrices) {
        await tx.unimedPlanPriceVersion.upsert({
          where: {
            tenantId_ageBracketId_planCode_validFrom: {
              tenantId,
              ageBracketId,
              planCode: price.planCode,
              validFrom,
            },
          },
          create: {
            tenantId,
            ageBracketId,
            planCode: price.planCode,
            companyAmount: price.companyAmount,
            employeeAmount: price.employeeAmount,
            validFrom,
            validTo: priceValidTo,
          },
          update: {
            companyAmount: price.companyAmount,
            employeeAmount: price.employeeAmount,
            validTo: priceValidTo,
          },
        });
      }

      await tx.unimedAddonPriceVersion.updateMany({
        where: {
          tenantId,
          validFrom: { lt: validFrom },
          OR: [{ validTo: null }, { validTo: { gte: validFrom } }],
        },
        data: { validTo },
      });
      const addonCodes = input.addonPrices.map(({ code }) => code);
      await tx.unimedAddonPriceVersion.deleteMany({
        where: {
          tenantId,
          validFrom,
          ...(addonCodes.length > 0 ? { code: { notIn: addonCodes } } : {}),
        },
      });
      const addonValidTo = validToBefore(nextAddonPeriod);
      for (const addon of input.addonPrices) {
        await tx.unimedAddonPriceVersion.upsert({
          where: {
            tenantId_code_validFrom: {
              tenantId,
              code: addon.code,
              validFrom,
            },
          },
          create: {
            tenantId,
            ...addon,
            validFrom,
            validTo: addonValidTo,
          },
          update: {
            label: addon.label,
            amount: addon.amount,
            validTo: addonValidTo,
          },
        });
      }

      await tx.unimedBillingSetting.updateMany({
        where: {
          tenantId,
          validFrom: { lt: validFrom },
          OR: [{ validTo: null }, { validTo: { gte: validFrom } }],
        },
        data: { validTo },
      });
      await tx.unimedBillingSetting.upsert({
        where: { tenantId_validFrom: { tenantId, validFrom } },
        create: {
          tenantId,
          closure: input.billingClosure,
          closingDay: input.billingClosure === "AUTOMATIC_DAY_25" ? 25 : null,
          validFrom,
          validTo: validToBefore(nextBilling?.validFrom),
          ageBracketSnapshot,
        },
        update: {
          closure: input.billingClosure,
          closingDay: input.billingClosure === "AUTOMATIC_DAY_25" ? 25 : null,
          validTo: validToBefore(nextBilling?.validFrom),
          ageBracketSnapshot,
        },
      });

      await tx.unimedCalculationRuleVersion.updateMany({
        where: {
          tenantId,
          validFrom: { lt: validFrom },
          OR: [{ validTo: null }, { validTo: { gte: validFrom } }],
        },
        data: { validTo },
      });
      await tx.unimedCalculationRuleVersion.upsert({
        where: { tenantId_validFrom: { tenantId, validFrom } },
        create: {
          tenantId,
          annualAdjustment: input.annualAdjustmentPercent / 100,
          difference: input.differencePercent / 100,
          validFrom,
          validTo: validToBefore(nextRules?.validFrom),
        },
        update: {
          annualAdjustment: input.annualAdjustmentPercent / 100,
          difference: input.differencePercent / 100,
          validTo: validToBefore(nextRules?.validFrom),
        },
      });

      await tx.unimedEmailSetting.upsert({
        where: { tenantId },
        create: {
          tenantId,
          recipients: input.email.recipients,
          subjectTemplate: input.email.subjectTemplate,
          enabled: input.email.enabled,
        },
        update: {
          recipients: input.email.recipients,
          subjectTemplate: input.email.subjectTemplate,
          enabled: input.email.enabled,
        },
      });

      if (input.reasons) {
        for (const reason of input.reasons.map(withEffectiveDocument)) {
          await tx.unimedExclusionReason.upsert({
            where: { tenantId_code: { tenantId, code: reason.code } },
            create: { tenantId, ...reason, active: true },
            update: {
              label: reason.label,
              documentKind: reason.documentKind,
              active: true,
            },
          });
        }
        await tx.unimedExclusionReason.updateMany({
          where: {
            tenantId,
            code: { notIn: input.reasons.map((reason) => reason.code) },
          },
          data: { active: false },
        });
      }

      await pruneOldConfigurationVersions(tx, tenantId, retention.retained);
      const removedConfigurationPeriods = retention.obsolete;

      await tx.auditLog.create({
        data: {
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
            removedConfigurationPeriods: removedConfigurationPeriods.map(
              (date) => date.toISOString().slice(0, 10),
            ),
          },
        },
      });

      return {
        validFrom: input.validFrom,
        ageBrackets: input.ageBrackets.length,
        planPrices: input.planPrices.length,
        addonPrices: input.addonPrices.length,
        reasons: input.reasons?.length ?? null,
        removedConfigurationPeriods: removedConfigurationPeriods.map((date) =>
          date.toISOString().slice(0, 10),
        ),
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 30_000,
    },
  );
}

function activeConfigurationAt(referenceDate: Date) {
  return {
    validFrom: { lte: referenceDate },
    OR: [{ validTo: null }, { validTo: { gte: referenceDate } }],
  };
}

type AgeBracket = UnimedConfigurationInput["ageBrackets"][number];

function ageBracketSnapshot(value: Prisma.JsonValue | undefined): AgeBracket[] | undefined {
  if (value == null) return undefined;
  return unimedAgeBracketSnapshotSchema.parse(value);
}

export function unimedPricesWithAgeBracketSnapshot<T extends { ageBracket: Pick<AgeBracket, "code"> }>(
  prices: T[],
  value: Prisma.JsonValue | undefined,
) {
  const snapshot = ageBracketSnapshot(value);
  if (!snapshot) return prices;
  const byCode = new Map(snapshot.map(bracket => [bracket.code, bracket]));
  return prices.map(price => {
    const bracket = byCode.get(price.ageBracket.code);
    return bracket ? { ...price, ageBracket: { ...price.ageBracket, ...bracket } } : price;
  });
}

async function readAgeBrackets(db: Prisma.TransactionClient, tenantId: string, value: Prisma.JsonValue | undefined) {
  return ageBracketSnapshot(value) ?? db.unimedAgeBracket.findMany({
    where: { tenantId, active: true },
    orderBy: { sortOrder: "asc" },
  });
}

export async function getUnimedCalculationConfiguration(
  tenantId: string,
  referenceDate = new Date(),
  db?: Prisma.TransactionClient,
) {
  const activeAt = activeConfigurationAt(referenceDate);
  const read = async (tx: Prisma.TransactionClient) => {
    const [planPrices, addonPrices, billing] = await Promise.all([
      tx.unimedPlanPriceVersion.findMany({
        where: { tenantId, ...activeAt },
        include: { ageBracket: true },
        orderBy: [{ planCode: "asc" }, { ageBracket: { sortOrder: "asc" } }],
      }),
      tx.unimedAddonPriceVersion.findMany({
        where: { tenantId, ...activeAt },
        orderBy: { code: "asc" },
      }),
      tx.unimedBillingSetting.findFirst({
        where: { tenantId, ...activeAt },
        orderBy: { validFrom: "desc" },
      }),
    ]);
    const ageBrackets = await readAgeBrackets(tx, tenantId, billing?.ageBracketSnapshot);
    return {
      ageBrackets,
      planPrices: unimedPricesWithAgeBracketSnapshot(planPrices, billing?.ageBracketSnapshot),
      addonPrices,
      billing,
    };
  };
  return db ? read(db) : prisma.$transaction(read, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

function withEffectiveDocument<T extends { code: number; documentKind: UnimedDocumentKind }>(reason: T): T {
  return { ...reason, documentKind: effectiveDocumentKind(reason.code, reason.documentKind) };
}

export async function getUnimedConfiguration(
  tenantId: string,
  referenceDate = new Date(),
) {
  const activeAt = activeConfigurationAt(referenceDate);
  return prisma.$transaction(async tx => {
    const [calculation, rules, email, reasons] = await Promise.all([
      getUnimedCalculationConfiguration(tenantId, referenceDate, tx),
      tx.unimedCalculationRuleVersion.findFirst({
        where: { tenantId, ...activeAt },
        orderBy: { validFrom: "desc" },
      }),
      tx.unimedEmailSetting.findUnique({ where: { tenantId } }),
      tx.unimedExclusionReason.findMany({
        where: { tenantId, active: true },
        orderBy: { code: "asc" },
      }),
    ]);
    return { ...calculation, rules, email, reasons: reasons.map(withEffectiveDocument) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function getUnimedSnapshotConfiguration(
  tenantId: string,
  referenceDate: Date,
  db: Prisma.TransactionClient,
) {
  const activeAt = activeConfigurationAt(referenceDate);
  const billing = await db.unimedBillingSetting.findFirst({
    where: { tenantId, ...activeAt },
    orderBy: { validFrom: "desc" },
  });
  const ageBrackets = await readAgeBrackets(db, tenantId, billing?.ageBracketSnapshot);
  const rules = await db.unimedCalculationRuleVersion.findFirst({
    where: { tenantId, ...activeAt },
    orderBy: { validFrom: "desc" },
  });
  const reasons = await db.unimedExclusionReason.findMany({
    where: { tenantId, active: true },
    orderBy: { code: "asc" },
  });
  return { ageBrackets, billing, rules, reasons: reasons.map(withEffectiveDocument) };
}

export async function getUnimedPriceHistory(
  tenantId: string,
  db?: Prisma.TransactionClient,
) {
  return db ? readUnimedPriceHistory(tenantId, db) : prisma.$transaction(
    tx => readUnimedPriceHistory(tenantId, tx),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

async function readUnimedPriceHistory(
  tenantId: string,
  db: Prisma.TransactionClient,
) {
  const periods = await db.unimedPlanPriceVersion.findMany({
    where: { tenantId },
    select: { validFrom: true },
    distinct: ["validFrom"],
    orderBy: { validFrom: "desc" },
    take: CONFIGURATION_VERSION_LIMIT,
  });
  const validFromDates = periods.map(({ validFrom }) => validFrom);

  if (validFromDates.length === 0) return [];

  const planPrices = await db.unimedPlanPriceVersion.findMany({
    where: { tenantId, validFrom: { in: validFromDates } },
    include: { ageBracket: true },
    orderBy: [
      { validFrom: "desc" },
      { planCode: "asc" },
      { ageBracket: { sortOrder: "asc" } },
    ],
  });
  const addonPrices = await db.unimedAddonPriceVersion.findMany({
    where: { tenantId, validFrom: { in: validFromDates } },
    orderBy: [{ validFrom: "desc" }, { code: "asc" }],
  });
  const billingVersions = await db.unimedBillingSetting.findMany({
    where: { tenantId, validFrom: { in: validFromDates } },
    select: { validFrom: true, ageBracketSnapshot: true },
  });
  const bracketsByDate = new Map(billingVersions.map(row => [row.validFrom.getTime(), row.ageBracketSnapshot]));

  return periods.map((period, index) => {
    const periodPlanPrices = unimedPricesWithAgeBracketSnapshot(
      planPrices.filter((price) => price.validFrom.getTime() === period.validFrom.getTime()),
      bracketsByDate.get(period.validFrom.getTime()),
    ).sort((left, right) =>
      left.planCode.localeCompare(right.planCode) || left.ageBracket.sortOrder - right.ageBracket.sortOrder);
    const periodAddonPrices = addonPrices.filter(
      (price) => price.validFrom.getTime() === period.validFrom.getTime(),
    );

    return {
      status: index === 0 ? ("ACTIVE" as const) : ("PREVIOUS" as const),
      validFrom: period.validFrom,
      validTo:
        periodPlanPrices[0]?.validTo ?? periodAddonPrices[0]?.validTo ?? null,
      planPrices: periodPlanPrices,
      addonPrices: periodAddonPrices,
    };
  });
}
