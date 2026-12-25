"use client";

import { useFormStatus } from "react-dom";
import styles from "@/components/auth/portal-auth.module.css";

export function LoginSubmitButton() {
  const { pending } = useFormStatus();

  return (
    <button className={styles.action} disabled={pending} type="submit">
      {pending ? "Entrando..." : "Entrar"}
    </button>
  );
}
