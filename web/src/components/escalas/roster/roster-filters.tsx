import type { ReactNode, RefObject } from "react";
import { isAdministrativeEscalaSector } from "@/lib/escalas/roster/eligibility";
import { compareSectors } from "@/lib/escalas/presentation/order";
import type { EscalaExportMode } from "@/lib/escalas/presentation/presentation";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { controlClass, Field } from "../controls";
import tableStyles from "./roster-table.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import filtersStyles from "../plan/planning-controls.module.css";
import { displayDate } from "../workspace/workspace-model";
import type { RosterDay } from "./roster-model";
import type { RosterDisplay } from "./roster-types";
import { Button } from "@/components/ui/button";

/** Visualização, busca, filtros e páginas da grade. */
export function RosterFilters({
  input,
  display: { mode, onModeChange, order, onOrderChange },
  view: { current: view, setLocalMode, hoursOnly, hoursDateField },
  search: { focused, setFocusedId, filter, setFilter, sector, setSector, filtersExpanded, setFiltersExpanded, rosterOptionsId, searchInput },
  results: { matchedCount, hasFilters, clearFilters, restOmissions },
  period: { dates, weeks, week, setWeek, restDates },
  paging: { pages, currentPage, changePage, pageIndicator },
  setPage,
  setSelected,
}: {
  input: EscalaInput;
  display: Pick<RosterDisplay, "mode" | "onModeChange" | "order" | "onOrderChange">;
  view: { current: EscalaExportMode; setLocalMode: (mode: EscalaExportMode) => void; hoursOnly: boolean; hoursDateField: ReactNode };
  search: {
    focused: EscalaEmployee | undefined;
    setFocusedId: (id: string | null) => void;
    filter: string;
    setFilter: (filter: string) => void;
    sector: string;
    setSector: (sector: string) => void;
    filtersExpanded: boolean;
    setFiltersExpanded: (next: (expanded: boolean) => boolean) => void;
    rosterOptionsId: string;
    searchInput: RefObject<HTMLInputElement | null>;
  };
  results: { matchedCount: number; hasFilters: boolean; clearFilters: () => void; restOmissions: readonly string[] | undefined };
  period: { dates: string[]; weeks: string[][]; week: string; setWeek: (week: string) => void; restDates: string[] };
  paging: { pages: number; currentPage: number; changePage: (page: number) => void; pageIndicator: RefObject<HTMLSpanElement | null> };
  setPage: (page: number) => void;
  setSelected: (day: RosterDay | null) => void;
}) {
  return (
    <>
      {(!mode || onModeChange) && (
        <div className={filtersStyles.displayOptions}>
          <Field label="Visualização da escala">
            {id => (
              <select
                id={id}
                className={controlClass}
                value={view}
                onChange={event => {
                  const next = event.target.value as EscalaExportMode;
                  setLocalMode(next);
                  onModeChange?.(next);
                }}
              >
                {!hoursOnly && <option value="rest">Somente folgas</option>}
                <option value="hours">Somente horários</option>
                {!hoursOnly && <option value="both">Folgas e horários</option>}
              </select>
            )}
          </Field>
        </div>
      )}
      <fieldset
        id={focused ? "escala-roster-focus" : undefined}
        tabIndex={focused ? -1 : undefined}
        className={`${filtersStyles.rosterFilters} ${tableStyles.rosterFocusTarget}`}
      >
        <legend className="sr-only">Filtros da grade</legend>
        <div className={filtersStyles.rosterFields}>
          <div className={filtersStyles.rosterSearch}>
            <Field label="Buscar nome, matrícula ou cargo">
              {id => (
                <input
                  ref={searchInput}
                  id={id}
                  type="search"
                  value={focused ? `${focused.registration} ${focused.name}` : filter}
                  className={controlClass}
                  onFocus={event => {
                    if (focused) event.target.select();
                  }}
                  onChange={event => {
                    setFocusedId(null);
                    setFilter(event.target.value);
                    setPage(0);
                    setSelected(null);
                  }}
                />
              )}
            </Field>
          </div>
          <Button
            type="button"
            className={filtersStyles.rosterFilterToggle}
            aria-expanded={filtersExpanded}
            aria-controls={rosterOptionsId}
            onClick={() => setFiltersExpanded(expanded => !expanded)}
          >
            {sector ? "Filtros (1)" : "Filtros"}
          </Button>
          <div id={rosterOptionsId} className={filtersStyles.rosterOptions} data-expanded={filtersExpanded}>
            <Field label="Filtrar setor">
              {id => (
                <select
                  id={id}
                  value={sector}
                  className={controlClass}
                  onChange={event => {
                    setFocusedId(null);
                    setSector(event.target.value);
                    setPage(0);
                    setSelected(null);
                  }}
                >
                  <option value="">Todos os setores</option>
                  {[...new Set(input.employees.filter(person => !isAdministrativeEscalaSector(person.sector)).map(person => person.sector))]
                    .sort(compareSectors)
                    .map(value => (
                      <option key={value} value={value}>
                        {value || "Sem setor informado"}
                      </option>
                    ))}
                </select>
              )}
            </Field>
            {order && onOrderChange && (
              <Field label="Ordenar por">
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    value={order}
                    onChange={event => {
                      onOrderChange(event.target.value === "name" ? "name" : "schedule");
                      setSelected(null);
                      setPage(0);
                    }}
                  >
                    <option value="schedule">Setor, cargo, horário, nome</option>
                    <option value="name">Setor, nome</option>
                  </select>
                )}
              </Field>
            )}
          </div>
          {mode === "hours" && hoursDateField}
          {mode === "rest" && weeks.length > 1 && (
            <Field label="Semana">
              {id => (
                <select
                  id={id}
                  className={controlClass}
                  value={restDates === dates ? "" : week}
                  onChange={event => {
                    setWeek(event.target.value);
                    setSelected(null);
                  }}
                >
                  <option value="">Período inteiro</option>
                  {weeks.map(group => (
                    <option key={group[0]} value={group[0]}>
                      {displayDate(group[0])} a {displayDate(group.at(-1) ?? group[0])}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
        </div>
        <div className={filtersStyles.rosterResults}>
          <p role="status" className={textStyles.muted}>
            {matchedCount > 0
              ? `${matchedCount} ${matchedCount === 1 ? "colaborador encontrado" : "colaboradores encontrados"}`
              : hasFilters
                ? "Nenhum colaborador corresponde aos filtros. Ajuste a busca ou limpe os filtros."
                : "Nenhum colaborador nesta visualização."}
          </p>
          {hasFilters && (
            <Button type="button" onClick={clearFilters}>
              Limpar filtros
            </Button>
          )}
        </div>
      </fieldset>
      {view !== "hours" && !!restOmissions?.length && (
        <p className={textStyles.muted}>Quem tem afastamento sem previsão de retorno não aparece na grade de folgas.</p>
      )}
      {pages > 1 && (
        <nav className={layoutStyles.actions} aria-label="Páginas da grade">
          <Button type="button" disabled={currentPage === 0} onClick={() => changePage(currentPage - 1)}>
            Anterior
          </Button>
          <span ref={pageIndicator} tabIndex={-1} role="status" className={`text-sm ${feedbackStyles.feedbackFocus}`}>
            Página {currentPage + 1} de {pages}
          </span>
          <Button type="button" disabled={currentPage + 1 === pages} onClick={() => changePage(currentPage + 1)}>
            Próxima
          </Button>
        </nav>
      )}
    </>
  );
}
