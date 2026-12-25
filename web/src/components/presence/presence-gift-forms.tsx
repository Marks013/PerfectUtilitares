import { useForm, useWatch, type UseFormRegisterReturn } from "react-hook-form";
import type { PresenceEventDetail, PresenceGiftAdmin } from "./presence-admin-model";
import styles from "./presence-gift-manager.module.css";
import { type GiftCategory, type GiftValues, giftFormValues } from "./presence-gift-model";
import { categoryEmojiOptions, giftEmojiOptions } from "./presence-gift-options";
import { Button } from "@/components/ui/button";

function IconSelect({ field, current, options }: { field: UseFormRegisterReturn; current: string; options: ReadonlyArray<readonly [string, string]> }) {
  return (
    <label className={styles.field}>
      Ícone
      <select {...field}>
        {!options.some(([icon]) => icon === current) && <option value={current}>{current}</option>}
        {options.map(([icon, label]) => (
          <option key={icon} value={icon}>
            {icon} {label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function CategoryOptions({ categories }: { categories: GiftCategory[] }) {
  return categories.map(category => (
    <option key={category.id} value={category.id}>
      {category.emoji} {category.name}
    </option>
  ));
}

function FormActions({ busy, label, onCancel }: { busy: boolean; label: string; onCancel: () => void }) {
  return (
    <div className={styles.actions}>
      <Button variant="plain" type="button" className={styles.button} onClick={onCancel} disabled={busy}>
        Cancelar
      </Button>
      <Button variant="plain" type="submit" className={`${styles.button} ${styles.primary}`} disabled={busy}>
        {label}
      </Button>
    </div>
  );
}

export function GiftForm({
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
  onSubmit: (values: GiftValues) => void;
}) {
  const { register, handleSubmit, control } = useForm<GiftValues>({ defaultValues: giftFormValues(gift) });
  const unlimited = useWatch({ control, name: "availability" }) === "UNLIMITED";
  return (
    <form className={styles.editor} onSubmit={handleSubmit(onSubmit)}>
      <fieldset className={styles.giftFields} disabled={busy}>
        <label className={`${styles.field} ${styles.wide}`}>
          Nome do presente
          <input {...register("title")} required maxLength={160} />
        </label>
        <IconSelect field={register("emoji")} current={gift?.emoji ?? "🎁"} options={giftEmojiOptions} />
        <label className={styles.field}>
          Categoria
          <select {...register("categoryId")}>
            <option value="">Sem categoria</option>
            <CategoryOptions categories={detail.giftCategories} />
          </select>
        </label>
        <label className={styles.field}>
          Disponibilidade
          <select {...register("availability")}>
            <option value="LIMITED">Quantidade definida</option>
            <option value="UNLIMITED">Ilimitado</option>
          </select>
        </label>
        <label className={styles.field} hidden={unlimited}>
          Quantidade
          <input {...register("quantity")} type="number" min={1} max={9999} disabled={unlimited} />
        </label>
        <label className={`${styles.field} ${styles.wide}`}>
          Situação
          <select {...register("reservation")}>
            {gift && (
              <option value="KEEP">
                {gift.reservedCount === 1 && gift.reservedByGuest ? `Manter escolha de ${gift.reservedByGuest.name}` : "Manter situação atual"}
              </option>
            )}
            <option value="AVAILABLE">{gift?.reservedCount ? "Disponível (liberar todas as escolhas)" : "Disponível"}</option>
            <option value="MARKED">Marcar como já escolhido</option>
            <optgroup label="Vincular a uma pessoa">
              {detail.guests.map(guest => (
                <option key={guest.id} value={`guest:${guest.id}`}>
                  {guest.name}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <label className={`${styles.field} ${styles.wide}`}>
          Link (opcional)
          <input {...register("externalUrl")} type="url" maxLength={2000} />
        </label>
        <label className={`${styles.field} ${styles.full}`}>
          Descrição (opcional)
          <textarea {...register("description")} maxLength={500} rows={2} />
        </label>
      </fieldset>
      <FormActions busy={busy} onCancel={onCancel} label={saving ? "Salvando…" : gift ? "Salvar presente" : "Adicionar presente"} />
    </form>
  );
}

export type CategoryValues = { name: string; emoji: string };

export function CategoryForm({
  category,
  busy,
  saving,
  onCancel,
  onSubmit,
}: {
  category?: GiftCategory;
  busy: boolean;
  saving: boolean;
  onCancel: () => void;
  onSubmit: (values: CategoryValues) => void;
}) {
  const { register, handleSubmit } = useForm<CategoryValues>({
    defaultValues: { name: category?.name ?? "", emoji: category?.emoji ?? "🏠" },
  });
  return (
    <form className={styles.editor} onSubmit={handleSubmit(onSubmit)}>
      <fieldset className={styles.categoryFields} disabled={busy}>
        <label className={styles.field}>
          Nome da categoria
          <input {...register("name")} maxLength={80} required />
        </label>
        <IconSelect field={register("emoji")} current={category?.emoji ?? "🏠"} options={categoryEmojiOptions} />
      </fieldset>
      <FormActions busy={busy} onCancel={onCancel} label={saving ? "Salvando…" : category ? "Salvar categoria" : "Criar categoria"} />
    </form>
  );
}
