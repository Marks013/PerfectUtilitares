import { clientErrorMessage } from "@/lib/api/client-error-message";
import { Camera, Focus, FolderHeart, RefreshCw, Save, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { applyTemplate, templateData, templateWrite, type InvitationTemplate } from "@/lib/presence/invitation-template";
import { presenceApi, type PresenceTheme } from "./presence-admin-model";
import type { InvitationDraft } from "./presence-editor-model";
import styles from "./presence-editor.module.css";

type Operation = { pending: (busy: boolean) => void };
const modelsUrl = "/api/admin/presencas/modelos";

export function CoverEditor({ theme, onChange, pending }: Operation & {
  theme: PresenceTheme;
  onChange: (value: PresenceTheme) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [recentPhoto, setRecentPhoto] = useState(theme.coverPhotoId);

  function selectPhoto(id?: string) {
    onChange({ ...theme, coverPhotoId: id, focusX: undefined, focusY: undefined, zoom: undefined });
    setMessage(id ? "Foto na prévia. Salve o convite ou um modelo para mantê-la." : "");
    setError("");
  }

  async function upload(file: File) {
    setMessage("");
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 6 * 1024 * 1024 || !file.size) {
      setError("Escolha uma foto JPG, PNG ou WebP de até 6 MB.");
      return;
    }
    pending(true);
    setMessage("Preparando a foto…");
    setError("");
    try {
      const response = await fetch("/api/admin/presencas/capas", {
        method: "POST", headers: { "Content-Type": file.type }, body: file, cache: "no-store",
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || typeof data?.id !== "string") {
        setError(data?.error?.message ?? "Não foi possível enviar esta foto. Tente uma imagem menor.");
        setMessage("");
        return;
      }
      setRecentPhoto(data.id);
      selectPhoto(data.id);
    } catch {
      setMessage("");
      setError("A conexão foi interrompida. A capa anterior foi mantida.");
    } finally {
      pending(false);
    }
  }

  return (
    <section className={styles.panel} aria-label="Foto de capa">
      <div className={styles.row}>
        <input ref={input} hidden type="file" accept="image/jpeg,image/png,image/webp" aria-label="Arquivo de capa"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void upload(file);
          }} />
        <button type="button" onClick={() => input.current?.click()}><Camera aria-hidden="true" />
          {theme.coverPhotoId ? "Trocar foto" : "Enviar minha foto"}
        </button>
        {theme.coverPhotoId
          ? <button type="button" onClick={() => selectPhoto()}>Voltar à capa anterior</button>
          : recentPhoto && <button type="button" onClick={() => selectPhoto(recentPhoto)}>Usar minha foto</button>}
      </div>
      <p className={styles.note}>JPG, PNG ou WebP, até 6 MB. A imagem ficará visível para os convidados e a administração da empresa.</p>
      {message && <p role="status" className={styles.note}>{message}</p>}
      {error && <p role="alert">{error}</p>}
      {(theme.coverPhotoId || theme.cover !== "NONE") && (
        <details className={styles.disclosure} key={theme.coverPhotoId ?? theme.cover} open={Boolean(theme.coverPhotoId)}>
          <summary><Focus aria-hidden="true" />Ajustar enquadramento</summary>
          <div className={styles.panelBody}>
            {([
              ["zoom", "Ampliação", 100, 250, 100],
              ["focusX", "Posição horizontal", 0, 100, 55],
              ["focusY", "Posição vertical", 0, 100, 58],
            ] as const).map(([key, label, min, max, fallback]) => (
              <label key={key}>
                <span className={styles.value}>{label} <span>{theme[key] ?? fallback}%</span></span>
                <input type="range" aria-label={label} min={min} max={max} value={theme[key] ?? fallback}
                  onChange={(event) => onChange({ ...theme, [key]: event.target.valueAsNumber })} />
              </label>
            ))}
            <p className={styles.note}>Amplie a imagem para deslocá-la em todas as direções.</p>
            <button type="button" onClick={() => onChange({ ...theme, zoom: undefined, focusX: undefined, focusY: undefined })}>
              Restaurar enquadramento
            </button>
          </div>
        </details>
      )}
    </section>
  );
}

