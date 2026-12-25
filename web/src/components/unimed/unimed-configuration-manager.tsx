"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, RefreshCw, Save } from "lucide-react";
import { useCallback, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { errorMessagesFromBody } from "@/components/unimed/form-utils";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { ConfigurationRejected, fetchConfiguration, putConfiguration } from "./unimed-configuration-request";
import {
  ConfigFieldContext,
  type ConfigurationForm,
  EMPTY_FORM,
  type Feedback,
  type FieldErrors,
  type FieldIssue,
  fieldIssuesFromApiBody,
  issuesToErrors,
  validateForm,
} from "./unimed-configuration-manager-model";
import { UnimedConfigurationPriceHistory } from "./unimed-configuration-manager-price-history";
import {
  UnimedConfigurationAddonsSection,
  UnimedConfigurationCalculationSection,
  UnimedConfigurationEmailSection,
  UnimedConfigurationReasonsSection,
} from "./unimed-configuration-manager-sections";
import { UnimedConfigurationPlansSection } from "./unimed-configuration-manager-unimed-configuration-plans-section";
import { UnimedExcelDevices } from "./unimed-excel-devices";
import { UnimedNoticeToast } from "./unimed-notice-toast";
import styles from "./unimed.module.css";
import { Button } from "@/components/ui/button";

const HIGHLIGHTED = "Revise o campo destacado antes de salvar.";

function focusFirstIssue(issue: FieldIssue | undefined) {
  if (!issue) return;
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      const field = document.getElementById(issue.fieldId);
      if (!field) return;
      const collapsedSection = field.closest("details");
      if (collapsedSection instanceof HTMLDetailsElement) {
        collapsedSection.open = true;
      }
      field.scrollIntoView({ behavior: "smooth", block: "center" });
      field.focus({ preventScroll: true });
    });
  });
}

