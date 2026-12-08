import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { type EscalaActor, lockEscalaAccess, requireEscalaCapability } from "./access";
import { EscalaError } from "./errors";
import { municipalHolidayEditedDates } from "./municipal-holiday-admin-preview";
import { emptyMunicipalHolidaySettings, type MunicipalHolidaySettings, municipalHolidaySettingsSchema } from "./municipal-holiday-settings";

type HolidaySettingsDatabase = Pick<Prisma.TransactionClient, "escalaMunicipalHolidaySettings">;
type SavedSettings = { revision: number; settings: MunicipalHolidaySettings };
const stale = () => new EscalaError(409, "ESCALA_HOLIDAY_SETTINGS_STALE", "O calendário municipal mudou. Consulte a versão atual antes de salvar.");

export function municipalHolidaySettingsWritesEnabled() {
  return process.env.ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES === "1";
}

export function requireMunicipalHolidaySettingsWrites() {
  if (!municipalHolidaySettingsWritesEnabled()) {
    throw new EscalaError(409, "ESCALA_HOLIDAY_SETTINGS_PAUSED",
      "A edição do calendário municipal está temporariamente desativada. Os feriados já cadastrados continuam valendo.");
  }
}

function ordered(settings: MunicipalHolidaySettings): MunicipalHolidaySettings {
  const sortDates = (municipality: MunicipalHolidaySettings["UMUARAMA"]) => ({
    holidayDates: [...municipality.holidayDates].sort(), closedDates: [...municipality.closedDates].sort(),
  });
  return { UMUARAMA: sortDates(settings.UMUARAMA), ICARAIMA: sortDates(settings.ICARAIMA) };
}

export async function readMunicipalHolidaySettings(tenantId: string, db: HolidaySettingsDatabase = prisma): Promise<SavedSettings> {
  const row = await db.escalaMunicipalHolidaySettings.findUnique({
    where: { tenantId }, select: { revision: true, snapshot: true },
  });
  if (!row) return { revision: 0, settings: emptyMunicipalHolidaySettings() };
  const parsed = municipalHolidaySettingsSchema.safeParse(row.snapshot);
  if (!parsed.success) throw new EscalaError(409, "ESCALA_HOLIDAY_SETTINGS_INVALID", "O calendário municipal salvo não pôde ser conferido.");
  return { revision: row.revision, settings: ordered(parsed.data) };
}

export async function requireMunicipalHolidayAdministrator(actor: EscalaActor, tx?: Prisma.TransactionClient) {
  if (!actor.admin || !actor.userId) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem configurar os feriados municipais.");
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
}

export async function saveMunicipalHolidaySettings(actor: EscalaActor, expectedRevision: number, settings: MunicipalHolidaySettings): Promise<SavedSettings> {
  requireMunicipalHolidaySettingsWrites();
  const parsed = municipalHolidaySettingsSchema.safeParse(settings);
  if (!parsed.success) throw new EscalaError(400, "ESCALA_HOLIDAY_SETTINGS_INVALID", "Confira as datas dos feriados e dos fechamentos.");
  const snapshot = ordered(parsed.data);
  return prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireMunicipalHolidayAdministrator(actor, tx);
    const current = await readMunicipalHolidaySettings(actor.tenantId, tx);
    if (current.revision !== expectedRevision) throw stale();
    if (JSON.stringify(current.settings) === JSON.stringify(snapshot)) return current;
    const revision = current.revision + 1;
    if (current.revision === 0) {
      const created = await tx.escalaMunicipalHolidaySettings.createMany({
        data: { tenantId: actor.tenantId, revision, snapshot }, skipDuplicates: true,
      });
      if (created.count !== 1) throw stale();
    } else {
      const updated = await tx.escalaMunicipalHolidaySettings.updateMany({
        where: { tenantId: actor.tenantId, revision: expectedRevision }, data: { revision, snapshot },
      });
      if (updated.count !== 1) throw stale();
    }
    await tx.auditLog.create({ data: { userId: actor.userId, action: "UPDATE", entity: "EscalaMunicipalHolidaySettings",
      entityId: actor.tenantId, metadata: { previousRevision: current.revision, revision,
        changes: municipalHolidayEditedDates(current.settings, snapshot) } } });
    return { revision, settings: snapshot };
  });
}
