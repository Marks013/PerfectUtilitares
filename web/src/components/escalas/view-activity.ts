"use client";

import { memo, type ReactNode, useRef } from "react";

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

/** Conteúdo de uma área já visitada: enquanto escondida, mantém DOM e estado sem ser recalculada a cada ação em outra área. */
export const AreaContent = memo(function AreaContent({ children }: { active: boolean; children: ReactNode }) {
  return children;
}, inactiveViewPropsEqual);
