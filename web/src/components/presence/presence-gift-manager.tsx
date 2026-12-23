"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { ChevronDown, ChevronUp, Eye, EyeOff, FolderOpen, Gift, Pencil, Plus, RotateCcw, Search, Trash2 } from "lucide-react";
import { type SubmitEvent, useRef, useState } from "react";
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
import { type PresenceEventDetail, type PresenceGiftAdmin, presenceApi } from "./presence-admin-model";
import styles from "./presence-gift-manager.module.css";

const categoryEmojiOptions = [
  ["🏠", "Casa"],
  ["🏡", "Lar"],
  ["🏢", "Apartamento"],
  ["🍳", "Cozinha"],
  ["🧑‍🍳", "Cozinha gourmet"],
  ["🛋️", "Sala"],
  ["📺", "Sala de TV"],
  ["🍽️", "Sala de jantar"],
  ["🛏️", "Quarto"],
  ["👗", "Closet"],
  ["🛁", "Banheiro"],
  ["🧺", "Lavanderia"],
  ["🧹", "Limpeza"],
  ["💻", "Escritório"],
  ["📚", "Biblioteca"],
  ["🧸", "Quarto infantil"],
  ["👶", "Bebê"],
  ["🎮", "Lazer"],
  ["🎉", "Festa"],
  ["🧰", "Ferramentas"],
  ["🚗", "Garagem"],
  ["🏊", "Piscina"],
  ["🍖", "Churrasqueira"],
  ["🌻", "Jardim"],
  ["🌿", "Área externa"],
  ["🐾", "Animais"],
  ["✈️", "Viagem"],
  ["💝", "Cotas especiais"],
  ["✨", "Outros"],
] as const;

const giftEmojiOptions = [
  ["🎁", "Presente"],
  ["🎀", "Lembrança"],
  ["💝", "Presente especial"],
  ["🍽️", "Mesa"],
  ["🍴", "Talheres"],
  ["🥄", "Utensílios"],
  ["🥣", "Tigelas"],
  ["🍲", "Panelas"],
  ["🥘", "Frigideira"],
  ["🫖", "Bule"],
  ["🍷", "Taças"],
  ["🥂", "Brinde"],
  ["🥃", "Copos"],
  ["☕", "Café"],
  ["🍳", "Cozinha"],
  ["🔪", "Utensílios"],
  ["🧊", "Geladeira"],
  ["🔥", "Fogão"],
  ["🧁", "Confeitaria"],
  ["🛏️", "Cama"],
  ["🛌", "Roupa de cama"],
  ["🪞", "Espelho"],
  ["👗", "Vestuário"],
  ["🛁", "Banho"],
  ["🧴", "Cuidados"],
  ["🧺", "Lavanderia"],
  ["🧹", "Limpeza"],
  ["🪣", "Organização"],
  ["🪴", "Decoração"],
  ["🖼️", "Quadro"],
  ["🕯️", "Vela"],
  ["🕰️", "Relógio"],
  ["💡", "Iluminação"],
  ["🛋️", "Móvel"],
  ["🪑", "Cadeira"],
  ["📺", "Eletrônico"],
  ["🔊", "Áudio"],
  ["📱", "Tecnologia"],
  ["💻", "Informática"],
  ["🎮", "Jogos"],
  ["🧸", "Infantil"],
  ["👶", "Bebê"],
  ["🐾", "Pet"],
  ["🧰", "Ferramenta"],
  ["🌻", "Jardim"],
  ["🏕️", "Área externa"],
  ["🚗", "Automóvel"],
  ["✈️", "Viagem"],
  ["🏨", "Lua de mel"],
  ["🎟️", "Experiência"],
  ["💵", "Contribuição"],
  ["💳", "Cota"],
  ["✨", "Outro"],
] as const;

type GiftCategory = PresenceEventDetail["giftCategories"][number];

function IconSelect({ value, options }: { value: string; options: ReadonlyArray<readonly [string, string]> }) {
  return (
    <label className={styles.field}>
      Ícone
      <select name="emoji" defaultValue={value}>
        {!options.some(([icon]) => icon === value) && <option value={value}>{value}</option>}
        {options.map(([icon, label]) => (
          <option key={icon} value={icon}>
            {icon} {label}
          </option>
        ))}
      </select>
    </label>
  );
}

