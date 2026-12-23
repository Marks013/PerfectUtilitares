"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import {
  ChartNoAxesColumn, ChevronDown, Copy, Gift, LoaderCircle, Mail, Plus, RefreshCw, Trash2, Users,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { presenceShortUrlForOrigin } from "@/lib/presence/public-url";
import {
  type PresenceEventDetail, type PresenceEventSummary, type PresenceStatus,
  presenceApi, slugifyPresence, statusLabel,
} from "./presence-admin-model";
import { PresenceAdminOverview } from "./presence-admin-overview";
import { PresenceEditor } from "./presence-editor";
import { PresenceGuestManager } from "./presence-guest-manager";
import { PresenceGiftManager } from "./presence-gift-manager";
import styles from "./presence-admin.module.css";

const areas = [
  { key: "editor", label: "Convite", icon: Mail },
  { key: "guests", label: "Convidados", icon: Users },
  { key: "gifts", label: "Presentes", icon: Gift },
  { key: "overview", label: "Resumo", icon: ChartNoAxesColumn },
] as const;
type Area = typeof areas[number]["key"];

const availableStatuses: Record<PresenceStatus, PresenceStatus[]> = {
  DRAFT: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  PUBLISHED: ["PUBLISHED", "CLOSED", "ARCHIVED"],
  CLOSED: ["CLOSED", "PUBLISHED", "ARCHIVED"],
  ARCHIVED: ["ARCHIVED", "DRAFT"],
};

const EVENT_PAGE = 50;
// The list route accepts 1 000; one row is the "there is more" probe.
const MAX_LISTED_EVENTS = 999;

function ErrorNote({ message }: { message: string | null }) {
  return message ? (
    <p role="alert" className="rounded-xl border app-border-danger app-bg-danger-soft px-3 py-2 text-sm app-text-danger">
      {message}
    </p>
  ) : null;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" }).format(new Date(value));
}

