"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChartNoAxesColumn, ChevronDown, Copy, Gift, LoaderCircle, Mail, Plus, RefreshCw, Trash2, Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { presenceShortUrlForOrigin } from "@/lib/presence/public-url";
import { type PresenceStatus, presenceApi, slugifyPresence, statusLabel } from "./presence-admin-model";
import styles from "./presence-admin.module.css";
import { PresenceAdminOverview } from "./presence-admin-overview";
import { PresenceEditor } from "./presence-editor";
import { PresenceGiftManager } from "./presence-gift-manager";
import { type GuestValues, PresenceGuestManager } from "./presence-guest-manager";
import { type EventList, eventKey, eventListKey, usePresenceEvent, usePresenceEvents } from "./presence-queries";
import { Button } from "@/components/ui/button";

const areas = [
  { key: "editor", label: "Convite", icon: Mail },
  { key: "guests", label: "Convidados", icon: Users },
  { key: "gifts", label: "Presentes", icon: Gift },
  { key: "overview", label: "Resumo", icon: ChartNoAxesColumn },
] as const;
type Area = (typeof areas)[number]["key"];

const availableStatuses: Record<PresenceStatus, PresenceStatus[]> = {
  DRAFT: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  PUBLISHED: ["PUBLISHED", "CLOSED", "ARCHIVED"],
  CLOSED: ["CLOSED", "PUBLISHED", "ARCHIVED"],
  ARCHIVED: ["ARCHIVED", "DRAFT"],
};

