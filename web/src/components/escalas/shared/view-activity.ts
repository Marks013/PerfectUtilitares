"use client";

import { type ReactNode, useDeferredValue, useRef } from "react";

/** Keep an inactive area's existing DOM/state without processing newer draft snapshots. */
export function useActiveSnapshot<T>(value: T, active: boolean): T {
  const snapshot = useRef(value);
  if (active) snapshot.current = value;
  return snapshot.current;
}

/** Allow deactivation/reactivation renders; only skip subsequent inactive prop updates. */
export function inactiveViewPropsEqual(previous: { active?: boolean }, next: { active?: boolean }): boolean {
  return previous.active === false && next.active === false;
}

/**
 * Conteúdo de uma área já visitada. Escondida, continua recebendo os dados novos, mas depois e com prioridade baixa,
 * sem atrasar a resposta na área em uso. Não congelar: a conferência e os arquivos dependem de ver cada revisão.
 */
export function AreaContent({ active, children }: { active: boolean; children: ReactNode }) {
  const deferred = useDeferredValue(children);
  return active ? children : deferred;
}
