import type { ReactNode } from "react";
import type { TeamRow } from "./team-table-model";
import styles from "./team-table.module.css";

/** Lista única da equipe. No celular cada linha vira um cartão, sem rolagem lateral. */
export function TeamTable({ rows, actions }: { rows: TeamRow[]; actions: (row: TeamRow) => ReactNode }) {
  return <table className={styles.table} aria-label="Colaboradores da equipe">
    <thead>
      <tr><th scope="col">Colaborador</th><th scope="col">Setor e cargo</th><th scope="col">Horário</th><th scope="col">Situação</th><th scope="col">Ações</th></tr>
    </thead>
    <tbody>
      {rows.map(row => <tr key={row.registration}>
        <th scope="row"><span className={styles.name}>{row.name}</span><span>{row.registration}</span></th>
        <td data-label="Setor e cargo"><span>{row.sector || "Setor em branco"}</span><span>{row.role || "Cargo em branco"}</span></td>
        <td data-label="Horário">{row.clocks.map(line => <span key={line}>{line}</span>)}</td>
        <td data-label="Situação"><span className={styles.status} data-tone={row.status.tone}>{row.status.label}</span>
          {row.status.detail && <span>{row.status.detail}</span>}</td>
        <td data-label="Ações"><div className={styles.actions}>{actions(row)}</div></td>
      </tr>)}
    </tbody>
  </table>;
}
