"use client";

import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TurnoCatalogEntryDto } from "@/lib/escalas/shift-catalog/contracts";
import { readTurnoClockMarks } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, primaryClass } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import importLayout from "../imports/import-layout.module.css";
import { catalogPost } from "../shift-catalog/client";
import { useCatalogTask } from "../shift-catalog/use-catalog-task";

function workPeriods(value: string) {
  const [entry, exit, resume, end] = value.split(" ");
  return `${entry}–${exit}${resume === "00:00" && end === "00:00" ? "" : ` / ${resume}–${end}`}`;
}

export function Fpre136MissingJourneys({
  missing,
  creatable,
  disabled,
  onCancel,
  reviewButton,
}: {
  missing: readonly string[];
  creatable: readonly string[];
  disabled: boolean;
  onCancel: () => void;
  reviewButton: RefObject<HTMLButtonElement | null>;
}) {
  const titleId = useId();
  const task = useCatalogTask();
  const [pending, setPending] = useState<string | null>(null);
  const [created, setCreated] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [lastCreated, setLastCreated] = useState<number>();
  const panel = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const returnTo = useRef<string | null>(null);
  const focusReview = useRef(false);
  const canCreate = new Set(creatable);
  const busy = disabled || Boolean(task.busy);
  const selected = pending && missing.includes(pending) && canCreate.has(pending) && !created.has(pending) ? pending : null;

  useLayoutEffect(() => {
    if (selected) {
      heading.current?.focus();
      return;
    }
    if (!returnTo.current) return;
    const trigger = triggers.current.get(returnTo.current);
    returnTo.current = null;
    (trigger && !trigger.disabled ? trigger : panel.current)?.focus();
  }, [selected]);

  useLayoutEffect(() => {
    if (!lastCreated || busy || !focusReview.current) return;
    focusReview.current = false;
    const owner = panel.current,
      active = document.activeElement;
    if (!owner?.getClientRects().length || (active !== document.body && !owner.contains(active))) return;
    const button = reviewButton.current;
    (button?.isConnected && !button.disabled ? button : owner).focus();
  }, [busy, lastCreated, reviewButton]);

  async function create() {
    if (busy || !selected) return;
    const markings = readTurnoClockMarks(selected);
    if (!markings) return;
    await task.run(
      "Cadastrando jornada…",
      async signal => {
        const entry = await catalogPost<TurnoCatalogEntryDto>("/api/escalas/turnos", { action: "CREATE_CATALOG", markings }, signal);
        if (!Number.isInteger(entry.code) || entry.code < 1500 || !Array.isArray(entry.markings) || entry.markings.join(" ") !== selected) {
          throw new Error("Não foi possível confirmar o código retornado. Confira novamente o arquivo antes de tentar outra vez.");
        }
        return entry.code;
      },
      code => {
        focusReview.current = true;
        setCreated(previous => new Map(previous).set(selected, code));
        setLastCreated(code);
        setPending(null);
      },
      { focusOnError: true },
    );
  }

  if (!missing.length) return null;
  return (
    <section ref={panel} aria-labelledby={titleId} data-import-blockers tabIndex={-1} className={`${layoutStyles.stackSmall} ${feedbackStyles.feedbackFocus}`}>
      <h4 id={titleId} className={textStyles.sectionTitle}>
        Horários sem código correspondente
      </h4>
      <p>
        Você pode cadastrar aqui jornadas novas de 08:24 que estejam dentro das regras. Para os outros horários, confira as marcações ou regularize o código em{" "}
        <strong>Administração › Turnos e códigos</strong>. Depois, confira o arquivo de novo.
      </p>
      <ul className={importLayout.journeyList}>
        {missing.map(markings => (
          <li key={markings}>
            <span>{workPeriods(markings)}</span>
            {created.has(markings) ? (
              <strong>Código {created.get(markings)} cadastrado. Confira o arquivo novamente.</strong>
            ) : (
              canCreate.has(markings) &&
              selected !== markings && (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={busy || Boolean(selected)}
                  ref={button => {
                    if (button) triggers.current.set(markings, button);
                    else triggers.current.delete(markings);
                  }}
                  onClick={() => {
                    task.setError("");
                    setPending(markings);
                  }}
                  aria-label={`Criar jornada de 08:24: ${workPeriods(markings)}`}
                >
                  Criar jornada de 08:24
                </button>
              )
            )}
          </li>
        ))}
      </ul>
      {selected && (
        <div className={layoutStyles.stackSmall}>
          <h5 ref={heading} tabIndex={-1} className={`${textStyles.sectionTitle} ${feedbackStyles.feedbackFocus}`}>
            Confirmar cadastro de jornada
          </h5>
          <p>
            Cadastrar <strong>{workPeriods(selected)}</strong> com um código automático no catálogo global? O código ficará no catálogo mesmo se você cancelar a
            importação.
          </p>
          <div className={importLayout.journeyActions}>
            <button type="button" className={primaryClass} disabled={busy} onClick={() => void create()}>
              Confirmar cadastro no catálogo
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={busy}
              onClick={() => {
                returnTo.current = selected;
                task.setError("");
                setPending(null);
              }}
            >
              Voltar sem cadastrar
            </button>
          </div>
        </div>
      )}
      {task.busy && <p role="status">{task.busy}</p>}
      <span className="sr-only" role="status">
        {lastCreated ? `Código ${lastCreated} cadastrado. Confira o arquivo novamente.` : ""}
      </span>
      {task.error && (
        <div role="alert" tabIndex={-1} ref={task.errorRef} className={feedbackStyles.feedbackFocus}>
          {task.error}
        </div>
      )}
      <button type="button" className={buttonClass} disabled={busy} onClick={onCancel}>
        Cancelar importação
      </button>
    </section>
  );
}
