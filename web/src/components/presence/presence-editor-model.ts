import { defaultPresenceTheme, type PresenceTheme } from "@/lib/presence/schema";
import { type PresenceEventDetail, slugifyPresence } from "./presence-admin-model";

export const invitationDesigns = [
  { name: "Jardim", cover: "WEDDING", preset: "GARDEN", accent: "GREEN", typography: "ITALIC", layout: "POSTCARD", alignment: "CENTER" },
  { name: "Festa", cover: "BIRTHDAY", preset: "CELEBRATION", accent: "CORAL", typography: "MODERN", layout: "POSTER", alignment: "LEFT" },
  { name: "À luz de velas", cover: "EVENT_TABLE", preset: "NIGHT", accent: "GOLD", typography: "CLASSIC", layout: "POSTER", alignment: "LEFT" },
  { name: "Encontro", cover: "KITCHEN_TEA", preset: "ELEGANT", accent: "PLUM", typography: "CLASSIC", layout: "PORTRAIT", alignment: "CENTER" },
  { name: "Doce espera", cover: "BABY_SHOWER", preset: "CELEBRATION", accent: "ROSE", typography: "ITALIC", layout: "POSTCARD", alignment: "CENTER" },
  { name: "Minimalista", cover: "NONE", preset: "ELEGANT", accent: "BLUE", typography: "CLASSIC", layout: "POSTCARD", alignment: "CENTER" },
] as const;

export function applyDesign(theme: PresenceTheme, design: (typeof invitationDesigns)[number]): PresenceTheme {
  const { cover, preset, accent, typography, layout, alignment } = design;
  return { ...theme, cover, preset, accent, typography, layout, alignment, coverPhotoId: undefined, focusX: undefined, focusY: undefined, zoom: undefined };
}

const defaultZone = "America/Sao_Paulo";

export function eventLocalTime(instant: string | Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}`;
}

// datetime-local não inclui fuso. Converta pela hora local do evento, inclusive na prévia.
export function eventInstant(value: string, timeZone: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const wallTime = Date.parse(`${value}:00Z`);
  if (!Number.isFinite(wallTime)) return null;
  let instant = new Date(wallTime);
  for (let attempt = 0; attempt < 3; attempt++) {
    const local = eventLocalTime(instant, timeZone);
    if (local === value) return instant.toISOString();
    instant = new Date(instant.getTime() + wallTime - Date.parse(`${local}:00Z`));
  }
  return null;
}

function validZone(zone: string | undefined) {
  try {
    return new Intl.DateTimeFormat("pt-BR", { timeZone: zone || defaultZone }).resolvedOptions().timeZone;
  } catch {
    return defaultZone;
  }
}

export function invitationDraft(detail?: PresenceEventDetail, duplicate = false, now = Date.now()) {
  const timeZone = validZone(detail?.timeZone);
  const source = duplicate ? undefined : detail;
  const day = 86_400_000;
  function suggestedDate(days: number) {
    return `${eventLocalTime(new Date(now + days * day), timeZone).slice(0, 10)}T18:00`;
  }
  return {
    title: duplicate && detail ? `${detail.title.slice(0, 112)} (cópia)` : (detail?.title ?? ""),
    eventSlug: source?.eventSlug ?? "",
    description: detail?.description ?? "",
    startsAt: source ? eventLocalTime(source.startsAt, timeZone) : suggestedDate(30),
    confirmationDeadline: source ? eventLocalTime(source.confirmationDeadline, timeZone) : suggestedDate(23),
    venueName: detail?.venueName ?? "",
    venueAddress: detail?.venueAddress ?? "",
    reminderAt: source?.reminderAt ? eventLocalTime(source.reminderAt, timeZone) : "",
    retentionUntil: source?.retentionUntil ? eventLocalTime(source.retentionUntil, timeZone) : "",
    timeZone,
    theme: detail?.theme ?? applyDesign(defaultPresenceTheme, invitationDesigns[0]),
  };
}

export type InvitationDraft = ReturnType<typeof invitationDraft>;
export type EditorPage = "content" | "design" | "options";

export function validateInvitation(draft: InvitationDraft): { page: EditorPage; message: string } | null {
  const content = (message: string) => ({ page: "content" as const, message });
  const options = (message: string) => ({ page: "options" as const, message });
  if (draft.theme.whatsappPhone !== undefined && !/^[1-9]\d{9,14}$/.test(draft.theme.whatsappPhone)) {
    return options("Informe o telefone com o código do país e o DDD. Exemplo 55 44 99999 0000.");
  }
  if (draft.theme.showMap && !draft.venueAddress.trim()) return content("Preencha o endereço para mostrar o mapa ou desative o mapa em Opções.");
  if (draft.title.trim().length < 2) return content("Escreva um nome para o evento com pelo menos duas letras.");
  if (!slugifyPresence(draft.eventSlug.trim() || draft.title)) return options("Escolha um endereço curto com letras ou números.");
  const date = eventInstant(draft.startsAt, draft.timeZone);
  const deadline = eventInstant(draft.confirmationDeadline, draft.timeZone);
  if (!date || !deadline) return content("Preencha a data e a hora do evento e do prazo de confirmação.");
  if (deadline > date) return content("Escolha um prazo de confirmação até o início do evento.");
  if (draft.reminderAt) {
    const reminder = eventInstant(draft.reminderAt, draft.timeZone);
    if (!reminder || reminder > deadline) return options("Agende o lembrete até o fim das confirmações.");
  }
  if (draft.retentionUntil) {
    const retention = eventInstant(draft.retentionUntil, draft.timeZone);
    if (!retention || retention <= date) return options("Escolha uma data de retenção posterior ao evento.");
  }
  return null;
}

export function invitationPayload(draft: InvitationDraft, original?: InvitationDraft) {
  const payload: Record<string, unknown> = {};
  for (const key of Object.keys(draft) as (keyof InvitationDraft)[]) {
    // Reenviar reminderAt reiniciaria o controle de lembretes já processados.
    if (original && JSON.stringify(draft[key]) === JSON.stringify(original[key])) continue;
    if (key === "eventSlug") {
      payload[key] = slugifyPresence(draft.eventSlug.trim() || draft.title);
    } else if (key === "startsAt" || key === "confirmationDeadline" || key === "retentionUntil" || key === "reminderAt") {
      payload[key] = eventInstant(draft[key], draft.timeZone);
    } else {
      payload[key] = draft[key];
    }
  }
  if (!original) payload.status = "DRAFT";
  return payload;
}
