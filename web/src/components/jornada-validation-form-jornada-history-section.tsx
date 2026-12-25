"use client";

import { AlertTriangle, CheckCircle2, Download, History, Loader2, Trash2 } from "lucide-react";
import Link from "next/link";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { formatDate, getPrimaryMessage, getSecondaryMessages } from "./jornada-validation-form-model";
import type { JornadaHistory } from "./use-jornada-history";
import controlStyles from "./jornada/controls.module.css";
import historyStyles from "./jornada/history.module.css";
import { Button } from "@/components/ui/button";

export function JornadaHistorySection({ history, hasAccount, validating }: { history: JornadaHistory; hasAccount: boolean; validating: boolean }) {
  const { confirm, dialog } = useConfirm();
  const { items, filtered, visible, selection, selectionMode, bulkMode, selectedCount, selectedValid, selectedIds, exportPdf, clearAll, deleteSelected } =
    history;
  const validCount = items.filter(item => item.valido).length;
  const deleting = clearAll.isPending || deleteSelected.isPending;
  return (
    <section className={historyStyles.historyPanel} data-testid="jornada-history-panel">
      {dialog}
      <div className={historyStyles.historyPanelHeader}>
        <div>
          <div className={controlStyles.historyTitle}>
            <History className="size-4" aria-hidden="true" />
            <h2>Últimas validações</h2>
          </div>
          <p>
            {hasAccount
              ? "Página com 10 registros. Selecione somente jornadas válidas para montar o PDF."
              : "Entre na sua conta para salvar, consultar e exportar suas validações."}
          </p>
        </div>
        <div className={historyStyles.historySummary} hidden={!hasAccount}>
          <span>{validCount} válidas</span>
          <Button
            variant="plain"
            type="button"
            onClick={history.toggleHideInvalid}
            aria-pressed={history.hideInvalid}
            title={history.hideInvalid ? "Mostrar jornadas com erro" : "Ocultar jornadas com erro"}
          >
            {history.hideInvalid ? "Erros ocultos" : `${items.length - validCount} com erro`}
          </Button>
        </div>
        <Button
          variant="plain"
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
          className={controlStyles.secondaryButton}
        >
          {exportPdf.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Download className="size-4" aria-hidden="true" />}
          Gerar PDF
        </Button>
        <Button
          variant="plain"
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
          className={controlStyles.dangerButton}
        >
          {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
          {selectedIds.length > 0 ? "Excluir selecionados" : "Limpar meu histórico"}
        </Button>
      </div>
      {!hasAccount ? (
        <div className={`${controlStyles.alert} ${controlStyles.alertSuccess}`}>
          <span>As validações públicas não são armazenadas.</span> <Link href="/login?callbackUrl=/jornada/validar">Entrar para ativar o histórico</Link>
        </div>
      ) : null}
      {history.exportError ? (
        <div role="alert" className={`${controlStyles.alert} ${controlStyles.alertDanger}`}>
          {history.exportError}
        </div>
      ) : null}
      {selectedCount > 0 && selectedValid.length === 0 ? (
        <div className={`${controlStyles.alert} ${controlStyles.alertDanger}`}>
          As validações selecionadas têm erro. Elas podem ser excluídas pelo botão Excluir selecionados, mas não geram PDF. Para gerar o PDF, desmarque os erros
          e selecione uma jornada válida.
        </div>
      ) : null}
      {selectionMode === "valid" ? (
        <div className={`${controlStyles.alert} ${controlStyles.alertSuccess}`}>
          Seleção em modo válido: somente outras jornadas válidas podem ser adicionadas até a seleção atual ser limpa.
        </div>
      ) : null}
      {selectionMode === "invalid" ? (
        <div className={`${controlStyles.alert} ${controlStyles.alertDanger}`}>
          Seleção em modo erro: somente outras jornadas com erro podem ser adicionadas até a seleção atual ser limpa.
        </div>
      ) : null}
      {clearAll.isError ? (
        <div role="alert" className={`${controlStyles.alert} ${controlStyles.alertDanger}`}>
          {clientErrorMessage(clearAll.error)}
        </div>
      ) : null}
      {deleteSelected.isError ? (
        <div role="alert" className={`${controlStyles.alert} ${controlStyles.alertDanger}`}>
          {clientErrorMessage(deleteSelected.error)}
        </div>
      ) : null}
      {clearAll.isSuccess ? (
        <div className={`${controlStyles.alert} ${controlStyles.alertSuccess}`}>Histórico limpo. Registros removidos: {clearAll.data.deletedCount}.</div>
      ) : null}
      {deleteSelected.isSuccess ? (
        <div className={`${controlStyles.alert} ${controlStyles.alertSuccess}`}>Registros selecionados removidos: {deleteSelected.data.deletedCount}.</div>
      ) : null}
      {selectedValid.length > 0 ? (
        <div className={historyStyles.pdfEditor}>
          <div>
            <h3>Dados para Alteração de Jornada</h3>
            <p>Adicione uma ou mais pessoas para cada horário selecionado.</p>
          </div>
          {selectedValid.map(item => (
            <div key={item.key} className={historyStyles.pdfEditorCard}>
              <div className={historyStyles.pdfEditorCardHead}>
                <div>
                  <p>{item.horarios}</p>
                  <small>Código: {item.codigo ?? "-"}</small>
                </div>
                <Button variant="plain" type="button" onClick={() => history.addPerson(item.key)} className={controlStyles.ghostButton}>
                  Adicionar pessoa
                </Button>
              </div>
              <div className={historyStyles.pdfPeople}>
                {(selection[item.key] ?? []).map((person, index) => (
                  <div key={person.localId} className={historyStyles.pdfPerson}>
                    <label>
                      Nome
                      <input
                        value={person.nome}
                        onChange={event => history.updatePerson(item.key, person.localId, "nome", event.target.value)}
                        className={controlStyles.compactInput}
                        placeholder={`Pessoa ${index + 1}`}
                      />
                    </label>
                    <label>
                      Matrícula (opcional)
                      <input
                        value={person.matricula}
                        onChange={event => history.updatePerson(item.key, person.localId, "matricula", event.target.value)}
                        className={controlStyles.compactInput}
                        placeholder="Matrícula"
                      />
                    </label>
                    <label>
                      Data de alteração
                      <input
                        type="date"
                        value={person.dataAlteracao}
                        onChange={event => history.updatePerson(item.key, person.localId, "dataAlteracao", event.target.value)}
                        className={controlStyles.compactInput}
                      />
                    </label>
                    <Button
                      variant="plain"
                      type="button"
                      onClick={() => history.removePerson(item.key, person.localId)}
                      className={`${controlStyles.ghostButton} self-end`}
                    >
                      Remover
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {history.query.isLoading ? (
        <p className={historyStyles.historyEmpty}>Carregando histórico...</p>
      ) : filtered.length > 0 ? (
        <div className={historyStyles.historyList}>
          <label className={historyStyles.historySelectAll}>
            <input type="checkbox" checked={history.allVisibleSelected} onChange={history.toggleAllVisible} disabled={history.selectableVisible.length === 0} />
            {bulkMode === "valid"
              ? "Selecionar válidas exibidas"
              : bulkMode === "invalid"
                ? "Selecionar erros exibidos"
                : "Selecione um item para definir o tipo"}
          </label>
          {visible.map(item => {
            const Icon = item.valido ? CheckCircle2 : AlertTriangle;
            const primaryMessage = getPrimaryMessage(item.mensagem);
            const secondaryMessages = getSecondaryMessages(item.mensagem);
            const checked = Object.hasOwn(selection, item.key);
            const blocked = history.isBlocked(item) && !checked;
            return (
              <div key={item.key} className={historyStyles.historyItem} data-testid="jornada-history-item" data-valid={item.valido}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => history.toggle(item)}
                  disabled={blocked}
                  title={blocked ? "Desmarque a seleção atual para alternar entre jornadas válidas e jornadas com erro." : undefined}
                  aria-label={`Selecionar jornada ${item.horarios}`}
                />
                <span className={historyStyles.historyItemBody}>
                  <span className={historyStyles.historyItemMeta}>
                    <span>{formatDate(item.createdAt)}</span>
                    <strong>{item.horarios}</strong>
                  </span>
                  <span className={historyStyles.historyItemMessage}>
                    <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>{primaryMessage}</span>
                  </span>
                  {secondaryMessages.length > 0 ? (
                    <details className={historyStyles.historyDetails}>
                      <summary>Ver detalhes do diagnóstico</summary>
                      <ul>
                        {secondaryMessages.map(line => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                  {!item.valido ? (
                    <span className={historyStyles.historyItemNote}>Jornadas com erro podem ser excluídas em seleção separada, mas não entram no PDF.</span>
                  ) : null}
                </span>
              </div>
            );
          })}
          {history.pageCount > 1 ? (
            <div className={historyStyles.historyPagination}>
              <span>
                Página {history.page} de {history.pageCount}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  variant="plain"
                  type="button"
                  onClick={() => history.setPage(history.page - 1)}
                  disabled={history.page === 1}
                  className={controlStyles.ghostButton}
                >
                  Anterior
                </Button>
                <Button
                  variant="plain"
                  type="button"
                  onClick={() => history.setPage(history.page + 1)}
                  disabled={history.page === history.pageCount}
                  className={controlStyles.ghostButton}
                >
                  Próxima
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <p className={historyStyles.historyEmpty}>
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
