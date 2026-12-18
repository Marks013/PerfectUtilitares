"use client";

import { useQuery } from "@tanstack/react-query";
import { Activity, CalendarDays, FileText, ImageIcon, TimerReset } from "lucide-react";
import { useState } from "react";
import styles from "./portal-admin.module.css";

type UsagePeriod = "day" | "month" | "year";
type UserStatus = "ACTIVE" | "BLOCKED" | "BANNED";

type UsageResponse = {
  period: UsagePeriod;
  start: string;
  endExclusive: string;
  nextCursor: string | null;
  previousCursor: string | null;
  users: Array<{
    id: string;
    name: string;
    email: string;
    role: "ADMIN" | "OPERATOR";
    status: UserStatus;
    tenant: { name: string } | null;
    total: number;
    modules: { JORNADA: number; FOTOS: number; PDF: number };
    inputBytes: string;
    outputBytes: string;
  }>;
};

const periods: Array<{ value: UsagePeriod; label: string }> = [
  { value: "day", label: "Hoje" },
  { value: "month", label: "Este mês" },
  { value: "year", label: "Este ano" },
];

function formatBytes(value: string) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const amount = bytes / 1024 ** index;
  return `${amount.toLocaleString("pt-BR", {
    maximumFractionDigits: index === 0 ? 0 : 1,
  })} ${units[index]}`;
}

function statusLabel(status: UserStatus) {
  return {
    ACTIVE: "Ativo",
    BLOCKED: "Bloqueado",
    BANNED: "Banido",
  }[status];
}

type UsagePage = { direction: "after" | "before"; cursor: string } | null;

