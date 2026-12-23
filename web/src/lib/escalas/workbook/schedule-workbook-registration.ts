/**
 * A planilha guarda a matrícula como número quando a célula não está formatada como Texto, e o Excel
 * descarta os zeros à esquerda. Em vez de bloquear, completa os zeros pelo cadastro do rascunho quando
 * só uma matrícula corresponde, e só bloqueia quando nenhuma ou mais de uma corresponde. O nome da
 * linha, quando preenchido, desempata e confirma a correspondência antes de corrigir.
 */
const digitsOnly = /^\d+$/;
const significant = (value: string) => value.replace(/^0+/, "");
const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const asText = "Na coluna “Matrícula”, formate a célula como Texto e digite a matrícula com os zeros do cadastro.";

export type KnownRegistration = { registration: string; name?: string };
export type NumericRegistration = { registration: string } | { problem: string };

export function resolveNumericRegistration(value: number, known: readonly KnownRegistration[], rowName = ""): NumericRegistration {
  if (!Number.isSafeInteger(value) || value < 0) return { problem: `A matrícula não está como texto. ${asText}` };
  const wanted = significant(String(value));
  const seen = new Set<string>();
  const byDigits = known.filter(
    item => digitsOnly.test(item.registration) && significant(item.registration) === wanted && !seen.has(item.registration) && seen.add(item.registration),
  );
  const name = fold(rowName);
  const sameName = name ? byDigits.filter(item => item.name !== undefined && fold(item.name) === name) : [];
  if (byDigits.length === 1) {
    const [only] = byDigits;
    if (name && only.name !== undefined && fold(only.name) !== name) {
      return {
        problem: `O nome da linha não confere com a matrícula ${only.registration}${only.name ? ` (${only.name})` : ""}. Confira a linha ou formate a matrícula como Texto.`,
      };
    }
    return { registration: only.registration };
  }
  if (byDigits.length > 1 && sameName.length === 1) return { registration: sameName[0].registration };
  if (byDigits.length > 1) {
    return {
      problem: `A matrícula ${value} pode ser ${byDigits
        .slice(0, 4)
        .map(item => item.registration)
        .join(" ou ")}${name ? " e o nome da linha não decide entre elas" : ""}. ${asText}`,
    };
  }
  return {
    problem: `A matrícula ${value} não existe neste rascunho, nem com zeros à esquerda. Confira o número na coluna “Matrícula” ou formate a célula como Texto.`,
  };
}

/** Rows from the first data line on; `firstLine` is the 1-based sheet line of `rows[0]`. `nameColumn` validates by name. */
export function resolveNumericRegistrations(rows: readonly unknown[][], firstLine: number, known: readonly KnownRegistration[], nameColumn?: number) {
  const problems = new Map<number, string>();
  let corrected = 0;
  const resolved = rows.map((row, index) => {
    if (typeof row[1] !== "number") return row;
    const name = nameColumn === undefined || typeof row[nameColumn] !== "string" ? "" : String(row[nameColumn]);
    const result = resolveNumericRegistration(row[1], known, name);
    if ("problem" in result) {
      problems.set(firstLine + index, result.problem);
      return row;
    }
    corrected += 1;
    const copy = [...row];
    copy[1] = result.registration;
    return copy;
  });
  return { rows: resolved, problems, corrected };
}

type Binding = { registration: string; activeFrom: string; activeUntil?: string };

/** A rehired person keeps one registration with two bindings: a row belongs to the latest one working on its dates. */
export function workbookBinding<Person extends Binding>(people: readonly Person[], registration: string, dates: readonly string[]) {
  const bindings = people.filter(person => person.registration === registration).sort((left, right) => right.activeFrom.localeCompare(left.activeFrom));
  return bindings.find(person => dates.some(date => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil))) ?? bindings[0];
}
