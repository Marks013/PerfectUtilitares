import { useState } from "react";

/** Colaborador que a grade mostra sozinho depois de um aviso ou botão de outra aba. */
export const useRosterFocus = () => useState<string | null>(null);