async function loadUsage(
  period: UsagePeriod,
  search: string,
  page: UsagePage,
  signal: AbortSignal,
): Promise<UsageResponse> {
  const params = new URLSearchParams({ period });
  if (search) params.set("q", search);
  if (page) params.set(page.direction, page.cursor);
  const response = await fetch(`/api/admin/usage?${params}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new Error("Não foi possível carregar o uso agora.");
  return response.json() as Promise<UsageResponse>;
}

export function UserUsagePanel() {
  const [period, setPeriod] = useState<UsagePeriod>("day");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState<UsagePage>(null);
  const usage = useQuery({
    queryKey: ["admin", "usage", period, search, page],
    queryFn: ({ signal }) => loadUsage(period, search, page, signal),
    staleTime: 30_000,
  });

  const totalOperations =
    usage.data?.users.reduce((total, user) => total + user.total, 0) ?? 0;
  const previousCursor = usage.data?.previousCursor;
  const nextCursor = usage.data?.nextCursor;

  return (
    <section className={styles.panel}>
      <div className="flex flex-col gap-4 border-b app-border p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <Activity className="size-5 text-[color:var(--app-teal)]" aria-hidden="true" />
            <h2 className="font-semibold app-text">Uso por usuário</h2>
          </div>
          <p className="mt-1 text-sm app-text-muted">
            Contagem de operações concluídas, sem armazenar o conteúdo dos arquivos.
          </p>
        </div>

        <fieldset className="inline-flex w-fit app-radius-md border app-border app-bg-surface p-1">
          <legend className="sr-only">Período de uso</legend>
          {periods.map((item) => (
            <button
              key={item.value}
              type="button"
              onClick={() => {
                if (item.value !== period) setPage(null);
                setPeriod(item.value);
              }}
              aria-pressed={period === item.value}
              className={`rounded px-3 py-1.5 text-sm font-medium transition ${
                period === item.value
                  ? "app-action-fill text-white app-shadow"
                  : "app-text-muted hover:bg-[color:var(--app-surface-strong)] hover:text-[color:var(--app-fg)]"
              }`}
            >
              {item.label}
            </button>
          ))}
        </fieldset>
      </div>
      <form
        className="flex flex-wrap items-end gap-2 border-b app-border px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault();
          const submitted = new FormData(event.currentTarget).get("usuario-uso");
          setSearch(typeof submitted === "string" ? submitted.trim() : "");
          setPage(null);
        }}
      >
        <label className="flex min-w-0 flex-1 basis-48 flex-col gap-1 text-sm app-text">
          Buscar no uso por nome ou e-mail
          <input
            name="usuario-uso"
            type="search"
            maxLength={120}
            className="min-h-11 w-full app-radius-md border app-border app-bg-surface px-3"
          />
        </label>
        <button type="submit" className="min-h-11 app-radius-md border app-border px-3 text-sm app-text app-hover-surface">
          Buscar uso
        </button>
        {search ? (
          <button
            type="reset"
            onClick={() => {
              setSearch("");
              setPage(null);
            }}
            className="min-h-11 px-3 text-sm app-text"
          >
            Limpar busca de uso
          </button>
        ) : null}
      </form>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b app-border px-4 py-3 text-sm app-text-muted">
        <span className="inline-flex items-center gap-1.5">
          <CalendarDays className="size-4" aria-hidden="true" />
          {periods.find((item) => item.value === period)?.label}
        </span>
        {usage.data ? (
          <span className="font-medium app-text">
            {totalOperations.toLocaleString("pt-BR")} operações nesta página
          </span>
        ) : null}
      </div>

      {usage.isPending ? (
        <div role="status" className="flex min-h-36 items-center justify-center gap-2 text-sm app-text-muted">
          <TimerReset className="size-4 animate-spin" aria-hidden="true" />
          Atualizando os números...
        </div>
      ) : usage.isError ? (
        <div role="alert" className="m-4 app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
          {usage.error.message}
        </div>
      ) : !usage.data.users.length ? (
        <p className="p-4 text-sm app-text-muted">Nenhum usuário nesta página.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead className="app-bg-surface app-text-muted">
              <tr>
                <th className="px-4 py-3">Usuário</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Jornadas</th>
                <th className="px-4 py-3 text-right">Fotos</th>
                <th className="px-4 py-3 text-right">PDFs</th>
                <th className="px-4 py-3 text-right">Total</th>
                <th className="px-4 py-3 text-right">Dados processados</th>
              </tr>
            </thead>
            <tbody>
              {usage.data.users.map((user) => (
                <tr key={user.id} className="border-t app-border">
                  <td className="px-4 py-3">
                    <div className="font-medium app-text">{user.name}</div>
                    <div className="text-xs app-text-muted">
                      {user.email} · {user.tenant?.name ?? "Sem empresa"}
                    </div>
                  </td>
                  <td className="px-4 py-3">{statusLabel(user.status)}</td>
                  <td className="px-4 py-3 text-right">
                    {user.modules.JORNADA.toLocaleString("pt-BR")}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {user.modules.FOTOS.toLocaleString("pt-BR")}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {user.modules.PDF.toLocaleString("pt-BR")}
                  </td>
                  <td className="px-4 py-3 text-right font-semibold app-text">
                    {user.total.toLocaleString("pt-BR")}
                  </td>
                  <td className="px-4 py-3 text-right app-text-muted">
                    <span className="inline-flex items-center justify-end gap-1">
                      {user.modules.PDF > 0 ? (
                        <FileText className="size-3.5" aria-hidden="true" />
                      ) : (
                        <ImageIcon className="size-3.5" aria-hidden="true" />
                      )}
                      {formatBytes(
                        (
                          BigInt(user.inputBytes) + BigInt(user.outputBytes)
                        ).toString(),
                      )}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {page || nextCursor || previousCursor ? (
        <nav aria-label="Páginas de uso" className="flex flex-wrap gap-2 border-t app-border px-4 py-3">
          {page ? (
            <button type="button" onClick={() => setPage(null)} className="min-h-11 app-radius-md border app-border px-3 text-sm app-text app-hover-surface">
              Primeira página de uso
            </button>
          ) : null}
          {previousCursor ? (
            <button type="button" onClick={() => setPage({ direction: "before", cursor: previousCursor })} className="min-h-11 app-radius-md border app-border px-3 text-sm app-text app-hover-surface">
              Página de uso anterior
            </button>
          ) : null}
          {nextCursor ? (
            <button type="button" onClick={() => setPage({ direction: "after", cursor: nextCursor })} className="min-h-11 app-radius-md border app-border px-3 text-sm app-text app-hover-surface">
              Próxima página de uso
            </button>
          ) : null}
        </nav>
      ) : null}
    </section>
  );
}