function CategoryOptions({ categories }: { categories: GiftCategory[] }) {
  return categories.map((category) => (
    <option key={category.id} value={category.id}>
      {category.emoji} {category.name}
    </option>
  ));
}

function GiftForm({
  detail,
  gift,
  busy,
  saving,
  onCancel,
  onSubmit,
}: {
  detail: PresenceEventDetail;
  gift?: PresenceGiftAdmin;
  busy: boolean;
  saving: boolean;
  onCancel: () => void;
  onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
}) {
  const [unlimited, setUnlimited] = useState(gift?.quantity === null);
  return (
    <form className={styles.editor} onSubmit={onSubmit}>
      <fieldset className={styles.giftFields} disabled={busy}>
        <label className={`${styles.field} ${styles.wide}`}>
          Nome do presente
          <input name="title" required maxLength={160} defaultValue={gift?.title} />
        </label>
        <IconSelect options={giftEmojiOptions} value={gift?.emoji ?? "🎁"} />
        <label className={styles.field}>
          Categoria
          <select name="categoryId" defaultValue={gift?.categoryId ?? ""}>
            <option value="">Sem categoria</option>
            <CategoryOptions categories={detail.giftCategories} />
          </select>
        </label>
        <label className={styles.field}>
          Disponibilidade
          <select name="availability" value={unlimited ? "UNLIMITED" : "LIMITED"} onChange={(event) => setUnlimited(event.target.value === "UNLIMITED")}>
            <option value="LIMITED">Quantidade definida</option>
            <option value="UNLIMITED">Ilimitado</option>
          </select>
        </label>
        <label className={styles.field} hidden={unlimited}>
          Quantidade
          <input name="quantity" type="number" min={1} max={9999} defaultValue={gift?.quantity ?? 1} disabled={unlimited} />
        </label>
        <label className={`${styles.field} ${styles.wide}`}>
          Situação
          <select name="reservation" defaultValue={gift ? "KEEP" : "AVAILABLE"}>
            {gift && (
              <option value="KEEP">
                {gift.reservedCount === 1 && gift.reservedByGuest ? `Manter escolha de ${gift.reservedByGuest.name}` : "Manter situação atual"}
              </option>
            )}
            <option value="AVAILABLE">{gift?.reservedCount ? "Disponível (liberar todas as escolhas)" : "Disponível"}</option>
            <option value="MARKED">Marcar como já escolhido</option>
            <optgroup label="Vincular a uma pessoa">
              {detail.guests.map((guest) => (
                <option key={guest.id} value={`guest:${guest.id}`}>
                  {guest.name}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <label className={`${styles.field} ${styles.wide}`}>
          Link (opcional)
          <input name="externalUrl" type="url" maxLength={2000} defaultValue={gift?.externalUrl ?? ""} />
        </label>
        <label className={`${styles.field} ${styles.full}`}>
          Descrição (opcional)
          <textarea name="description" maxLength={500} rows={2} defaultValue={gift?.description ?? ""} />
        </label>
      </fieldset>
      <div className={styles.actions}>
        <button type="button" className={styles.button} onClick={onCancel} disabled={busy}>
          Cancelar
        </button>
        <button type="submit" className={`${styles.button} ${styles.primary}`} disabled={busy}>
          {saving ? "Salvando…" : gift ? "Salvar presente" : "Adicionar presente"}
        </button>
      </div>
    </form>
  );
}

function ReorderButtons({
  name,
  first,
  last,
  disabled,
  onMove,
}: {
  name: string;
  first: boolean;
  last: boolean;
  disabled: boolean;
  onMove: (delta: number) => void;
}) {
  return (
    <div className={styles.reorder}>
      <button type="button" className={styles.iconButton} aria-label={`Mover ${name} para cima`} disabled={disabled || first} onClick={() => onMove(-1)}>
        <ChevronUp aria-hidden="true" />
      </button>
      <button type="button" className={styles.iconButton} aria-label={`Mover ${name} para baixo`} disabled={disabled || last} onClick={() => onMove(1)}>
        <ChevronDown aria-hidden="true" />
      </button>
    </div>
  );
}

function ConfirmAction({
  action,
  title,
  description,
  disabled,
  onConfirm,
}: {
  action: "Excluir" | "Liberar";
  title: string;
  description: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const Icon = action === "Excluir" ? Trash2 : RotateCcw;
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <button type="button" className={styles.button} disabled={disabled} aria-label={`${action} ${title}`}>
          <Icon aria-hidden="true" /> {action}
        </button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {action} {title}?
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={styles.button}>Cancelar</AlertDialogCancel>
          <AlertDialogAction className={`${styles.button} ${action === "Excluir" ? styles.danger : styles.primary}`} onClick={onConfirm}>
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function normalizeSearch(text: string) {
  return text.toLocaleLowerCase("pt-BR").normalize("NFD").replace(/\p{M}/gu, "");
}

function giftIsAvailable(gift: PresenceGiftAdmin) {
  return gift.active && (gift.quantity === null || gift.reservedCount < gift.quantity);
}

function giftPayload(data: FormData) {
  const reservation = String(data.get("reservation") ?? "AVAILABLE");
  const parsedQuantity = Number(data.get("quantity") ?? 1);
  const quantity = Number.isFinite(parsedQuantity) && parsedQuantity >= 1 ? Math.min(9999, Math.trunc(parsedQuantity)) : 1;
  return {
    categoryId: String(data.get("categoryId") ?? "") || null,
    emoji: String(data.get("emoji") ?? "🎁") || "🎁",
    title: String(data.get("title") ?? ""),
    description: String(data.get("description") ?? ""),
    externalUrl: String(data.get("externalUrl") ?? "") || null,
    quantity: data.get("availability") === "UNLIMITED" ? null : quantity,
    ...(reservation === "KEEP"
      ? {}
      : {
          reservedManually: reservation === "MARKED",
          reservedByGuestId: reservation.startsWith("guest:") ? reservation.slice(6) : null,
        }),
  };
}

export function PresenceGiftManager({
  detail,
  onRefresh,
  onError,
}: {
  detail: PresenceEventDetail;
  onRefresh: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [categoryFilter, setCategoryFilter] = useState("ALL");
  const [giftEditor, setGiftEditor] = useState<string | null>(null);
  const [categoryEditor, setCategoryEditor] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const editorTrigger = useRef<HTMLButtonElement>(null);
  const categoryTrigger = useRef<HTMLButtonElement>(null);
  const giftUrl = `/api/admin/presencas/${detail.id}/presentes`;
  const categoryUrl = `/api/admin/presencas/${detail.id}/categorias-presentes`;

  async function run(key: string, url: string, method: "POST" | "PATCH" | "DELETE", message: string, body?: object) {
    if (busy) return false;
    setBusy(key);
    setNotice("");
    try {
      await presenceApi(url, { method, ...(body && { body: JSON.stringify(body) }) });
      await onRefresh();
      setNotice(message);
      return true;
    } catch (error) {
      onError(clientErrorMessage(error, "Não foi possível atualizar a lista de presentes."));
      return false;
    } finally {
      setBusy(null);
    }
  }

  function openGiftEditor(key: string, trigger: HTMLButtonElement) {
    editorTrigger.current = trigger;
    setGiftEditor(key);
  }

  function closeGiftEditor() {
    setGiftEditor(null);
    const trigger = editorTrigger.current;
    if (trigger?.isConnected && !trigger.disabled) trigger.focus();
    else searchInput.current?.focus();
  }

  function toggleCategoryEditor(key: string, trigger: HTMLButtonElement) {
    categoryTrigger.current = trigger;
    setCategoryEditor(categoryEditor === key ? null : key);
  }

  function closeCategoryEditor() {
    setCategoryEditor(null);
    const trigger = categoryTrigger.current;
    if (trigger?.isConnected && !trigger.disabled) trigger.focus();
    else searchInput.current?.focus();
  }

  async function saveGift(event: SubmitEvent<HTMLFormElement>, gift?: PresenceGiftAdmin) {
    event.preventDefault();
    const payload = giftPayload(new FormData(event.currentTarget));
    const saved = gift
      ? await run(gift.id, `${giftUrl}/${gift.id}`, "PATCH", "Presente atualizado.", payload)
      : await run("new-gift", giftUrl, "POST", "Presente adicionado.", { ...payload, active: true });
    if (saved) closeGiftEditor();
  }

  async function saveCategory(event: SubmitEvent<HTMLFormElement>, category?: GiftCategory) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const payload = { name: String(data.get("name") ?? ""), emoji: String(data.get("emoji") ?? "🏠") || "🏠" };
    const saved = category
      ? await run(category.id, `${categoryUrl}/${category.id}`, "PATCH", "Categoria atualizada.", payload)
      : await run("new-category", categoryUrl, "POST", "Categoria adicionada.", payload);
    if (saved) closeCategoryEditor();
  }

  async function deleteCategory(category: GiftCategory) {
    if (await run(category.id, `${categoryUrl}/${category.id}`, "DELETE", "Categoria excluída.")) {
      if (categoryFilter === category.id) setCategoryFilter("ALL");
      if (categoryEditor === category.id) setCategoryEditor(null);
    }
  }

  function moveCategory(index: number, delta: number) {
    const orderedIds = detail.giftCategories.map(({ id }) => id);
    const target = index + delta;
    if (target < 0 || target >= orderedIds.length) return;
    [orderedIds[index], orderedIds[target]] = [orderedIds[target], orderedIds[index]];
    void run("category-order", categoryUrl, "PATCH", "Ordem das categorias atualizada.", { orderedIds });
  }

  function moveGift(gift: PresenceGiftAdmin, delta: number) {
    const peers = detail.gifts.filter((item) => item.categoryId === gift.categoryId);
    const target = peers[peers.findIndex((item) => item.id === gift.id) + delta];
    if (!target) return;
    const orderedIds = detail.gifts.map(({ id }) => (id === gift.id ? target.id : id === target.id ? gift.id : id));
    void run("gift-order", giftUrl, "PATCH", "Ordem dos presentes atualizada.", { orderedIds });
  }

  function clearFilters() {
    setQuery("");
    setStatusFilter("ALL");
    setCategoryFilter("ALL");
    searchInput.current?.focus();
  }

  const normalizedQuery = normalizeSearch(query.trim());
  const hasFilters = Boolean(normalizedQuery) || statusFilter !== "ALL" || categoryFilter !== "ALL";
  const filteredGifts = detail.gifts.filter((gift) => {
    const matchesQuery =
      !normalizedQuery || normalizeSearch(gift.title).includes(normalizedQuery) || normalizeSearch(gift.description ?? "").includes(normalizedQuery);
    const matchesStatus =
      statusFilter === "ALL" ||
      (statusFilter === "AVAILABLE" && giftIsAvailable(gift)) ||
      (statusFilter === "RESERVED" && gift.reservedCount > 0) ||
      (statusFilter === "HIDDEN" && !gift.active);
    const matchesCategory = categoryFilter === "ALL" || (categoryFilter === "UNCATEGORIZED" && !gift.categoryId) || gift.categoryId === categoryFilter;
    return matchesQuery && matchesStatus && matchesCategory;
  });
  const groups = [...detail.giftCategories.map(({ id, emoji, name }) => ({ id, emoji, name })), { id: null, emoji: "", name: "Sem categoria" }]
    .map((group) => ({
      ...group,
      gifts: filteredGifts.filter((gift) => gift.categoryId === group.id),
    }))
    .filter((group) => group.gifts.length > 0);
  const available = detail.gifts.filter(giftIsAvailable).length;
  const reserved = detail.gifts.reduce((total, gift) => total + gift.reservedCount, 0);

  function categoryForm(category?: GiftCategory) {
    return (
      <form className={styles.editor} onSubmit={(event) => void saveCategory(event, category)}>
        <fieldset className={styles.categoryFields} disabled={Boolean(busy)}>
          <label className={styles.field}>
            Nome da categoria
            <input name="name" maxLength={80} required defaultValue={category?.name} />
          </label>
          <IconSelect options={categoryEmojiOptions} value={category?.emoji ?? "🏠"} />
        </fieldset>
        <div className={styles.actions}>
          <button type="button" className={styles.button} disabled={Boolean(busy)} onClick={closeCategoryEditor}>
            Cancelar
          </button>
          <button type="submit" className={`${styles.button} ${styles.primary}`} disabled={Boolean(busy)}>
            {busy === (category?.id ?? "new-category") ? "Salvando…" : category ? "Salvar categoria" : "Criar categoria"}
          </button>
        </div>
      </form>
    );
  }

  return (
    <section className={styles.manager} aria-label="Lista de presentes">
      <header className={styles.header}>
        <div className={styles.heading}>
          <span className={styles.headingIcon}>
            <Gift aria-hidden="true" />
          </span>
          <div>
            <h2>Lista de presentes</h2>
            <p className={styles.counts}>
              <span>
                {detail.gifts.length} {detail.gifts.length === 1 ? "presente" : "presentes"}
              </span>
              <span>
                {available} {available === 1 ? "item disponível" : "itens disponíveis"}
              </span>
              <span>
                {reserved} {reserved === 1 ? "escolha" : "escolhas"}
              </span>
            </p>
          </div>
        </div>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          aria-expanded={giftEditor === "new"}
          disabled={Boolean(busy)}
          onClick={(event) => (giftEditor === "new" ? closeGiftEditor() : openGiftEditor("new", event.currentTarget))}
        >
          <Plus aria-hidden="true" /> Novo presente
        </button>
      </header>

      {giftEditor === "new" && (
        <GiftForm detail={detail} busy={Boolean(busy)} saving={busy === "new-gift"} onCancel={closeGiftEditor} onSubmit={(event) => void saveGift(event)} />
      )}

      <details className={styles.categories}>
        <summary className={styles.categorySummary}>
          <FolderOpen aria-hidden="true" />
          <span>Categorias</span>
          <span className={styles.muted}>({detail.giftCategories.length})</span>
          <ChevronDown className={styles.chevron} aria-hidden="true" />
        </summary>
        <div className={styles.categoryList}>
          <button
            type="button"
            className={styles.button}
            aria-expanded={categoryEditor === "new"}
            disabled={Boolean(busy)}
            onClick={(event) => toggleCategoryEditor("new", event.currentTarget)}
          >
            <Plus aria-hidden="true" /> Nova categoria
          </button>
          {categoryEditor === "new" && categoryForm()}
          {detail.giftCategories.map((category, index) => (
            <div key={category.id} className={styles.categoryItem}>
              <div className={styles.row}>
                <div className={styles.itemIdentity}>
                  <span className={styles.emoji} aria-hidden="true">
                    {category.emoji}
                  </span>
                  <div>
                    <p className={styles.itemName}>{category.name}</p>
                    <p className={styles.detail}>
                      {category._count.gifts} {category._count.gifts === 1 ? "presente" : "presentes"}
                    </p>
                  </div>
                </div>
                <div className={styles.actions}>
                  <ReorderButtons
                    name={category.name}
                    first={index === 0}
                    last={index === detail.giftCategories.length - 1}
                    disabled={Boolean(busy)}
                    onMove={(delta) => moveCategory(index, delta)}
                  />
                  <button
                    type="button"
                    className={styles.button}
                    aria-expanded={categoryEditor === category.id}
                    aria-label={`Editar categoria ${category.name}`}
                    disabled={Boolean(busy)}
                    onClick={(event) => toggleCategoryEditor(category.id, event.currentTarget)}
                  >
                    <Pencil aria-hidden="true" /> Editar
                  </button>
                  <ConfirmAction
                    action="Excluir"
                    title={`a categoria ${category.name}`}
                    description="Os presentes da categoria serão mantidos e movidos para “Sem categoria”."
                    disabled={Boolean(busy)}
                    onConfirm={() => void deleteCategory(category)}
                  />
                </div>
              </div>
              {categoryEditor === category.id && categoryForm(category)}
            </div>
          ))}
        </div>
      </details>

      <div className={styles.filters}>
        <label className={styles.field}>
          Buscar presente
          <span className={styles.search}>
            <Search aria-hidden="true" />
            <input ref={searchInput} type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Nome ou descrição" />
          </span>
        </label>
        <label className={styles.field}>
          Categoria
          <select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
            <option value="ALL">Todas as categorias</option>
            <option value="UNCATEGORIZED">Sem categoria</option>
            <CategoryOptions categories={detail.giftCategories} />
          </select>
        </label>
        <label className={styles.field}>
          Situação
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            <option value="ALL">Todas as situações</option>
            <option value="AVAILABLE">Disponíveis</option>
            <option value="RESERVED">Escolhidos</option>
            <option value="HIDDEN">Ocultos</option>
          </select>
        </label>
        {hasFilters && (
          <button type="button" className={styles.button} onClick={clearFilters}>
            Limpar filtros
          </button>
        )}
      </div>

      <p className={styles.status} role="status">
        {busy ? "Atualizando lista…" : notice}
        {hasFilters && (
          <span>
            {filteredGifts.length} {filteredGifts.length === 1 ? "resultado" : "resultados"}
          </span>
        )}
      </p>

      {groups.map((group) => (
        <section key={group.id ?? "uncategorized"} className={styles.group}>
          <h3>
            {group.emoji && <span aria-hidden="true">{group.emoji}</span>} {group.name}
          </h3>
          <ul className={styles.gifts}>
            {group.gifts.map((gift, index) => (
              <li key={gift.id}>
                <div className={styles.row}>
                  <div className={styles.itemIdentity}>
                    <span className={styles.emoji} aria-hidden="true">
                      {gift.emoji}
                    </span>
                    <div>
                      <div className={styles.itemTitle}>
                        <p className={styles.itemName}>{gift.title}</p>
                        {gift.reservedCount > 0 && <span className={styles.chosen}>Escolhido</span>}
                        {!gift.active && <span className={styles.hiddenBadge}>Oculto</span>}
                      </div>
                      <p className={styles.detail}>
                        {gift.quantity === null
                          ? `Ilimitado · ${gift.reservedCount} ${gift.reservedCount === 1 ? "escolha" : "escolhas"}`
                          : `${gift.reservedCount} de ${gift.quantity} · ${gift.availableCount ?? 0} ${gift.availableCount === 1 ? "disponível" : "disponíveis"}`}
                      </p>
                      {gift.description && <p className={styles.description}>{gift.description}</p>}
                    </div>
                  </div>
                  <div className={styles.actions}>
                    {!hasFilters && (
                      <ReorderButtons
                        name={gift.title}
                        first={index === 0}
                        last={index === group.gifts.length - 1}
                        disabled={Boolean(busy)}
                        onMove={(delta) => moveGift(gift, delta)}
                      />
                    )}
                    <button
                      type="button"
                      className={styles.button}
                      aria-expanded={giftEditor === gift.id}
                      aria-label={`Editar ${gift.title}`}
                      disabled={Boolean(busy)}
                      onClick={(event) => (giftEditor === gift.id ? closeGiftEditor() : openGiftEditor(gift.id, event.currentTarget))}
                    >
                      <Pencil aria-hidden="true" /> Editar
                    </button>
                    <button
                      type="button"
                      className={styles.button}
                      aria-label={`${gift.active ? "Ocultar" : "Exibir"} ${gift.title}`}
                      disabled={Boolean(busy)}
                      onClick={() =>
                        void run(gift.id, `${giftUrl}/${gift.id}`, "PATCH", gift.active ? "Presente ocultado." : "Presente exibido.", { active: !gift.active })
                      }
                    >
                      {gift.active ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                      {gift.active ? "Ocultar" : "Exibir"}
                    </button>
                    {gift.reservedCount > 0 ? (
                      <ConfirmAction
                        action="Liberar"
                        title={gift.title}
                        description="Todas as escolhas deste presente serão liberadas."
                        disabled={Boolean(busy)}
                        onConfirm={() => void run(gift.id, `${giftUrl}/${gift.id}`, "PATCH", "Escolhas liberadas.", { clearReservation: true })}
                      />
                    ) : (
                      <ConfirmAction
                        action="Excluir"
                        title={gift.title}
                        description="O presente será removido da lista."
                        disabled={Boolean(busy)}
                        onConfirm={() => void run(gift.id, `${giftUrl}/${gift.id}`, "DELETE", "Presente excluído.")}
                      />
                    )}
                  </div>
                </div>
                {giftEditor === gift.id && (
                  <GiftForm
                    key={gift.id}
                    detail={detail}
                    gift={gift}
                    busy={Boolean(busy)}
                    saving={busy === gift.id}
                    onCancel={closeGiftEditor}
                    onSubmit={(event) => void saveGift(event, gift)}
                  />
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!groups.length && (
        <div className={styles.empty}>
          {hasFilters ? <Search aria-hidden="true" /> : <Gift aria-hidden="true" />}
          <p>{hasFilters ? "Nenhum presente corresponde aos filtros." : "A lista ainda não tem presentes."}</p>
        </div>
      )}
    </section>
  );
}
