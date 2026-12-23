import { CalendarDays, MapPin, Shirt } from "lucide-react";
import Image from "next/image";
import { InvitationMap } from "./invitation-actions";
import { presenceCover } from "@/lib/presence/cover";
import type { PresenceTheme } from "@/lib/presence/schema";
import styles from "./invitation-card.module.css";

export const invitationAccents = {
  CORAL: { label: "Terracota", color: "#a63925" },
  BLUE: { label: "Azul", color: "#215d96" },
  GREEN: { label: "Floresta", color: "#226347" },
  GOLD: { label: "Dourado", color: "#80580d" },
  PLUM: { label: "Ameixa", color: "#6a3d75" },
  ROSE: { label: "Rosa", color: "#9b3657" },
};

export function invitationDate(value: string, timeZone: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return "Data a definir";
  const format: Intl.DateTimeFormatOptions = { dateStyle: "full", timeStyle: "short" };
  try {
    return new Intl.DateTimeFormat("pt-BR", { ...format, timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat("pt-BR", { ...format, timeZone: "America/Sao_Paulo" }).format(date);
  }
}

type CardData = {
  eventSlug: string;
  title: string;
  description: string | null;
  startsAt: string;
  venueName: string | null;
  venueAddress: string | null;
  timeZone: string;
  theme: PresenceTheme;
};

export function InvitationCard({
  event,
  guestName,
  preview = false,
  guestSlug,
}: {
  event: CardData;
  guestName: string;
  preview?: boolean;
  guestSlug?: string;
}) {
  const { theme } = event;
  const cover = presenceCover(theme.cover);
  const Heading = preview ? "h3" : "h1";
  const photoPath = preview ? "/api/admin/presencas/capas" : `/api/presenca/${encodeURIComponent(event.eventSlug)}/${encodeURIComponent(guestSlug ?? "")}/capa`;
  const image = theme.coverPhotoId ? `${photoPath}?id=${encodeURIComponent(theme.coverPhotoId)}` : cover.image;
  const layout = image ? (theme.layout ?? "POSTER") : "POSTCARD";
  const focus = `${theme.focusX ?? 55}% ${theme.focusY ?? 58}%`;
  return (
    <article
      className={styles.card}
      data-preset={theme.preset}
      data-layout={layout}
      data-font={theme.typography ?? "CLASSIC"}
      data-align={theme.alignment ?? "LEFT"}
      style={{ "--ink-accent": invitationAccents[theme.accent].color } as React.CSSProperties}
    >
      <header className={styles.cover}>
        {image && (
          <div className={styles.photo}>
            <Image
              src={image}
              alt={theme.coverPhotoId ? "" : cover.alt}
              unoptimized={Boolean(theme.coverPhotoId)}
              fill
              priority
              style={{ objectPosition: focus, transformOrigin: focus, transform: `scale(${(theme.zoom ?? 100) / 100})` }}
              sizes={preview ? "(max-width: 700px) 94vw, 560px" : "(max-width: 900px) 100vw, 900px"}
            />
          </div>
        )}
        <div className={styles.inscription}>
          <p className={styles.welcome}>{theme.welcomeTitle || "Você é nosso convidado"}</p>
          <Heading>{event.title || "Nome do evento"}</Heading>
          <p className={styles.hello}>Olá, {guestName}.</p>
        </div>
      </header>
      <div className={styles.body}>
        {event.description && <p className={styles.letter}>{event.description}</p>}
        <section className={styles.details} aria-label="Detalhes do evento">
          <div>
            <CalendarDays aria-hidden="true" />
            <div>
              <strong>Quando</strong>
              <p>{invitationDate(event.startsAt, event.timeZone)}</p>
            </div>
          </div>
          {(event.venueName || event.venueAddress || theme.directions) && (
            <div>
              <MapPin aria-hidden="true" />
              <div>
                <strong>Onde</strong>
                {event.venueName && <p>{event.venueName}</p>}
                {event.venueAddress && <p>{event.venueAddress}</p>}
                {theme.directions && <p>{theme.directions}</p>}
                {theme.showMap && event.venueAddress?.trim() && <InvitationMap address={event.venueAddress} />}
              </div>
            </div>
          )}
          {theme.dressCode && (
            <div>
              <Shirt aria-hidden="true" />
              <div>
                <strong>Traje</strong>
                <p>{theme.dressCode}</p>
              </div>
            </div>
          )}
        </section>
        {theme.signature && <p className={styles.signature}>{theme.signature}</p>}
      </div>
    </article>
  );
}
