import pg from "pg";

/** Recusa qualquer banco que não seja claramente descartável. */
export function disposableDatabaseUrl() {
  const url = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/");
  if (!/(_ci|_test|_disposable)$/.test(url.pathname)) {
    throw new Error("Defina DATABASE_URL para um banco descartável já migrado, com nome terminado em _test, _ci ou _disposable.");
  }
  url.searchParams.delete("schema");
  return url.toString();
}

/**
 * Semeia e confere pelo `pg`, sem ORM, para as expectativas continuarem válidas
 * antes e depois da conversão. Datas são lidas como texto (`::text`): o `pg`
 * interpretaria `timestamp` sem fuso como horário local.
 */
export async function openSql() {
  const client = new pg.Client({ connectionString: disposableDatabaseUrl() });
  await client.connect();
  return {
    rows: async <Row = Record<string, unknown>>(text: string, values: unknown[] = []) => (await client.query(text, values)).rows as Row[],
    close: () => client.end(),
  };
}

export function jsonRequest(path: string, body: unknown) {
  return new Request(`http://localhost:3002${path}`, {
    method: "POST",
    headers: { Origin: "http://localhost:3002", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
