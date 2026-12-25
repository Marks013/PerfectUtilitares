import type { EscalaEmployee } from "../types";

/** Cargo e setor que a planilha informa para uma pessoa já cadastrada, quando diferem do cadastro. */
export type WorkbookIdentityChange = {
  line: number;
  registration: string;
  name: string;
  before: { sector: string; role: string };
  after: { sector: string; role: string };
};

/** Valor final que a confirmação do administrador grava para uma matrícula. */
export type WorkbookIdentityTarget = { registration: string; sector: string; role: string };

type IdentityRow = { line: number; registration: string; employeeId?: string; sector?: string; role?: string; training?: { only: boolean } };
type IdentityPerson = Pick<EscalaEmployee, "registration" | "name" | "sector" | "role"> & Partial<Pick<EscalaEmployee, "id" | "activeFrom">>;

/** The cadastro of a rehired person is the latest binding; an ended one keeps its own sector and role. */
const latestBindings = <Person extends IdentityPerson>(employees: readonly Person[]) =>
  new Map([...employees].sort((left, right) => (left.activeFrom ?? "").localeCompare(right.activeFrom ?? "")).map(person => [person.registration, person]));

const fold = (value: string) =>
  value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * Compara Setor e Cargo da planilha com o cadastro, pela matrícula. Célula vazia não muda nada, maiúsculas,
 * acentos e espaços repetidos não contam como diferença, e linhas só de realocação não são comparadas.
 */
export function workbookIdentityChanges(employees: readonly IdentityPerson[], rows: readonly IdentityRow[]): WorkbookIdentityChange[] {
  const registered = latestBindings(employees);
  return rows
    .flatMap(row => {
      const person = registered.get(row.registration);
      if (!person || row.training?.only || (row.employeeId && row.employeeId !== person.id)) return [];
      const sector = row.sector && fold(row.sector) !== fold(person.sector) ? row.sector : person.sector;
      const role = row.role && fold(row.role) !== fold(person.role) ? row.role : person.role;
      if (sector === person.sector && role === person.role) return [];
      return [
        { line: row.line, registration: row.registration, name: person.name, before: { sector: person.sector, role: person.role }, after: { sector, role } },
      ];
    })
    .sort((first, second) => first.line - second.line);
}

export const identityTargets = (changes: readonly WorkbookIdentityChange[]): WorkbookIdentityTarget[] =>
  changes.map(({ registration, after }) => ({ registration, sector: after.sector, role: after.role }));

/** Aplica os valores confirmados por matrícula. */
export function withWorkbookIdentity<T extends { employees: EscalaEmployee[] }>(input: T, targets: readonly WorkbookIdentityTarget[]): T {
  if (!targets.length) return input;
  const byRegistration = new Map(targets.map(target => [target.registration, target]));
  const latest = latestBindings(input.employees);
  return {
    ...input,
    employees: input.employees.map(person => {
      const target = latest.get(person.registration) === person ? byRegistration.get(person.registration) : undefined;
      return target ? { ...person, sector: target.sector, role: target.role } : person;
    }),
  };
}
