"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { calcularDuracaoEntrada, formatarHorariosEntrada, temTrabalhoNoturno } from "@/lib/jornada/input-format";
import { JornadaBatchPanel } from "./jornada-batch-panel";
import { fetchOwnJornadaExceptions, getErrorMessage } from "./jornada-validation-api";
import {
  AUTO_FORMAT_KEY,
  type FormValues,
  getAutoFormatStorageKey,
  isValidPrincipalEightHours,
  schema,
  type ValidationResponse,
} from "./jornada-validation-form-model";
import { JornadaHistorySection } from "./jornada-validation-form-jornada-history-section";
import { JornadaDiagnosticPanel, JornadaNightShiftNotice, JornadaValidationFields } from "./jornada-validation-form-sections";
import { useJornadaHistory } from "./use-jornada-history";
import { useSessionSignal } from "./use-session-signal";
import validationStyles from "./jornada/validation.module.css";

export function useJornadaValidationFormController({ userId }: { userId: string }) {
  const signal = useSessionSignal();
  const pendingPair = useRef<{ body: string; requestId: string } | null>(null);
  const hasAccount = userId !== "public";
  const history = useJornadaHistory({ enabled: hasAccount, signal });
  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: {
      horarios: "",
      segundaJornadaHorarios: "",
      sabadoHorarios: "",
      autoFormatar: true,
      interjornadaAtiva: false,
    },
  });
  const horarios = form.watch("horarios");
  const segundaJornadaHorarios = form.watch("segundaJornadaHorarios");
  const sabadoHorarios = form.watch("sabadoHorarios");
  const autoFormatar = form.watch("autoFormatar");
  const interjornadaAtiva = form.watch("interjornadaAtiva");
  const duracaoPrincipal = calcularDuracaoEntrada(horarios);
  const duracaoSegundaJornada = calcularDuracaoEntrada(segundaJornadaHorarios ?? "");
  const ownExceptionsQuery = useQuery({
    queryKey: ["jornada", "excecoes", "mine"],
    queryFn: fetchOwnJornadaExceptions,
    enabled: hasAccount,
  });
  const hasAuthorizedSaturdayException = (value: string) => {
    const normalized = calcularDuracaoEntrada(value)?.horariosNormalizado;
    return Boolean(
      normalized &&
        (ownExceptionsQuery.data ?? []).some(
          exception => exception.active !== false && exception.horariosNormalizado === normalized && exception.sabadoNormalizado,
        ),
    );
  };
  const shouldValidateWithSaturday = (value: string) => isValidPrincipalEightHours(value) || hasAuthorizedSaturdayException(value);
  const canShowSabado = !interjornadaAtiva && shouldValidateWithSaturday(horarios);
  const temJornadaNoturna =
    temTrabalhoNoturno(horarios) ||
    (interjornadaAtiva && temTrabalhoNoturno(segundaJornadaHorarios ?? "")) ||
    (canShowSabado && temTrabalhoNoturno(sabadoHorarios ?? ""));
  const autoFormatStorageKey = getAutoFormatStorageKey(userId);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(autoFormatStorageKey) ?? window.localStorage.getItem(AUTO_FORMAT_KEY);
      form.setValue("autoFormatar", stored !== "false");
    } catch {
      // A configuração padrão continua disponível quando o armazenamento está bloqueado.
    }
  }, [autoFormatStorageKey, form]);

  useEffect(() => {
    if (!canShowSabado) {
      form.setValue("sabadoHorarios", "");
    }
  }, [canShowSabado, form]);

  useEffect(() => {
    if (!interjornadaAtiva) {
      form.setValue("segundaJornadaHorarios", "");
    }
  }, [interjornadaAtiva, form]);

  function formatField(field: "horarios" | "segundaJornadaHorarios" | "sabadoHorarios") {
    if (!form.getValues("autoFormatar")) return;
    form.setValue(field, formatarHorariosEntrada(form.getValues(field) ?? ""), {
      shouldDirty: true,
      shouldValidate: true,
    });
  }

  const mutation = useMutation({
    mutationFn: async (values: FormValues) => {
      const horariosFormatados = formatarHorariosEntrada(values.horarios);
      const payload = values.interjornadaAtiva
        ? {
            modo: "interjornada",
            horarios: horariosFormatados,
            horarios2: formatarHorariosEntrada(values.segundaJornadaHorarios ?? ""),
            validarInterjornada: true,
          }
        : shouldValidateWithSaturday(horariosFormatados)
          ? {
              modo: "sabado-combinado",
              horarios: horariosFormatados,
              horarios2: formatarHorariosEntrada(values.sabadoHorarios ?? ""),
              validarInterjornada: false,
            }
          : {
              modo: "simples",
              horarios: horariosFormatados,
            };

      const body = JSON.stringify(payload);
      if (hasAccount && payload.modo !== "simples" && pendingPair.current?.body !== body) {
        pendingPair.current = { body, requestId: crypto.randomUUID() };
      }
      const pair = pendingPair.current?.body === body ? pendingPair.current : null;
      const response = await fetch("/api/jornada/validar", {
        signal: signal(),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: pair ? JSON.stringify({ ...payload, requestId: pair.requestId }) : body,
      });

      if (!response.ok) {
        throw new Error(await getErrorMessage(response));
      }

      const result = (await response.json()) as ValidationResponse;
      if (pendingPair.current === pair) pendingPair.current = null;
      return result;
    },
    onSuccess: () => {
      if (signal().aborted) return;
      history.invalidate();
      history.clearSelection();
    },
  });

  function submitValidation(values: FormValues) {
    if (!values.interjornadaAtiva && shouldValidateWithSaturday(values.horarios) && !values.sabadoHorarios?.trim()) {
      form.setError("sabadoHorarios", {
        type: "manual",
        message: "Digite a jornada de sábado com exatamente 04:00.",
      });
      return;
    }

    mutation.mutate(values);
  }
  const horariosField = form.register("horarios");
  const segundaJornadaField = form.register("segundaJornadaHorarios");
  const sabadoField = form.register("sabadoHorarios");
  const autoFormatarField = form.register("autoFormatar", {
    onChange: event => {
      try {
        window.localStorage.setItem(autoFormatStorageKey, String(event.target.checked));
      } catch {
        // A preferência permanece ativa nesta página.
      }
    },
  });
  return {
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
  };
}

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
