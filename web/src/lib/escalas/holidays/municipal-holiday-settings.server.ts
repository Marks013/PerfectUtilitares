import { and, db, or, type DatabaseExecutor, type Transaction } from "@/lib/db";
import { type EscalaActor, lockEscalaAccess, requireEscalaCapability } from "../access/access";
import { isPlanningClosedHoliday } from "../calendar/calendar";
import { EscalaError } from "../errors";
import { municipalHolidayEditedDates } from "./municipal-holiday-admin-preview";
import {
  emptyMunicipalHolidaySettings,
  type HolidayWorkChanges,
  type HolidayWorkDenials,
  type MunicipalHolidaySettings,
  municipalHolidaySettingsSchema,
} from "./municipal-holiday-settings";

type SavedSettings = { revision: number; settings: MunicipalHolidaySettings };
type SavedAdminSettings = SavedSettings & { holidayWorkDenials: HolidayWorkDenials };
const stale = () => new EscalaError(409, "ESCALA_HOLIDAY_SETTINGS_STALE", "O calendário municipal mudou. Consulte a versão atual antes de salvar.");

export function municipalHolidaySettingsWritesEnabled() {
  return process.env.ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES !== "0";
}

export function requireMunicipalHolidaySettingsWrites() {
  if (!municipalHolidaySettingsWritesEnabled()) {
    throw new EscalaError(
      409,
      "ESCALA_HOLIDAY_SETTINGS_PAUSED",
      "A edição do calendário municipal está temporariamente desativada. Os feriados já cadastrados continuam valendo.",
    );
  }
}

function ordered(settings: MunicipalHolidaySettings): MunicipalHolidaySettings {
  const sortDates = (municipality: MunicipalHolidaySettings["UMUARAMA"]) => ({
    holidayDates: [...municipality.holidayDates].sort(),
    closedDates: [...municipality.closedDates].sort(),
  });
  return { UMUARAMA: sortDates(settings.UMUARAMA), ICARAIMA: sortDates(settings.ICARAIMA) };
}

export async function readMunicipalHolidaySettings(tenantId: string, executor: DatabaseExecutor = db): Promise<SavedSettings> {
  const row = await executor.orm.public.EscalaMunicipalHolidaySettings.select("revision", "snapshot").first({ tenantId });
  if (!row) return { revision: 0, settings: emptyMunicipalHolidaySettings() };
  const parsed = municipalHolidaySettingsSchema.safeParse(row.snapshot);
  if (!parsed.success) throw new EscalaError(409, "ESCALA_HOLIDAY_SETTINGS_INVALID", "O calendário municipal salvo não pôde ser conferido.");
  return { revision: row.revision, settings: ordered(parsed.data) };
}

export async function readHolidayWorkDenials(
  tenantId: string,
  municipality: keyof MunicipalHolidaySettings,
  executor: DatabaseExecutor = db,
): Promise<ReadonlySet<string>> {
  const rows = await executor.orm.public.EscalaHolidayWorkDenial.where({ tenantId, municipality }).select("date").all();
  return new Set(rows.map(row => row.date));
}

async function readAdminCalendar(tenantId: string, tx: Transaction): Promise<SavedAdminSettings> {
  const calendar = await readMunicipalHolidaySettings(tenantId, tx);
  const rows = await tx.orm.public.EscalaHolidayWorkDenial.where({ tenantId })
    .select("municipality", "date")
    .orderBy(row => row.date.asc())
    .all();
  return {
    ...calendar,
    holidayWorkDenials: {
      UMUARAMA: rows.filter(row => row.municipality === "UMUARAMA").map(row => row.date),
      ICARAIMA: rows.filter(row => row.municipality === "ICARAIMA").map(row => row.date),
    },
  };
}

export function readMunicipalHolidayAdminSettings(tenantId: string) {
  return db.transaction(tx => readAdminCalendar(tenantId, tx), { isolationLevel: "RepeatableRead" });
}

export function assertHolidayWorkChanges(settings: MunicipalHolidaySettings, changes: HolidayWorkChanges) {
  if (changes.some(({ municipality, date }) => !isPlanningClosedHoliday(date) && !settings[municipality].closedDates.includes(date))) {
    throw new EscalaError(400, "ESCALA_HOLIDAY_WORK_NOT_CLOSED", "Altere a permissão apenas nas datas em que a loja fica fechada por feriado.");
  }
}

