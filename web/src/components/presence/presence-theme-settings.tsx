import { Check } from "lucide-react";
import Image from "next/image";
import { presenceCover, presenceCoverOptions } from "@/lib/presence/cover";
import type { PresenceTheme } from "./presence-admin-model";
import { applyDesign, invitationDesigns } from "./presence-editor-model";
import { invitationAccents } from "./invitation-card";
import styles from "./presence-editor.module.css";
import { Button } from "@/components/ui/button";

type Props = {
  theme: PresenceTheme;
  onChange: (theme: PresenceTheme) => void;
};

export function PresenceThemeSettings({ theme, onChange }: Props) {
  return (
    <>
      <fieldset>
        <legend>Modelos</legend>
        <div className={styles.gallery}>
          {invitationDesigns.map(design => {
            const cover = presenceCover(design.cover);
            const selected =
              !theme.coverPhotoId &&
              theme.cover === design.cover &&
              theme.preset === design.preset &&
              theme.accent === design.accent &&
              theme.typography === design.typography &&
              theme.layout === design.layout &&
              theme.alignment === design.alignment;
            return (
              <Button variant="plain" key={design.name} type="button" aria-pressed={selected} onClick={() => onChange(applyDesign(theme, design))}>
                <span className={styles.thumb}>
                  {cover.image ? <Image src={cover.image} alt="" fill sizes="160px" /> : <i aria-hidden="true">Aa</i>}
                  {selected && <Check aria-hidden="true" />}
                </span>
                {design.name}
              </Button>
            );
          })}
        </div>
      </fieldset>
      <fieldset>
        <legend>Cor de destaque</legend>
        <div className={styles.colors}>
          {(Object.keys(invitationAccents) as PresenceTheme["accent"][]).map(key => (
            <Button variant="plain" type="button" key={key} aria-pressed={theme.accent === key} onClick={() => onChange({ ...theme, accent: key })}>
              <span style={{ backgroundColor: invitationAccents[key].color }}>{theme.accent === key && <Check aria-hidden="true" />}</span>
              {invitationAccents[key].label}
            </Button>
          ))}
        </div>
      </fieldset>
      <div className={styles.pairs}>
        <label>
          Capa
          <select
            value={theme.coverPhotoId ? "CUSTOM" : theme.cover}
            onChange={e =>
              onChange({
                ...theme,
                cover: e.target.value as PresenceTheme["cover"],
                coverPhotoId: undefined,
                focusX: undefined,
                focusY: undefined,
                zoom: undefined,
              })
            }
          >
            {theme.coverPhotoId && <option value="CUSTOM">Minha foto</option>}
            {presenceCoverOptions.map(cover => (
              <option key={cover.value} value={cover.value}>
                {cover.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Fundo
          <select value={theme.preset} onChange={e => onChange({ ...theme, preset: e.target.value as PresenceTheme["preset"] })}>
            <option value="CELEBRATION">Pêssego</option>
            <option value="ELEGANT">Marfim</option>
            <option value="GARDEN">Sálvia</option>
            <option value="NIGHT">Noite</option>
          </select>
        </label>
        {(theme.coverPhotoId || theme.cover !== "NONE") && (
          <label>
            Composição
            <select value={theme.layout ?? "POSTER"} onChange={e => onChange({ ...theme, layout: e.target.value as PresenceTheme["layout"] })}>
              <option value="POSTER">Sobre a foto</option>
              <option value="POSTCARD">Cartão</option>
              <option value="PORTRAIT">Arco</option>
            </select>
          </label>
        )}
        <label>
          Letra do título
          <select value={theme.typography ?? "CLASSIC"} onChange={e => onChange({ ...theme, typography: e.target.value as PresenceTheme["typography"] })}>
            <option value="CLASSIC">Clássica</option>
            <option value="ITALIC">Itálica</option>
            <option value="MODERN">Moderna</option>
          </select>
        </label>
        <label>
          Alinhamento
          <select value={theme.alignment ?? "LEFT"} onChange={e => onChange({ ...theme, alignment: e.target.value as PresenceTheme["alignment"] })}>
            <option value="LEFT">À esquerda</option>
            <option value="CENTER">Centralizado</option>
          </select>
        </label>
      </div>
    </>
  );
}
