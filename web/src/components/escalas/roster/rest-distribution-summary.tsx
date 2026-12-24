"use client";

import { useMemo } from "react";
import { restPairSummary } from "@/lib/escalas/rest/rest-quality";
import { sundaySectorObservations } from "@/lib/escalas/rest/sunday-sector-observations";
import { sortEmployees } from "@/lib/escalas/presentation/order";
import type { EscalaInput } from "@/lib/escalas/types";
import disclosureStyles from "../styles/disclosure.module.css";
import textStyles from "../styles/text.module.css";

export type RestDistributionSearch = { attempted: boolean; retainedReference: boolean };

/** Derived from the displayed grade; saved revisions do not acquire an invented search history. */
export function RestDistributionSummary({
  input,
  previousInput,
  search,
}: {
  input: EscalaInput;
  previousInput?: EscalaInput;
  search?: RestDistributionSearch;
}) {
  const summary = useMemo(() => restPairSummary(input), [input]);
  const previous = useMemo(() => (previousInput ? restPairSummary(previousInput) : undefined), [previousInput]);
  const sundays = useMemo(() => {
    if (!input.assignments.length) return [];
    const groups = new Map<string, ReturnType<typeof sundaySectorObservations>>();
    for (const row of sundaySectorObservations(input)) {
      const days = groups.get(row.sector) ?? [];
      days.push(row);
      groups.set(row.sector, days);
    }
    return [...groups].map(([sector, days]) => ({ sector, days }));
  }, [input]);
  const aboveTarget = useMemo(() => {
    const counts = new Map(summary.people.filter(person => person.correctableExcess > 0).map(person => [person.employeeId, person]));
    return sortEmployees(input.employees.filter(person => person.planningEnabled !== false && counts.has(person.id))).map(person => ({
      person,
      counts: counts.get(person.id),
    }));
  }, [input.employees, summary]);
  if (!input.assignments.length) return null;
  return (
    <section aria-label="Distribuição das folgas" className="min-w-0 space-y-3 rounded-lg border border-app-border bg-app-surface p-3 text-sm">
      <div className="space-y-1">
        <h3 className="font-semibold">Distribuição das folgas</h3>
        <p className={textStyles.muted}>
          Preferência: até {summary.targetMonthlyPairs} pares por pessoa no mês. Dois dias seguidos contam como um par; não é uma quantidade a preencher.
        </p>
      </div>
      <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div>
          <dt className={textStyles.muted}>Pares no período exibido</dt>
          <dd className="font-semibold tabular-nums">{previous ? `${previous.totalPairs} antes · ${summary.totalPairs} agora` : summary.totalPairs}</dd>
        </div>
        <div>
          <dt className={textStyles.muted}>Pessoas com excesso para revisar</dt>
          <dd className="font-semibold tabular-nums">{aboveTarget.length}</dd>
        </div>
        <div>
          <dt className={textStyles.muted}>Pares com dias editáveis</dt>
          <dd className="tabular-nums">{summary.adjustablePairs}</dd>
        </div>
        <div>
          <dt className={textStyles.muted}>Pares preservados por bloqueios ou escolhas</dt>
          <dd className="tabular-nums">{summary.imposedPairs}</dd>
        </div>
      </dl>
      {search?.retainedReference ? (
        <p>A grade de referência foi preservada porque a nova distribuição não passou nas proteções.</p>
      ) : search && !search.attempted ? (
        <p>A etapa de redistribuição não foi executada no prazo disponível. Os pares restantes ainda podem ser revistos.</p>
      ) : search?.attempted && aboveTarget.length > 0 ? (
        <p>Não foi encontrada uma troca segura para todo o excesso no prazo disponível. Isso não comprova que todos os pares sejam inevitáveis.</p>
      ) : !search ? (
        <p className={textStyles.muted}>Contagem da grade exibida, sem alterar as folgas salvas.</p>
      ) : null}
      {sundays.length > 0 && (
        <details>
          <summary className={disclosureStyles.disclosureTrigger}>Conferir domingos por setor</summary>
          <p className={textStyles.muted}>
            Contagem da grade atual em domingos não fechados. Folga, afastamento e presença horária são diferentes; os números não definem mínimo obrigatório
            nem autorizam mudanças de folga.
          </p>
          <ul className="mt-2 space-y-2" aria-label="Distribuição por domingo e setor">
            {sundays.map(({ sector, days }) => (
              <li key={sector} className="min-w-0 break-words">
                <strong>{sector}</strong>
                <ul className="mt-1 space-y-1">
                  {days.map(day => (
                    <li key={day.date}>
                      {day.date}: {day.off} de {day.active} pessoa(s) com folga
                      {day.lockedOff > 0 ? ` (${day.lockedOff} bloqueada(s))` : ""} {day.timed} com presença horária conhecida, {day.duty} em atividade sem
                      horário, {day.absent} afastada(s), {day.holiday} em feriado, {day.unverified} sem presença verificável.
                      {day.allOff ? " Todos os incluídos estão de folga neste domingo." : ""}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </details>
      )}
      {aboveTarget.length > 0 && (
        <details>
          <summary className={disclosureStyles.disclosureTrigger}>Conferir quem passou da meta</summary>
          <ul className="mt-2 space-y-2">
            {aboveTarget.map(({ person, counts }) => (
              <li key={person.id} className="min-w-0 break-words">
                <strong>
                  {person.registration} · {person.name}
                </strong>
                <span className="block">
                  {person.sector || "Setor não informado"} · {counts?.totalPairs} pares, sendo {counts?.imposedPairs} preservados por bloqueios ou escolhas.
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
