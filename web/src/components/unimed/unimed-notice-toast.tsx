"use client";

import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { useEffect } from "react";
import styles from "./unimed-notice-toast.module.css";
import { Button } from "@/components/ui/button";

export type UnimedNotice = {
  id: string;
  type: "info" | "success" | "error";
  title: string;
  message: string;
};

export function UnimedNoticeToast({ notice, onClose }: { notice: UnimedNotice | null; onClose: () => void }) {
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(onClose, notice.type === "error" ? 9_000 : notice.type === "info" ? 7_000 : 5_000);
    return () => window.clearTimeout(timeout);
  }, [notice, onClose]);

  if (!notice) return null;
  const Icon = notice.type === "error" ? AlertCircle : notice.type === "success" ? CheckCircle2 : Info;

  return (
    <div
      className={`${styles.toast} fixed top-20 right-4 z-[80] flex w-[min(26rem,calc(100vw-2rem))] items-start gap-3 rounded-xl border p-4 shadow-2xl ${notice.type === "error" ? "border-app-danger-border bg-app-danger-soft" : notice.type === "success" ? "border-app-success-border bg-app-success-soft" : "border-app-gold bg-app-warning-soft"}`}
      role={notice.type === "error" ? "alert" : "status"}
      aria-live={notice.type === "error" ? "assertive" : "polite"}
      aria-atomic="true"
      data-notice-id={notice.id}
    >
      <Icon
        className={`mt-0.5 size-5 shrink-0 ${notice.type === "error" ? "text-app-danger-text" : notice.type === "success" ? "text-app-lime" : "text-app-gold"}`}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-black text-app-fg">{notice.title}</p>
        <p className="mt-1 text-xs leading-5 text-app-muted">{notice.message}</p>
      </div>
      <Button
        variant="plain"
        type="button"
        onClick={onClose}
        className="grid size-8 shrink-0 place-items-center app-radius-lg text-app-muted hover:bg-black/10"
        aria-label="Fechar aviso"
      >
        <X className="size-4" aria-hidden="true" />
      </Button>
    </div>
  );
}
