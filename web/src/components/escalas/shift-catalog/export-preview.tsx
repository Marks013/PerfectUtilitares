import { type MouseEvent, useState } from "react";
import { buttonClass, Check, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import local from "./flow.module.css";
import { hasTurnoFileLines, isCurrentTurnoReview, omissionLabels, personKey } from "./flow-model";
import type { ExportFlow } from "./use-export-flow";
import type { TurnoExportFormat } from "@/lib/escalas/shift-catalog/domain";

const fileLabels: Record<TurnoExportFormat, { prepare: string; download: string }> = {
  CADASTRO: { prepare: "Preparar cadastro em massa de jornadas", download: "Baixar cadastro de jornadas" },
  VINCULOS: { prepare: "Preparar alteração de jornadas dos colaboradores", download: "Baixar vínculos por matrícula" },
  TXT1: { prepare: "Preparar arquivo de colaboradores (TXT1)", download: "Baixar TXT1 conferido" },
  TXT2: { prepare: "Preparar definições de turnos (TXT2)", download: "Baixar TXT2 conferido" },
};

type PreviewFlow = Pick<ExportFlow, "manifest" | "period" | "people" | "confirmSync" | "setConfirmSync" |
  "syncMissing" | "acceptOmissions" | "setAcceptOmissions" | "prepareFile" | "canActivateFile" | "finalizeCodes" | "files"> &
  { task: Pick<ExportFlow["task"], "busy"> };

export function ExportPreview({ flow, disabled, canDefine }: { flow: PreviewFlow; disabled: boolean; canDefine: boolean }) {
  const manifest = flow.manifest;
  const [sealConfirmation, setSealConfirmation] = useState<string>();
  if (!manifest) return null;
  const reviewCurrent = isCurrentTurnoReview(manifest);
  const names = new Map(flow.people.map(person => [person.key, person.name]));
  const validatorLinks = manifest.mode === "EMPLOYEES" ? manifest.rows.reduce((count, row) => count + Number(Boolean(row.fromValidator)), 0) : 0;
  const unchanged = manifest.mode === "EMPLOYEES" ? manifest.unchanged ?? [] : [];
  const omissionsByReason = new Map<string, typeof manifest.omissions>();
  for (const item of manifest.omissions) {
    const items = omissionsByReason.get(item.reason);
    if (items) items.push(item);
    else omissionsByReason.set(item.reason, [item]);
  }
  const hasLinks = hasTurnoFileLines(manifest, "VINCULOS");
  const linksBlocked = manifest.mode === "EMPLOYEES" && manifest.rows.length > 0 && !hasLinks;
  const formats: readonly TurnoExportFormat[] = manifest.formats;
  const primaryFormats = (["CADASTRO", "VINCULOS"] as const).filter(format => formats.includes(format));
  const legacyFormats = (["TXT1", "TXT2"] as const).filter(format => formats.includes(format));
  const count = (value: number, singular: string, plural: string) => `${value} ${value === 1 ? singular : plural}`;
  const totals = [count(manifest.counts.selected, "item selecionado", "itens selecionados"),
    ...(manifest.mode === "EMPLOYEES" ? [`Alterados: ${manifest.counts.includedEmployees}`, `Sem mudança: ${unchanged.length}`, `Pendências: ${manifest.counts.omitted}`]
      : [count(manifest.counts.includedCodes, "código", "códigos"), count(manifest.counts.omitted, "omissão", "omissões")]),
    count(manifest.counts.blockers, "bloqueio", "bloqueios")];
  const file = (format: TurnoExportFormat, className: string) => {
    const label = fileLabels[format];
    const hasLines = format === "VINCULOS" ? hasLinks : hasTurnoFileLines(manifest, format);
    const blocked = disabled || !reviewCurrent || Boolean(manifest.catalogPreparation) || manifest.blockers.length > 0
      || !hasLines || Boolean(manifest.omissions.length && !flow.acceptOmissions);
    const url = blocked ? undefined : flow.files[format];
    const guardActivation = (event: MouseEvent<HTMLAnchorElement>) => {
      if (!url || !flow.canActivateFile(format, url)) event.preventDefault();
    };
    return <div key={format} className={local.previewAction}>
      <button type="button" className={className} disabled={blocked || Boolean(flow.task.busy)} onClick={() => void flow.prepareFile(format)}>{label.prepare}</button>
      {url && <a className={buttonClass} href={url} download={`turnos-${flow.period}${manifest.periodSuffix ?? ""}-${format}.txt`}
        onClick={guardActivation} onAuxClick={guardActivation} onContextMenu={guardActivation}>{label.download}</a>}
    </div>;
  };
  return <section className={`${styles.stackSmall} ${local.previewPanel}`} aria-label="Conferência da seleção">
    <h3 className={styles.sectionTitle}>Confira antes de preparar o arquivo</h3>
    <p>{totals.join(" · ")}.</p>
    {manifest.mode === "EMPLOYEES" && <p className={styles.muted}>
      O TXT de vínculos inclui mudanças em relação à folha. Preparar o TXT registra o lote. Você pode baixá-lo novamente enquanto a folha informar o horário anterior.
      Para horários novos, importe Cadastro antes de Vínculos. O TXT de Vínculos não informa a data de início.
    </p>}
    {manifest.counts.omitted > 0 && <p>Seleção parcial: nem todos os itens escolhidos entrarão no arquivo.</p>}
    {validatorLinks > 0 && <p>{count(validatorLinks, "vínculo reutiliza", "vínculos reutilizam")} códigos da folha já registrados em Escalas. Eles saem apenas em “Baixar vínculos por matrícula”.</p>}
    <p className={styles.muted}>{flow.period} · {manifest.mode === "CATALOG" ? "Turnos cadastrados" : "Turnos por colaborador"}. Validade até {new Date(manifest.expiresAt).toLocaleTimeString("pt-BR")}. Identificação: {manifest.selectionDigest.slice(0, 12)}.</p>
    {manifest.rows.length > 0 && <section className={local.preview}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: The preview must be keyboard-scrollable.
      tabIndex={0} aria-label={manifest.mode === "EMPLOYEES" ? "Alterados: linhas que entrarão no arquivo" : "Linhas conferidas para os arquivos"}>
      <table>
        <thead><tr>{manifest.mode === "EMPLOYEES" && <th scope="col" className={local.previewPerson}>Matrícula / pessoa</th>}
          <th scope="col" className={local.previewCode}>Código</th><th scope="col">Horário</th><th scope="col">Desde a última emissão</th></tr></thead>
        <tbody>{manifest.rows.map(row => <tr key={"employeeId" in row ? personKey(row) : String(row.code)}>
          {manifest.mode === "EMPLOYEES" && "employeeId" in row && <td><span className={local.previewNumber}>{row.registration}</span>
            <span className={local.previewName}>{names.get(personKey(row)) ?? row.employeeId}</span></td>}
          <td className={local.previewNumber}>{row.validatorCodeText ?? row.code}</td>
          <td className={local.previewNumber}>{row.markings.join(" / ")}{"previous" in row && row.previous &&
            <div className={`${styles.muted} ${local.previewPrevious}`}>Na folha: {row.previous.code} · {row.previous.clocks.map(clock => clock.join(" / ")).join("; ")}</div>}</td>
          <td>{row.lastIssue?.status === "CHANGED" ? "Alterado desde o último lote" : row.lastIssue ? "Igual ao último lote" : "Sem emissão registrada"}
            {"catalogConfirmed" in row && row.catalogConfirmed && <div className={styles.muted}>Horário confirmado no FPRE113</div>}</td>
        </tr>)}</tbody>
      </table>
    </section>}
    {unchanged.length > 0 && <details className={styles.disclosure}>
      <summary className={styles.disclosureTrigger}>Sem mudança · {count(unchanged.length, "pessoa", "pessoas")}</summary>
      <p className={styles.muted}>Esses vínculos já correspondem à referência importada e ficam fora do TXT.</p>
      <ul>{unchanged.map(item => <li key={personKey(item)}>{item.registration} · {names.get(personKey(item)) ?? item.employeeId} · código {item.code}
        {item.lastIssue?.status === "CHANGED" && " · O último lote indicava outro horário"}</li>)}</ul>
    </details>}
    {!manifest.rows.length && unchanged.length > 0 && !manifest.omissions.length && !manifest.blockers.length && <p role="status">Não há alterações para exportar.</p>}
    {omissionsByReason.size > 0 && <div><h4>Pendências: pessoas que não entrarão no arquivo</h4>{[...omissionsByReason].map(([reason, items]) =>
      <details key={reason}><summary className={styles.disclosureTrigger}>{omissionLabels[reason]} · {count(items.length, "pessoa", "pessoas")}</summary><ul>{items.map(item =>
        <li key={personKey(item)}>{item.registration || "Sem matrícula"} · {item.name ?? names.get(personKey(item)) ?? item.employeeId}{item.role ? ` · ${item.role}` : ""}{item.branchCode ? ` · Filial ${item.branchCode}` : ""} · {omissionLabels[item.reason]}</li>)}</ul></details>)}</div>}
    {manifest.mode === "CATALOG" && Boolean(manifest.omittedCatalogCodes?.length) && <p className={styles.muted}>Horários já cadastrados na folha ficaram fora deste arquivo. Códigos de Escalas omitidos: {manifest.omittedCatalogCodes?.join(", ")}.</p>}
    {manifest.blockers.map(blocker => <p key={`${blocker.reason}:${blocker.members.map(personKey).join("|")}`} role="alert" className={styles.errorText}>{blocker.message} {blocker.members.map(key => names.get(personKey(key)) ?? key.employeeId).join(", ")}</p>)}
    {canDefine && manifest.omissions.some(item => item.reason === "CATALOG_REQUIRED") && <div className={styles.stackSmall}><label className={styles.check}><input className={styles.checkInput} type="checkbox" checked={flow.confirmSync} onChange={event => flow.setConfirmSync(event.target.checked)} />Confirmo o cadastro das referências selecionadas sem código no catálogo do sistema.</label><button type="button" className={buttonClass} disabled={disabled || !reviewCurrent || Boolean(flow.task.busy) || !flow.confirmSync} onClick={() => void flow.syncMissing()}>Cadastrar referências confirmadas</button></div>}
    {manifest.omissions.length > 0 && <label className={styles.check}><input className={styles.checkInput} type="checkbox" checked={flow.acceptOmissions} onChange={event => flow.setAcceptOmissions(event.target.checked)} />Aceito exportar somente as linhas incluídas, com as omissões listadas.</label>}
    {linksBlocked && <p className={styles.errorText}>Corrija as matrículas com ponto e vírgula para preparar o arquivo de vínculos.</p>}
    {manifest.catalogPreparation && (manifest.mode === "CATALOG" && manifest.context.scope === "ALL"
      ? <p className={styles.muted}>A primeira emissão precisa usar <strong>Em uso nos planejamentos escolhidos</strong> ou <strong>Turnos por colaborador</strong>.</p>
      : <fieldset className={styles.stackSmall} disabled={disabled || !reviewCurrent || Boolean(flow.task.busy) || linksBlocked
        || !manifest.rows.length || manifest.blockers.length > 0 || Boolean(manifest.omissions.length && !flow.acceptOmissions)}>
        <legend>Primeira emissão</legend>
        <p>Ao confirmar, os códigos se tornam definitivos no sistema. Depois disso, só será possível arquivar ou restaurar um turno cadastrado.</p>
        <Check label="Confirmei os planejamentos e não preciso mais excluir ou renumerar códigos"
          checked={sealConfirmation === manifest.manifestId} onChange={checked => setSealConfirmation(checked ? manifest.manifestId : undefined)} />
        <button type="button" className={primaryClass} disabled={sealConfirmation !== manifest.manifestId}
          onClick={() => void flow.finalizeCodes()}>Fixar códigos e liberar arquivos</button>
      </fieldset>)}
    {primaryFormats.length > 0 && <div className={local.previewActions}>{primaryFormats.map(format => file(format, primaryClass))}</div>}
    {legacyFormats.length > 0 && <details className={styles.disclosure}>
      <summary className={styles.disclosureTrigger}>Formatos anteriores (TXT1 e TXT2)</summary>
      <p className={styles.muted}>Use apenas quando a integração exigir o formato anterior. {legacyFormats.map(format =>
        `${format}: ${count(format === "TXT1" ? manifest.counts.txt1Lines : manifest.counts.txt2Lines, "linha", "linhas")}`).join(" · ")}.</p>
      <div className={local.previewActions}>{legacyFormats.map(format => file(format, buttonClass))}</div>
    </details>}
  </section>;
}