export async function requireMunicipalHolidayAdministrator(actor: EscalaActor, tx?: Transaction) {
  if (!actor.admin || !actor.userId) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem configurar os feriados municipais.");
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
}

export async function saveMunicipalHolidaySettings(
  actor: EscalaActor,
  expectedRevision: number,
  settings: MunicipalHolidaySettings,
  holidayWorkChanges: HolidayWorkChanges = [],
): Promise<SavedAdminSettings> {
  requireMunicipalHolidaySettingsWrites();
  const parsed = municipalHolidaySettingsSchema.safeParse(settings);
  if (!parsed.success) throw new EscalaError(400, "ESCALA_HOLIDAY_SETTINGS_INVALID", "Confira as datas dos feriados e dos fechamentos.");
  const snapshot = ordered(parsed.data);
  assertHolidayWorkChanges(snapshot, holidayWorkChanges);
  return db.transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireMunicipalHolidayAdministrator(actor, tx);
    const current = await readAdminCalendar(actor.tenantId, tx);
    if (current.revision !== expectedRevision) throw stale();
    if (holidayWorkChanges.some(({ municipality, date, allowed }) => current.holidayWorkDenials[municipality].includes(date) !== allowed)) throw stale();
    const calendarChanged = JSON.stringify(current.settings) !== JSON.stringify(snapshot);
    if (!holidayWorkChanges.length && !calendarChanged) return current;
    const revision = current.revision + Number(calendarChanged);
    // A row with revision > 0 activates the municipal calendar projection.
    // A permission-only update must not create or modify that row.
    if (calendarChanged && current.revision === 0) {
      const created = await tx.orm.public.EscalaMunicipalHolidaySettings.createAndCount([{ tenantId: actor.tenantId, revision, snapshot }], {
        onConflict: "skip",
      });
      if (created !== 1) throw stale();
    } else if (calendarChanged) {
      const updated = await tx.orm.public.EscalaMunicipalHolidaySettings.where({ tenantId: actor.tenantId, revision: expectedRevision }).updateAndCount({
        revision,
        snapshot,
      });
      if (updated !== 1) throw stale();
    }
    const allowed = holidayWorkChanges.filter(change => change.allowed);
    const denied = holidayWorkChanges.filter(change => !change.allowed);
    if (allowed.length)
      await tx.orm.public.EscalaHolidayWorkDenial.where(row =>
        and(row.tenantId.eq(actor.tenantId), or(...allowed.map(({ municipality, date }) => and(row.municipality.eq(municipality), row.date.eq(date))))),
      ).deleteAndCount();
    if (denied.length)
      await tx.orm.public.EscalaHolidayWorkDenial.createAndCount(denied.map(({ municipality, date }) => ({ tenantId: actor.tenantId, municipality, date })));
    await tx.orm.public.AuditLog.create({
      userId: actor.userId,
      action: "UPDATE",
      entity: "EscalaMunicipalHolidaySettings",
      entityId: actor.tenantId,
      metadata: {
        previousRevision: current.revision,
        revision,
        changes: municipalHolidayEditedDates(current.settings, snapshot),
        ...(holidayWorkChanges.length ? { holidayWorkChanges } : {}),
      },
    });
    return {
      revision,
      settings: snapshot,
      holidayWorkDenials: {
        UMUARAMA: applyHolidayWorkChanges(current.holidayWorkDenials, holidayWorkChanges, "UMUARAMA"),
        ICARAIMA: applyHolidayWorkChanges(current.holidayWorkDenials, holidayWorkChanges, "ICARAIMA"),
      },
    };
  });
}

function applyHolidayWorkChanges(current: HolidayWorkDenials, changes: HolidayWorkChanges, municipality: keyof MunicipalHolidaySettings) {
  const days = new Set(current[municipality]);
  for (const change of changes) {
    if (change.municipality !== municipality) continue;
    if (change.allowed) days.delete(change.date);
    else days.add(change.date);
  }
  return [...days].sort();
}
