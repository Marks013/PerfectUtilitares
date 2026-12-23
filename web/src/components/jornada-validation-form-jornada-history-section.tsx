"use client";

import { AlertTriangle, CheckCircle2, Download, History, Loader2, Trash2 } from "lucide-react";
import Link from "next/link";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { formatDate, getPrimaryMessage, getSecondaryMessages } from "./jornada-validation-form-model";
import type { JornadaHistory } from "./use-jornada-history";

export function JornadaHistorySection({ history, hasAccount, validating }: { history: JornadaHistory; hasAccount: boolean; validating: boolean }) {
  const { confirm, dialog } = useConfirm();
  const { items, filtered, visible, selection, selectionMode, bulkMode, selectedCount, selectedValid, selectedIds, exportPdf, clearAll, deleteSelected } = history;
  const validCount = items.filter((item) => item.valido).length;
  const deleting = clearAll.isPending || deleteSelected.isPending;
  return (
    <section className="jornada-history-panel">
      {dialog}
      <div className="jornada-history-panel__header">
        <div>
          <div className="jornada-history-title">
            <History className="size-4" aria-hidden="true" />
            <h2>Últimas validações</h2>
          </div>
          <p>
            {hasAccount
              ? "Página com 10 registros. Selecione somente jornadas válidas para montar o PDF."
              : "Entre na sua conta para salvar, consultar e exportar suas validações."}
          </p>
        </div>
        <div className="jornada-history-summary" hidden={!hasAccount}>
          <span>{validCount} válidas</span>
          <button
            type="button"
            onClick={history.toggleHideInvalid}
            aria-pressed={history.hideInvalid}
            title={history.hideInvalid ? "Mostrar jornadas com erro" : "Ocultar jornadas com erro"}
          >
            {history.hideInvalid ? "Erros ocultos" : `${items.length - validCount} com erro`}
          </button>
        </div>
        <button
          hidden={!hasAccount}
          type="button"
          onClick={() => exportPdf.mutate()}
          title={
            selectedCount === 0
              ? "Selecione ao menos uma jornada válida para gerar o PDF."
              : selectedValid.length === 0
                ? "As jornadas selecionadas têm erro e não podem gerar PDF."
                : "Gerar PDF somente com as jornadas válidas selecionadas."
          }
          disabled={selectedValid.length === 0 || exportPdf.isPending || deleteSelected.isPending}
          className="jornada-secondary-button"
        >
          {exportPdf.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Download className="size-4" aria-hidden="true" />}
          Gerar PDF
        </button>
        <button
          hidden={!hasAccount}
          type="button"
          onClick={async () => {
            if (selectedIds.length > 0) {
              const selectedConfirmed = await confirm(
                selectedIds.length === 1
                  ? "Excluir 1 validação selecionada? Esta ação não pode ser desfeita."
                  : `Excluir ${selectedIds.length} validações selecionadas? Esta ação não pode ser desfeita.`,
                { title: "Excluir validações?", confirmLabel: "Excluir", danger: true },
              );
              if (selectedConfirmed) deleteSelected.mutate(selectedIds);
              return;
            }

            const allConfirmed = await confirm("Limpar todo o seu histórico de validações? Esta ação não pode ser desfeita.", {
              title: "Limpar seu histórico?",
              confirmLabel: "Limpar histórico",
              danger: true,
            });
            if (allConfirmed) clearAll.mutate();
          }}
          disabled={(items.length === 0 && selectedIds.length === 0) || deleting || validating || exportPdf.isPending}
          className="jornada-danger-button"
        >
          {deleting ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Trash2 className="size-4" aria-hidden="true" />
          )}
          {selectedIds.length > 0 ? "Excluir selecionados" : "Limpar meu histórico"}
        </button>
      </div>
      {!hasAccount ? (
        <div className="jornada-alert jornada-alert--success">
          <span>As validações públicas não são armazenadas.</span> <Link href="/login?callbackUrl=/jornada/validar">Entrar para ativar o histórico</Link>
        </div>
      ) : null}
      {history.exportError ? (
        <div role="alert" className="jornada-alert jornada-alert--danger">
          {history.exportError}
        </div>
      ) : null}
      {selectedCount > 0 && selectedValid.length === 0 ? (
        <div className="jornada-alert jornada-alert--danger">
          As validações selecionadas têm erro. Elas podem ser excluídas pelo botão Excluir selecionados, mas não geram PDF. Para gerar o PDF, desmarque os erros
          e selecione uma jornada válida.
        </div>
      ) : null}
      {selectionMode === "valid" ? (
        <div className="jornada-alert jornada-alert--success">
          Seleção em modo válido: somente outras jornadas válidas podem ser adicionadas até a seleção atual ser limpa.
        </div>
      ) : null}
      {selectionMode === "invalid" ? (
        <div className="jornada-alert jornada-alert--danger">
          Seleção em modo erro: somente outras jornadas com erro podem ser adicionadas até a seleção atual ser limpa.
        </div>
      ) : null}
      {clearAll.isError ? (
        <div role="alert" className="jornada-alert jornada-alert--danger">
          {clientErrorMessage(clearAll.error)}
        </div>
      ) : null}
      {deleteSelected.isError ? (
        <div role="alert" className="jornada-alert jornada-alert--danger">
          {clientErrorMessage(deleteSelected.error)}
        </div>
      ) : null}
      {clearAll.isSuccess ? (
        <div className="jornada-alert jornada-alert--success">Histórico limpo. Registros removidos: {clearAll.data.deletedCount}.</div>
      ) : null}
      {deleteSelected.isSuccess ? (
        <div className="jornada-alert jornada-alert--success">Registros selecionados removidos: {deleteSelected.data.deletedCount}.</div>
      ) : null}
      {selectedValid.length > 0 ? (
        <div className="jornada-pdf-editor">
          <div>
            <h3>Dados para Alteração de Jornada</h3>
            <p>Adicione uma ou mais pessoas para cada horário selecionado.</p>
          </div>
          {selectedValid.map((item) => (
              <div key={item.key} className="jornada-pdf-editor__card">
                <div className="jornada-pdf-editor__card-head">
                  <div>
                    <p>{item.horarios}</p>
                    <small>Código: {item.codigo ?? "-"}</small>
                  </div>
                  <button type="button" onClick={() => history.addPerson(item.key)} className="jornada-ghost-button">
                    Adicionar pessoa
                  </button>
                </div>
                <div className="jornada-pdf-people">
                  {(selection[item.key] ?? []).map((person, index) => (
                    <div key={person.localId} className="jornada-pdf-person">
                      <label>
                        Nome
                        <input
                          value={person.nome}
                          onChange={(event) => history.updatePerson(item.key, person.localId, "nome", event.target.value)}
                          className="jornada-compact-input"
                          placeholder={`Pessoa ${index + 1}`}
                        />
                      </label>
                      <label>
                        Matrícula (opcional)
                        <input
                          value={person.matricula}
                          onChange={(event) => history.updatePerson(item.key, person.localId, "matricula", event.target.value)}
                          className="jornada-compact-input"
                          placeholder="Matrícula"
                        />
                      </label>
                      <label>
                        Data de alteração
                        <input
                          type="date"
                          value={person.dataAlteracao}
                          onChange={(event) => history.updatePerson(item.key, person.localId, "dataAlteracao", event.target.value)}
                          className="jornada-compact-input"
                        />
                      </label>
                      <button type="button" onClick={() => history.removePerson(item.key, person.localId)} className="jornada-ghost-button self-end">
                        Remover
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
        </div>
      ) : null}
      {history.query.isLoading ? (
        <p className="jornada-history-empty">Carregando histórico...</p>
      ) : filtered.length > 0 ? (
        <div className="jornada-history-list">
          <label className="jornada-history-select-all">
            <input type="checkbox" checked={history.allVisibleSelected} onChange={history.toggleAllVisible} disabled={history.selectableVisible.length === 0} />
            {bulkMode === "valid" ? "Selecionar válidas exibidas" : bulkMode === "invalid" ? "Selecionar erros exibidos" : "Selecione um item para definir o tipo"}
          </label>
          {visible.map((item) => {
            const Icon = item.valido ? CheckCircle2 : AlertTriangle;
            const primaryMessage = getPrimaryMessage(item.mensagem);
            const secondaryMessages = getSecondaryMessages(item.mensagem);
            const checked = Object.hasOwn(selection, item.key);
            const blocked = history.isBlocked(item) && !checked;
            return (
              <div key={item.key} className="jornada-history-item" data-valid={item.valido}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => history.toggle(item)}
                  disabled={blocked}
                  title={blocked ? "Desmarque a seleção atual para alternar entre jornadas válidas e jornadas com erro." : undefined}
                  aria-label={`Selecionar jornada ${item.horarios}`}
                />
                <span className="jornada-history-item__body">
                  <span className="jornada-history-item__meta">
                    <span>{formatDate(item.createdAt)}</span>
                    <strong>{item.horarios}</strong>
                  </span>
                  <span className="jornada-history-item__message">
                    <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>{primaryMessage}</span>
                  </span>
                  {secondaryMessages.length > 0 ? (
                    <details className="jornada-history-details">
                      <summary>Ver detalhes do diagnóstico</summary>
                      <ul>
                        {secondaryMessages.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                  {!item.valido ? (
                    <span className="jornada-history-item__note">Jornadas com erro podem ser excluídas em seleção separada, mas não entram no PDF.</span>
                  ) : null}
                </span>
              </div>
            );
          })}
          {history.pageCount > 1 ? (
            <div className="jornada-history-pagination">
              <span>
                Página {history.page} de {history.pageCount}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => history.setPage(history.page - 1)}
                  disabled={history.page === 1}
                  className="jornada-ghost-button"
                >
                  Anterior
                </button>
                <button
                  type="button"
                  onClick={() => history.setPage(history.page + 1)}
                  disabled={history.page === history.pageCount}
                  className="jornada-ghost-button"
                >
                  Próxima
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="jornada-history-empty">
          {history.hideInvalid
            ? "Nenhuma validação válida nesta visualização."
            : hasAccount
              ? "Nenhuma validação registrada ainda."
              : "Seu resultado atual aparece acima e não fica salvo."}
        </p>
      )}
    </section>
  );
}
