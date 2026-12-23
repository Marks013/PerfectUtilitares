import type { Ref } from "react";
import { buttonClass, controlClass, Field } from "../controls";
import { matchesTeamFilter, type TeamFilter, type TeamRow } from "./team-table-model";
import styles from "./team-table.module.css";

const LABELS: Record<TeamFilter, string> = { all: "Todos", away: "Afastados", out: "Fora desta escala", dismissed: "Demitidos" };

/** Busca, setor e filtros da lista da equipe. As contagens consideram a busca e o setor. */
export function TeamFilters({
  search,
  onSearch,
  searchRef,
  sector,
  onSector,
  sectors,
  found,
  filters,
  filter,
  onFilter,
}: {
  search: string;
  onSearch: (value: string) => void;
  searchRef: Ref<HTMLInputElement> & { current: HTMLInputElement | null };
  sector: string;
  onSector: (value: string) => void;
  sectors: string[];
  found: TeamRow[];
  filters: TeamFilter[];
  filter: TeamFilter;
  onFilter: (value: TeamFilter) => void;
}) {
  return (
    <>
      <div className={styles.toolbar}>
        <Field label="Localizar colaborador, matrícula, setor ou cargo">
          {id => <input id={id} type="search" ref={searchRef} value={search} onChange={event => onSearch(event.target.value)} className={controlClass} />}
        </Field>
        <Field label="Setor">
          {id => (
            <select id={id} value={sector} onChange={event => onSector(event.target.value)} className={controlClass}>
              <option value="">Todos os setores</option>
              {sectors.map(name => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      {search && (
        <button
          type="button"
          className={buttonClass}
          onClick={() => {
            onSearch("");
            searchRef.current?.focus();
          }}
        >
          Limpar busca de colaboradores
        </button>
      )}
      <fieldset className={styles.filters}>
        <legend className="sr-only">Filtrar a equipe</legend>
        {filters.map(id => (
          <button key={id} type="button" className={buttonClass} aria-pressed={filter === id} onClick={() => onFilter(id)}>
            {LABELS[id]} {found.filter(row => matchesTeamFilter(row, id)).length}
          </button>
        ))}
      </fieldset>
    </>
  );
}

export const teamSectors = (rows: TeamRow[]) => [...new Set(rows.map(row => row.sector).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR"));
export const matchesTeamText = (row: TeamRow, search: string) =>
  `${row.name} ${row.registration} ${row.sector} ${row.role}`.toLocaleLowerCase("pt-BR").includes(search.trim().toLocaleLowerCase("pt-BR"));
