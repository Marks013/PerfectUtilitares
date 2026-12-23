"use client";

import { useCallback, useEffect, useRef } from "react";

/** Sinal que cancela os pedidos em andamento quando a tela sai ou é limpa. */
export function useSessionSignal() {
  const controller = useRef(new AbortController());
  useEffect(() => {
    controller.current = new AbortController();
    return () => controller.current.abort();
  }, []);
  return useCallback(() => controller.current.signal, []);
}
