"use client";

import { useId } from "react";
import { planningWeekDates } from "@/lib/escalas/dates";
import { legalWeeklyHours } from "@/lib/escalas/validation/labor-rules";
import type { EscalaInput } from "@/lib/escalas/types";
import { Check, panelClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { changeMixed42Sectors, mixed42EligibleSectors } from "../workspace/workspace-model";
import { Button } from "@/components/ui/button";

const suggestedSectorNames = new Set(["frente de caixa", "acougue", "balcao"]);
function isSuggestedSector(sector: string) {
  return suggestedSectorNames.has(
    sector
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase(),
  );
}

export function Mixed42Option({ input, disabled, onChange }: { input: EscalaInput; disabled: boolean; onChange: (input: EscalaInput) => void }) {
  const hint = useId();
  if (input.defaultWeeklyHours !== 42) return null;
  const sectors = mixed42EligibleSectors(input);
  const selected = input.mixed42Sectors ?? [];
  const has42Week = planningWeekDates(input).some(week => legalWeeklyHours(week[week.length - 1]) >= 42);
  const suggestions = sectors.filter(isSuggestedSector);
  const count = sectors.filter(sector => selected.includes(sector)).length;
  return (
    <details className={panelClass}>
      <summary className={disclosureStyles.disclosureTrigger}>
        Alternar dias de 8h e 9h na semana de 42h{count > 0 && ` · setores selecionados: ${count}`}
      </summary>
      <p id={hint} className={textStyles.muted}>
        {input.generationMode === "HOURS_ONLY" && !input.assignments.some(day => day.kind === "WORK" || day.kind === "DUTY")
          ? "Prepara referências de 8h e 9h, com intervalo de 3h na referência de 9h. A distribuição de três dias de 8h e dois de 9h só poderá ser conferida quando houver grade."
          : "Nas semanas efetivas de 42h, os setores selecionados terão 3 dias de 8h e 2 dias de 9h. Nos dias de 9h, o intervalo fixo não trabalhado é de 3h."}{" "}
        Sem seleção, o modelo de 42h continua uniforme, com 8h24 por dia.
      </p>
      <p className={textStyles.muted}>Uso em simulação. Selecionar um setor não confirma autorização para aplicar essa jornada na operação.</p>
      {sectors.length > 0 ? (
        <fieldset disabled={disabled} aria-describedby={hint} className={layoutStyles.stackSmall}>
          <legend className={formStyles.fieldLabel}>Setores com dias de 8h e 9h</legend>
          {suggestions.length > 0 && (
            <p className={textStyles.muted}>Sugestões da sua equipe: {suggestions.join(", ")}. Nenhum setor é marcado automaticamente.</p>
          )}
          <div className={layoutStyles.formGrid}>
            {sectors.map(sector => (
              <Check
                key={sector}
                label={sector}
                checked={selected.includes(sector)}
                disabled={disabled}
                onChange={checked => onChange(changeMixed42Sectors(input, checked ? [...selected, sector] : selected.filter(value => value !== sector)))}
              />
            ))}
          </div>
        </fieldset>
      ) : (
        <p className={textStyles.muted}>
          {has42Week ? "Nenhum setor com jornada de 42h e horário informado nesta equipe." : "O período não tem semanas de 42h para simular essa distribuição."}
        </p>
      )}
      {selected.length > 0 && (
        <div className={layoutStyles.actions}>
          <Button type="button" disabled={disabled} onClick={() => onChange(changeMixed42Sectors(input, []))}>
            Limpar seleção de setores
          </Button>
        </div>
      )}
    </details>
  );
}
