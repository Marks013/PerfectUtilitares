"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

export function AppNavigation({ children, compact = false }: { children: React.ReactNode; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const navigation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = navigation.current;
    if (!element || !open) return;
    const closeOutside = (event: Event) => {
      if (event.target instanceof Node && !element.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setOpen(false);
      element.querySelector("button")?.focus();
    };
    const onClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("a")) setOpen(false);
    };
    const desktop = compact ? null : window.matchMedia?.("(min-width: 1280px)");
    const close = () => setOpen(false);
    desktop?.addEventListener("change", close);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("focusin", closeOutside);
    element.addEventListener("click", onClick);
    return () => {
      desktop?.removeEventListener("change", close);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("focusin", closeOutside);
      element.removeEventListener("click", onClick);
    };
  }, [open, compact]);
  return (
    <div ref={navigation} className="app-navigation" data-open={open} data-compact={compact}>
      <Button
        variant="plain"
        type="button"
        className="app-nav-link app-menu-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(previous => !previous)}
      >
        Menu
      </Button>
      <div id={id} className="app-navigation-panel">
        {children}
      </div>
    </div>
  );
}
