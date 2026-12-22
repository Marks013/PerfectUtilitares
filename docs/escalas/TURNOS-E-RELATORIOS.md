# Turnos e relatórios — guia de contratos e operação

Atualizado em 13/11/2026. Este guia descreve os contratos e o fluxo de operação de turnos e relatórios; não constitui evidência de testes ou de liberação de produção. Consulte também [Operação de Escalas](OPERACAO.md).

## Preparar e revisar

1. Escolha empresa, filial e mês/ano; abra o planejamento existente antes de criar outro para o mesmo período.
2. Importe a equipe pelo FPRE136 e confira filial, matrícula, cargo, setor, referências originais e exclusões. Afastamentos opcionais exigem conciliação inequívoca por matrícula/filial, com revisão do período. Quem não aparece no arquivo de afastamentos não é excluído.
3. Escolha a carga semanal e o modo. A referência importada 6×1 permanece disponível para comparação; a operação 5×2 começa em **01/12/2026**. Novembro de teste não vira histórico real automaticamente. A carga proposta não altera um contrato de trabalho.
4. Gere a proposta, confira os avisos e compare original/proposto antes de aplicar e salvar. Observe jornada, pausas, descanso, fechamento, cobertura e bloqueios. Sem grade, preparar referências não inventa calendário, presença ou folga.
5. Baixe os arquivos da revisão escolhida depois da conferência. Uma configuração ou revisão alterada exige nova preparação; confirmação antiga não aplica nem substitui dados atuais.

| Modo | Resultado esperado |
|---|---|
| Só folgas | Distribui dias de trabalho e folga, mantendo as referências de relógio; preserva exceções bloqueadas. |
| Só horários | Ajusta referências; com grade, preserva a classificação dos dias. Sem grade, entrega apenas referências. |
| Folgas e horários | Distribui dias e procura horários permitidos, respeitando as restrições. |

Quatro zeros confirmados no FPRE136 representam UNTIMED/ENC, sem relógio fictício; um período válido com outro par zerado continua TIMED. Incompletos exigem conferência. Afastamento não é folga nem presença horária. Aprendizes e principal válido inferior a 6h permanecem excluídos da geração conforme a regra cadastrada, preservando cadastro e origem. Sábado de 4h com principal de 8h continua elegível.

## Catálogo e troca por vigência

O catálogo é global **dentro da empresa**, compartilhado pelas filiais. O código numérico começa em 1500. Na primeira sincronização, confirme o conjunto de fontes e revisões selecionadas: a operação é atômica, deduplica as quatro marcações e ordena a tupla antes de numerar. Depois, marcações e códigos emitidos são imutáveis; entradas novas recebem o próximo número, sem renumeração ou reciclagem. **Código do catálogo, matrícula e legenda local Txx são identidades diferentes.**

Para trocar um turno, selecione a pessoa, o código e as datas inicial/final. Confira dias afetados, preservados e conflitos antes de confirmar. O CSV original fica preservado. A seleção datada não obriga WORK, não cria locked e não reescreve afastamentos, folgas, feriados ou bloqueios. Um WORK bloqueado incompatível exige resolução explícita; não há substituição silenciosa.

Fora da vigência, continuam as opções de base. Salvar, reabrir ou reimportar deve conservar origem e decisões manuais; alteração de vigência muda o fingerprint e exige conferência da revisão. No contrato interno, `manualShiftByDate` deriva de `manualShiftOverrides`; `shiftIds` contém somente a base. Um turno exclusivamente manual não pode ampliar as opções de outras datas. Limites operacionais continuam obrigatórios.

Cada trecho contínuo de trabalho dos horários novos, alterados ou propostos em Escalas tem limite de **5h**. Somente um intervalo não remunerado separa os trechos; dividir o trabalho em marcações contíguas ou incluir uma pausa remunerada não reinicia a contagem. A regra é comum ao catálogo, à importação de planilhas e ao Solver. Ela não muda as regras de intervalo para jornadas reduzidas, o regime misto de 42h nem as referências históricas já cadastradas.

## Relatórios de horários para a folha

A exportação TXT foi retirada. Na área **Empresa > Relatórios para a folha**, o administrador escolhe o mês e um planejamento por filial e baixa dois PDFs (`GET /api/escalas/turnos/report`, capacidade `export.integration`):

- **Alterações de horário:** filial, matrícula, colaborador, cargo, código do turno, turno, dia da alteração e horário anterior. A comparação parte do horário do FPRE136 (Base Global ou, sem ela, o planejamento). O dia da alteração é o primeiro dia em que o horário muda. Sábado e domingo são acompanhados à parte, para que um sábado diferente já habitual não apareça toda semana.
- **Novas jornadas e turnos:** horários usados nos planejamentos que a folha ainda não tem, com código, filiais, quantidade de pessoas e primeira data.

Os dois trazem **Pendências para conferir**: horário sem código, horário incompleto, cadastro que mudou de filial ou saiu da base, ou mais de uma referência sem grade. Nada é gravado ao gerar o relatório, e o PDF não altera o sistema da folha.

## PDF operacional e relatórios regulares

A aba **PDF operacional** é opcional, exclusivamente PDF e acionada por escolha explícita, sem autosave ou geração. Selecione a revisão salva, o mês visível, setores e seções: calendário mensal, jornadas/turnos, variantes, presença por horário, cobertura e resumo. Presença exige um dia do mês. Sem grade, somente jornadas e variantes ficam disponíveis. Dias do horizonte técnico adjacente não entram no relatório mensal.

Nos PDF/XLSX regulares, desfalques aparecem em horários/completo, não em só folgas. Quantidade prevista e referência pertencem ao **mesmo instante do pico**. Estimativa não é demanda confirmada; recorrência conta dias distintos com falta, não faixas repetidas. Horas acumuladas da equipe não indicam pessoas a contratar. Valor desconhecido permanece identificado, não vira zero.

O XLSX de desfalques contém 12 colunas: setor, origem, previstas, referência, maior desfalque, dia, horário, duração da faixa, dias com falta, falta acumulada da equipe, tempo com falta e observado no pico. Datas e contagens mantêm tipos próprios; durações usam `[h]:mm`, inclusive acima de 24h. Tela e arquivos devem conservar unidades e variantes coerentes.

## Qualidade e liberação

A [CI existente](../../.github/workflows/ci.yml) separa código, Solver e E2E com banco adequado. Em `web/`, os comandos reais de gate são `npm run quality:code`, `npm run test:escalas:python`, `npm run test:escalas:model`, `npm run test:escalas:properties`, `npm run test:e2e:isolated` e `npm run build`. `npm run quality` reúne código e E2E. A coordenação escolhe a rodada final afetada, sem repetir gates válidos; não execute o runner de banco descartável em produção.

Os E2Es que gravam dados exigem `E2E_MUTATION=1` e um banco isolado. A prova de manutenção do catálogo usa dados sintéticos e evita colisão com os códigos já existentes, sem esvaziar o catálogo. Esse cenário usa `retries: 0`, sem alterar a política geral de novas tentativas.

Contratos de referência: [catálogo](../../web/src/lib/escalas/shift-catalog/contracts.ts) e [PDF operacional](../../web/src/lib/escalas/operational-report-contracts.ts). Testes funcionais, inspeção dos arquivos, CI e produção dependem do gate final; não são apresentados como concluídos neste guia.
