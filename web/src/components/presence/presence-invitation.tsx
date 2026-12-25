"use client";

import { Check, ExternalLink, Gift, LoaderCircle, MessageCircle, Minus, Plus, RefreshCw, UserRoundCheck, X } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { ThemeToggle } from "@/components/theme-toggle";
import { hasInvitationWhatsApp, invitationWhatsAppUrl, readSavedAttendance } from "./invitation-actions-model";
import { invitationGiftGroups } from "./invitation-gifts";
import { InvitationCard, invitationAccents, invitationDate } from "./invitation-card";
import styles from "./presence-invitation.module.css";
import { invitationErrorMessage, useInvitationState } from "./use-invitation-state";
import { Button } from "@/components/ui/button";

type Props = { eventSlug: string; guestSlug: string };
const CONNECTION_FAILED = "A conexão falhou. Verifique sua internet e tente novamente.";

function safeExternalUrl(value: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

type Attendance = { status: "CONFIRMED" | "DECLINED"; adultCount: number; childCount: number };

export function PresenceInvitation({ eventSlug, guestSlug }: Props) {
  const invitation = useInvitationState(eventSlug, guestSlug);
  const { state, loading } = invitation;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Refreshes update the numbers, except those the guest is still choosing.
  const attendance = useForm({
    defaultValues: { adultCount: 0, childCount: 0 },
    values: state ? { adultCount: state.guest.adultCount, childCount: state.guest.childCount } : undefined,
    resetOptions: { keepDirtyValues: true },
  });
  const [adultCount, childCount] = useWatch({ control: attendance.control, name: ["adultCount", "childCount"] });
  const step = (field: "adultCount" | "childCount", delta: number) =>
    attendance.setValue(field, Math.min(999, Math.max(0, attendance.getValues(field) + delta)), { shouldDirty: true });

  const baseUrl = `/api/presenca/${eventSlug}/${guestSlug}`;
  const rsvp = useMutation({
    mutationFn: async ({ request }: { request: Attendance; whatsappPhone?: string }) => {
      const response = await fetch(`${baseUrl}/confirmacao`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      }).catch(() => null);
      if (!response) throw new Error(CONNECTION_FAILED);
      if (!response.ok) throw new Error(await invitationErrorMessage(response, "Não foi possível salvar sua resposta."));
      const result = readSavedAttendance(await response.json().catch(() => null), request);
      if (!result) throw new Error("Não foi possível conferir sua resposta. Atualize a página antes de enviá-la novamente.");
      return result;
    },
    onSuccess: async (result, { request, whatsappPhone }) => {
      const counts = { adultCount: result.adultCount, childCount: result.childCount };
      await invitation.apply(current => ({
        ...current,
        revision: result.revision,
        guest: { ...current.guest, ...counts, rsvpStatus: result.rsvpStatus },
      }));
      attendance.reset(counts, { keepDirtyValues: false });
      const whatsappUrl = invitationWhatsAppUrl(whatsappPhone, result);
      setNotice(
        whatsappUrl
          ? "Presença confirmada. Se o WhatsApp não abrir, use o link para compartilhar a resposta salva."
          : request.status === "CONFIRMED"
            ? "Presença confirmada."
            : "Resposta salva. Você informou que não comparecerá.",
      );
      if (whatsappUrl) window.open(whatsappUrl, "_blank", "noopener,noreferrer");
    },
    onError: cause => setError(cause.message),
  });

  const reservation = useMutation({
    mutationFn: async ({ giftId, reservedByMe }: { giftId: string; reservedByMe: boolean }) => {
      try {
        const response = await fetch(`${baseUrl}/presentes/${giftId}/reserva`, { method: reservedByMe ? "DELETE" : "POST" });
        if (!response.ok) {
          setError(await invitationErrorMessage(response, "Não foi possível atualizar o presente."));
          return;
        }
        await invitation.reload();
        setNotice(reservedByMe ? "Reserva cancelada. O presente está disponível." : "Presente reservado para você.");
      } catch {
        setError(CONNECTION_FAILED);
      }
    },
  });
  const pendingAction = rsvp.isPending ? "rsvp" : reservation.isPending ? reservation.variables.giftId : null;

  function confirm(status: Attendance["status"], whatsappPhone?: string) {
    if (!state?.event.confirmationOpen || rsvp.isPending) return;
    if (status === "CONFIRMED" && adultCount === 0) {
      setNotice(null);
      setError("Informe ao menos um adulto antes de confirmar. Crianças são opcionais.");
      return;
    }
    setError(null);
    setNotice(null);
    rsvp.mutate({
      request: {
        status,
        adultCount: status === "CONFIRMED" ? adultCount : 0,
        childCount: status === "CONFIRMED" ? childCount : 0,
      },
      whatsappPhone,
    });
  }

  function toggleGift(giftId: string, reservedByMe: boolean) {
    setError(null);
    setNotice(null);
    reservation.mutate({ giftId, reservedByMe });
  }

  if (loading) {
    return (
      <main className={styles.centered} aria-busy="true">
        <LoaderCircle className={styles.spinner} aria-hidden="true" />
        <p role="status">Abrindo seu convite...</p>
      </main>
    );
  }

  if (invitation.loadError) {
    return (
      <main className={styles.centered}>
        <div className={styles.errorMark}>
          <X aria-hidden="true" />
        </div>
        <h1>Convite indisponível</h1>
        <p role="alert">{invitation.loadError}</p>
        <Button variant="plain" type="button" className={styles.secondaryButton} onClick={() => location.reload()}>
          <RefreshCw aria-hidden="true" /> Tentar novamente
        </Button>
      </main>
    );
  }

  if (!state) return null;
  const { event, guest, gifts } = state;
  const attendanceUnchanged = adultCount === guest.adultCount && childCount === guest.childCount;
  const confirmationSaved = guest.rsvpStatus === "CONFIRMED" && attendanceUnchanged;
  const whatsappPhone = event.theme.whatsappPhone;
  const canConfirmWithWhatsApp = event.confirmationOpen && !confirmationSaved && hasInvitationWhatsApp(whatsappPhone);
  const savedWhatsAppUrl = invitationWhatsAppUrl(whatsappPhone, guest);
  const giftGroups = invitationGiftGroups(gifts);

  return (
    <main className={styles.page} style={{ "--presence-accent": invitationAccents[event.theme.accent].color } as React.CSSProperties}>
      <div className={styles.tools}>
        <Button variant="plain" type="button" onClick={() => document.getElementById("resposta")?.focus()}>
          Sua presença
        </Button>
        {gifts.length > 0 && (
          <Button variant="plain" type="button" onClick={() => document.getElementById("presentes")?.focus()}>
            Presentes
          </Button>
        )}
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
            <p>
              {event.confirmationOpen ? `Responda até ${invitationDate(event.confirmationDeadline, event.timeZone)}.` : "O prazo de confirmação foi encerrado."}
            </p>
          </div>
        </div>

        {event.confirmationOpen && (
          <fieldset className={styles.attendanceSelector} disabled={pendingAction === "rsvp"}>
            <legend>Quantas pessoas irão?</legend>
            <p>Inclua pelo menos um adulto para confirmar.</p>
            <div className={styles.attendanceGrid}>
              <div className={styles.attendanceRow}>
                <span>
                  <strong>Adultos</strong>
                  <small>Inclua você na contagem</small>
                </span>
                <div className={styles.stepper}>
                  <Button variant="plain" type="button" aria-label="Remover adulto" disabled={adultCount === 0} onClick={() => step("adultCount", -1)}>
                    <Minus aria-hidden="true" />
                  </Button>
                  <output aria-live="polite" aria-label={`${adultCount} adultos`}>
                    {adultCount}
                  </output>
                  <Button variant="plain" type="button" aria-label="Adicionar adulto" disabled={adultCount >= 999} onClick={() => step("adultCount", 1)}>
                    <Plus aria-hidden="true" />
                  </Button>
                </div>
              </div>
              <div className={styles.attendanceRow}>
                <span>
                  <strong>Crianças</strong>
                  <small>Informe somente quem comparecerá</small>
                </span>
                <div className={styles.stepper}>
                  <Button variant="plain" type="button" aria-label="Remover criança" disabled={childCount === 0} onClick={() => step("childCount", -1)}>
                    <Minus aria-hidden="true" />
                  </Button>
                  <output aria-live="polite" aria-label={`${childCount} crianças`}>
                    {childCount}
                  </output>
                  <Button variant="plain" type="button" aria-label="Adicionar criança" disabled={childCount >= 999} onClick={() => step("childCount", 1)}>
                    <Plus aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </div>
          </fieldset>
        )}

        <p className={styles.rsvpStatus} aria-live="polite">
          {guest.rsvpStatus === "CONFIRMED" && (
            <>
              <Check aria-hidden="true" /> Presença confirmada para {guest.adultCount + guest.childCount} pessoa(s): {guest.adultCount} adulto(s) e{" "}
              {guest.childCount} criança(s).
            </>
          )}
          {guest.rsvpStatus === "DECLINED" && (
            <>
              <X aria-hidden="true" /> Sua presença está desconfirmada.
            </>
          )}
          {guest.rsvpStatus === "PENDING" && "Você ainda não respondeu ao convite."}
        </p>

        {event.confirmationOpen && !attendanceUnchanged && (
          <p className={styles.rsvpHint} role="status">
            A quantidade escolhida ainda precisa ser salva.
          </p>
        )}
        {event.confirmationOpen && (
          <div className={styles.rsvpActions}>
            <Button
              variant="plain"
              type="button"
              aria-pressed={confirmationSaved}
              className={`${styles.primaryButton} ${confirmationSaved ? styles.confirmedButton : ""}`}
              disabled={pendingAction === "rsvp" || confirmationSaved || adultCount < 1}
              onClick={() => confirm("CONFIRMED")}
            >
              {pendingAction === "rsvp" ? <LoaderCircle className={styles.spinner} aria-hidden="true" /> : <Check aria-hidden="true" />}
              {confirmationSaved ? "Presença confirmada" : guest.rsvpStatus === "CONFIRMED" ? "Atualizar confirmação" : "Confirmar presença"}
            </Button>
            <Button
              variant="plain"
              type="button"
              aria-pressed={guest.rsvpStatus === "DECLINED"}
              className={`${styles.secondaryButton} ${guest.rsvpStatus === "DECLINED" ? styles.declinedButton : ""}`}
              disabled={pendingAction === "rsvp" || guest.rsvpStatus === "DECLINED"}
              onClick={() => confirm("DECLINED")}
            >
              <X aria-hidden="true" /> {guest.rsvpStatus === "DECLINED" ? "Presença desconfirmada" : "Desconfirmar presença"}
            </Button>
          </div>
        )}
        {(canConfirmWithWhatsApp || savedWhatsAppUrl) && (
          <div className={styles.whatsappActions}>
            {canConfirmWithWhatsApp && (
              <>
                <p id="whatsapp-rsvp-help">Sua confirmação será salva neste site primeiro. Depois, você pode enviar a mensagem pronta pelo WhatsApp.</p>
                <Button
                  variant="plain"
                  type="button"
                  className={styles.secondaryButton}
                  aria-describedby="whatsapp-rsvp-help"
                  disabled={pendingAction === "rsvp" || adultCount < 1}
                  onClick={() => confirm("CONFIRMED", whatsappPhone)}
                >
                  <MessageCircle aria-hidden="true" /> Confirmar e abrir WhatsApp
                </Button>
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
            <div>
              <h2 id="gift-title">Lista de presentes</h2>
              <p>Escolha um item. Suas escolhas aparecem primeiro e ficam destacadas.</p>
            </div>
          </div>
          <div className={styles.giftGroups}>
            {giftGroups.map(group => (
              <section key={group.id} className={styles.giftGroup} aria-labelledby={`gift-category-${group.id}`}>
                <div className={styles.giftCategoryHeading}>
                  <span aria-hidden="true">{group.emoji}</span>
                  <h3 id={`gift-category-${group.id}`}>{group.name}</h3>
                  <small>{group.gifts.length}</small>
                </div>
                <div className={styles.giftGrid}>
                  {group.gifts.map(gift => {
                    const url = safeExternalUrl(gift.externalUrl);
                    return (
                      <article
                        key={gift.id}
                        className={`${styles.giftItem} ${
                          gift.reserved && !gift.reservedByMe ? styles.reserved : ""
                        } ${gift.reservedByMe ? styles.reservedByMe : ""}`}
                      >
                        <span className={styles.giftEmoji} aria-hidden="true">
                          {gift.emoji}
                        </span>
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
                            <p>
                              {gift.availableCount} de {gift.quantity} disponíveis
                            </p>
                          ) : null}
                        </div>
                        <div className={styles.giftActions}>
                          {url && (
                            <a href={url} target="_blank" rel="noreferrer" aria-label={`Ver ${gift.title}`}>
                              <ExternalLink aria-hidden="true" />
                            </a>
                          )}
                          <Button
                            variant="plain"
                            type="button"
                            disabled={(gift.reserved && !gift.reservedByMe) || pendingAction === gift.id}
                            onClick={() => toggleGift(gift.id, gift.reservedByMe)}
                          >
                            {pendingAction === gift.id ? (
                              <LoaderCircle className={styles.spinner} aria-hidden="true" />
                            ) : gift.reservedByMe ? (
                              <X aria-hidden="true" />
                            ) : (
                              <Check aria-hidden="true" />
                            )}
                            {gift.reservedByMe ? "Liberar" : gift.reserved ? "Escolhido" : "Escolher"}
                          </Button>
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
