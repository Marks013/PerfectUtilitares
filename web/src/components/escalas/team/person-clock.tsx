"use client";

import { type ReactNode, useId, useState } from "react";
import formStyles from "@/components/ui/field.module.css";
import { Check } from "../controls";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

type Scope = "draft" | "always";

/** Horário de uma pessoa num lugar só: troca apenas nesta escala ou o horário padrão de todos os meses. */
export function PersonClock({ draft, always }: { draft?: () => ReactNode; always?: () => ReactNode }) {
  const [chosen, setChosen] = useState<Scope>("draft");
  const name = useId();
  const scope: Scope = (chosen === "draft" && draft) || !always ? "draft" : "always";
  const option = (value: Scope, label: string) => (
    <Check label={label} checked={scope === value} onChange={() => setChosen(value)} input={{ type: "radio", name }} />
  );
  return (
    <div className={layoutStyles.stackSmall}>
      {draft && always ? (
        <fieldset>
          <legend className={formStyles.fieldLabel}>Onde a troca vale</legend>
          {option("draft", "Só nesta escala")}
          {option("always", "Horário padrão, para todos os meses")}
        </fieldset>
      ) : (
        <p className={textStyles.muted}>{draft ? "A troca de horário vale só nesta escala." : "O horário padrão vale para todos os meses."}</p>
      )}
      <div key={scope}>{scope === "draft" ? draft?.() : always?.()}</div>
    </div>
  );
}
