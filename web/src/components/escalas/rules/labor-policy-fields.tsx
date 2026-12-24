"use client";

import { isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { exceedsShiftWorkBlock, TURNO_WORK_BLOCK_LIMIT_CLOCK } from "@/lib/escalas/shift-catalog/domain";
import type { EscalaInput } from "@/lib/escalas/types";
import { Check } from "../controls";
import shiftsStyles from "../roster/shift-summary.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { clock } from "../workspace/workspace-model";

type Props = { input: EscalaInput; onChange: (input: EscalaInput) => void };

/** Documentary data is retained in the backend, never fabricated by a draft control. */
export function LaborPolicyFields({ input }: Props) {
  return (
    <p className={textStyles.muted}>
      Você pode gerar o rascunho sem preencher documentos. A conferência formal é separada do planejamento.
      {input.policy.reviewed && " A conferência já registrada foi preservada."}
    </p>
  );
}

export function DecemberTransitionRestOption({ input, onChange }: Props) {
  return (
    <fieldset className={layoutStyles.stackSmall} aria-describedby="escala-december-transition-rest-help">
      <legend className={formStyles.fieldLabel}>Semana de transição para a escala 5×2</legend>
      <Check
        label="Permitir uma só folga de 13 a 19/12/2026"
        checked={input.policy.allowSingleRestDec2026Transition === true}
        onChange={enabled => {
          const { allowSingleRestDec2026Transition: _previous, ...policy } = input.policy;
          onChange({ ...input, needsRegeneration: true, policy: enabled ? { ...policy, allowSingleRestDec2026Transition: true } : policy });
        }}
      />
      <p id="escala-december-transition-rest-help" className={textStyles.muted}>
        Vale apenas nesta semana e nesta filial. Duas folgas continuam válidas. Folgas fixas, limites de jornada e descansos permanecem. Gere ou confira a grade
        novamente após mudar esta opção.
      </p>
    </fieldset>
  );
}

export function ShortMealSimulation({ input, onChange }: Props) {
  const policy = input.policy;
  const allowed = new Set(input.employees.filter(isEscalaPlanningParticipant).flatMap(person => person.shiftIds));
  const affectedShortShifts = input.shifts.filter(shift => {
    if (!allowed.has(shift.id) || exceedsShiftWorkBlock(shift)) return false;
    const paid = shift.segments.reduce((sum, segment) => sum + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
    const first = shift.segments[0]?.start ?? 0,
      last = shift.segments.at(-1)?.end ?? 0;
    const meal = Math.max(
      0,
      ...shift.segments.filter(segment => segment.kind === "BREAK" && segment.start > first && segment.end < last).map(segment => segment.end - segment.start),
    );
    return paid > 240 && paid <= 360 && meal < 15;
  });
  return (
    <details id="escala-short-meal" className={disclosureStyles.disclosure}>
      <summary className={disclosureStyles.disclosureTrigger}>
        Intervalos de jornadas curtas{policy.allowShortMealSimulation ? " · opção ativa" : " · opcional"}
      </summary>
      <fieldset className={layoutStyles.stackSmall}>
        <legend className="sr-only">Simulação de jornadas curtas</legend>
        <Check
          label="Simular jornada de mais de 4h até 6h sem pausa de 15 minutos"
          checked={policy.allowShortMealSimulation ?? false}
          onChange={value =>
            onChange({
              ...input,
              simulation: true,
              needsRegeneration: input.needsRegeneration || input.assignments.length > 0,
              policy: { ...policy, allowShortMealSimulation: value },
            })
          }
        />
        <p className={textStyles.muted}>
          Permite testar jornadas acima de 4h e até 6h sem exigir a pausa de 15 minutos. Cada período de trabalho continua limitado a{" "}
          {TURNO_WORK_BLOCK_LIMIT_CLOCK}. Não autoriza dispensar pausas no trabalho real. Gere novamente após mudar esta opção.
        </p>
        {affectedShortShifts.length > 0 ? (
          <details>
            <summary className={disclosureStyles.disclosureTrigger}>Ver {affectedShortShifts.length} horário(s) afetado(s)</summary>
            <ul className={shiftsStyles.referenceList}>
              {affectedShortShifts.map(shift => (
                <li key={shift.id}>
                  <strong>{shift.name}</strong>
                  {shift.segments
                    .filter(segment => segment.kind === "WORK")
                    .map(segment => `${clock(segment.start)}–${clock(segment.end)}`)
                    .join(" / ")}
                </li>
              ))}
            </ul>
          </details>
        ) : (
          <p className={textStyles.muted}>Nenhum horário atual precisa dessa opção.</p>
        )}
      </fieldset>
    </details>
  );
}
