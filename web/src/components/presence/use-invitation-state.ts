import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import {
  presenceErrorContractSchema,
  presenceStateContractSchema,
  type PresenceStateContract,
} from "@/lib/presence/public-contract";

const MIN_POLL_DELAY_MS = 10_000;
const MAX_POLL_DELAY_MS = 30_000;
const UNREADABLE_INVITATION = "Não foi possível abrir este convite. Atualize a página para tentar novamente.";

export async function invitationErrorMessage(response: Response, fallback: string) {
  if (response.status >= 500) return `${fallback} Tente novamente em instantes.`;
  const parsed = presenceErrorContractSchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.error.message : fallback;
}

/** Exchanges the private token in the address for the access cookie, once. */
async function claimAccess(eventSlug: string, guestSlug: string) {
  const token = window.location.hash.slice(1);
  if (!token) return;
  const response = await fetch("/api/presenca/acesso", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ eventSlug, guestSlug, token }),
  });
  if (!response.ok) throw new Error(await invitationErrorMessage(response, "Este convite não está disponível."));
  window.history.replaceState(null, "", window.location.pathname);
}

/** The guest's view of the event, refreshed while visible and less often while nothing changes. */
export function useInvitationState(eventSlug: string, guestSlug: string) {
  const queryClient = useQueryClient();
  const queryKey = ["presence-invitation", eventSlug, guestSlug] as const;
  const etag = useRef<string | null>(null);
  const pollDelay = useRef(MIN_POLL_DELAY_MS);

  async function read(signal: AbortSignal) {
    const current = queryClient.getQueryData<PresenceStateContract>(queryKey);
    const response = await fetch(`/api/presenca/${eventSlug}/${guestSlug}/estado`, {
      cache: "no-store",
      headers: current && etag.current ? { "If-None-Match": etag.current } : {},
      signal,
    });
    if (current && response.status === 304) return { state: current, changed: false };
    if (!response.ok) throw new Error(await invitationErrorMessage(response, "Não foi possível abrir este convite."));
    const parsed = presenceStateContractSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error(UNREADABLE_INVITATION);
    etag.current = response.headers.get("etag");
    return { state: parsed.data, changed: true };
  }

  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const polling = Boolean(queryClient.getQueryData(queryKey));
      try {
        if (!polling) await claimAccess(eventSlug, guestSlug);
        const { state, changed } = await read(signal);
        if (polling) pollDelay.current = changed ? MIN_POLL_DELAY_MS : Math.min(pollDelay.current * 2, MAX_POLL_DELAY_MS);
        return state;
      } catch (cause) {
        pollDelay.current = polling ? MAX_POLL_DELAY_MS : MIN_POLL_DELAY_MS;
        if (cause instanceof TypeError) throw new Error("Falha de conexão. Verifique sua internet e tente abrir o convite novamente.");
        if (!(cause instanceof Error) || cause instanceof SyntaxError) throw new Error(UNREADABLE_INVITATION);
        throw cause;
      }
    },
    gcTime: 0,
    retry: false,
    refetchInterval: (current) => (current.state.data ? pollDelay.current : false),
    refetchOnWindowFocus: "always",
    refetchOnReconnect: false,
  });

  return {
    state: query.data ?? null,
    loading: query.isPending,
    loadError: query.data ? null : (query.error?.message ?? null),
    /** Writes a saved answer, discarding any read that started before it. */
    async apply(update: (state: PresenceStateContract) => PresenceStateContract) {
      await queryClient.cancelQueries({ queryKey });
      etag.current = null;
      pollDelay.current = MIN_POLL_DELAY_MS;
      queryClient.setQueryData<PresenceStateContract>(queryKey, (state) => state && update(state));
      void queryClient.invalidateQueries({ queryKey });
    },
    async reload() {
      etag.current = null;
      await queryClient.refetchQueries({ queryKey }, { throwOnError: true });
    },
  };
}
