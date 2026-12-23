"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { errorMessagesFromBody } from "@/components/unimed/form-utils";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { ConfigurationRejected, fetchConfiguration, putConfiguration } from "./unimed-configuration-request";
import {
  type ConfigurationForm,
  EMPTY_FORM,
  type Feedback,
  type FieldErrors,
  type FieldIssue,
  fieldIssuesFromApiBody,
  issuesToErrors,
  validateForm,
} from "./unimed-configuration-manager-model";
import { UnimedConfigurationManagerView } from "./unimed-configuration-manager-view";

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

export function useUnimedConfigurationManagerController() {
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
  return <UnimedConfigurationManagerView model={useUnimedConfigurationManagerController()} />;
}