export function TemplateLibrary({ draft, change, pending }: Operation & {
  draft: InvitationDraft;
  change: (value: Partial<InvitationDraft>) => void;
}) {
  const { confirm, dialog } = useConfirm();
  const [models, setModels] = useState<InvitationTemplate[] | null>(null);
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [content, setContent] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const active = models?.find((model) => model.id === selected);

  function select(model?: InvitationTemplate) {
    setSelected(model?.id ?? "");
    setName(model?.name ?? "");
    setContent(Boolean(model?.content));
    setError("");
    setNote("");
  }

  async function work(action: "load" | "save" | "replace" | "delete") {
    if ((action === "replace" || action === "delete") && !active) return;
    if (action === "delete" && !(await confirm("Excluir o modelo da empresa? Os convites já criados serão mantidos.", { title: "Excluir modelo?", confirmLabel: "Excluir modelo", danger: true }))) return;
    if (action === "replace" && !(await confirm("Substituir o modelo pelo convite em edição? Os demais eventos serão mantidos.", { title: "Substituir modelo?", confirmLabel: "Substituir" }))) return;
    pending(true);
    setError("");
    setNote("");
    try {
      const identity = active && { id: active.id, updatedAt: active.updatedAt };
      if (action === "load") {
        setModels(await presenceApi<InvitationTemplate[]>(modelsUrl));
        select();
      } else if (action === "delete") {
        await presenceApi(modelsUrl, { method: "DELETE", body: JSON.stringify(identity) });
        setModels((models ?? []).filter((model) => model.id !== selected));
        select();
        setNote("Modelo excluído.");
      } else {
        const data = templateWrite.safeParse(templateData(draft, name, content));
        if (!data.success) {
          setError(name.trim().length < 2 ? "Dê ao modelo um nome com pelo menos duas letras." : "Confira os textos e o telefone do convite antes de salvar o modelo.");
          return;
        }
        const replace = action === "replace";
        const saved = await presenceApi<InvitationTemplate>(modelsUrl, {
          method: replace ? "PATCH" : "POST",
          body: JSON.stringify(replace ? { ...data.data, ...identity } : data.data),
        });
        setModels([saved, ...(models ?? []).filter((model) => model.id !== saved.id)]);
        select(saved);
        setNote("Modelo salvo na biblioteca da empresa. O evento continua em edição.");
      }
    } catch (reason) {
      setError(clientErrorMessage(reason, "Não foi possível acessar seus modelos. Atualize a lista."));
    } finally {
      pending(false);
    }
  }

  return (
    <details className={styles.disclosure}
      onToggle={(event) => { if (event.currentTarget.open && !models && !error) void work("load"); }}>
      <summary><FolderHeart aria-hidden="true" />Meus modelos</summary>
      {dialog}
      <div className={styles.panelBody}>
        <p className={styles.note}>A biblioteca é compartilhada com administradores da sua empresa. Datas, respostas, convidados e presentes ficam fora do modelo.</p>
        <div className={styles.row}>
          <select aria-label="Modelo salvo" value={selected} onChange={(event) => select(models?.find((model) => model.id === event.target.value))}>
            <option value="">Novo modelo</option>
            {models?.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </select>
          <button type="button" aria-label="Atualizar modelos" title="Atualizar modelos" onClick={() => void work("load")}><RefreshCw aria-hidden="true" /></button>
        </div>
        {active && (
          <div className={styles.row}>
            <button type="button" onClick={async () => {
              if (active.content && !(await confirm("Substituir o visual, os textos, o endereço e o contato deste convite pelos dados do modelo?", { title: "Aplicar modelo?", confirmLabel: "Aplicar modelo" }))) return;
              change(applyTemplate(draft.theme, active));
              setNote("Modelo aplicado à prévia. Salve o convite para confirmar.");
            }}>{active.content ? "Usar visual e textos" : "Aplicar visual"}</button>
            <button type="button" onClick={() => void work("delete")}><Trash2 aria-hidden="true" />Excluir modelo</button>
          </div>
        )}
        <label>Nome do modelo<input value={name} maxLength={60} placeholder="Ex. Jardim ao entardecer"
          onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
          onChange={(event) => setName(event.target.value)} /></label>
        <label className={styles.toggle}>
          <input type="checkbox" checked={content} onChange={(event) => setContent(event.target.checked)} />
          Incluir textos, local e contato do WhatsApp
        </label>
        <p className={styles.note}>O visual inclui a foto e o enquadramento. Escolha um nome diferente para salvar outra versão.</p>
        <div className={styles.row}>
          <button type="button" onClick={() => void work("save")}><Save aria-hidden="true" />Salvar como novo modelo</button>
          {active && <button type="button" onClick={() => void work("replace")}>Atualizar este modelo</button>}
        </div>
        {note && <p className={styles.note} role="status">{note}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </details>
  );
}
