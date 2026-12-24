import { buttonStyle } from "@/components/ui/button";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "./styles/layout.module.css";

export const controlClass = formStyles.control;
// Aparências para links e demais elementos que se parecem com botão.
export const buttonClass = buttonStyle();
export const primaryClass = buttonStyle("primary");
// O nome "ui-panel" é um gancho estável: regras de outros módulos o usam para ajustar o painel no contexto delas.
export const panelClass = `${layoutStyles.panel} ui-panel`;

export { Check, Field } from "@/components/ui/field";
