import type { ReactNode } from "react";
import type { TeamRow } from "./team-table-model";
import styles from "./team-table.module.css";

export type TeamSelection = { ids: ReadonlySet<string>; selectable: ReadonlySet<string>; mark: (ids: string[], on: boolean) => void };

/** Lista única da equipe. Onde falta largura, os botões descem e, no celular, cada linha vira um cartão. */
export function TeamTable({ rows, actions, selection }: { rows: TeamRow[]; actions: (row: TeamRow) => ReactNode; selection?: TeamSelection }) {
  return (
    <div className={styles.frame}>
      <table className={styles.table} aria-label="Colaboradores da equipe">
        <thead>
          <tr>
            <th scope="col">Colaborador</th>
            <th scope="col">Setor e cargo</th>
            <th scope="col">Horário</th>
            <th scope="col">Situação</th>
            <th scope="col">Ações</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.registration}>
              <th scope="row">
                <div className={styles.person}>
                  {selection && row.employee && selection.selectable.has(row.employee.id) && (
                    <label className={styles.pick}>
                      <input
                        type="checkbox"
                        aria-label={`Selecionar ${row.name}`}
                        checked={selection.ids.has(row.employee.id)}
                        onChange={event => {
                          if (row.employee) selection.mark([row.employee.id], event.target.checked);
                        }}
                      />
                    </label>
                  )}
                  <div>
                    <span className={styles.name}>{row.name}</span>
                    <span>{row.registration}</span>
                  </div>
                </div>
              </th>
              <td data-label="Setor e cargo">
                <div className={styles.inline}>
                  <span>{row.sector || "Setor em branco"}</span>
                  <span>{row.role || "Cargo em branco"}</span>
                </div>
              </td>
              <td data-label="Horário">
                <div className={styles.inline}>
                  {row.clocks.map(line => (
                    <span key={line}>{line}</span>
                  ))}
                </div>
              </td>
              <td data-label="Situação">
                <span className={styles.status} data-tone={row.status.tone}>
                  {row.status.label}
                </span>
                {row.status.detail && <span>{row.status.detail}</span>}
              </td>
              <td data-label="Ações">
                <div className={styles.actions}>{actions(row)}</div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
