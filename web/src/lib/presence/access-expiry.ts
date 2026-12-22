/** O link do convidado vale até um dia depois do evento, salvo validade definida à mão. */
export function defaultPresenceAccessExpiry(startsAt: Date) {
  return new Date(startsAt.getTime() + 24 * 60 * 60 * 1_000);
}
