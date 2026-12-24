"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { indexEmployees, searchEmployees } from "../team/employee-search";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import type { EscalaRecoveryContext } from "../workspace/recovery-navigation";
import { copyToClipboard } from "./review-clipboard";
import { datesText, groupReviewRows, listTable, listText, type ReviewGrouping, type ReviewRow, rowContext, rowText } from "./review-model";
import type { ReviewTarget } from "./validation-guidance";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import local from "./review-list.module.css";

export type ResolveReview = (target: ReviewTarget, context?: EscalaRecoveryContext) => void;
type Actions = {
  onResolve?: ResolveReview;
  onOpenRoster?: ResolveReview;
  canManageRules: boolean;
  onCopy: (text: string, done: string, html?: string) => void;
};

/** Acima disso os grupos começam fechados, para a tela abrir rápido com centenas de linhas. */
const OPEN_ALL_LIMIT = 60,
  OPEN_FIRST_LIMIT = 150;

function RowActions({ row, onResolve, onOpenRoster, onCopy }: Actions & { row: ReviewRow }) {
  const { person, problem } = row;
  const who = person ? ` · ${person.name}` : "";
  return (
    <div className={local.rowActions}>
      <button type="button" className={buttonClass} onClick={() => onCopy(rowText(row), "Linha copiada.")}>
        Copiar
        <span className="sr-only">
          {who} · {problem.title}
        </span>
      </button>
      {person?.onRoster && onOpenRoster && (
        <button type="button" className={buttonClass} onClick={() => onOpenRoster("roster", rowContext(row))}>
          Abrir na grade<span className="sr-only">{who}</span>
        </button>
      )}
      {person && problem.target === "team" && onResolve && (
        <button type="button" className={buttonClass} onClick={() => onResolve("team", rowContext(row))}>
          {problem.action}
          <span className="sr-only">{who}</span>
        </button>
      )}
      {person && !person.onRoster && problem.target !== "team" && onResolve && (
        <button type="button" className={buttonClass} onClick={() => onResolve("team", rowContext(row))}>
          Abrir cadastro<span className="sr-only">{who}</span>
        </button>
      )}
    </div>
  );
}

/** Ação que vale para o grupo inteiro (gerar, regras, cobertura) ou para um aviso sem pessoa. */
function GroupAction({ row, onResolve, onOpenRoster, canManageRules }: Actions & { row: ReviewRow }) {
  const { target, action } = row.problem;
  // Com pessoa, grade e cadastro já têm botão na própria linha.
  if (!target || (row.person && (target === "roster" || target === "team"))) return null;
  if ((target === "rules" || target === "intervals") && !canManageRules)
    return <p className={textStyles.muted}>A administração da filial pode conferir esta configuração.</p>;
  const run = target === "roster" ? onOpenRoster : onResolve;
  if (!run) return null;
  const { employeeId: _, ...context } = rowContext(row);
  return (
    <button type="button" className={buttonClass} onClick={() => run(target, context)}>
      {action}
    </button>
  );
}

