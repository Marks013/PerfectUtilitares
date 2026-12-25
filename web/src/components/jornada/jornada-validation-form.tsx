"use client";

import { useState } from "react";
import { JornadaBatchPanel } from "./jornada-batch-panel";
import { JornadaHistorySection } from "./jornada-validation-form-jornada-history-section";
import { JornadaDiagnosticPanel, JornadaNightShiftNotice, JornadaValidationFields } from "./jornada-validation-form-sections";
import validationStyles from "./jornada/validation.module.css";
import { useJornadaValidationFormController } from "./use-jornada-validation-form";

function JornadaValidationSession({ onClear, ...props }: Parameters<typeof useJornadaValidationFormController>[0] & { onClear: () => void }) {
  const {
    autoFormatar,
    autoFormatarField,
    canShowSabado,
    duracaoPrincipal,
    duracaoSegundaJornada,
    form,
    formatField,
    hasAccount,
    history,
    horariosField,
    interjornadaAtiva,
    mutation,
    sabadoField,
    segundaJornadaField,
    signal,
    submitValidation,
    temJornadaNoturna,
  } = useJornadaValidationFormController(props);
  return (
    <div className={validationStyles.studio}>
      <section className={validationStyles.command} aria-labelledby="jornada-validator-title">
        <header className={validationStyles.commandIntro}>
          <h1 id="jornada-validator-title">Validar jornada</h1>
          {temJornadaNoturna ? <JornadaNightShiftNotice /> : null}
        </header>

        <JornadaValidationFields
          autoFormatar={autoFormatar}
          autoFormatarField={autoFormatarField}
          canShowSabado={canShowSabado}
          duracaoPrincipal={duracaoPrincipal}
          duracaoSegundaJornada={duracaoSegundaJornada}
          errors={form.formState.errors}
          formatField={formatField}
          horariosField={horariosField}
          interjornadaAtiva={interjornadaAtiva}
          isPending={mutation.isPending}
          onClear={onClear}
          onModeChange={interjornada => form.setValue("interjornadaAtiva", interjornada)}
          onSubmit={form.handleSubmit(submitValidation)}
          sabadoField={sabadoField}
          segundaJornadaField={segundaJornadaField}
        />

        <JornadaDiagnosticPanel data={mutation.data} error={mutation.error} isError={mutation.isError} isPending={mutation.isPending} />
      </section>

      <JornadaBatchPanel signal={signal} />

      <JornadaHistorySection history={history} hasAccount={hasAccount} validating={mutation.isPending} />
    </div>
  );
}

export function JornadaValidationForm(props: Parameters<typeof useJornadaValidationFormController>[0]) {
  const [session, setSession] = useState(0);
  return <JornadaValidationSession key={session} {...props} onClear={() => setSession(value => value + 1)} />;
}