export function PresenceAdmin() {
  const { confirm, dialog } = useConfirm();
  const [events, setEvents] = useState<PresenceEventSummary[]>([]);
  const [moreEvents, setMoreEvents] = useState(false);
  const listed = useRef(EVENT_PAGE);
  const [selection, setSelection] = useState<{ id: string } | null>(null);
  const selectionRef = useRef(selection);
  const selectedId = selection?.id;
  const detailRequest = useRef<{ controller: AbortController; promise: Promise<boolean> } | null>(null);
  const [loadedDetail, setDetail] = useState<PresenceEventDetail | null>(null);
  const detail = loadedDetail?.id === selectedId ? loadedDetail : null;
  const [listLoading, setListLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const loading = listLoading || detailLoading;
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [latestLink, setLatestLink] = useState<string | null>(null);
  const [mode, setMode] = useState<"edit" | "new" | "duplicate">("edit");
  const [area, setArea] = useState<Area>("editor");
  const [dirty, setDirty] = useState(false);
  const switcher = useRef<HTMLDetailsElement>(null);

  const cancelDetail = useCallback(() => {
    detailRequest.current?.controller.abort();
    detailRequest.current = null;
  }, []);

  const selectEvent = useCallback((id: string | null) => {
    if ((selectionRef.current?.id ?? null) === id) return;
    cancelDetail();
    const next = id === null ? null : { id };
    selectionRef.current = next;
    setDetail(null);
    setDetailError(null);
    setDetailLoading(next !== null);
    setLatestLink(null);
    setSelection(next);
  }, [cancelDetail]);

  const loadEvents = useCallback(async (signal?: AbortSignal) => {
    const limit = listed.current;
    const data = await presenceApi<PresenceEventSummary[]>(`/api/admin/presencas?limit=${limit + 1}`, { signal });
    if (signal?.aborted) return;
    setEvents(data.slice(0, limit));
    setMoreEvents(data.length > limit && limit < MAX_LISTED_EVENTS);
    if (!selectionRef.current) {
      if (data.length) selectEvent(data[0].id);
      else setMode("new");
    }
  }, [selectEvent]);

  const loadDetail = useCallback((target: { id: string }, afterMutation = false): Promise<boolean> => {
    if (selectionRef.current !== target) return Promise.resolve(false);
    if (!afterMutation && detailRequest.current) return detailRequest.current.promise;
    cancelDetail();
    const controller = new AbortController();
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && selectionRef.current === target;
    const promise = presenceApi<PresenceEventDetail>(`/api/admin/presencas/${target.id}`, { signal })
      .then((data) => {
        if (!isCurrent()) return false;
        if (data.id !== target.id) throw new Error("Não foi possível carregar o evento selecionado.");
        setDetail(data);
        setDetailError(null);
        return true;
      })
      .catch((cause: unknown) => {
        if (!isCurrent()) return false;
        throw cause;
      })
      .finally(() => {
        if (!isCurrent()) return;
        detailRequest.current = null;
        setDetailLoading(false);
      });
    detailRequest.current = { controller, promise };
    return promise;
  }, [cancelDetail]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    loadEvents(signal)
      .catch((cause: Error) => {
        if (!signal.aborted) setError(cause.message);
      })
      .finally(() => {
        if (!signal.aborted) setListLoading(false);
      });
    return () => controller.abort();
  }, [loadEvents]);

  useEffect(() => {
    if (!selection) return;
    void loadDetail(selection).catch((cause: Error) => {
      if (selectionRef.current === selection) setDetailError(cause.message);
    });
    const updateWhenVisible = () => {
      if (document.visibilityState !== "visible" || detailRequest.current) return;
      void loadDetail(selection).catch(() => undefined);
    };
    const timer = window.setInterval(updateWhenVisible, 5_000);
    document.addEventListener("visibilitychange", updateWhenVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", updateWhenVisible);
      if (selectionRef.current === selection) cancelDetail();
    };
  }, [cancelDetail, loadDetail, selection]);

  async function loadOlderEvents() {
    listed.current = Math.min(listed.current + EVENT_PAGE, MAX_LISTED_EVENTS);
    setError(null);
    try {
      await loadEvents();
    } catch (cause) {
      setError(clientErrorMessage(cause, "Não foi possível carregar os eventos anteriores."));
    }
  }

  async function refreshAfterMutation(eventId: string) {
    setError(null);
    const target = selectionRef.current;
    await Promise.all([loadEvents(), target?.id === eventId ? loadDetail(target, true) : undefined]);
  }

  async function refreshFromButton() {
    let target = selectionRef.current;
    setRefreshing(true);
    setError(null);
    setNotice(null);
    try {
      const list = loadEvents();
      if (!target) {
        await list;
        target = selectionRef.current;
      }
      const [, applied] = await Promise.all([list, target ? loadDetail(target) : true]);
      if (applied && selectionRef.current === target) setNotice("Eventos atualizados.");
    } catch (cause) {
      if (selectionRef.current === target) {
        setError(clientErrorMessage(cause, "Não foi possível atualizar os eventos. Tente novamente."));
      }
    } finally {
      setRefreshing(false);
    }
  }

  async function sendInvitations(guestIds: string[]) {
    if (!detail || !guestIds.length) return;
    setLatestLink(null);
    setBusy("delivery-send");
    setError(null);
    setNotice(null);
    try {
      const result = await presenceApi<{
        results: Array<{ status: "SENT" | "FAILED" | "SKIPPED" | "SENDING" }>;
      }>(`/api/admin/presencas/${detail.id}/entregas`, {
        method: "POST",
        body: JSON.stringify({ requestId: crypto.randomUUID(), guestIds }),
      });
      const sent = result.results.filter((item) => item.status === "SENT").length;
      const failed = result.results.filter((item) => item.status === "FAILED").length;
      const pending = result.results.filter((item) => item.status === "SENDING").length;
      const skipped = result.results.filter((item) => item.status === "SKIPPED").length;
      setNotice(
        `${sent} convite${sent === 1 ? " enviado" : "s enviados"}.${pending ? ` ${pending} em envio.` : ""}${failed ? ` ${failed} falharam.` : ""}${skipped ? ` ${skipped} ignorados.` : ""}`,
      );
      await refreshAfterMutation(detail.id);
    } catch (cause) {
      setError(clientErrorMessage(cause, "Não foi possível enviar os convites."));
    } finally {
      setBusy(null);
    }
  }

  async function retryDelivery(deliveryId: string) {
    if (!detail) return;
    setLatestLink(null);
    setBusy(`delivery-${deliveryId}`);
    setError(null);
    setNotice(null);
    try {
      await presenceApi(`/api/admin/presencas/${detail.id}/entregas/${deliveryId}/reenviar`, { method: "POST" });
      setNotice("Convite reenviado.");
      await refreshAfterMutation(detail.id);
    } catch (cause) {
      setError(clientErrorMessage(cause, "Não foi possível reenviar o convite."));
    } finally {
      setBusy(null);
    }
  }

  async function saveEvent(payload: Record<string, unknown>) {
    const editing = mode === "edit" && Boolean(detail);
    setBusy(editing ? "event-update" : "event-create");
    setError(null);
    setNotice(null);
    try {
      const saved = await presenceApi<{ id: string }>(
        editing ? `/api/admin/presencas/${detail?.id}` : "/api/admin/presencas",
        { method: editing ? "PATCH" : "POST", body: JSON.stringify(payload) },
      );
      if (!editing) {
        selectEvent(saved.id);
        setMode("edit");
        setArea("editor");
      }
      setLatestLink(null);
      setDirty(false);
      setNotice(editing ? "Alterações salvas." : "Rascunho criado. Adicione os convidados e publique quando estiver pronto.");
      try {
        if (editing) await refreshAfterMutation(saved.id);
        else await loadEvents();
      } catch {
        setError("O evento foi salvo. Use Atualizar para carregar a versão mais recente.");
      }
      return true;
    } catch (cause) {
      setError(clientErrorMessage(cause, "Confira os dados e tente salvar outra vez."));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function deleteEvent() {
    if (!detail) return;
    setNotice(null);
    setError(null);
    setBusy("event-delete");
    try {
      await presenceApi(`/api/admin/presencas/${detail.id}`, { method: "DELETE" });
      selectEvent(null);
      setArea("editor");
      await loadEvents();
      setNotice("Evento excluído.");
    } catch (cause) {
      setError(clientErrorMessage(cause, "Não foi possível excluir o evento."));
    } finally {
      setBusy(null);
    }
  }

  async function createGuest(form: HTMLFormElement) {
    if (!detail) return;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    setNotice(null);
    setError(null);
    setBusy("guest-create");
    setLatestLink(null);
    try {
      const result = await presenceApi<{ shortUrl: string }>(`/api/admin/presencas/${detail.id}/convidados`, {
        method: "POST",
        body: JSON.stringify({
          name,
          email: String(data.get("email") ?? ""),
          guestSlug: slugifyPresence(String(data.get("guestSlug") || name)),
        }),
      });
      form.reset();
      setLatestLink(
        presenceShortUrlForOrigin(result.shortUrl, window.location.origin),
      );
      await refreshAfterMutation(detail.id);
    } catch (cause) {
      setError(clientErrorMessage(cause, "Não foi possível criar o convite."));
    } finally {
      setBusy(null);
    }
  }

  async function guestAction(guestId: string, action: "decline" | "reset" | "link" | "delete") {
    if (!detail) return;
    setNotice(null);
    setError(null);
    setBusy(`guest-${guestId}`);
    setLatestLink(null);
    try {
      if (action === "link") {
        const result = await presenceApi<{ shortUrl: string }>(`/api/admin/presencas/${detail.id}/convidados/${guestId}/renovar-link`, { method: "POST" });
        setLatestLink(
          presenceShortUrlForOrigin(result.shortUrl, window.location.origin),
        );
      } else if (action === "delete") {
        await presenceApi(`/api/admin/presencas/${detail.id}/convidados/${guestId}`, { method: "DELETE" });
      } else {
        const status = action === "decline" ? "DECLINED" : "PENDING";
        await presenceApi(`/api/admin/presencas/${detail.id}/convidados/${guestId}`, { method: "PATCH", body: JSON.stringify({ rsvpStatus: status }) });
      }
      await refreshAfterMutation(detail.id);
    } catch (cause) {
      setError(clientErrorMessage(cause, "Não foi possível atualizar o convite."));
    } finally {
      setBusy(null);
    }
  }

  async function saveGuest(guestId: string, form: HTMLFormElement) {
    if (!detail) return;
    const data = new FormData(form);
    setLatestLink(null);
    setNotice(null);
    setError(null);
    setBusy(`guest-${guestId}`);
    try {
      await presenceApi(`/api/admin/presencas/${detail.id}/convidados/${guestId}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: String(data.get("name") ?? ""),
          email: String(data.get("email") ?? "") || null,
          guestSlug: slugifyPresence(String(data.get("guestSlug") ?? "")),
        }),
      });
      await refreshAfterMutation(detail.id);
    } catch (cause) {
      setError(clientErrorMessage(cause, "Não foi possível salvar o convite."));
    } finally {
      setBusy(null);
    }
  }

  const creating = mode !== "edit";
  const locked = busy !== null;

  async function navigate(next: typeof mode, id?: string) {
    if (dirty && !(await confirm("Descartar as alterações que ainda não foram salvas?", { title: "Descartar alterações?", confirmLabel: "Descartar", danger: true }))) return;
    if (switcher.current) switcher.current.open = false;
    setNotice(null);
    setError(null);
    setLatestLink(null);
    setMode(next);
    setDirty(false);
    setArea("editor");
    if (id) selectEvent(id);
  }

  return (
    <div className={styles.workspace}>
      {dialog}
      <header className={styles.header}>
        <h1>Convites</h1>
        <div className={styles.actions}>
          {events.length > 0 && (
            <details ref={switcher} className={styles.switcher} onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.currentTarget.open = false;
                e.currentTarget.querySelector("summary")?.focus();
              }
            }} onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
            }}>
              <summary>Meus eventos <ChevronDown aria-hidden="true" /></summary>
              <div className={styles.menu}>
                {events.map((item) => (
                  <button type="button" key={item.id} aria-pressed={!creating && item.id === selectedId}
                    disabled={locked} onClick={() => {
                      if (item.id === selectedId && !creating) {
                        if (switcher.current) switcher.current.open = false;
                      } else navigate("edit", item.id);
                    }}>
                    <span>{item.title}</span>
                    <small>{formatDate(item.startsAt)} · {statusLabel[item.status]}</small>
                  </button>
                ))}
                {moreEvents && (
                  <button type="button" disabled={locked} onClick={() => void loadOlderEvents()}>
                    <span>Carregar eventos anteriores</span>
                  </button>
                )}
              </div>
            </details>
          )}
          <button type="button" className={styles.refresh} onClick={() => void refreshFromButton()} disabled={loading || refreshing || locked}>
            <RefreshCw aria-hidden="true" /><span>{loading || refreshing ? "Atualizando..." : "Atualizar"}</span>
          </button>
          {!creating && !listLoading && <button type="button" className={styles.primary} onClick={() => navigate("new")} disabled={locked || loading}>
            <Plus aria-hidden="true" />Novo evento
          </button>}
        </div>
      </header>
      <ErrorNote message={error} />
      <ErrorNote message={detailError} />
      {notice && <p role="status" className={styles.notice}>{notice}</p>}
      {loading && !detail && !creating && <p role="status" className={styles.loading}><LoaderCircle aria-hidden="true" />Carregando eventos…</p>}
      {creating ? (
        <>
          <h2>{mode === "duplicate" ? "Duplicar convite" : "Novo evento"}</h2>
          <PresenceEditor
            key={mode}
            detail={mode === "duplicate" ? detail ?? undefined : undefined}
            duplicate={mode === "duplicate"} onDirty={setDirty} busy={locked}
            onCancel={detail ? () => navigate("edit") : undefined} onSave={saveEvent}
          />
        </>
      ) : detail && (
        <>
          <div className={styles.event}>
            <h2>{detail.title}</h2>
            <div className={styles.actions}>
              <button type="button" onClick={() => navigate("duplicate")} disabled={locked}>
                <Copy aria-hidden="true" />Duplicar
              </button>
              <select aria-label="Situação do evento" value={detail.status} disabled={locked || dirty}
                onChange={async (e) => {
                  const status = e.target.value as PresenceStatus;
                  const warning = status === "PUBLISHED"
                    ? "Publicar o evento e liberar os links individuais? Os e-mails são enviados na aba Convidados."
                    : `Alterar a situação do evento para “${statusLabel[status]}”?`;
                  if (await confirm(warning, { title: "Alterar situação do evento?", confirmLabel: status === "PUBLISHED" ? "Publicar" : "Alterar" })) void saveEvent({ status });
                }}>
                {availableStatuses[detail.status].map((status) => <option key={status} value={status}>{statusLabel[status]}</option>)}
              </select>
            </div>
          </div>
          <nav aria-label="Áreas do evento" className={styles.nav}>
            {areas.map(({ key, label, icon: Icon }) => (
              <button type="button" key={key} aria-pressed={area === key} disabled={locked}
                onClick={() => { setArea(key); setError(null); setNotice(null); }}>
                <Icon aria-hidden="true" />{label}{key === "editor" && dirty && <span className={styles.dirty}><span className="sr-only">Alterações pendentes</span></span>}
              </button>
            ))}
          </nav>
          <div hidden={area !== "editor"}>
            <PresenceEditor key={detail.id} detail={detail} onDirty={setDirty} busy={locked} onSave={saveEvent} />
          </div>
          {area === "guests" && <PresenceGuestManager
            key={detail.id} detail={detail} busy={busy} latestLink={latestLink}
            onCreate={createGuest} onSave={saveGuest} onAction={guestAction}
            onSend={sendInvitations} onRetry={retryDelivery}
          />}
          {area === "gifts" && <PresenceGiftManager
            key={detail.id} detail={detail}
            onRefresh={() => refreshAfterMutation(detail.id)} onError={setError}
          />}
          {area === "overview" && (
            <section className={styles.overview}>
              <h3>Respostas e entregas</h3>
              <PresenceAdminOverview detail={detail} />
              {(detail.status === "DRAFT" || detail.status === "ARCHIVED") && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <button type="button" disabled={locked || dirty} className={styles.delete}><Trash2 aria-hidden="true" />Excluir evento</button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Excluir este evento?</AlertDialogTitle>
                      <AlertDialogDescription>Convites, respostas e presentes serão removidos definitivamente.</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancelar</AlertDialogCancel>
                      <AlertDialogAction onClick={() => void deleteEvent()}>Excluir definitivamente</AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