function useUnimedConfigurationManagerController() {
  // Never refreshes on its own: a background answer would replace what is being edited.
  const query = useQuery({
    queryKey: ["unimed", "configuration"],
    queryFn: ({ signal }) => fetchConfiguration(signal),
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const form = useForm<ConfigurationForm>({ defaultValues: EMPTY_FORM, values: query.data?.form });
  const values = useWatch({ control: form.control }) as ConfigurationForm;
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [dismissedErrorAt, setDismissedErrorAt] = useState(0);
  const [savedReloadPending, setSavedReloadPending] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  const clearFieldError = useCallback((fieldId: string) => {
    setFieldErrors(current => {
      if (!current[fieldId]) return current;
      const next = { ...current };
      delete next[fieldId];
      return next;
    });
  }, []);

  function showIssues(issues: FieldIssue[]) {
    setFieldErrors(issuesToErrors(issues));
    setFeedback({ type: "error", messages: [HIGHLIGHTED] });
    focusFirstIssue(issues[0]);
  }

  async function reload() {
    setFeedback(null);
    const result = await query.refetch();
    if (result.isError) return false;
    setSavedReloadPending(false);
    setFieldErrors({});
    return true;
  }

  const save = useMutation({
    mutationFn: putConfiguration,
    onSuccess: async () => {
      // Saved. Until the stored values come back, saving again stays blocked.
      setSavedReloadPending(true);
      if (await reload()) setFeedback({ type: "success", message: "Configurações salvas e recarregadas." });
    },
    onError: (error, sent) => {
      if (!(error instanceof ConfigurationRejected)) {
        setFeedback({ type: "error", messages: ["Falha de conexão ao salvar as configurações."] });
        return;
      }
      const issues = fieldIssuesFromApiBody(error.body, sent);
      if (issues.length > 0) showIssues(issues);
      else setFeedback({ type: "error", messages: errorMessagesFromBody(error.body, error.message) });
    },
  });

  const loadError =
    query.isError && !savedReloadPending && query.errorUpdatedAt !== dismissedErrorAt
      ? clientErrorMessage(query.error, "Não foi possível carregar as configurações.")
      : null;

  return {
    values,
    priceHistory: query.data?.priceHistory ?? [],
    loading: query.isFetching,
    saving: save.isPending,
    savedReloadPending,
    feedback,
    loadError,
    dismissNotice() {
      setFeedback(null);
      setDismissedErrorAt(query.errorUpdatedAt);
    },
    fieldErrors,
    clearFieldError,
    reload,
    update(change: (current: ConfigurationForm) => ConfigurationForm) {
      form.setValues(change(form.getValues()));
      setFeedback(null);
    },
    save() {
      if (save.isPending || query.isFetching || savedReloadPending) return;
      const current = form.getValues();
      const issues = validateForm(current);
      if (issues.length > 0) {
        showIssues(issues);
        return;
      }
      setFeedback(null);
      setFieldErrors({});
      save.mutate(current);
    },
  };
}

export function UnimedConfigurationManager() {
  const {
    clearFieldError,
    dismissNotice,
    feedback,
    fieldErrors,
    loadError,
    loading,
    priceHistory,
    reload,
    save,
    savedReloadPending,
    saving,
    update,
    values: form,
  } = useUnimedConfigurationManagerController();
  const [excelToken, setExcelToken] = useState<string | null>(null);

  const notice = feedback
    ? {
        id: feedback.type === "success" ? "config-success" : "config-error",
        type: feedback.type,
        title: feedback.type === "success" ? "Configuração atualizada" : "Não foi possível salvar",
        message: feedback.type === "success" ? feedback.message : feedback.messages.join(" "),
      }
    : loadError
      ? { id: "config-load-error", type: "error" as const, title: "Não foi possível carregar", message: loadError }
      : null;

  if (loading) {
    return (
      <div className="grid min-h-[30rem] place-items-center" role="status">
        <div className="text-center">
          <Loader2 className="mx-auto size-8 animate-spin text-app-teal" aria-hidden="true" />
          <p className="mt-3 text-sm font-black text-app-fg">Carregando configurações…</p>
        </div>
      </div>
    );
  }

  return (
    <ConfigFieldContext.Provider value={{ errors: fieldErrors, clear: clearFieldError }}>
      <div className="space-y-6">
        <header className={styles.managementHeader}>
          <div className={styles.managementActions}>
            <div>
              <h1 className={styles.title}>Configurações e valores</h1>
              <p className={styles.subtitle}>O sistema mantém a tabela ativa e a competência anterior. Valores financeiros usam duas casas decimais.</p>
            </div>
            <Button variant="plain" type="button" onClick={() => void reload()} disabled={saving} className={styles.secondaryAction}>
              <RefreshCw className="size-4" aria-hidden="true" />
              Recarregar
            </Button>
          </div>
        </header>

        {savedReloadPending ? (
          <p role="alert" className="app-radius-md border app-border app-bg-warning-soft p-3 text-sm app-text">
            Configurações salvas, mas não foi possível atualizar a tela. Use Recarregar para consultar os valores sem salvar novamente.
          </p>
        ) : null}

        <UnimedNoticeToast notice={notice} onClose={dismissNotice} />

        <nav
          aria-label="Seções das configurações"
          className="sticky top-2 z-10 grid grid-cols-2 gap-2 rounded-2xl border border-app-border bg-app-card p-2 shadow-app sm:grid-cols-3 lg:grid-cols-7"
        >
          {[
            ["config-calculation-section", "Vigência"],
            ["config-price-history-section", "Competências"],
            ["config-age-brackets-section", "Faixas e valores"],
            ["config-addons-section", "Adicionais"],
            ["config-reasons-section", "Motivos"],
            ["config-email-section", "E-mail"],
            ["config-excel-section", "Planilha"],
          ].map(([href, label]) => (
            <a
              key={href}
              href={`#${href}`}
              onClick={() => {
                const section = document.getElementById(href);
                if (section instanceof HTMLDetailsElement) section.open = true;
              }}
              className="flex min-h-10 min-w-0 items-center justify-center rounded-xl px-2 py-2 text-center text-xs font-black text-app-fg transition hover:bg-app-surface-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-teal"
            >
              {label}
            </a>
          ))}
        </nav>

        <UnimedConfigurationCalculationSection
          annualAdjustmentPercent={form.annualAdjustmentPercent}
          billingClosure={form.billingClosure}
          clearFieldError={clearFieldError}
          closureError={fieldErrors["config-closure"]}
          differencePercent={form.differencePercent}
          update={update}
          validFrom={form.validFrom}
        />

        <UnimedConfigurationPriceHistory priceHistory={priceHistory} />

        <UnimedConfigurationPlansSection
          ageBrackets={form.ageBrackets}
          error={fieldErrors["config-age-brackets-section"]}
          planPrices={form.planPrices}
          update={update}
        />

        <UnimedConfigurationAddonsSection addonPrices={form.addonPrices} update={update} />

        <UnimedConfigurationReasonsSection clearFieldError={clearFieldError} fieldErrors={fieldErrors} reasons={form.reasons} update={update} />

        <UnimedConfigurationEmailSection
          clearFieldError={clearFieldError}
          enabled={form.emailEnabled}
          recipients={form.emailRecipients}
          recipientsError={fieldErrors["config-email-recipients"]}
          update={update}
        />

        <UnimedExcelDevices token={excelToken} onToken={setExcelToken} />

        <div className="sticky bottom-4 z-20 flex flex-col gap-3 rounded-2xl border border-app-border bg-app-shell p-4 shadow-app-shell backdrop-blur-xl sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs leading-5 text-app-muted">Salvar cria ou atualiza versão da vigência informada.</p>
          <Button
            variant="plain"
            type="button"
            onClick={save}
            disabled={saving || savedReloadPending}
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-app-action-blue px-6 py-3 text-sm font-black text-app-action-text transition hover:brightness-110 disabled:cursor-wait disabled:opacity-55"
          >
            {saving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Save className="size-4" aria-hidden="true" />}
            {saving ? "Salvando…" : "Salvar configurações"}
          </Button>
        </div>
      </div>
    </ConfigFieldContext.Provider>
  );
}
