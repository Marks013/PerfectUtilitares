"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Clipboard, Download, Link2, Mail, Pencil, Plus, QrCode, Save, Search, Send, Trash2, Users } from "lucide-react";
import { useForm } from "react-hook-form";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { invitationQrGraphic } from "./invitation-qr";
import { deliveryLabel, rsvpLabel, type PresenceEventDetail, type RsvpStatus } from "./presence-admin-model";
import styles from "./presence-guest-manager.module.css";
import { Button } from "@/components/ui/button";

type Guest = PresenceEventDetail["guests"][number];
type GuestAction = "reset" | "decline" | "link" | "delete";
export type GuestValues = { name: string; email: string; guestSlug: string };

type PresenceGuestManagerProps = {
  detail: PresenceEventDetail;
  busy: string | null;
  latestLink: string | null;
  onCreate: (values: GuestValues, onCreated: () => void) => Promise<void>;
  onSave: (id: string, values: GuestValues) => Promise<void>;
  onAction: (id: string, action: GuestAction) => Promise<void>;
  onSend: (ids: string[]) => Promise<void>;
  onRetry: (id: string) => Promise<void>;
};

const MAX_DELIVERY_BATCH_SIZE = 50;
const deliveryDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });

function searchText(value: string) {
  return value.toLocaleLowerCase("pt-BR").normalize("NFD").replace(/\p{M}/gu, "");
}

