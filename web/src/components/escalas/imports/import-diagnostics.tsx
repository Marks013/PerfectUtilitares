import { addDays } from "@/lib/escalas/dates";
import disclosureStyles from "../styles/disclosure.module.css";
import textStyles from "../styles/text.module.css";
import local from "./import-replacement.module.css";

type ImportDiagnostic = { code?: string; message: string; employeeId?: string; line?: number; date?: string; branchCode?: string };
type Location = Omit<ImportDiagnostic, "code" | "message" | "date"> & { dates: Set<string> };
type Group = { message: string; locations: Map<string, Location> };
const dateLabel = (date: string) => date.split("-").reverse().join("/");

function diagnosticGroups(diagnostics: readonly ImportDiagnostic[]) {
  const groups = new Map<string, Group>();
  for (const { code, message, employeeId, line, date, branchCode } of diagnostics) {
    const reason = JSON.stringify([code, message]);
    const group = groups.get(reason) ?? { message, locations: new Map() };
    groups.set(reason, group);
    if (line === undefined && !employeeId && !date && !branchCode) continue;
    const key = JSON.stringify([branchCode, employeeId, line]);
    const location = group.locations.get(key) ?? { branchCode, employeeId, line, dates: new Set<string>() };
    if (date) location.dates.add(date);
    group.locations.set(key, location);
  }
  return groups;
}

function dateRanges(dates: Set<string>) {
  const ranges: { start: string; end: string }[] = [];
  for (const date of [...dates].sort()) {
    const last = ranges.at(-1);
    if (last && addDays(last.end, 1) === date) last.end = date;
    else ranges.push({ start: date, end: date });
  }
  return ranges.map(({ start, end }) => (start === end ? dateLabel(start) : `${dateLabel(start)} a ${dateLabel(end)}`)).join(", ");
}

export function ImportDiagnostics({
  diagnostics,
  blocking = false,
  personLabel,
}: {
  diagnostics: readonly ImportDiagnostic[];
  blocking?: boolean;
  personLabel?: (id: string) => string;
}) {
  if (!diagnostics.length) return null;
  const groups = diagnosticGroups(diagnostics);
  return (
    <section
      className={local.diagnostics}
      data-tone={blocking ? "error" : "warning"}
      data-import-blockers={blocking ? "" : undefined}
      aria-label={blocking ? "Problemas que impedem a importação" : "Avisos que não bloqueiam"}
      tabIndex={blocking ? -1 : undefined}
    >
      <div role={blocking ? "alert" : undefined}>
        <h4>{blocking ? "Resolva antes de importar" : "Avisos que não bloqueiam"}</h4>
        <p>
          {blocking
            ? `${groups.size} ${groups.size === 1 ? "problema encontrado" : "problemas encontrados"}. Corrija os itens abaixo e confira o arquivo novamente.`
            : `${groups.size} ${groups.size === 1 ? "tipo de aviso" : "tipos de aviso"}. Estes avisos não impedem a importação.`}
        </p>
      </div>
      <ul className={local.reasons} aria-label={blocking ? "Motivos do bloqueio" : "Avisos da conferência"}>
        {[...groups].map(([key, group]) => {
          const locations = [...group.locations].sort(([, first], [, second]) => (first.line ?? Infinity) - (second.line ?? Infinity));
          const total = locations.reduce((count, [, location]) => count + Math.max(1, location.dates.size), 0);
          const locationLabel = ({ branchCode, employeeId, line, dates }: Location) =>
            [
              branchCode && `Filial ${branchCode}`,
              line !== undefined && `Linha ${line}`,
              employeeId && personLabel?.(employeeId),
              dates.size > 0 && dateRanges(dates),
            ]
              .filter(Boolean)
              .join(" · ");
          return (
            <li key={key}>
              <p>
                {total === 1 && <strong>{locationLabel(locations[0][1])}: </strong>}
                {group.message}
              </p>
              {total > 1 && (
                <details>
                  <summary className={disclosureStyles.disclosureTrigger}>
                    Ver detalhes ({total} ocorrências)
                    {locations[0][1].line !== undefined && <span className={textStyles.muted}> · a partir da linha {locations[0][1].line}</span>}
                  </summary>
                  <ul>
                    {locations.map(([locationKey, location]) => (
                      <li key={locationKey}>{locationLabel(location)}</li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
