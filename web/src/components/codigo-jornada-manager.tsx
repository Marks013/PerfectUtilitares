"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Save, Trash2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { useForm } from "react-hook-form";
import {
  codigoJornadaSchema,
  type CodigoJornadaFormInput,
  type CodigoJornadaFormValues,
} from "@/lib/codigos/schema";

type CodigoJornada = {
  id: string;
  codigo: string;
  horariosOriginal: string;
  horariosNormalizado: string;
  origem: "XLSX" | "CSV" | "JSON" | "MANUAL";
};

type CodigoPage = {
  codigos: CodigoJornada[];
  page: number;
  pageCount: number;
  total: number;
};

type ImportResult = {
  totalLido: number;
  importados: number;
  ignorados: number;
  repetidos?: number;
  conflitantes?: number;
  erros: Array<{ linha: number; mensagem: string }>;
};

type ApiErrorBody = {
  error?: string | { message?: string };
};

const defaultValues: CodigoJornadaFormInput = {
  codigo: "",
  horariosOriginal: "",
};

const importErrorsPerPage = 20;

async function getErrorMessage(
  response: Response,
  fallback = "Falha ao salvar código",
) {
  try {
    const data = (await response.json()) as ApiErrorBody;
    if (typeof data.error === "string") {
      return data.error;
    }

    return data.error?.message ?? fallback;
  } catch {
    return fallback;
  }
}

