"use client";

import { useEffect, useRef } from "react";
import { useFormStatus } from "react-dom";

export function LoginError({ message }: { message: string }) {
  const summary = useRef<HTMLDivElement>(null);
  const { pending } = useFormStatus();
  useEffect(() => { if (!pending) summary.current?.focus(); }, [pending]);

  return (
    <div
      id="login-error"
      ref={summary}
      tabIndex={-1}
      role="alert"
      className="mt-4 app-radius-md border app-border-danger app-bg-danger-soft px-3 py-2 text-sm app-text-danger focus:outline-2 focus:outline-offset-2"
    >
      {message}
    </div>
  );
}
