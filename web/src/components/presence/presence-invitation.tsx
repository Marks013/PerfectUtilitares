"use client";

import {
  Check,
  ExternalLink,
  Gift,
  LoaderCircle,
  MessageCircle,
  Minus,
  Plus,
  RefreshCw,
  UserRoundCheck,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  presenceErrorContractSchema,
  presenceStateContractSchema,
  type PresenceStateContract,
} from "@/lib/presence/public-contract";
import {
  hasInvitationWhatsApp,
  invitationWhatsAppUrl,
  readSavedAttendance,
} from "./invitation-actions-model";
import { InvitationCard, invitationAccents, invitationDate } from "./invitation-card";
import styles from "./presence-invitation.module.css";

type Props = { eventSlug: string; guestSlug: string };
const MIN_POLL_DELAY_MS = 10_000;
const MAX_POLL_DELAY_MS = 30_000;

function safeExternalUrl(value: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

async function errorMessage(response: Response, fallback: string) {
  if (response.status >= 500) return `${fallback} Tente novamente em instantes.`;
  const parsed = presenceErrorContractSchema.safeParse(
    await response.json().catch(() => null),
  );
  return parsed.success ? parsed.data.error.message : fallback;
}

export function PresenceInvitation({ eventSlug, guestSlug }: Props) {
  const [state, setState] = useState<PresenceStateContract | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adultCount, setAdultCount] = useState(0);
  const [childCount, setChildCount] = useState(0);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const etagRef = useRef<string | null>(null);
  const attendanceSaveVersionRef = useRef(0);
  const attendanceDirtyRef = useRef(false);
  const pollDelayRef = useRef(MIN_POLL_DELAY_MS);

  const stateUrl = `/api/presenca/${eventSlug}/${guestSlug}/estado`;

  const loadState = useCallback(
    async (quiet = false, signal?: AbortSignal) => {
      const attendanceSaveVersion = attendanceSaveVersionRef.current;
      const response = await fetch(stateUrl, {
        cache: "no-store",
        headers: etagRef.current ? { "If-None-Match": etagRef.current } : {},
        signal,
      });
      if (response.status === 304) return false;
      if (!response.ok) {
        if (!quiet) {
          throw new Error(
            await errorMessage(response, "Não foi possível abrir este convite."),
          );
        }
        return false;
      }
      const parsedState = presenceStateContractSchema.safeParse(
        await response.json(),
      );
      if (attendanceSaveVersion !== attendanceSaveVersionRef.current) return false;
      if (!parsedState.success) {
        if (!quiet) {
          throw new Error("Não foi possível abrir este convite. Atualize a página para tentar novamente.");
        }
        return false;
      }
      const nextState = parsedState.data;
      etagRef.current = response.headers.get("etag");
      setState(nextState);
      if (!attendanceDirtyRef.current) {
        setAdultCount(nextState.guest.adultCount);
        setChildCount(nextState.guest.childCount);
      }
      return true;
    },
    [stateUrl],
  );

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    async function start() {
      try {
        const token = window.location.hash.slice(1);
        if (token) {
          const response = await fetch("/api/presenca/acesso", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ eventSlug, guestSlug, token }),
          });
          if (!response.ok) {
            throw new Error(
              await errorMessage(response, "Este convite não está disponível."),
            );
          }
          window.history.replaceState(null, "", window.location.pathname);
        }
        await loadState(false, controller.signal);
      } catch (caught) {
        if (active) {
          setError(
            caught instanceof TypeError
              ? "Falha de conexão. Verifique sua internet e tente abrir o convite novamente."
              : caught instanceof Error && !(caught instanceof SyntaxError)
                ? caught.message
                : "Não foi possível abrir este convite. Atualize a página para tentar novamente.",
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void start();
    return () => {
      active = false;
      controller.abort();
    };
  }, [eventSlug, guestSlug, loadState]);

  useEffect(() => {
    if (!state) return;
    let stopped = false;
    let inFlight = false;
    let timer: number | undefined;
    let controller: AbortController | null = null;

    const refresh = async (resetDelay = false) => {
      if (document.visibilityState !== "visible" || inFlight) return;
      if (resetDelay) pollDelayRef.current = MIN_POLL_DELAY_MS;

      inFlight = true;
      controller = new AbortController();
      try {
        const changed = await loadState(true, controller.signal);
        pollDelayRef.current = changed
          ? MIN_POLL_DELAY_MS
          : Math.min(pollDelayRef.current * 2, MAX_POLL_DELAY_MS);
      } catch {
        pollDelayRef.current = MAX_POLL_DELAY_MS;
      } finally {
        inFlight = false;
      }
    };

    const schedule = () => {
      timer = window.setTimeout(async () => {
        await refresh();
        if (!stopped) schedule();
      }, pollDelayRef.current);
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void refresh(true);
    };
    schedule();
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      stopped = true;
      controller?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [loadState, state]);

  async function confirm(status: "CONFIRMED" | "DECLINED", whatsappPhone?: string) {
    if (!state?.event.confirmationOpen || pendingAction === "rsvp") return;
    if (status === "CONFIRMED" && adultCount === 0) {
      setNotice(null);
      setError("Informe ao menos um adulto antes de confirmar. Crianças são opcionais.");
      return;
    }
    setPendingAction("rsvp");
    setError(null);
    setNotice(null);
    const request = {
      status,
      adultCount: status === "CONFIRMED" ? adultCount : 0,
      childCount: status === "CONFIRMED" ? childCount : 0,
    };
    let whatsappUrl: string | null = null;
    try {
      const response = await fetch(
        `/api/presenca/${eventSlug}/${guestSlug}/confirmacao`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
        },
      );
      if (!response.ok) {
        setError(
          await errorMessage(response, "Não foi possível salvar sua resposta."),
        );
      } else {
        const result = readSavedAttendance(
          await response.json().catch(() => null),
          request,
        );
        if (!result) {
          setError("Não foi possível conferir sua resposta. Atualize a página antes de enviá-la novamente.");
          return;
        }
        attendanceSaveVersionRef.current += 1;
        etagRef.current = null;
        pollDelayRef.current = MIN_POLL_DELAY_MS;
        setState((current) =>
          current
            ? {
                ...current,
                revision: result.revision,
                guest: {
                  ...current.guest,
                  rsvpStatus: result.rsvpStatus,
                  adultCount: result.adultCount,
                  childCount: result.childCount,
                },
              }
            : current,
        );
        attendanceDirtyRef.current = false;
        setAdultCount(result.adultCount);
        setChildCount(result.childCount);
        void loadState(true).catch(() => undefined);
        whatsappUrl = invitationWhatsAppUrl(whatsappPhone, result);
        setNotice(
          whatsappUrl
            ? "Presença confirmada. Se o WhatsApp não abrir, use o link para compartilhar a resposta salva."
            : status === "CONFIRMED"
              ? "Presença confirmada."
              : "Resposta salva. Você informou que não comparecerá.",
        );
      }
    } catch {
      setError("A conexão falhou. Verifique sua internet e tente novamente.");
    } finally {
      setPendingAction(null);
    }
    if (whatsappUrl) window.open(whatsappUrl, "_blank", "noopener,noreferrer");
  }

  async function toggleGift(giftId: string, reservedByMe: boolean) {
    setPendingAction(giftId);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/presenca/${eventSlug}/${guestSlug}/presentes/${giftId}/reserva`,
        { method: reservedByMe ? "DELETE" : "POST" },
      );
      if (!response.ok) {
        setError(
          await errorMessage(response, "Não foi possível atualizar o presente."),
        );
      } else {
        etagRef.current = null;
        await loadState();
        setNotice(
          reservedByMe ? "Reserva cancelada. O presente está disponível." : "Presente reservado para você.",
        );
      }
    } catch {
      setError("A conexão falhou. Verifique sua internet e tente novamente.");
    } finally {
      setPendingAction(null);
    }
  }

  if (loading) {
    return (
      <main className={styles.centered} aria-busy="true">
        <LoaderCircle className={styles.spinner} aria-hidden="true" />
        <p role="status">Abrindo seu convite...</p>
      </main>
    );
  }

  if (error && !state) {
    return (
      <main className={styles.centered}>
        <div className={styles.errorMark}><X aria-hidden="true" /></div>
        <h1>Convite indisponível</h1>
        <p role="alert">{error}</p>
        <button type="button" className={styles.secondaryButton} onClick={() => location.reload()}>
          <RefreshCw aria-hidden="true" /> Tentar novamente
        </button>
      </main>
    );
  }

  if (!state) return null;
  const { event, guest, gifts } = state;
  const attendanceUnchanged =
    adultCount === guest.adultCount && childCount === guest.childCount;
  const confirmationSaved =
    guest.rsvpStatus === "CONFIRMED" && attendanceUnchanged;
  const whatsappPhone = event.theme.whatsappPhone;
  const canConfirmWithWhatsApp =
    event.confirmationOpen && !confirmationSaved && hasInvitationWhatsApp(whatsappPhone);
  const savedWhatsAppUrl = invitationWhatsAppUrl(whatsappPhone, guest);
  const giftGroups = Array.from(
    gifts.reduce((groups, gift) => {
      const key = gift.category?.id ?? "uncategorized";
      const current = groups.get(key) ?? {
        id: key,
        name: gift.category?.name ?? "Outros presentes",
        emoji: gift.category?.emoji ?? "🎁",
        position: gift.category?.position ?? Number.MAX_SAFE_INTEGER,
        gifts: [],
      };
      current.gifts.push(gift);
      groups.set(key, current);
      return groups;
    }, new Map<string, { id: string; name: string; emoji: string; position: number; gifts: typeof gifts }>()),
  )
    .map(([, group]) => ({
      ...group,
      gifts: [...group.gifts].sort((left, right) => {
        // Ordem visual no convite:
        // 0 = escolha deste convidado (sempre em destaque no topo)
        // 1 = disponível (inclui parcial e ilimitado)
        // 2 = esgotado por outros convidados (vai para o final)
        const leftPriority = left.reservedByMe ? 0 : left.reserved ? 2 : 1;
        const rightPriority = right.reservedByMe ? 0 : right.reserved ? 2 : 1;
        return leftPriority - rightPriority;
      }),
    }))
    .sort((left, right) => {
      const myChoiceFirst =
        Number(right.gifts.some((gift) => gift.reservedByMe)) -
        Number(left.gifts.some((gift) => gift.reservedByMe));
      if (myChoiceFirst !== 0) return myChoiceFirst;
      return left.position - right.position;
    });

  return (
    <main
      className={styles.page}
      style={{ "--presence-accent": invitationAccents[event.theme.accent].color } as React.CSSProperties}
    >
      <div className={styles.tools}>
        <button type="button" onClick={() => document.getElementById("resposta")?.focus()}>Sua presença</button>
        {gifts.length > 0 && <button type="button" onClick={() => document.getElementById("presentes")?.focus()}>Presentes</button>}
        <ThemeToggle />
      </div>
      <div className={styles.letter}>
        <InvitationCard event={event} guestName={guest.name} guestSlug={guestSlug} />
      </div>
      <section id="resposta" tabIndex={-1} className={styles.rsvp} aria-labelledby="rsvp-title">
        <div className={styles.sectionHeading}>
          <UserRoundCheck aria-hidden="true" />
          <div>
            <h2 id="rsvp-title">Sua presença</h2>
            <p>{event.confirmationOpen
              ? `Responda até ${invitationDate(event.confirmationDeadline, event.timeZone)}.`
              : "O prazo de confirmação foi encerrado."}</p>
          </div>
        </div>

        {event.confirmationOpen && <fieldset className={styles.attendanceSelector} disabled={pendingAction === "rsvp"}>
          <legend>Quantas pessoas irão?</legend>
          <p>Inclua pelo menos um adulto para confirmar.</p>
          <div className={styles.attendanceGrid}>
            <div className={styles.attendanceRow}>
              <span><strong>Adultos</strong><small>Inclua você na contagem</small></span>
              <div className={styles.stepper}>
                <button type="button" aria-label="Remover adulto" disabled={adultCount === 0} onClick={() => { attendanceDirtyRef.current = true; setAdultCount((value) => Math.max(0, value - 1)); }}><Minus aria-hidden="true" /></button>
                <output aria-live="polite" aria-label={`${adultCount} adultos`}>{adultCount}</output>
                <button type="button" aria-label="Adicionar adulto" disabled={adultCount >= 999} onClick={() => { attendanceDirtyRef.current = true; setAdultCount((value) => Math.min(999, value + 1)); }}><Plus aria-hidden="true" /></button>
              </div>
            </div>
            <div className={styles.attendanceRow}>
              <span><strong>Crianças</strong><small>Informe somente quem comparecerá</small></span>
              <div className={styles.stepper}>
                <button type="button" aria-label="Remover criança" disabled={childCount === 0} onClick={() => { attendanceDirtyRef.current = true; setChildCount((value) => Math.max(0, value - 1)); }}><Minus aria-hidden="true" /></button>
                <output aria-live="polite" aria-label={`${childCount} crianças`}>{childCount}</output>
                <button type="button" aria-label="Adicionar criança" disabled={childCount >= 999} onClick={() => { attendanceDirtyRef.current = true; setChildCount((value) => Math.min(999, value + 1)); }}><Plus aria-hidden="true" /></button>
              </div>
            </div>
          </div>
        </fieldset>}

        <p className={styles.rsvpStatus} aria-live="polite">
          {guest.rsvpStatus === "CONFIRMED" && (
            <><Check aria-hidden="true" /> Presença confirmada para {guest.adultCount + guest.childCount} pessoa(s): {guest.adultCount} adulto(s) e {guest.childCount} criança(s).</>
          )}
          {guest.rsvpStatus === "DECLINED" && (
            <><X aria-hidden="true" /> Sua presença está desconfirmada.</>
          )}
          {guest.rsvpStatus === "PENDING" && "Você ainda não respondeu ao convite."}
        </p>

        {event.confirmationOpen && !attendanceUnchanged && (
          <p className={styles.rsvpHint} role="status">A quantidade escolhida ainda precisa ser salva.</p>
        )}
        {event.confirmationOpen && <div className={styles.rsvpActions}>
          <button type="button" aria-pressed={confirmationSaved} className={`${styles.primaryButton} ${confirmationSaved ? styles.confirmedButton : ""}`} disabled={pendingAction === "rsvp" || confirmationSaved || adultCount < 1} onClick={() => void confirm("CONFIRMED")}>
            {pendingAction === "rsvp" ? <LoaderCircle className={styles.spinner} aria-hidden="true" /> : <Check aria-hidden="true" />}
            {confirmationSaved ? "Presença confirmada" : guest.rsvpStatus === "CONFIRMED" ? "Atualizar confirmação" : "Confirmar presença"}
          </button>
          <button type="button" aria-pressed={guest.rsvpStatus === "DECLINED"} className={`${styles.secondaryButton} ${guest.rsvpStatus === "DECLINED" ? styles.declinedButton : ""}`} disabled={pendingAction === "rsvp" || guest.rsvpStatus === "DECLINED"} onClick={() => void confirm("DECLINED")}>
            <X aria-hidden="true" /> {guest.rsvpStatus === "DECLINED" ? "Presença desconfirmada" : "Desconfirmar presença"}
          </button>
        </div>}
        {(canConfirmWithWhatsApp || savedWhatsAppUrl) && (
          <div className={styles.whatsappActions}>
            {canConfirmWithWhatsApp && (
              <>
                <p id="whatsapp-rsvp-help">
                  Sua confirmação será salva neste site primeiro. Depois, você pode enviar a mensagem pronta pelo WhatsApp.
                </p>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  aria-describedby="whatsapp-rsvp-help"
                  disabled={pendingAction === "rsvp" || adultCount < 1}
                  onClick={() => void confirm("CONFIRMED", whatsappPhone)}
                >
                  <MessageCircle aria-hidden="true" /> Confirmar e abrir WhatsApp
                </button>
              </>
            )}
            {savedWhatsAppUrl && pendingAction !== "rsvp" && (
              <a className={styles.whatsappLink} href={savedWhatsAppUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink aria-hidden="true" /> Compartilhar resposta salva pelo WhatsApp
              </a>
            )}
          </div>
        )}
      </section>

      {gifts.length > 0 && (
        <section id="presentes" tabIndex={-1} className={styles.giftSection} aria-labelledby="gift-title">
          <div className={styles.sectionHeading}>
            <Gift aria-hidden="true" />
            <div><h2 id="gift-title">Lista de presentes</h2><p>Escolha um item. Suas escolhas aparecem primeiro e ficam destacadas.</p></div>
          </div>
          <div className={styles.giftGroups}>
            {giftGroups.map((group) => (
              <section key={group.id} className={styles.giftGroup} aria-labelledby={`gift-category-${group.id}`}>
                <div className={styles.giftCategoryHeading}>
                  <span aria-hidden="true">{group.emoji}</span>
                  <h3 id={`gift-category-${group.id}`}>{group.name}</h3>
                  <small>{group.gifts.length}</small>
                </div>
                <div className={styles.giftGrid}>
                  {group.gifts.map((gift) => {
                    const url = safeExternalUrl(gift.externalUrl);
                    return (
                      <article
                        key={gift.id}
                        className={`${styles.giftItem} ${
                          gift.reserved && !gift.reservedByMe ? styles.reserved : ""
                        } ${gift.reservedByMe ? styles.reservedByMe : ""}`}
                      >
                        <span className={styles.giftEmoji} aria-hidden="true">{gift.emoji}</span>
                        <div className={styles.giftCopy}>
                          <div className={styles.giftTitleRow}>
                            <h4>{gift.title}</h4>
                            {gift.reservedByMe && (
                              <span className={styles.myChoiceBadge}>
                                <Check aria-hidden="true" />
                                Sua escolha
                              </span>
                            )}
                          </div>
                          {gift.description && <p>{gift.description}</p>}
                          {gift.unlimited ? (
                            <p>∞ Disponível sem limite · {gift.reservedCount} escolha(s)</p>
                          ) : gift.quantity && gift.quantity > 1 ? (
                            <p>{gift.availableCount} de {gift.quantity} disponíveis</p>
                          ) : null}
                        </div>
                        <div className={styles.giftActions}>
                          {url && <a href={url} target="_blank" rel="noreferrer" aria-label={`Ver ${gift.title}`}><ExternalLink aria-hidden="true" /></a>}
                          <button type="button" disabled={(gift.reserved && !gift.reservedByMe) || pendingAction === gift.id} onClick={() => void toggleGift(gift.id, gift.reservedByMe)}>
                            {pendingAction === gift.id ? <LoaderCircle className={styles.spinner} aria-hidden="true" /> : gift.reservedByMe ? <X aria-hidden="true" /> : <Check aria-hidden="true" />}
                            {gift.reservedByMe ? "Liberar" : gift.reserved ? "Escolhido" : "Escolher"}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        </section>
      )}

      <div className={styles.feedback} aria-live="polite">
        {error && <p className={styles.error}>{error}</p>}
        {notice && <p className={styles.notice}>{notice}</p>}
      </div>
      <footer>PerfectUtilitares · convite privado</footer>
    </main>
  );
}
