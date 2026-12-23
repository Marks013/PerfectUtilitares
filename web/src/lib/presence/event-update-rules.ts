/** Regras de datas e de situação aplicadas ao editar um evento de Presenças. */

type EventStatus = "DRAFT" | "PUBLISHED" | "CLOSED" | "ARCHIVED";

const statusTransitions: Record<EventStatus, readonly EventStatus[]> = {
  DRAFT: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  PUBLISHED: ["PUBLISHED", "CLOSED", "ARCHIVED"],
  CLOSED: ["CLOSED", "PUBLISHED", "ARCHIVED"],
  ARCHIVED: ["ARCHIVED", "DRAFT"],
};

type CurrentEvent = {
  startsAt: Date;
  confirmationDeadline: Date;
  status: EventStatus;
  reminderAt: Date | null;
  retentionUntil: Date | null;
};

type EventChanges = {
  startsAt?: string;
  confirmationDeadline?: string;
  status?: EventStatus;
  reminderAt?: string | null;
  retentionUntil?: string | null;
};

/** `undefined` mantém o valor salvo; `null` ou vazio apaga. */
function nextDate(change: string | null | undefined, saved: Date | null) {
  if (change === undefined) return saved;
  return change ? new Date(change) : null;
}

export function resolveEventUpdate(current: CurrentEvent, changes: EventChanges) {
  const startsAt = changes.startsAt ? new Date(changes.startsAt) : current.startsAt;
  const confirmationDeadline = changes.confirmationDeadline
    ? new Date(changes.confirmationDeadline)
    : current.confirmationDeadline;
  const reminderAt = nextDate(changes.reminderAt, current.reminderAt);
  const retentionUntil = nextDate(changes.retentionUntil, current.retentionUntil);
  const status = changes.status ?? current.status;
  const reject = (httpStatus: number, code: string, message: string) =>
    ({ ok: false, httpStatus, code, message }) as const;

  if (confirmationDeadline.getTime() > startsAt.getTime()) {
    return reject(400, "INVALID_CONFIRMATION_DEADLINE", "O prazo de confirmação deve terminar antes do evento.");
  }
  if (reminderAt && reminderAt.getTime() > confirmationDeadline.getTime()) {
    return reject(400, "INVALID_REMINDER_AT", "O lembrete deve ser enviado antes do fim das confirmações.");
  }
  if (retentionUntil && retentionUntil.getTime() <= startsAt.getTime()) {
    return reject(400, "INVALID_RETENTION_UNTIL", "A retenção deve terminar depois do evento.");
  }
  if (!statusTransitions[current.status].includes(status)) {
    return reject(409, "INVALID_STATUS_TRANSITION", "A alteração de situação solicitada não é permitida.");
  }
  return { ok: true, startsAt, confirmationDeadline, reminderAt, retentionUntil, status } as const;
}