export function CodigoJornadaManager({
  initialPage,
}: {
  initialPage: CodigoPage;
}) {
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [searchText, setSearchText] = useState("");
  const [list, setList] = useState({ query: "", page: 1 });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [importErrorPage, setImportErrorPage] = useState(0);
  const codigosQuery = useQuery({
    queryKey: ["jornada-codigos", list.query, list.page],
    initialData: list.query === "" && list.page === 1 ? initialPage : undefined,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({
        q: list.query,
        page: String(list.page),
      });
      const response = await fetch(`/api/jornada/codigos?${params}`, {
        cache: "no-store",
        signal,
      });
      if (!response.ok) {
        throw new Error(
          await getErrorMessage(
            response,
            "Não foi possível carregar os códigos.",
          ),
        );
      }
      return (await response.json()) as CodigoPage;
    },
  });
  const results = codigosQuery.data;

  const form = useForm<
    CodigoJornadaFormInput,
    unknown,
    CodigoJornadaFormValues
  >({
    resolver: zodResolver(codigoJornadaSchema),
    defaultValues,
  });

  const refreshCodes = () =>
    queryClient.invalidateQueries({ queryKey: ["jornada-codigos"] });

  const saveMutation = useMutation({
    mutationFn: async (values: CodigoJornadaFormValues) => {
      const response = await fetch(
        editingId
          ? `/api/jornada/codigos/${editingId}`
          : "/api/jornada/codigos",
        {
          method: editingId ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(values),
        },
      );

      if (!response.ok) {
        throw new Error(await getErrorMessage(response));
      }

      return (await response.json()) as CodigoJornada;
    },
    onSuccess() {
      setEditingId(null);
      form.reset(defaultValues);
      void refreshCodes();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (codigo: CodigoJornada) => {
      const response = await fetch(`/api/jornada/codigos/${codigo.id}`, {
        method: "DELETE",
      });

      if (!response.ok) {
        throw new Error(await getErrorMessage(response));
      }

      return codigo.id;
    },
    onSuccess(id) {
      if (editingId === id) {
        setEditingId(null);
        form.reset(defaultValues);
      }
      void refreshCodes();
    },
  });

  const importMutation = useMutation({
    mutationFn: async () => {
      const file = fileRef.current?.files?.[0];
      if (!file) {
        throw new Error("Selecione um arquivo .xlsx, .csv ou .json");
      }

      const formData = new FormData();
      formData.set("file", file);

      const response = await fetch("/api/jornada/codigos/import", {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        throw new Error(await getErrorMessage(response));
      }

      return (await response.json()) as ImportResult;
    },
    onSuccess(result) {
      setImportResult(result);
      setImportErrorPage(0);
      void refreshCodes();
    },
  });

  function editCodigo(codigo: CodigoJornada) {
    setEditingId(codigo.id);
    form.reset({
      codigo: codigo.codigo,
      horariosOriginal: codigo.horariosOriginal,
    });
  }

  function newCodigo() {
    setEditingId(null);
    form.reset(defaultValues);
  }

  const submit = form.handleSubmit((values) => saveMutation.mutate(values));

  return (
    <div className="grid gap-4 xl:grid-cols-[400px_minmax(0,1fr)]">
      <div className="space-y-4">
        <section className="app-radius-lg border app-border app-bg-card p-5 app-shadow">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold app-text">
                {editingId ? "Editar código" : "Novo código"}
              </h2>
              <p className="mt-1 text-sm app-text-muted">
                Cadastro manual para consulta na validação.
              </p>
            </div>
            {editingId ? (
              <button
                type="button"
                onClick={newCodigo}
                className="inline-flex items-center gap-2 app-radius-md border app-border px-3 py-2 text-sm font-medium app-text app-hover-surface"
              >
                <Plus className="size-4" aria-hidden="true" />
                Novo
              </button>
            ) : null}
          </div>

          <form onSubmit={submit} className="mt-5 space-y-4">
            <label className="block text-sm font-medium app-text">
              Código
              <input
                {...form.register("codigo")}
                className="mt-1 w-full app-radius-md border app-border px-3 py-2 text-sm outline-none app-focus-border app-disabled-surface"
              />
            </label>

            <label className="block text-sm font-medium app-text">
              Horários
              <input
                {...form.register("horariosOriginal")}
                placeholder="08:00 12:00 13:00 17:00"
                className="mt-1 w-full app-radius-md border app-border px-3 py-2 text-sm outline-none app-focus-border app-disabled-surface"
              />
            </label>

            {Object.values(form.formState.errors).length ? (
              <p className="app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
                Informe código e 2 ou 4 horários no formato HH:MM.
              </p>
            ) : null}

            {saveMutation.isError ? (
              <p className="app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
                {saveMutation.error.message}
              </p>
            ) : null}

            <button
              type="submit"
              disabled={saveMutation.isPending}
              className="inline-flex w-full items-center justify-center gap-2 app-radius-md app-action-fill px-4 py-2 text-sm font-medium text-white app-hover-action disabled:opacity-60"
            >
              <Save className="size-4" aria-hidden="true" />
              {saveMutation.isPending ? "Salvando..." : "Salvar"}
            </button>
          </form>
        </section>

        <section className="app-radius-lg border app-border app-bg-card p-5 app-shadow">
          <h2 className="text-base font-semibold app-text">Importação</h2>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.csv,.json"
              aria-label="Arquivo de códigos"
              className="min-w-0 flex-1 app-radius-md border app-border px-3 py-2 text-sm app-disabled-surface"
            />
            <button
              type="button"
              onClick={() => importMutation.mutate()}
              disabled={importMutation.isPending}
              className="inline-flex items-center gap-2 app-radius-md app-action-fill px-4 py-2 text-sm font-medium text-white app-hover-action disabled:opacity-60"
            >
              <Upload className="size-4" aria-hidden="true" />
              {importMutation.isPending ? "Importando..." : "Importar"}
            </button>
          </div>

          {importMutation.isError ? (
            <p className="mt-3 app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
              {importMutation.error.message}
            </p>
          ) : null}

          {importResult ? (
            <div className="mt-3 space-y-2 text-sm app-text-muted">
              <p role="status">
                {importResult.totalLido} lidas · {importResult.importados} salvas
                · {importResult.repetidos ?? 0} repetidas · {importResult.ignorados} ignoradas
                · {importResult.conflitantes ?? 0} com códigos conflitantes
                · {importResult.erros.length - (importResult.conflitantes ?? 0)} com outros erros
              </p>
              {importResult.erros.length > 0 && (
                <details className="app-radius-md border app-border p-3">
                  <summary className="cursor-pointer font-medium app-text">
                    Conferir as linhas com erro
                  </summary>
                  <ul className="mt-2 list-disc space-y-1 pl-5">
                    {importResult.erros
                      .slice(
                        importErrorPage * importErrorsPerPage,
                        (importErrorPage + 1) * importErrorsPerPage,
                      )
                      .map(({ linha, mensagem }) => (
                        <li key={linha}>
                          <strong>Linha {linha}:</strong> {mensagem}
                        </li>
                      ))}
                  </ul>
                  {importResult.erros.length > importErrorsPerPage && (
                    <Pagination
                      page={importErrorPage + 1}
                      pageCount={Math.ceil(
                        importResult.erros.length / importErrorsPerPage,
                      )}
                      onPage={(page) => setImportErrorPage(page - 1)}
                      label="Páginas de erros da importação"
                    />
                  )}
                </details>
              )}
            </div>
          ) : null}
        </section>
      </div>

      <section className="overflow-hidden app-radius-lg border app-border app-bg-card app-shadow">
        <form
          className="flex flex-wrap items-end gap-2 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            const query = searchText.trim();
            if (list.query === query && list.page === 1)
              void codigosQuery.refetch();
            else setList({ query, page: 1 });
          }}
        >
          <label className="min-w-0 flex-1 text-sm font-medium app-text">
            Buscar por código ou horário
            <input
              type="search"
              value={searchText}
              maxLength={80}
              onChange={(event) => setSearchText(event.currentTarget.value)}
              className="mt-1 w-full app-radius-md border app-border px-3 py-2 text-sm outline-none app-focus-border"
            />
          </label>
          <button type="submit" className={tableControlClass}>
            Buscar
          </button>
          {list.query && (
            <button
              type="button"
              className={tableControlClass}
              onClick={() => {
                setSearchText("");
                setList({ query: "", page: 1 });
              }}
            >
              Limpar busca
            </button>
          )}
        </form>
        {codigosQuery.isError && (
          <p role="alert" className="px-4 pb-3 text-sm app-text-danger">
            {codigosQuery.error.message}
          </p>
        )}
        {codigosQuery.isPending && (
          <p role="status" className="px-4 pb-3 text-sm app-text-muted">
            Carregando códigos…
          </p>
        )}
        {results && (
          <>
            <p role="status" className="px-4 pb-3 text-sm app-text-muted">
              {results.total > 0
                ? `${results.total} ${results.total === 1 ? "código encontrado" : "códigos encontrados"}`
                : "Nenhum código encontrado."}
            </p>
            {results.codigos.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="app-bg-surface app-text-muted">
                    <tr>
                      <th className="px-4 py-3">Código</th>
                      <th className="px-4 py-3">Horários</th>
                      <th className="px-4 py-3">Origem</th>
                      <th className="px-4 py-3 text-right">Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {results.codigos.map((codigo) => (
                      <tr key={codigo.id} className="border-t app-border">
                        <td className="px-4 py-3 font-medium app-text">
                          {codigo.codigo}
                        </td>
                        <td className="px-4 py-3">
                          {codigo.horariosNormalizado}
                        </td>
                        <td className="px-4 py-3">{codigo.origem}</td>
                        <td className="px-4 py-3">
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => editCodigo(codigo)}
                              className="inline-flex items-center gap-1 app-radius-md border app-border px-3 py-2 text-sm font-medium app-text app-hover-surface"
                            >
                              <Pencil className="size-4" aria-hidden="true" />
                              Editar
                            </button>
                            <button
                              type="button"
                              onClick={() => deleteMutation.mutate(codigo)}
                              disabled={deleteMutation.isPending}
                              className="inline-flex items-center gap-1 app-radius-md border app-border-danger px-3 py-2 text-sm font-medium app-text-danger app-hover-danger disabled:opacity-50"
                            >
                              <Trash2 className="size-4" aria-hidden="true" />
                              Excluir
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {results.pageCount > 1 && (
              <div className="px-4 pb-4">
                <Pagination
                  page={results.page}
                  pageCount={results.pageCount}
                  onPage={(page) =>
                    setList((previous) => ({ ...previous, page }))
                  }
                  label="Páginas de códigos"
                />
              </div>
            )}
          </>
        )}

        {deleteMutation.isError ? (
          <p className="m-4 app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
            {deleteMutation.error.message}
          </p>
        ) : null}
      </section>
    </div>
  );
}

const tableControlClass =
  "app-radius-md border app-border px-3 py-2 text-sm font-medium app-text app-hover-surface disabled:opacity-50";

function Pagination({
  page,
  pageCount,
  onPage,
  label,
}: {
  page: number;
  pageCount: number;
  onPage: (page: number) => void;
  label: string;
}) {
  return (
    <nav
      aria-label={label}
      className="mt-3 flex flex-wrap items-center gap-2 text-sm app-text-muted"
    >
      <button
        type="button"
        className={tableControlClass}
        disabled={page <= 1}
        onClick={() => onPage(page - 1)}
      >
        Anterior
      </button>
      <span>
        Página {page} de {pageCount}
      </span>
      <button
        type="button"
        className={tableControlClass}
        disabled={page >= pageCount}
        onClick={() => onPage(page + 1)}
      >
        Próxima
      </button>
    </nav>
  );
}
