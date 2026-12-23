"use client";

import { useEffect, useRef } from "react";

/** One request at a time: starting another, cancelling or leaving the screen aborts the previous one. */
export function useAbortable() {
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  return {
    start() {
      current.current?.abort();
      current.current = new AbortController();
      return current.current.signal;
    },
    abort() {
      current.current?.abort();
      current.current = null;
    },
  };
}
