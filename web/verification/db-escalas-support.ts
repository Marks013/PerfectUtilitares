/**
 * Semente comum dos testes de acesso e do catálogo de turnos das Escalas contra
 * o PostgreSQL descartável. Tudo é gravado pelo `pg`, sem ORM, para as
 * expectativas valerem antes e depois da conversão.
 */
import type { EscalaActor } from "@/lib/escalas/access/access";
import type { EscalaInput } from "@/lib/escalas/types";
import { openSql } from "./db-test-support";

type Sql = Awaited<ReturnType<typeof openSql>>;

/** Empresas novas a cada execução: o histórico de aprovações é imutável e não pode ser apagado. */
export function escalasTenant(name: string) {
  const prefix = `${name}-${Date.now().toString(36)}`;
  const tenantId = `${prefix}-tenant`;
  const foreignTenantId = `${prefix}-foreign`;
  const adminId = `${prefix}-admin`;
  const operatorId = `${prefix}-operator`;
  const foreignId = `${prefix}-outsider`;
  const admin: EscalaActor = { userId: adminId, tenantId, admin: true };
  const account: EscalaActor = { userId: operatorId, tenantId, admin: false };
  const outsider: EscalaActor = { userId: foreignId, tenantId: foreignTenantId, admin: true };
  return { tenantId, foreignTenantId, adminId, operatorId, foreignId, admin, account, outsider, slug: prefix };
}
export type EscalasTenant = ReturnType<typeof escalasTenant>;

export async function seedTenant(sql: Sql, fixture: EscalasTenant) {
  await sql.rows(`INSERT INTO "Tenant" ("id", "name", "slug", "updatedAt") VALUES ($1, 'Acesso', $2, now()), ($3, 'Outra', $4, now())`, [
    fixture.tenantId,
    fixture.slug,
    fixture.foreignTenantId,
    `${fixture.slug}-outra`,
  ]);
  await sql.rows(
    `INSERT INTO "User" ("id", "tenantId", "email", "name", "passwordHash", "role", "updatedAt") VALUES
       ($1, $4, $1 || '@escalas.invalid', 'Admin', 'x', 'ADMIN', now()),
       ($2, $4, $2 || '@escalas.invalid', 'Operadora', 'x', 'OPERATOR', now()),
       ($3, $5, $3 || '@escalas.invalid', 'Outra', 'x', 'ADMIN', now())`,
    [fixture.adminId, fixture.operatorId, fixture.foreignId, fixture.tenantId, fixture.foreignTenantId],
  );
}

export async function insertWorkspace(sql: Sql, fixture: EscalasTenant, id: string, input: EscalaInput, revision = 1, createdById = fixture.adminId) {
  await sql.rows(
    `INSERT INTO "EscalaWorkspace" ("id", "tenantId", "branchCode", "branchName", "startDate", "endDate", "revision", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() AT TIME ZONE 'UTC')`,
    [id, fixture.tenantId, input.branchCode, input.branchName, input.startDate, input.endDate, revision],
  );
  await sql.rows(
    `INSERT INTO "EscalaRevision" ("id", "tenantId", "workspaceId", "revision", "status", "input", "createdById")
     VALUES ($1 || '-' || $3::int, $2, $1, $3::int, 'DRAFT', $4, $5)`,
    [id, fixture.tenantId, revision, JSON.stringify(input), createdById],
  );
}

/**
 * Segura um bloqueio por fora e confere que a operação fica esperando por ele.
 * A chave do bloqueio é a expectativa: trocar a chave faz o teste falhar.
 */
export async function expectToWaitForLock<T>(lock: string, operation: () => Promise<T>): Promise<T> {
  const holder = await openSql();
  await holder.rows("BEGIN");
  try {
    await holder.rows(lock);
    let settled = false;
    const pending = operation().finally(() => {
      settled = true;
    });
    pending.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 500));
    if (settled) {
      await pending;
      throw new Error("A operação terminou sem esperar pelo bloqueio.");
    }
    await holder.rows("COMMIT");
    return await pending;
  } finally {
    await holder.rows("ROLLBACK").catch(() => {});
    await holder.close();
  }
}

export const advisoryLock = (key: string) => `SELECT pg_advisory_xact_lock(hashtextextended('${key}', 0))`;

/** Planejamento sintético de dezembro de 2026, aceito pela aprovação e pelo catálogo. */
export function decemberInput(): EscalaInput {
  return {
    schemaVersion: 1,
    branchCode: "02",
    branchName: "Synthetic",
    startDate: "2026-11-30",
    endDate: "2027-01-03",
    visibleMonth: "2026-12",
    defaultWeeklyHours: 42,
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "Reviewed",
      reviewed: true,
      reviewedBy: "Administrator",
      validFrom: "2026-01-01",
      validUntil: "2027-12-31",
      weeklyLimit: 44,
      dailyLimitMinutes: 600,
      compensationAuthorized: false,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: false,
      nightWorkReviewed: false,
      limitContinuousWorkBlocks: false,
    },
    employees: [
      {
        id: "person",
        name: "Synthetic",
        registration: "0001",
        sector: "Loja",
        role: "Atendente",
        weeklyHours: 40,
        weeklyHoursMode: "INDIVIDUAL",
        shiftIds: ["s"],
        originalShiftIds: ["s"],
        activeFrom: "2020-01-01",
        scheduleMode: "TIMED",
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: 2,
        preferredOffDays: [],
        historyKnown: true,
        history: [{ employeeId: "person", date: "2026-11-29", kind: "WORK", shiftId: "s" }],
      },
    ],
    shifts: [{ id: "s", name: "Shift", segments: [{ start: 480, end: 720, kind: "WORK" }] }],
    demands: [],
    assignments: [],
  };
}