function ReviewGroup({
  rows,
  grouping,
  open: initiallyOpen,
  severity,
  ...actions
}: Actions & { rows: ReviewRow[]; grouping: ReviewGrouping; open: boolean; severity: "ERROR" | "PENDING" }) {
  // Sem escolha da pessoa, o grupo acompanha o tamanho da lista: filtrar até poucas linhas já abre.
  const [choice, setChoice] = useState<boolean>();
  const open = choice ?? initiallyOpen;
  const [first] = rows;
  const person = first.person;
  const title =
    grouping === "issue"
      ? first.problem.title
      : person
        ? `${person.registration} · ${person.name} · ${[person.sector, person.role].filter(Boolean).join(" / ")}`
        : "Avisos gerais";
  const sameMessage = rows.every(row => row.problem.message === first.problem.message);
  const people = rows.filter(row => row.person);
  return (
    <li className={local.group} data-severity={severity}>
      <div className={local.groupHead}>
        <h3 className={local.groupTitle}>
          <button type="button" className={local.toggle} aria-expanded={open} onClick={() => setChoice(!open)}>
            <span aria-hidden="true">{open ? "▾" : "▸"}</span>
            <span>{title}</span>
            <span className={local.count}>{rows.length}</span>
          </button>
        </h3>
        <button type="button" className={buttonClass} onClick={() => actions.onCopy(listText(rows, grouping), "Grupo copiado.")}>
          Copiar grupo<span className="sr-only"> · {title}</span>
        </button>
      </div>
      {open && (
        <div className={local.groupBody}>
          {grouping === "issue" && (
            <>
              {sameMessage && <p>{first.problem.message}</p>}
              {first.problem.instruction && (
                <p className={textStyles.muted}>
                  <strong>{severity === "ERROR" ? "Como corrigir:" : "Orientação:"}</strong> {first.problem.instruction}
                </p>
              )}
              <GroupAction row={first} {...actions} />
            </>
          )}
          {grouping === "issue" && !people.length && (
            <ul className={local.general}>
              {rows.map(row => (
                <li key={row.problem.message + row.dates.join()}>
                  {!sameMessage && <p>{row.problem.message}</p>}
                  {row.dates.length > 0 && (
                    <p className={textStyles.muted}>
                      <strong>Período afetado:</strong> {datesText(row.dates)}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
          {(grouping === "person" || people.length > 0) && (
            <div className={local.tableScroll}>
              <table className={local.table}>
                <thead>
                  <tr>
                    {grouping === "issue" && (
                      <>
                        <th scope="col">Matrícula</th>
                        <th scope="col">Nome</th>
                        <th scope="col">Setor / cargo</th>
                      </>
                    )}
                    <th scope="col">Datas</th>
                    {(grouping === "person" || !sameMessage) && <th scope="col">{grouping === "person" ? "Problema" : "Detalhe"}</th>}
                    <th scope="col">
                      <span className="sr-only">Ações</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(row => (
                    <tr key={[row.person?.id, row.problem.key, row.problem.message, row.dates.join()].join("|")}>
                      {grouping === "issue" && (
                        <>
                          <td className={local.number}>{row.person?.registration}</td>
                          <td>{row.person?.name}</td>
                          <td>{[row.person?.sector, row.person?.role].filter(Boolean).join(" / ")}</td>
                        </>
                      )}
                      <td>{datesText(row.dates)}</td>
                      {grouping === "person" ? (
                        <td>
                          <strong>{row.problem.title}</strong>
                          <span className={local.detail}>{row.problem.message}</span>
                          <GroupAction row={row} {...actions} />
                        </td>
                      ) : (
                        !sameMessage && <td>{row.problem.message}</td>
                      )}
                      <td>
                        <RowActions row={row} {...actions} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

export function ReviewList({
  rows,
  severity,
  onResolve,
  onOpenRoster,
  canManageRules,
}: {
  rows: ReviewRow[];
  severity: "ERROR" | "PENDING";
  onResolve?: ResolveReview;
  onOpenRoster?: ResolveReview;
  canManageRules: boolean;
}) {
  const [search, setSearch] = useState("");
  const [sector, setSector] = useState("");
  const [grouping, setGrouping] = useState<ReviewGrouping>("issue");
  const [notice, setNotice] = useState("");
  const [manual, setManual] = useState("");
  const manualField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (manual) manualField.current?.select();
  }, [manual]);
  const people = useMemo(() => [...new Map(rows.flatMap(row => (row.person ? [[row.person.id, row.person] as const] : []))).values()], [rows]);
  const index = useMemo(() => indexEmployees(people), [people]);
  const found = useMemo(() => (search.trim() ? new Set(searchEmployees(index, search).map(person => person.id)) : null), [index, search]);
  const sectors = [...new Set(people.map(person => person.sector).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR"));
  const activeSector = sectors.includes(sector) ? sector : "";
  const shown = rows.filter(row => (!activeSector || row.person?.sector === activeSector) && (!found || Boolean(row.person && found.has(row.person.id))));
  const groups = groupReviewRows(shown, grouping);

  async function copy(text: string, done: string, html?: string) {
    setNotice("");
    setManual("");
    if (await copyToClipboard(text, html)) setNotice(done);
    else setManual(text);
  }
  const actions: Actions = { onResolve, onOpenRoster, canManageRules, onCopy: (text, done, html) => void copy(text, done, html) };
  const shownPeople = new Set(shown.flatMap(row => (row.person ? [row.person.id] : []))).size;

  return (
    <div className={layoutStyles.stackSmall}>
      <div className={local.copyBar}>
        <button type="button" className={primaryClass} disabled={!shown.length} onClick={() => void copy(listText(shown, grouping), "Lista copiada.")}>
          Copiar lista
        </button>
        <button
          type="button"
          className={buttonClass}
          disabled={!shown.length}
          onClick={() => {
            const table = listTable(shown);
            void copy(table.text, "Copiado. Cole no Excel.", table.html);
          }}
        >
          Copiar para o Excel
        </button>
        <span role="status" className={textStyles.muted}>
          {notice}
        </span>
      </div>
      {manual && (
        <Field label="O navegador não deixou copiar sozinho. O texto está selecionado: copie manualmente.">
          {id => <textarea id={id} ref={manualField} readOnly rows={6} className={controlClass} value={manual} />}
        </Field>
      )}
      <div className={local.tools}>
        <Field label="Buscar nome ou matrícula">
          {id => <input id={id} type="search" className={controlClass} value={search} onChange={event => setSearch(event.target.value)} />}
        </Field>
        <Field label="Setor">
          {id => (
            <select id={id} className={controlClass} value={activeSector} onChange={event => setSector(event.target.value)}>
              <option value="">Todos os setores</option>
              {sectors.map(name => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <fieldset className={local.grouping}>
          <legend className="sr-only">Agrupar a lista</legend>
          {(
            [
              ["issue", "Por problema"],
              ["person", "Por pessoa"],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" className={buttonClass} aria-pressed={grouping === id} onClick={() => setGrouping(id)}>
              {label}
            </button>
          ))}
        </fieldset>
      </div>
      <p role="status" className={textStyles.muted}>
        {shown.length
          ? `${shown.length} ${shown.length === 1 ? "ocorrência" : "ocorrências"}${shownPeople ? `, ${shownPeople} ${shownPeople === 1 ? "pessoa" : "pessoas"}` : ""}. Os botões de copiar levam só o que está na lista.`
          : rows.length
            ? "Nada encontrado com esse filtro."
            : "Nenhuma ocorrência nesta categoria."}
      </p>
      <ul className={local.list}>
        {groups.map(([key, group], position) => (
          <ReviewGroup
            key={`${grouping}:${key}`}
            rows={group}
            grouping={grouping}
            severity={severity}
            open={shown.length <= OPEN_ALL_LIMIT || (position === 0 && group.length <= OPEN_FIRST_LIMIT)}
            {...actions}
          />
        ))}
      </ul>
    </div>
  );
}
