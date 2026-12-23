import { queryOptions, useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { type PresenceEventDetail, type PresenceEventSummary, presenceApi } from "./presence-admin-model";

const EVENT_PAGE = 50;
// The list route accepts 1 000; one row is the "there is more" probe.
const MAX_LISTED_EVENTS = 999;
const DETAIL_POLL_MS = 5_000;

export const eventListKey = ["presence-events"] as const;
export const eventKey = (id: string | null) => ["presence-event", id] as const;

export type EventList = { events: PresenceEventSummary[]; more: boolean };

/** `limit` is read on every fetch, so refreshes keep what "load older" already showed. */
export function eventListOptions(limit: () => number) {
  return queryOptions({
    queryKey: eventListKey,
    queryFn: async ({ signal }): Promise<EventList> => {
      const rows = limit();
      const data = await presenceApi<PresenceEventSummary[]>(`/api/admin/presencas?limit=${rows + 1}`, { signal });
      return { events: data.slice(0, rows), more: data.length > rows && rows < MAX_LISTED_EVENTS };
    },
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** The selected event, kept current while the page is visible. A failed first load waits for "Atualizar". */
export function eventDetailOptions(id: string | null) {
  return queryOptions({
    queryKey: eventKey(id),
    enabled: id !== null,
    queryFn: async ({ signal }) => {
      const data = await presenceApi<PresenceEventDetail>(`/api/admin/presencas/${id}`, { signal });
      if (data.id !== id) throw new Error("Não foi possível carregar o evento selecionado.");
      return data;
    },
    gcTime: 0,
    retry: 1,
    refetchInterval: (query) => (query.state.status === "error" && !query.state.data ? false : DETAIL_POLL_MS),
  });
}

export function usePresenceEvents() {
  const listed = useRef(EVENT_PAGE);
  const query = useQuery(eventListOptions(() => listed.current));
  async function loadOlder() {
    listed.current = Math.min(listed.current + EVENT_PAGE, MAX_LISTED_EVENTS);
    await query.refetch({ throwOnError: true });
  }
  return { ...query, loadOlder };
}

export function usePresenceEvent(id: string | null) {
  return useQuery(eventDetailOptions(id));
}
