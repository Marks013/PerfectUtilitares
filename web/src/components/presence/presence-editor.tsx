import { useForm, useWatch } from "react-hook-form";
import { Bell, Check, Eye, Maximize2, Monitor, Palette, PencilLine, RotateCcw, Save, Smartphone, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { slugifyPresence, type PresenceEventDetail } from "./presence-admin-model";
import { InvitationCard, invitationDate } from "./invitation-card";
import { eventInstant, invitationDraft, invitationPayload, validateInvitation, type EditorPage, type InvitationDraft } from "./presence-editor-model";
import { PresenceThemeSettings } from "./presence-theme-settings";
import { CoverEditor, TemplateLibrary } from "./invitation-customization";
import styles from "./presence-editor.module.css";
import { Button } from "@/components/ui/button";

const pages = [
  { key: "content", label: "Conteúdo", icon: PencilLine },
  { key: "design", label: "Estilo", icon: Palette },
  { key: "options", label: "Opções", icon: Bell },
] as const;

type Props = {
  detail?: PresenceEventDetail;
  duplicate?: boolean;
  busy: boolean;
  onDirty: (value: boolean) => void;
  onCancel?: () => void;
  onSave: (payload: Record<string, unknown>) => Promise<boolean>;
};

export function PresenceEditor({ detail, duplicate = false, busy: saving, onDirty, onSave, onCancel }: Props) {
  const { confirm, dialog } = useConfirm();
  const [customizing, setCustomizing] = useState(false);
  const busy = saving || customizing;
  const creating = !detail || duplicate;
  const [openedAt] = useState(Date.now);
  const saved = useMemo(() => invitationDraft(detail, duplicate, openedAt), [detail, duplicate, openedAt]);
  const form = useForm<InvitationDraft>({ defaultValues: saved });
  const draft = useWatch({ control: form.control }) as InvitationDraft;
  // What the fields were loaded from; the saved data may move on while they are being edited.
  const original = form.formState.defaultValues as InvitationDraft;
  const edited = JSON.stringify(draft) !== JSON.stringify(original);
  const [page, setPage] = useState<EditorPage>("content");
  const [issue, setIssue] = useState("");
  const [compact, setCompact] = useState(false);
  const [guestId, setGuestId] = useState("");
  const preview = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const message = useRef<HTMLParagraphElement>(null);
  const moved = JSON.stringify(saved) !== JSON.stringify(original);
  const stale = !creating && edited && moved;
  const guest = !creating && detail.guests.find(person => person.id === guestId);
  const instant = eventInstant(draft.startsAt, draft.timeZone);
  const deadline = eventInstant(draft.confirmationDeadline, draft.timeZone);

  const { reset: load } = form;
  useEffect(() => {
    if (moved && !edited) load(saved);
  }, [edited, load, moved, saved]);

  useEffect(() => {
    onDirty(edited);
  }, [edited, onDirty]);

  useEffect(() => {
    if (!edited) return;
    function warnBeforeLeaving(event: BeforeUnloadEvent) {
      event.preventDefault();
      // Obsoleto, mas é o que faz Chrome e Edge anteriores ao 119 (ainda aceitos pelo Next) avisarem antes de sair.
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [edited]);

  function change(fields: Partial<InvitationDraft>) {
    form.setValues(values => ({ ...values, ...fields }));
    setIssue("");
  }

  function reset() {
    form.reset(saved);
    setIssue("");
    onDirty(false);
  }

  async function save() {
    if (busy || stale) return;
    const validation = validateInvitation(draft);
    if (validation) {
      setPage(validation.page);
      setIssue(validation.message);
      requestAnimationFrame(() => message.current?.focus());
      return;
    }
    const payload = invitationPayload(draft, creating ? undefined : saved);
    // The saved data arrives with the refresh, so the fields just stop counting as edited.
    if (await onSave(payload)) {
      form.reset(draft);
      onDirty(false);
    }
  }

  function expandPreview() {
    preview.current?.showModal();
    setExpanded(true);
  }

  const card = (
    <>
      <InvitationCard preview event={{ ...draft, startsAt: instant ?? "" }} guestName={guest ? guest.name : "convidado"} />
      {deadline && <p className={styles.deadline}>Confirme até {invitationDate(deadline, draft.timeZone)}.</p>}
    </>
  );

  return (
    <div className={styles.studio}>
      {dialog}
      <form
        className={styles.controls}
        aria-label={creating ? "Novo evento" : "Editar convite"}
        onSubmit={event => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset className={styles.tabs} aria-label="Personalização" disabled={busy}>
          {pages.map(({ key, label, icon: Icon }) => (
            <Button variant="plain" key={key} type="button" aria-pressed={page === key} onClick={() => setPage(key)}>
              <Icon aria-hidden="true" />
              {label}
            </Button>
          ))}
          <Button variant="plain" type="button" className={styles.jump} onClick={expandPreview}>
            <Eye aria-hidden="true" />
            Prévia
          </Button>
        </fieldset>
        <fieldset className={styles.fields} disabled={busy}>
          {duplicate && (
            <p className={styles.note}>A cópia usa o texto, o local e o estilo. Confira as novas datas. A lista de convidados e os presentes começam vazios.</p>
          )}
          {page === "content" && (
            <>
              <label>
                Nome do evento
                <input
                  name="title"
                  maxLength={120}
                  value={draft.title}
                  onChange={e => change({ title: e.target.value })}
                  placeholder="Ex. Casamento de Laura e Miguel"
                />
              </label>
              <label>
                Saudação
                <input
                  maxLength={80}
                  value={draft.theme.welcomeTitle ?? ""}
                  onChange={e => change({ theme: { ...draft.theme, welcomeTitle: e.target.value || null } })}
                  placeholder="Você é nosso convidado"
                />
              </label>
              <label>
                Mensagem do convite
                <textarea
                  rows={3}
                  maxLength={2000}
                  value={draft.description}
                  onChange={e => change({ description: e.target.value })}
                  placeholder="Escreva algumas palavras para receber seus convidados."
                />
              </label>
              <div className={styles.dates}>
                <label>
                  Data e hora do evento
                  <input type="datetime-local" value={draft.startsAt} onChange={e => change({ startsAt: e.target.value })} />
                </label>
                <label>
                  Confirmar até
                  <input type="datetime-local" value={draft.confirmationDeadline} onChange={e => change({ confirmationDeadline: e.target.value })} />
                </label>
              </div>
              <p className={styles.hint}>
                Horários de {draft.timeZone === "America/Sao_Paulo" ? "São Paulo" : draft.timeZone.split("/").pop()?.replaceAll("_", " ")}.
              </p>
              <label>
                Local
                <input maxLength={160} value={draft.venueName} onChange={e => change({ venueName: e.target.value })} placeholder="Nome do espaço" />
              </label>
              <label>
                Endereço
                <input maxLength={300} value={draft.venueAddress} onChange={e => change({ venueAddress: e.target.value })} placeholder="Rua, número e cidade" />
              </label>
              <label>
                Assinatura
                <input
                  maxLength={100}
                  value={draft.theme.signature ?? ""}
                  onChange={e => change({ theme: { ...draft.theme, signature: e.target.value } })}
                  placeholder="Com carinho, Laura e Miguel"
                />
              </label>
            </>
          )}
          {page === "design" && (
            <>
              <TemplateLibrary draft={draft} change={change} pending={setCustomizing} />
              <PresenceThemeSettings theme={draft.theme} onChange={theme => change({ theme })} />
              <CoverEditor theme={draft.theme} onChange={theme => change({ theme })} pending={setCustomizing} />
            </>
          )}
          {page === "options" && (
            <>
              <label>
                Traje sugerido
                <input
                  maxLength={90}
                  value={draft.theme.dressCode ?? ""}
                  onChange={e => change({ theme: { ...draft.theme, dressCode: e.target.value } })}
                  placeholder="Ex. Esporte fino"
                />
              </label>
              <label>
                Como chegar
                <textarea
                  rows={2}
                  maxLength={300}
                  value={draft.theme.directions ?? ""}
                  onChange={e => change({ theme: { ...draft.theme, directions: e.target.value } })}
                  placeholder="Ponto de referência, portaria ou estacionamento"
                />
              </label>
              <label className={styles.toggle}>
                <input
                  type="checkbox"
                  checked={Boolean(draft.theme.showMap)}
                  onChange={e => change({ theme: { ...draft.theme, showMap: e.target.checked } })}
                />
                Mostrar endereço no Google Maps
              </label>
              <p className={styles.hint}>O mapa abre quando o convidado toca no link. Use o endereço completo em Conteúdo.</p>
              <label className={styles.toggle}>
                <input
                  type="checkbox"
                  checked={draft.theme.whatsappPhone !== undefined}
                  onChange={e => change({ theme: { ...draft.theme, whatsappPhone: e.target.checked ? "55" : undefined } })}
                />
                Oferecer confirmação pelo WhatsApp
              </label>
              {draft.theme.whatsappPhone !== undefined && (
                <>
                  <label>
                    WhatsApp do organizador
                    <input
                      type="tel"
                      maxLength={24}
                      inputMode="tel"
                      value={draft.theme.whatsappPhone}
                      placeholder="55 44 99999 0000"
                      onChange={e => change({ theme: { ...draft.theme, whatsappPhone: e.target.value.replace(/\D/g, "").slice(0, 15) } })}
                    />
                  </label>
                  <p className={styles.hint}>
                    Inclua o código do país e o DDD. Os convidados verão este número. A resposta fica registrada no site antes de abrir o WhatsApp.
                  </p>
                </>
              )}
              <label>
                Endereço curto
                <input
                  maxLength={80}
                  value={draft.eventSlug}
                  placeholder={slugifyPresence(draft.title) || "gerado-pelo-nome"}
                  onChange={e => change({ eventSlug: e.target.value })}
                  onBlur={() => change({ eventSlug: slugifyPresence(draft.eventSlug) })}
                />
              </label>
              {!creating && draft.eventSlug !== saved.eventSlug && (
                <p className={styles.note}>Ao mudar o endereço, os links diretos antigos podem parar de abrir. Confira os links antes de divulgar.</p>
              )}
              <label>
                Enviar lembrete em
                <input type="datetime-local" value={draft.reminderAt} onChange={e => change({ reminderAt: e.target.value })} />
              </label>
              <p className={styles.hint}>
                Opcional. Apenas convidados com e-mail que ainda não responderam.
                {!creating && detail.reminderProcessedAt ? " O lembrete anterior já foi processado." : ""}
              </p>
              <label>
                Manter dados até
                <input type="datetime-local" value={draft.retentionUntil} onChange={e => change({ retentionUntil: e.target.value })} />
              </label>
              <p className={styles.hint}>A limpeza automática só ocorre após o arquivamento do evento.</p>
            </>
          )}
        </fieldset>
        <div className={styles.footer} data-editing={edited || creating}>
          {stale && <p role="alert">Os dados salvos mudaram durante a edição. Confira suas anotações e use “Recarregar” para abrir a versão atual.</p>}
          {issue && (
            <p role="alert" ref={message} tabIndex={-1}>
              {issue}
            </p>
          )}
          {edited && (
            <Button
              variant="plain"
              type="button"
              className={styles.undo}
              disabled={busy}
              onClick={async () => {
                if (
                  await confirm("Descartar suas alterações e voltar aos dados salvos?", {
                    title: "Descartar alterações?",
                    confirmLabel: "Descartar",
                    danger: true,
                  })
                )
                  reset();
              }}
            >
              <RotateCcw aria-hidden="true" />
              {stale ? "Recarregar" : "Desfazer"}
            </Button>
          )}
          {onCancel && (
            <Button variant="plain" type="button" disabled={busy} onClick={onCancel}>
              Cancelar
            </Button>
          )}
          <Button variant="plain" className={styles.save} type="submit" disabled={busy || Boolean(stale) || (!creating && !edited)}>
            {!creating && !edited ? <Check aria-hidden="true" /> : <Save aria-hidden="true" />}
            {saving ? "Salvando…" : customizing ? "Aguarde…" : creating ? "Criar evento" : edited ? "Salvar alterações" : "Salvo"}
          </Button>
        </div>
      </form>
      <section className={styles.preview} aria-label="Prévia do convite">
        <div className={styles.toolbar}>
          <strong>Prévia</strong>
          <div className={styles.sizes}>
            <Button variant="plain" type="button" aria-label="Prévia ampla" aria-pressed={!compact} onClick={() => setCompact(false)}>
              <Monitor aria-hidden="true" />
            </Button>
            <Button variant="plain" type="button" aria-label="Prévia no celular" aria-pressed={compact} onClick={() => setCompact(true)}>
              <Smartphone aria-hidden="true" />
            </Button>
            <Button variant="plain" type="button" aria-label="Ampliar prévia" title="Ampliar prévia" onClick={expandPreview}>
              <Maximize2 aria-hidden="true" />
            </Button>
          </div>
          {!creating && detail.guests.length > 0 && (
            <select aria-label="Visualizar como" value={guest ? guest.id : ""} onChange={e => setGuestId(e.target.value)}>
              <option value="">Convidado de exemplo</option>
              {detail.guests.map(person => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className={styles.canvas} data-compact={compact}>
          {card}
        </div>
      </section>
      <Dialog ref={preview} className={styles.expanded} aria-label="Prévia ampliada" onClose={() => setExpanded(false)}>
        <div className={styles.dialogBar}>
          <strong>Prévia do convite</strong>
          <Button variant="plain" type="button" onClick={() => preview.current?.close()}>
            <X aria-hidden="true" />
            Fechar
          </Button>
        </div>
        {expanded && <div className={styles.sheet}>{card}</div>}
      </Dialog>
    </div>
  );
}
