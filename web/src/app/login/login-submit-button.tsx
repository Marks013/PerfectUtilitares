"use client";

import { useFormStatus } from "react-dom";
import styles from "@/components/portal-auth.module.css";
import { Button } from "@/components/ui/button";

export function LoginSubmitButton() {
  const { pending } = useFormStatus();

  return (
    <Button variant="plain" className={styles.action} disabled={pending} type="submit">
      {pending ? "Entrando..." : "Entrar"}
    </Button>
  );
}