function ConfirmAction({
  trigger,
  title,
  description,
  label,
  onConfirm,
}: {
  trigger: ReactNode;
  title: string;
  description: ReactNode;
  label: string;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{label}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** New guests clear the fields once created; saved guests are remounted when the server values change. */
function GuestForm({
  guest,
  busy,
  label,
  icon,
  onSubmit,
}: {
  guest?: Guest;
  busy: boolean;
  label: string;
  icon: ReactNode;
  /** `clear` empties the fields; only the form that creates uses it. */
  onSubmit: (values: GuestValues, clear: () => void) => Promise<void>;
}) {
  const { register, handleSubmit, reset } = useForm<GuestValues>({
    defaultValues: { name: guest?.name ?? "", email: guest?.email ?? "", guestSlug: guest?.guestSlug ?? "" },
  });
  return (
    <form className={styles.form} onSubmit={handleSubmit(values => onSubmit(values, () => reset()))}>
      <label>
        Nome
        <input {...register("name")} required maxLength={120} />
      </label>
      <label>
        E-mail (opcional)
        <input {...register("email")} type="email" maxLength={254} />
      </label>
      <label>
        Identificação do link
        <input {...register("guestSlug")} required={Boolean(guest)} maxLength={80} placeholder={guest ? undefined : "Gerada pelo nome"} />
      </label>
      <Button variant="plain" type="submit" className={styles.primary} disabled={busy}>
        {icon} {label}
      </Button>
    </form>
  );
}

function PrivateLink({ link }: { link: string }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState("");
  const qr = useMemo(() => invitationQrGraphic(link), [link]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setFeedback("Link copiado.");
    } catch {
      inputRef.current?.focus();
      inputRef.current?.select();
      setFeedback("Link selecionado. Use o comando de copiar do seu dispositivo.");
    }
  }

  return (
    <div className={styles.linkBox}>
      <p className={styles.linkTitle}>Link privado pronto</p>
      <p className={styles.secondaryText}>Copie agora e compartilhe apenas com o convidado.</p>
      <div className={styles.linkControls}>
        <input
          ref={inputRef}
          aria-label="Link privado do convite"
          readOnly
          spellCheck={false}
          autoComplete="off"
          value={link}
          onFocus={event => event.currentTarget.select()}
        />
        <Button variant="plain" type="button" className={styles.button} onClick={() => void copyLink()}>
          <Clipboard aria-hidden="true" /> Copiar link
        </Button>
      </div>
      <p role="status" className={styles.secondaryText}>
        {feedback}
      </p>
      {qr ? (
        <details className={styles.qr}>
          <summary className={styles.button}>
            <QrCode aria-hidden="true" /> QR do convite
            <ChevronDown aria-hidden="true" className={styles.chevron} />
          </summary>
          <div className={styles.qrPreview}>
            <svg viewBox={`0 0 ${qr.size} ${qr.size}`} shapeRendering="crispEdges" role="img" aria-label="QR Code do link privado do convite">
              <rect width={qr.size} height={qr.size} fill="#fff" />
              <path d={qr.path} fill="#000" />
            </svg>
            <a className={styles.button} href={qr.downloadUrl} download="qr-convite.svg">
              <Download aria-hidden="true" /> Baixar QR (SVG)
            </a>
          </div>
        </details>
      ) : (
        <p className={styles.secondaryText}>QR indisponível para este endereço. Use “Copiar link” para compartilhar.</p>
      )}
    </div>
  );
}

export function PresenceGuestManager({ detail, busy, latestLink, onCreate, onSave, onAction, onSend, onRetry }: PresenceGuestManagerProps) {
  const id = useId();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<RsvpStatus | "ALL">("ALL");
  const [selection, setSelection] = useState<string[]>([]);
  const [includeResponded, setIncludeResponded] = useState(false);
  const mutating = busy !== null;
  const expired = Date.parse(detail.confirmationDeadline) < Date.now();
  const published = detail.status === "PUBLISHED" && !expired;
  const term = searchText(search.trim());
  const visibleGuests = detail.guests.filter(
    guest =>
      (filter === "ALL" || filter === guest.rsvpStatus) && [guest.name, guest.email ?? "", guest.guestSlug].some(value => searchText(value).includes(term)),
  );
  const emailGuests = visibleGuests.filter(guest => guest.email);
  const eligibleIds = emailGuests.filter(guest => includeResponded || guest.rsvpStatus === "PENDING").map(guest => guest.id);
  const eligibleSet = new Set(eligibleIds);
  const selectedIds = selection.filter(guestId => eligibleSet.has(guestId));

  return (
    <div className={styles.manager}>
      <section className={styles.panel} aria-labelledby={`${id}-create`}>
        <div className={styles.heading}>
          <Plus aria-hidden="true" />
          <h2 id={`${id}-create`}>Adicionar convidado</h2>
        </div>
        <GuestForm
          busy={mutating}
          icon={<Plus aria-hidden="true" />}
          label={busy === "guest-create" ? "Gerando convite…" : "Gerar convite"}
          onSubmit={onCreate}
        />
        {latestLink ? <PrivateLink key={latestLink} link={latestLink} /> : null}
      </section>

      <section className={styles.panel} aria-labelledby={`${id}-list`}>
        <div className={styles.heading}>
          <Users aria-hidden="true" />
          <h2 id={`${id}-list`}>Lista de convidados</h2>
          <span className={styles.count}>
            {visibleGuests.length} de {detail.guests.length}
          </span>
        </div>
        {detail.guests.length > 0 ? (
          <p className={styles.qrHint}>
            Para gerar um novo QR individual, abra “Editar convite” na pessoa desejada e selecione “Renovar link”. A renovação invalida o link e o QR
            anteriores.
          </p>
        ) : null}
        <div className={styles.filters}>
          <label className={styles.search}>
            <span className="sr-only">Buscar convidado</span>
            <Search aria-hidden="true" />
            <input
              type="search"
              value={search}
              placeholder="Buscar por nome, e-mail ou identificação"
              onChange={event => {
                setSearch(event.target.value);
                setSelection([]);
              }}
            />
          </label>
          <label>
            <span className="sr-only">Filtrar respostas</span>
            <select
              value={filter}
              onChange={event => {
                setFilter(event.target.value as typeof filter);
                setSelection([]);
              }}
            >
              <option value="ALL">Todas as respostas</option>
              <option value="PENDING">Aguardando resposta</option>
              <option value="CONFIRMED">Confirmados</option>
              <option value="DECLINED">Não participarão</option>
            </select>
          </label>
        </div>
        {published && emailGuests.length > 0 ? (
          <div className={styles.batch}>
            <div className={styles.batchOptions}>
              {emailGuests.some(guest => guest.rsvpStatus !== "PENDING") ? (
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={includeResponded}
                    disabled={mutating}
                    onChange={event => {
                      setIncludeResponded(event.target.checked);
                      setSelection([]);
                    }}
                  />
                  Incluir quem já respondeu
                </label>
              ) : null}
              {selectedIds.length > 0 ? (
                <Button variant="plain" type="button" className={styles.button} disabled={mutating} onClick={() => setSelection([])}>
                  Limpar seleção
                </Button>
              ) : (
                <Button
                  variant="plain"
                  type="button"
                  className={styles.button}
                  disabled={mutating || !eligibleIds.length}
                  onClick={() => setSelection(eligibleIds.slice(0, MAX_DELIVERY_BATCH_SIZE))}
                >
                  {eligibleIds.length > MAX_DELIVERY_BATCH_SIZE
                    ? `Selecionar os primeiros ${MAX_DELIVERY_BATCH_SIZE}`
                    : includeResponded
                      ? "Selecionar com e-mail"
                      : "Selecionar pendentes com e-mail"}
                </Button>
              )}
              <span className={styles.secondaryText} role="status">
                {selectedIds.length} de até {MAX_DELIVERY_BATCH_SIZE} selecionados
              </span>
            </div>
            <ConfirmAction
              trigger={
                <Button variant="plain" type="button" className={styles.primary} disabled={mutating || !selectedIds.length}>
                  <Send aria-hidden="true" /> {busy === "delivery-send" ? "Enviando…" : "Enviar selecionados"}
                </Button>
              }
              title="Enviar convites por e-mail?"
              description={`Destinatários selecionados: ${selectedIds.length}. O envio gera um novo link privado para cada convite enviado.`}
              label="Confirmar envio"
              onConfirm={() => {
                if (mutating || !published || !selectedIds.length) return;
                void onSend(selectedIds);
                setSelection([]);
              }}
            />
          </div>
        ) : null}
        {!published && detail.guests.some(guest => guest.email) ? (
          <p className={styles.sendHint}>
            {expired
              ? "O prazo de confirmação terminou. Ajuste a data em Convite para retomar os envios."
              : "Publique o evento para enviar os convites por e-mail."}
          </p>
        ) : null}
        {visibleGuests.length ? (
          <ul className={styles.rows}>
            {visibleGuests.map(guest => (
              <GuestRow
                key={guest.id}
                guest={guest}
                published={published}
                selectable={published && eligibleSet.has(guest.id)}
                mutating={mutating}
                selected={selectedIds.includes(guest.id)}
                selectionFull={selectedIds.length >= MAX_DELIVERY_BATCH_SIZE}
                onToggle={() => setSelection(selectedIds.includes(guest.id) ? selectedIds.filter(guestId => guestId !== guest.id) : [...selectedIds, guest.id])}
                onSave={onSave}
                onAction={onAction}
                onSend={onSend}
                onRetry={onRetry}
              />
            ))}
          </ul>
        ) : (
          <p className={styles.empty}>{detail.guests.length ? "Nenhum convite corresponde aos filtros." : "Adicione a primeira pessoa convidada."}</p>
        )}
      </section>
    </div>
  );
}

function GuestRow({
  guest,
  published,
  selectable,
  mutating,
  selected,
  selectionFull,
  onToggle,
  onSave,
  onAction,
  onSend,
  onRetry,
}: Pick<PresenceGuestManagerProps, "onSave" | "onAction" | "onSend" | "onRetry"> & {
  guest: Guest;
  published: boolean;
  selectable: boolean;
  mutating: boolean;
  selected: boolean;
  selectionFull: boolean;
  onToggle: () => void;
}) {
  const delivery = guest.deliveries[0];
  const retryable = delivery && ["FAILED", "BOUNCED", "COMPLAINED", "SUPPRESSED"].includes(delivery.status);
  const resend = delivery && ["SENT", "DELIVERED", "DELAYED"].includes(delivery.status);
  const sendLabel = retryable ? "Tentar novamente" : resend ? "Reenviar e-mail" : "Enviar e-mail";
  const eligible = published && Boolean(guest.email);

  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        {selectable ? (
          <label className={styles.selectTarget}>
            <input type="checkbox" className={styles.checkbox} checked={selected} disabled={mutating || (selectionFull && !selected)} onChange={onToggle} />
            <span className="sr-only">Selecionar convite de {guest.name}</span>
          </label>
        ) : null}
        <div className={styles.guestInfo}>
          <div className={styles.guestName}>
            <strong>{guest.name}</strong>
            <span className={styles.badge} data-status={guest.rsvpStatus}>
              {rsvpLabel[guest.rsvpStatus]}
            </span>
          </div>
          <p className={styles.secondaryText}>
            {guest.email || `/${guest.guestSlug}`}
            {guest.rsvpStatus === "CONFIRMED" ? ` · Adultos: ${guest.adultCount} · Crianças: ${guest.childCount}` : ""}
          </p>
          {delivery ? (
            <p className={styles.delivery}>
              <Mail aria-hidden="true" />
              <span>
                {deliveryLabel[delivery.status]}
                {delivery.sentAt ? ` · ${deliveryDate.format(new Date(delivery.sentAt))}` : ""}
                {delivery.attemptCount > 1 ? ` · ${delivery.attemptCount} tentativas` : ""}
              </span>
            </p>
          ) : null}
        </div>
        {eligible ? (
          <ConfirmAction
            trigger={
              <Button variant="plain" type="button" className={styles.button} disabled={mutating} aria-label={`${sendLabel} para ${guest.name}`}>
                <Mail aria-hidden="true" /> {sendLabel}
              </Button>
            }
            title="Enviar este convite por e-mail?"
            description={
              <>
                Destinatário: <strong>{guest.name}</strong>. Total: 1 convite. O envio pode substituir o link privado anterior.
              </>
            }
            label="Confirmar envio"
            onConfirm={() => {
              if (mutating || !eligible) return;
              if (retryable && delivery) {
                void onRetry(delivery.id);
              } else {
                void onSend([guest.id]);
              }
            }}
          />
        ) : null}
      </div>
      <details className={styles.edit}>
        <summary>
          <Pencil aria-hidden="true" /> Editar convite
          <ChevronDown aria-hidden="true" className={styles.chevron} />
        </summary>
        <GuestForm
          key={JSON.stringify([guest.name, guest.email, guest.guestSlug])}
          guest={guest}
          busy={mutating}
          icon={<Save aria-hidden="true" />}
          label="Salvar convite"
          onSubmit={values => onSave(guest.id, values)}
        />
        <div className={styles.actions}>
          <Button variant="plain" type="button" className={styles.button} onClick={() => void onAction(guest.id, "reset")} disabled={mutating}>
            Aguardar resposta
          </Button>
          <Button variant="plain" type="button" className={styles.button} onClick={() => void onAction(guest.id, "decline")} disabled={mutating}>
            Não participará
          </Button>
          <ConfirmAction
            trigger={
              <Button variant="plain" type="button" className={styles.button} disabled={mutating}>
                <Link2 aria-hidden="true" /> Renovar link
              </Button>
            }
            title="Renovar o link privado?"
            description={
              <>
                O link anterior de <strong>{guest.name}</strong> perderá a validade.
              </>
            }
            label="Renovar link"
            onConfirm={() => void onAction(guest.id, "link")}
          />
          <ConfirmAction
            trigger={
              <Button variant="plain" type="button" className={`${styles.button} ${styles.danger}`} disabled={mutating}>
                <Trash2 aria-hidden="true" /> Excluir convite
              </Button>
            }
            title="Excluir convite?"
            description={
              <>
                O acesso de <strong>{guest.name}</strong> e suas reservas serão removidos.
              </>
            }
            label="Excluir convite"
            onConfirm={() => void onAction(guest.id, "delete")}
          />
        </div>
      </details>
    </li>
  );
}
