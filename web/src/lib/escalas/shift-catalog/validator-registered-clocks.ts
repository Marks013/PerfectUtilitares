import { prisma } from "@/lib/prisma";
import { codigoJornadaAliases, formatCodigoJornada } from "@/lib/codigos/code-format";
import type { Prisma } from "@/generated/prisma/client";
import { EscalaError } from "../errors";
import type { TurnoCatalogEntryDto, TurnoClockMarks } from "./contracts";
import { isValidatorIntegrationCode, markingKey, readTurnoClockMarks, turnoClockWorkMinutes } from "./domain";

type ValidatorClock = { code?: number; validatorCodeText?: string; conflict?: true };
type Database = Pick<Prisma.TransactionClient, "codigoJornada">;
type ValidatorRow = { codigo: string; horariosNormalizado: string };
const columns = { horariosNormalizado: true, codigo: true } as const;
const maximumRegistryRows = 5000;

function canonCode(value: string): number | undefined {
  const code = Number(value);
  return /^\d{1,4}$/.test(value) && isValidatorIntegrationCode(code) ? code : undefined;
}

function marksFromRegistry(value: string): TurnoClockMarks | null {
  return readTurnoClockMarks(value.trim().split(/\s+/).length === 2 ? `${value.trim()} 00:00 00:00` : value);
}

function normalForms(marks: TurnoClockMarks): string[] {
  return marks[2] === "00:00" && marks[3] === "00:00" ? [marks.join(" "), marks.slice(0, 2).join(" ")] : [marks.join(" ")];
}

function validatorDefinition(rows: readonly ValidatorRow[]): TurnoCatalogEntryDto | null {
  if (!rows.length) return null;
  const rawCode = rows[0].codigo, code = canonCode(rawCode), marks = marksFromRegistry(rows[0].horariosNormalizado);
  if (code === undefined || !marks || rows.some(row => {
    const candidate = marksFromRegistry(row.horariosNormalizado);
    return row.codigo !== rawCode || !candidate || markingKey(candidate) !== markingKey(marks);
  })) return null;
  const codeText = formatCodigoJornada(rawCode);
  return { code, name: marks.join(" "), markings: marks, fromValidator: true,
    ...(codeText !== String(code) ? { validatorCodeText: codeText } : {}) };
}

export async function getValidatorTurnoClock(code: number, db: Database = prisma): Promise<TurnoCatalogEntryDto | null> {
  if (!isValidatorIntegrationCode(code)) return null;
  const rows = await db.codigoJornada.findMany({ where: { codigo: { in: codigoJornadaAliases(String(code)) } }, select: columns, take: maximumRegistryRows + 1 });
  const entry = rows.length <= maximumRegistryRows ? validatorDefinition(rows) : null;
  if (!entry) return null;
  const matches = await db.codigoJornada.findMany({ where: { horariosNormalizado: { in: normalForms(entry.markings) } }, select: columns });
  return matches.length && matches.every(row => row.codigo === rows[0].codigo) ? entry : null;
}

/** Small reference registry. Do not take a partial list that could hide duplicate codes. */
export async function listValidatorTurnoClocks(duration: number, db: Database = prisma): Promise<TurnoCatalogEntryDto[]> {
  if (!Number.isInteger(duration) || duration < 1 || duration > 360) return [];
  const rows = await db.codigoJornada.findMany({ select: columns, take: maximumRegistryRows + 1 });
  if (rows.length > maximumRegistryRows) throw new EscalaError(409, "VALIDATOR_CLOCK_LIMIT", "O cadastro do Validador excede o limite de conferência. Consulte a administração.");
  const byCode = new Map<number, ValidatorRow[]>(), codesByMarks = new Map<string, Set<string>>();
  for (const row of rows) {
    const code = canonCode(row.codigo);
    if (code !== undefined) {
      const known = byCode.get(code) ?? [];
      known.push(row); byCode.set(code, known);
    }
    const marks = marksFromRegistry(row.horariosNormalizado);
    if (!marks) continue;
    const key = markingKey(marks), codes = codesByMarks.get(key) ?? new Set<string>();
    codes.add(row.codigo); codesByMarks.set(key, codes);
  }
  return [...byCode.values()].flatMap(values => {
    const entry = validatorDefinition(values);
    if (!entry || codesByMarks.get(markingKey(entry.markings))?.size !== 1) return [];
    const [first, second] = turnoClockWorkMinutes(entry.markings);
    return first + second === duration ? [entry] : [];
  }).sort((left, right) => right.code - left.code);
}

export function registeredValidatorClocks(clocks: readonly TurnoClockMarks[]): Promise<Map<string, ValidatorClock>> {
  return readValidatorClocks(clocks, true);
}

/** The existing PDF/XLSX display rule only hides registered reduced clocks. */
export async function registeredReducedClockKeys(clocks: readonly TurnoClockMarks[]): Promise<Set<string>> {
  return new Set((await readValidatorClocks(clocks, false)).keys());
}

/** Resolve exact marks only. Already registered definitions never go back on the file. */
async function readValidatorClocks(clocks: readonly TurnoClockMarks[], integration: boolean): Promise<Map<string, ValidatorClock>> {
  const candidates = new Map<string, string>();
  for (const marks of clocks) {
    const [first, second] = turnoClockWorkMinutes(marks);
    const total = first + second;
    if (total <= 0 || (total > 360 && (!integration || (total !== 440 && total !== 480)))) continue;
    const key = markingKey(marks);
    for (const form of normalForms(marks)) candidates.set(form, key);
  }
  const keys = [...candidates.keys()];
  const matches = new Map<string, Set<string>>();
  for (let offset = 0; offset < keys.length; offset += 250) {
    const rows = await prisma.codigoJornada.findMany({
      where: { horariosNormalizado: { in: keys.slice(offset, offset + 250) } },
      select: columns,
    });
    for (const row of rows) {
      const key = candidates.get(row.horariosNormalizado);
      if (key === undefined) continue;
      const entries = matches.get(key) ?? new Set<string>();
      entries.add(row.codigo);
      matches.set(key, entries);
    }
  }
  if (!integration) return new Map([...matches.keys()].map(key => [key, {}]));
  const requested = [...new Set([...matches.values()].flatMap(values => [...values]).flatMap(raw => {
    const code = canonCode(raw);
    return code === undefined ? [] : codigoJornadaAliases(raw);
  }))];
  const definitions = new Map<number, ValidatorRow[]>();
  for (let offset = 0; offset < requested.length; offset += 250) {
    const rows = await prisma.codigoJornada.findMany({
      where: { codigo: { in: requested.slice(offset, offset + 250) } },
      select: columns,
    });
    for (const row of rows) {
      const code = canonCode(row.codigo);
      if (code === undefined) continue;
      const group = definitions.get(code) ?? [];
      group.push(row); definitions.set(code, group);
    }
  }
  return new Map<string, ValidatorClock>([...matches].map(([key, values]): [string, ValidatorClock] => {
    const [raw] = values;
    const code = canonCode(raw), rows = code === undefined ? undefined : definitions.get(code);
    const entry = rows && validatorDefinition(rows);
    if (values.size > 1 || rows && (!entry || rows[0].codigo !== raw || markingKey(entry.markings) !== key)) return [key, { conflict: true }];
    return [key, entry ? { code: entry.code, ...(entry.validatorCodeText ? { validatorCodeText: entry.validatorCodeText } : {}) } : {}];
  }));
}