type Task = { key: string; fallback: string; run: () => Promise<void> };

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
  const queryClient = useQueryClient();
  const eventsQuery = usePresenceEvents();
  const events = eventsQuery.data?.events ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<"edit" | "new" | "duplicate">("edit");
  const detailQuery = usePresenceEvent(selectedId);
  const detail = detailQuery.data ?? null;
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [latestLink, setLatestLink] = useState<string | null>(null);
  const [area, setArea] = useState<Area>("editor");
  const [dirty, setDirty] = useState(false);
  const switcher = useRef<HTMLDetailsElement>(null);
  const selected = useRef(selectedId);
  useEffect(() => {
    selected.current = selectedId;
  }, [selectedId]);

  // Without a selection the newest event opens; with no events, the creation form does.
  if (eventsQuery.data && selectedId === null) {
    if (events.length) setSelectedId(events[0].id);
    else if (mode === "edit") setMode("new");
  }

  const task = useMutation({
    mutationFn: ({ run }: Task) => run(),
    onMutate: () => {
      setError(null);
      setNotice(null);
      setLatestLink(null);
    },
    onError: (cause, { fallback }) => setError(clientErrorMessage(cause, fallback)),
  });
  const busy = task.isPending ? task.variables.key : null;
  const perform = (key: string, fallback: string, run: Task["run"]) =>
    task.mutateAsync({ key, fallback, run }).then(
      () => true,
      () => false,
    );

  const listLoading = eventsQuery.isPending;
  const loading = listLoading || (selectedId !== null && detailQuery.isPending);
  const listError = !eventsQuery.data && eventsQuery.error ? eventsQuery.error.message : null;
  const detailError = !detail && detailQuery.error ? detailQuery.error.message : null;

  function selectEvent(id: string) {
    if (id === selectedId) return;
    setLatestLink(null);
    setSelectedId(id);
  }

  async function loadOlderEvents() {
    setError(null);
    try {
      await eventsQuery.loadOlder();
    } catch (cause) {
      setError(clientErrorMessage(cause, "Não foi possível carregar os eventos anteriores."));
    }
  }

  async function refreshAfterMutation(eventId: string) {
    setError(null);
    await Promise.all([eventListKey, eventKey(eventId)].map(queryKey => queryClient.invalidateQueries({ queryKey }, { throwOnError: true })));
  }

  async function refreshFromButton() {
    const target = selectedId;
    const stillHere = () => target === null || selected.current === target;
    setRefreshing(true);
    setError(null);
    setNotice(null);
    try {
      await Promise.all([
        eventsQuery.refetch({ throwOnError: true }),
        target && queryClient.refetchQueries({ queryKey: eventKey(target) }, { throwOnError: true }),
      ]);
      if (stillHere()) setNotice("Eventos atualizados.");
    } catch (cause) {
      if (stillHere()) setError(clientErrorMessage(cause, "Não foi possível atualizar os eventos. Tente novamente."));
    } finally {
      setRefreshing(false);
    }
  }

  async function sendInvitations(guestIds: string[]) {
    if (!detail || !guestIds.length) return;
    await perform("delivery-send", "Não foi possível enviar os convites.", async () => {
      const result = await presenceApi<{
        results: Array<{ status: "SENT" | "FAILED" | "SKIPPED" | "SENDING" }>;
      }>(`/api/admin/presencas/${detail.id}/entregas`, {
        method: "POST",
        body: JSON.stringify({ requestId: crypto.randomUUID(), guestIds }),
      });
      const count = (status: string) => result.results.filter(item => item.status === status).length;
      const [sent, failed, pending, skipped] = ["SENT", "FAILED", "SENDING", "SKIPPED"].map(count);
      setNotice(
        `${sent} convite${sent === 1 ? " enviado" : "s enviados"}.${pending ? ` ${pending} em envio.` : ""}${failed ? ` ${failed} falharam.` : ""}${skipped ? ` ${skipped} ignorados.` : ""}`,
      );
      await refreshAfterMutation(detail.id);
    });
  }

  async function retryDelivery(deliveryId: string) {
    if (!detail) return;
    await perform(`delivery-${deliveryId}`, "Não foi possível reenviar o convite.", async () => {
      await presenceApi(`/api/admin/presencas/${detail.id}/entregas/${deliveryId}/reenviar`, { method: "POST" });
      setNotice("Convite reenviado.");
      await refreshAfterMutation(detail.id);
    });
  }

  async function saveEvent(payload: Record<string, unknown>) {
    const editing = mode === "edit" && Boolean(detail);
    return perform(editing ? "event-update" : "event-create", "Confira os dados e tente salvar outra vez.", async () => {
      const saved = await presenceApi<{ id: string }>(editing ? `/api/admin/presencas/${detail?.id}` : "/api/admin/presencas", {
        method: editing ? "PATCH" : "POST",
        body: JSON.stringify(payload),
      });
      if (!editing) {
        setSelectedId(saved.id);
        setMode("edit");
        setArea("editor");
      }
      setDirty(false);
      setNotice(editing ? "Alterações salvas." : "Rascunho criado. Adicione os convidados e publique quando estiver pronto.");
      try {
        if (editing) await refreshAfterMutation(saved.id);
        else await queryClient.invalidateQueries({ queryKey: eventListKey }, { throwOnError: true });
      } catch {
        setError("O evento foi salvo. Use Atualizar para carregar a versão mais recente.");
      }
    });
  }

  async function deleteEvent() {
    if (!detail) return;
    await perform("event-delete", "Não foi possível excluir o evento.", async () => {
      await presenceApi(`/api/admin/presencas/${detail.id}`, { method: "DELETE" });
      // Drop it from the list first, so the next selection cannot be the deleted event.
      queryClient.setQueryData<EventList>(eventListKey, list => list && { ...list, events: list.events.filter(item => item.id !== detail.id) });
      setSelectedId(null);
      setArea("editor");
      await queryClient.invalidateQueries({ queryKey: eventListKey }, { throwOnError: true });
      setNotice("Evento excluído.");
    });
  }

  /** `onCreated` runs as soon as the invite exists, before the slower re-read. */
  async function createGuest({ name, email, guestSlug }: GuestValues, onCreated: () => void) {
    if (!detail) return;
    await perform("guest-create", "Não foi possível criar o convite.", async () => {
      const result = await presenceApi<{ shortUrl: string }>(`/api/admin/presencas/${detail.id}/convidados`, {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), email, guestSlug: slugifyPresence(guestSlug || name.trim()) }),
      });
      onCreated();
      setLatestLink(presenceShortUrlForOrigin(result.shortUrl, window.location.origin));
      await refreshAfterMutation(detail.id);
    });
  }

  async function guestAction(guestId: string, action: "decline" | "reset" | "link" | "delete") {
    if (!detail) return;
    const guestUrl = `/api/admin/presencas/${detail.id}/convidados/${guestId}`;
    await perform(`guest-${guestId}`, "Não foi possível atualizar o convite.", async () => {
      if (action === "link") {
        const result = await presenceApi<{ shortUrl: string }>(`${guestUrl}/renovar-link`, { method: "POST" });
        setLatestLink(presenceShortUrlForOrigin(result.shortUrl, window.location.origin));
      } else if (action === "delete") {
        await presenceApi(guestUrl, { method: "DELETE" });
      } else {
        const status = action === "decline" ? "DECLINED" : "PENDING";
        await presenceApi(guestUrl, { method: "PATCH", body: JSON.stringify({ rsvpStatus: status }) });
      }
      await refreshAfterMutation(detail.id);
    });
  }

  async function saveGuest(guestId: string, { name, email, guestSlug }: GuestValues) {
    if (!detail) return;
    await perform(`guest-${guestId}`, "Não foi possível salvar o convite.", async () => {
      await presenceApi(`/api/admin/presencas/${detail.id}/convidados/${guestId}`, {
        method: "PATCH",
        body: JSON.stringify({ name, email: email || null, guestSlug: slugifyPresence(guestSlug) }),
      });
      await refreshAfterMutation(detail.id);
    });
  }

  const creating = mode !== "edit";
  const locked = busy !== null;

  async function navigate(next: typeof mode, id?: string) {
    if (
      dirty &&
      !(await confirm("Descartar as alterações que ainda não foram salvas?", { title: "Descartar alterações?", confirmLabel: "Descartar", danger: true }))
    )
      return;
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
            <details
              ref={switcher}
              className={styles.switcher}
              onKeyDown={e => {
                if (e.key === "Escape") {
                  e.currentTarget.open = false;
                  e.currentTarget.querySelector("summary")?.focus();
                }
              }}
              onBlur={e => {
                if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
              }}
            >
              <summary>
                Meus eventos <ChevronDown aria-hidden="true" />
              </summary>
              <div className={styles.menu}>
                {events.map(item => (
                  <Button
                    variant="plain"
                    type="button"
                    key={item.id}
                    aria-pressed={!creating && item.id === selectedId}
                    disabled={locked}
                    onClick={() => {
                      if (item.id === selectedId && !creating) {
                        if (switcher.current) switcher.current.open = false;
                      } else navigate("edit", item.id);
                    }}
                  >
                    <span>{item.title}</span>
                    <small>
                      {formatDate(item.startsAt)} · {statusLabel[item.status]}
                    </small>
                  </Button>
                ))}
                {eventsQuery.data?.more && (
                  <Button variant="plain" type="button" disabled={locked} onClick={() => void loadOlderEvents()}>
                    <span>Carregar eventos anteriores</span>
                  </Button>
                )}
              </div>
            </details>
          )}
          <Button variant="plain" type="button" className={styles.refresh} onClick={() => void refreshFromButton()} disabled={loading || refreshing || locked}>
            <RefreshCw aria-hidden="true" />
            <span>{loading || refreshing ? "Atualizando..." : "Atualizar"}</span>
          </Button>
          {!creating && !listLoading && (
            <Button variant="plain" type="button" className={styles.primary} onClick={() => navigate("new")} disabled={locked || loading}>
              <Plus aria-hidden="true" />
              Novo evento
            </Button>
          )}
        </div>
      </header>
      <ErrorNote message={error ?? listError} />
      <ErrorNote message={detailError} />
      {notice && (
        <p role="status" className={styles.notice}>
          {notice}
        </p>
      )}
      {loading && !detail && !creating && (
        <p role="status" className={styles.loading}>
          <LoaderCircle aria-hidden="true" />
          Carregando eventos…
        </p>
      )}
      {creating ? (
        <>
          <h2>{mode === "duplicate" ? "Duplicar convite" : "Novo evento"}</h2>
          <PresenceEditor
            key={mode}
            detail={mode === "duplicate" ? (detail ?? undefined) : undefined}
            duplicate={mode === "duplicate"}
            onDirty={setDirty}
            busy={locked}
            onCancel={detail ? () => navigate("edit") : undefined}
            onSave={saveEvent}
          />
        </>
      ) : (
        detail && (
          <>
            <div className={styles.event}>
              <h2>{detail.title}</h2>
              <div className={styles.actions}>
                <Button variant="plain" type="button" onClick={() => navigate("duplicate")} disabled={locked}>
                  <Copy aria-hidden="true" />
                  Duplicar
                </Button>
                <select
                  aria-label="Situação do evento"
                  value={detail.status}
                  disabled={locked || dirty}
                  onChange={async e => {
                    const status = e.target.value as PresenceStatus;
                    const warning =
                      status === "PUBLISHED"
                        ? "Publicar o evento e liberar os links individuais? Os e-mails são enviados na aba Convidados."
                        : `Alterar a situação do evento para “${statusLabel[status]}”?`;
                    if (await confirm(warning, { title: "Alterar situação do evento?", confirmLabel: status === "PUBLISHED" ? "Publicar" : "Alterar" }))
                      void saveEvent({ status });
                  }}
                >
                  {availableStatuses[detail.status].map(status => (
                    <option key={status} value={status}>
                      {statusLabel[status]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <nav aria-label="Áreas do evento" className={styles.nav}>
              {areas.map(({ key, label, icon: Icon }) => (
                <Button
                  variant="plain"
                  type="button"
                  key={key}
                  aria-pressed={area === key}
                  disabled={locked}
                  onClick={() => {
                    setArea(key);
                    setError(null);
                    setNotice(null);
                  }}
                >
                  <Icon aria-hidden="true" />
                  {label}
                  {key === "editor" && dirty && (
                    <span className={styles.dirty}>
                      <span className="sr-only">Alterações pendentes</span>
                    </span>
                  )}
                </Button>
              ))}
            </nav>
            <div hidden={area !== "editor"}>
              <PresenceEditor key={detail.id} detail={detail} onDirty={setDirty} busy={locked} onSave={saveEvent} />
            </div>
            {area === "guests" && (
              <PresenceGuestManager
                key={detail.id}
                detail={detail}
                busy={busy}
                latestLink={latestLink}
                onCreate={createGuest}
                onSave={saveGuest}
                onAction={guestAction}
                onSend={sendInvitations}
                onRetry={retryDelivery}
              />
            )}
            {area === "gifts" && <PresenceGiftManager key={detail.id} detail={detail} onRefresh={() => refreshAfterMutation(detail.id)} onError={setError} />}
            {area === "overview" && (
              <section className={styles.overview}>
                <h3>Respostas e entregas</h3>
                <PresenceAdminOverview detail={detail} />
                {(detail.status === "DRAFT" || detail.status === "ARCHIVED") && (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button variant="plain" type="button" disabled={locked || dirty} className={styles.delete}>
                        <Trash2 aria-hidden="true" />
                        Excluir evento
                      </Button>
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
        )
      )}
    </div>
  );
}
