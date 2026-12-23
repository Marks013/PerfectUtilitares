"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import {
  Check,
  Clipboard,
  FileSpreadsheet,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { clientErrorMessage } from "@/lib/api/client-error-message";

type Device = {
  id: string;
  label: string;
  tokenPrefix: string;
  snapshotScope: "CALCULATION" | "FULL";
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};

type Feedback = { tone: "success" | "error"; message: string } | null;

function dateTime(value: string | null) {
  if (!value) return "Ainda não sincronizou";
  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

const devicesKey = ["unimed-excel-devices"] as const;
type DeviceList = { devices: Device[]; canIssueFullScope: boolean };

/** Fetches one of the device routes, turning a refusal into the server's message. */
async function deviceRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", ...init });
  if (response.ok) {
    // An answer that cannot be read is a failure, never an empty list.
    return (await response.json().catch(() => {
      throw new Error("Não foi possível concluir esta ação.");
    })) as T;
  }
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Error(body?.error?.message ?? "Não foi possível concluir esta ação.");
}

export function UnimedExcelDevices() {
  const queryClient = useQueryClient();
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const { register, handleSubmit, control } = useForm({
    defaultValues: { label: "Planilha de apoio", expiresInDays: "180", fullScope: false },
  });
  const label = useWatch({ control, name: "label" });

  const list = useQuery({
    queryKey: devicesKey,
    queryFn: ({ signal }) => deviceRequest<DeviceList>("/api/unimed/excel/devices", { cache: "no-store", signal }),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const devices = list.data?.devices ?? [];
  const canIssueFullScope = list.data?.canIssueFullScope ?? false;
  const loading = list.isFetching;
  const loadError = list.isError && !list.isFetching
    ? clientErrorMessage(list.error, "Não foi possível carregar as autorizações.")
    : null;
  const shown: Feedback = feedback ?? (loadError ? { tone: "error", message: loadError } : null);
  const update = (change: (devices: Device[]) => Device[]) =>
    queryClient.setQueryData<DeviceList>(devicesKey, (current) => current && { ...current, devices: change(current.devices) });
  const fail = (error: unknown, fallback: string) => setFeedback({ tone: "error", message: clientErrorMessage(error, fallback) });

  const create = useMutation({
    mutationFn: (body: { label: string; expiresInDays: number; snapshotScope: Device["snapshotScope"] }) =>
      deviceRequest<{ device: Device; token: string }>("/api/unimed/excel/devices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    onMutate: () => {
      setToken(null);
      setCopied(false);
      setFeedback(null);
    },
    onSuccess: (created) => {
      if (queryClient.getQueryData(devicesKey)) update((current) => [created.device, ...current]);
      else void list.refetch();
      setToken(created.token);
      setFeedback({ tone: "success", message: "Autorização criada. Use o código abaixo na planilha." });
    },
    onError: (error) => fail(error, "Não foi possível criar a autorização."),
  });
  const saving = create.isPending;

  const revoke = useMutation({
    mutationFn: (id: string) => deviceRequest(`/api/unimed/excel/devices/${id}`, { method: "DELETE" }),
    onMutate: () => setFeedback(null),
    onSuccess: (_result, id) => {
      const revokedAt = new Date().toISOString();
      update((current) => current.map((device) => (device.id === id ? { ...device, revokedAt } : device)));
      setFeedback({ tone: "success", message: "Autorização revogada." });
    },
    onError: (error) => fail(error, "Não foi possível revogar a autorização."),
  });
  const revokingId = revoke.isPending ? revoke.variables : null;

  const createDevice = handleSubmit((values) =>
    create.mutate({
      label: values.label,
      expiresInDays: Number(values.expiresInDays),
      snapshotScope: canIssueFullScope && values.fullScope ? "FULL" : "CALCULATION",
    }));

  async function copyToken() {
    if (!token) return;
    await navigator.clipboard.writeText(token);
    setCopied(true);
  }

  return (
    <section
      id="config-excel-section"
      className="rounded-(--app-radius-lg) border border-app-border bg-app-card p-5 shadow-[var(--app-shadow)] sm:p-6"
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-app-teal-soft text-app-teal">
            <FileSpreadsheet className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-lg font-black text-app-fg">
              Planilha de apoio offline
            </h2>
            <p className="mt-1 max-w-3xl text-sm leading-6 text-app-muted">
              Novas autorizações baixam dados de cálculo sem CPF, RG, endereços
              ou consignados. A autorização permite somente leitura e pode ser
              revogada a qualquer momento.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => { setFeedback(null); void list.refetch(); }}
          disabled={loading}
          title="Atualizar autorizações"
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl border border-app-border bg-app-surface text-app-fg transition hover:border-app-teal disabled:opacity-50"
        >
          <RefreshCw
            className={`size-4 ${loading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          <span className="sr-only">Atualizar autorizações</span>
        </button>
      </div>

      <div className="mt-6 grid gap-4 md:grid-cols-[minmax(0,1fr)_11rem_auto] md:items-end">
        <label className="block">
          <span className="text-sm font-black text-app-fg">
            Nome desta planilha
          </span>
          <input
            maxLength={80}
            {...register("label")}
            className="mt-2 min-h-11 w-full rounded-xl border border-app-border bg-app-input px-3 text-sm font-semibold text-app-fg outline-none focus:border-app-teal"
          />
        </label>
        <label className="block">
          <span className="text-sm font-black text-app-fg">
            Validade em dias
          </span>
          <input
            type="number"
            min={7}
            max={365}
            {...register("expiresInDays")}
            className="mt-2 min-h-11 w-full rounded-xl border border-app-border bg-app-input px-3 text-sm font-semibold text-app-fg outline-none focus:border-app-teal"
          />
        </label>
        <button
          type="button"
          onClick={() => void createDevice()}
          disabled={saving || label.trim().length < 2}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-app-action-blue px-4 text-sm font-black text-app-action-text transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Plus className="size-4" aria-hidden="true" />
          )}
          Autorizar planilha
        </button>
      </div>

      {canIssueFullScope ? (
        <label className="mt-4 flex items-start gap-2 text-sm text-app-fg">
          <input
            type="checkbox"
            {...register("fullScope")}
            className="mt-1"
          />
          <span>Autorizar dados completos, incluindo documentos, endereços e consignados.</span>
        </label>
      ) : null}

      {shown ? (
        <p
          role={shown.tone === "error" ? "alert" : "status"}
          className={`mt-4 rounded-xl px-4 py-3 text-sm font-bold ${shown.tone === "error" ? "bg-app-danger-soft text-app-danger-text" : "bg-app-success-soft text-app-success"}`}
        >
          {shown.message}
        </p>
      ) : null}

      {token ? (
        <div className="mt-4 rounded-xl border border-app-teal bg-app-teal-soft p-4">
          <div className="flex items-center gap-2 text-sm font-black text-app-fg">
            <KeyRound className="size-4" aria-hidden="true" />
            Código exibido somente agora
          </div>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <code className="min-w-0 flex-1 overflow-x-auto app-radius-lg bg-app-input px-3 py-2.5 text-xs text-app-fg">
              {token}
            </code>
            <button
              type="button"
              onClick={() => void copyToken()}
              className="inline-flex min-h-10 items-center justify-center gap-2 app-radius-lg bg-app-action-green px-4 text-sm font-black text-app-action-text"
            >
              {copied ? (
                <Check className="size-4" aria-hidden="true" />
              ) : (
                <Clipboard className="size-4" aria-hidden="true" />
              )}
              {copied ? "Copiado" : "Copiar"}
            </button>
          </div>
          <p className="mt-2 text-xs leading-5 text-app-muted">
            Depois de fechar esta página, o código não poderá ser recuperado.
            Uma nova autorização pode ser criada sem afetar as anteriores.
          </p>
        </div>
      ) : null}

      <div className="mt-6 divide-y divide-app-border border-y border-app-border">
        {list.isPending ? (
          <div className="flex min-h-24 items-center justify-center gap-2 text-sm font-bold text-app-muted">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            Carregando autorizações…
          </div>
        ) : devices.length === 0 ? (
          <p className="py-6 text-sm text-app-muted">
            Nenhuma planilha foi autorizada ainda.
          </p>
        ) : (
          devices.map((device) => {
            const active = !device.revokedAt && new Date(device.expiresAt) > new Date();
            return (
              <div
                key={device.id}
                className="grid gap-3 py-4 md:grid-cols-[minmax(0,1fr)_minmax(11rem,auto)_auto] md:items-center"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate text-sm font-black text-app-fg">
                      {device.label}
                    </p>
                    <span
                      className={`rounded-full px-2 py-1 text-[0.68rem] font-black uppercase ${active ? "bg-app-success-soft text-app-success" : "bg-app-danger-soft text-app-danger-text"}`}
                    >
                      {active ? "Ativa" : device.revokedAt ? "Revogada" : "Expirada"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-app-muted">
                    {device.snapshotScope === "FULL" ? "Dados completos" : "Dados de cálculo"}
                    {" · "}{device.tokenPrefix} · validade até {dateTime(device.expiresAt)}
                  </p>
                </div>
                <p className="text-xs text-app-muted">
                  Última sincronização
                  <span className="mt-1 block font-bold text-app-fg">
                    {dateTime(device.lastUsedAt)}
                  </span>
                </p>
                {active ? (
                  <button
                    type="button"
                    title="Revogar autorização"
                    onClick={() => revoke.mutate(device.id)}
                    disabled={revokingId === device.id}
                    className="inline-flex size-10 items-center justify-center rounded-xl bg-app-danger text-white transition hover:brightness-110 disabled:opacity-50"
                  >
                    {revokingId === device.id ? (
                      <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Trash2 className="size-4" aria-hidden="true" />
                    )}
                    <span className="sr-only">Revogar autorização</span>
                  </button>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
