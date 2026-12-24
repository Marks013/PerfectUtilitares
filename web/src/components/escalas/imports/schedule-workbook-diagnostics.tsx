import type { ScheduleWorkbookConflict, ScheduleWorkbookDiagnostics } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import workbookStyles from "./workbook-import.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import textStyles from "../styles/text.module.css";
import { clock, parseClock } from "../workspace/workspace-model";
import { markingLabel, periodLabel } from "./schedule-workbook-copy";
import flow from "./import-flow.module.css";

type WorkbookIssue = ScheduleWorkbookDiagnostics["issues"][number];
const sourceLabel = {
  FILE: "Planilha",
  RULE: "Regra da escala",
  HISTORY: "Histórico do rascunho",
  DRAFT: "Rascunho",
};
const workbookDateLabel = (date: string) => date.split("-").reverse().join("/");

function WorkbookChecks({ checks, actionLabel = "Como corrigir." }: { checks: ScheduleWorkbookConflict[]; actionLabel?: string }) {
  return (
    <ul className={workbookStyles.workbookChecks} aria-label="Motivos e orientações">
      {checks.map(check => (
        <li key={JSON.stringify(check)}>
          <strong>{check.title}</strong>
          <p className={textStyles.muted}>
            {sourceLabel[check.source]}
            {check.column ? ` · Coluna: ${check.column}` : ""}
            {check.dates?.length && check.dates.length <= 3 ? ` · ${check.dates.map(workbookDateLabel).join(", ")}` : ""}
          </p>
          <p>{check.message}</p>
          {check.action && (
            <p className={flow.fix}>
              <strong>{actionLabel}</strong> {check.action}
            </p>
          )}
          {check.dates && check.dates.length > 3 && (
            <details>
              <summary className={disclosureStyles.disclosureTrigger}>Ver {check.dates.length} datas afetadas</summary>
              <p>{check.dates.map(workbookDateLabel).join(", ")}</p>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}

export function WorkbookIssueDetails({ issue, actionLabel, hideMessage }: { issue: WorkbookIssue; actionLabel?: string; hideMessage?: boolean }) {
  if (issue.checks?.length) return <WorkbookChecks checks={issue.checks} actionLabel={actionLabel} />;
  return (
    <div className={workbookStyles.workbookIssueDetails}>
      {issue.source && issue.source !== "FILE" && <p className={textStyles.muted}>{sourceLabel[issue.source]}</p>}
      {issue.clock && (
        <p>
          Na coluna <strong>Horário proposto</strong>: <strong>{markingLabel(issue.clock)}</strong>
          {issue.workMinutes !== undefined && (
            <>
              {" "}
              · Total de trabalho <strong>{clock(issue.workMinutes)}</strong>
            </>
          )}
        </p>
      )}
      {!hideMessage && <p>{issue.message}</p>}
      {issue.periods?.length ? (
        <>
          <ul className={workbookStyles.workbookList}>
            {issue.periods.map(period => (
              <li key={period.period}>
                <strong>{periodLabel[period.period]}</strong> ({period.start}–{period.end}): <strong>{clock(period.minutes)}</strong> de trabalho, limite de{" "}
                <strong>{clock(period.maxMinutes)}</strong>. Mantendo o início, o trecho deve terminar até{" "}
                <strong>{clock(parseClock(period.start) + period.maxMinutes)}</strong>.
              </li>
            ))}
          </ul>
          <p className={flow.fix}>
            <strong>{actionLabel ?? "Como corrigir."}</strong> Ajuste a entrada ou a saída do trecho indicado e confira se o total de trabalho e o intervalo
            continuam corretos.
          </p>
        </>
      ) : null}
    </div>
  );
}

const checkKey = ({ source, title, message, action, column }: ScheduleWorkbookConflict) => JSON.stringify([source, title, message, action, column]);
const issueKey = ({ source, message, clock, periods, workMinutes }: WorkbookIssue) => JSON.stringify([source, message, clock, periods, workMinutes]);
type IssueGroup = { byLine: Map<number, Set<string>>; count: number } & (
  | { check: ScheduleWorkbookConflict; issue?: never }
  | { issue: WorkbookIssue; check?: never }
);

function repeatedWorkbookIssues(issues: WorkbookIssue[]) {
  const grouped = new Map<string, IssueGroup>();
  for (const issue of issues) {
    for (const item of issue.checks?.length ? issue.checks : [undefined]) {
      const key = item ? checkKey(item) : issueKey(issue);
      const group = grouped.get(key) ?? { ...(item ? { check: item } : { issue }), byLine: new Map<number, Set<string>>(), count: 0 };
      const dates = group.byLine.get(issue.line) ?? new Set<string>();
      for (const date of item?.dates ?? []) dates.add(date);
      group.byLine.set(issue.line, dates);
      group.count += 1;
      grouped.set(key, group);
    }
  }
  return new Map([...grouped].filter(([, group]) => group.count > 1));
}

function workbookLineLabel(lines: number[]) {
  const ranges: { start: number; end: number }[] = [];
  for (const line of [...lines].sort((a, b) => a - b)) {
    const previous = ranges.at(-1);
    if (previous && previous.end + 1 === line) previous.end = line;
    else ranges.push({ start: line, end: line });
  }
  return (lines.length === 1 ? "Linha " : "Linhas ") + ranges.map(({ start, end }) => (start === end ? String(start) : `${start} a ${end}`)).join(", ");
}

/** "3689 · NOME" de quem está na linha, quando o arquivo ou o rascunho informam. */
export const linePerson = ({ registration, name }: { registration?: string; name?: string }) => [registration, name].filter(Boolean).join(" · ");

function WorkbookIssueLocations({ byLine, people }: { byLine: IssueGroup["byLine"]; people: ReadonlyMap<number, string> }) {
  const byDate = new Map<string, { dates: string[]; lines: number[] }>();
  for (const [line, days] of byLine) {
    const dates = [...days].sort();
    const key = dates.join();
    const item = byDate.get(key) ?? { dates, lines: [] };
    item.lines.push(line);
    byDate.set(key, item);
  }
  return (
    <ul className={flow.where} aria-label="Linhas e datas afetadas">
      {[...byDate].map(([key, { dates, lines }]) => {
        const single = lines.length === 1 ? people.get(lines[0]) : undefined;
        const named = lines.length > 1 ? [...lines].sort((a, b) => a - b).filter(line => people.has(line)) : [];
        const list = (
          <ul className={flow.people} aria-label="Colaboradores das linhas">
            {named.map(line => (
              <li key={line}>
                Linha {line} · {people.get(line)}
              </li>
            ))}
          </ul>
        );
        return (
          <li key={key}>
            <strong>
              {workbookLineLabel(lines)}
              {single && ` · ${single}`}
            </strong>
            {dates.length > 0 && ` · ${dates.map(workbookDateLabel).join(", ")}`}
            {named.length > 5 ? (
              <details className={disclosureStyles.disclosure}>
                <summary className={disclosureStyles.disclosureTrigger}>Ver {named.length} colaboradores</summary>
                {list}
              </details>
            ) : (
              named.length > 0 && list
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function WorkbookDiagnosticsDetails({ diagnostics, actionLabel }: { diagnostics: ScheduleWorkbookDiagnostics; actionLabel?: string }) {
  const repeated = repeatedWorkbookIssues(diagnostics.issues);
  const issuesByLine = new Map<number, WorkbookIssue[]>();
  const people = new Map(diagnostics.issues.flatMap(issue => (linePerson(issue) ? [[issue.line, linePerson(issue)] as const] : [])));
  for (const issue of diagnostics.issues) {
    const checks = issue.checks?.length ? issue.checks.filter(check => !repeated.has(checkKey(check))) : undefined;
    if (checks ? !checks.length : repeated.has(issueKey(issue))) continue;
    const lineIssues = issuesByLine.get(issue.line) ?? [];
    lineIssues.push({ ...issue, checks });
    issuesByLine.set(issue.line, lineIssues);
  }
  const individual = (
    <ul className={workbookStyles.workbookIssues} aria-label="Linhas para conferir">
      {[...issuesByLine]
        .sort(([left], [right]) => left - right)
        .map(([line, issues]) => (
          <li key={line}>
            <strong>
              Linha {line}
              {people.has(line) && ` · ${people.get(line)}`}
            </strong>
            {issues.map(issue => (
              <WorkbookIssueDetails key={JSON.stringify(issue)} issue={issue} actionLabel={actionLabel} />
            ))}
          </li>
        ))}
    </ul>
  );
  return (
    <>
      {diagnostics.general?.length ? <WorkbookChecks checks={diagnostics.general} actionLabel={actionLabel} /> : null}
      {repeated.size > 0 && (
        <ul className={workbookStyles.workbookIssues} aria-label="Problemas que se repetem">
          {[...repeated].map(([key, group]) => (
            <li key={key}>
              {group.check ? (
                <WorkbookChecks checks={[{ ...group.check, dates: undefined }]} actionLabel={actionLabel} />
              ) : (
                <WorkbookIssueDetails issue={group.issue} actionLabel={actionLabel} />
              )}
              <WorkbookIssueLocations byLine={group.byLine} people={people} />
            </li>
          ))}
        </ul>
      )}
      {issuesByLine.size > 5 ? (
        <details className={disclosureStyles.disclosure}>
          <summary className={disclosureStyles.disclosureTrigger}>Ver {issuesByLine.size} linhas com ocorrências individuais</summary>
          {individual}
        </details>
      ) : (
        issuesByLine.size > 0 && individual
      )}
    </>
  );
}
