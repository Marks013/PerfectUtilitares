# Escalas: conciliação de códigos e entrada do calendário global

Este procedimento complementa [Release e recuperação](RELEASE_AND_RECOVERY.md). Não autoriza alterar dados, publicar escalas ou executar deploy.

## Conciliar códigos sem recalcular

- Use matrícula e horário de origem já identificados no FPRE136. Escalas resolve os códigos até 1299 **na sua própria base**, apenas para marcações idênticas e não ambíguas. O vínculo da importação é consultado por marcações; não é necessário alterar um dia de trabalho para resolver o código.
- Separe códigos inexistentes, duplicados, com marcações conflitantes ou sem referência comprovada. Não deduza código por duração nem converta jornada reduzida para 8h24. Não use uma planilha arquivada como fonte oficial de gravação.
- No catálogo de Escalas, a manutenção atua a partir de 1500 e somente durante o estado provisório. Confira a prévia, proteja os códigos e as marcações ainda referenciados e revalide o identificador da prévia na aplicação. Código referenciado, catálogo permanente e exportações já emitidas não podem ser reaproveitados para outro horário.
- Códigos já registrados na folha, copiados ou fornecidos pela administração, são destinados ao arquivo de atualização de horários, não ao de cadastro de jornadas. Uma verificação em leitura não deve emitir arquivos finais nem fechar o catálogo.
- Compare rascunhos, por filial, competência e revisão, antes e depois da operação autorizada. Compare as marcações completas, vigências, atribuições, bloqueios, afastamentos, folgas e feriados. O resultado da conciliação deve mudar só a identificação aplicável; não use Solver, importação substitutiva nem remoção de revisões para esse fim. Preserve publicações e historize o antes/depois dos códigos sem dados de pessoas.

## Conferir o que vai para a folha

Na área **Turnos e arquivos de integração**, a prévia separa **Alterados**, **Sem mudança** e **Pendências**. A comparação usa o último FPRE136 da Base Global; se a matrícula não constar ali, usa a referência FPRE136 guardada no rascunho. Uma matrícula sem referência válida ou com marcações conflitantes para o mesmo código fica em Pendências. **Selecionar todos** não inclui nos arquivos pessoas sem mudança nem pessoas com pendências.

Uma jornada reduzida alterada com código já cadastrado segue apenas em **Vínculos**. Uma nova jornada de 08:24 pode precisar de **Cadastro** antes de **Vínculos**. Não use folga, afastamento ou feriado como prova de troca. Se outro FPRE136 mudar a comparação depois da prévia, refaça a conferência antes de baixar. Baixar o TXT não é prova de recebimento pela folha.

## Cópia dos códigos da folha

Na administração de turnos, abra **Importar códigos da folha para Escalas**. A prévia lista novos registros, registros já salvos e conflitos. Confirme a cópia só depois de conferir os códigos que serão gravados. Para códigos oficiais ausentes da origem, informe uma linha no formato `código; entrada saída`; use quatro marcações se houver intervalo. Para incluí-los sem ler o Validador, desmarque **Incluir códigos atuais do Validador**.

A cópia é aditiva: não altera o Validador, não renumera o catálogo de Escalas, não sobrescreve referências já aceitas e não grava em escalas. A confirmação confere de novo a versão da prévia. O Validador só é lido dentro dessa ação administrativa; não há sincronização automática nem retorno para a consulta antiga.

Se o mesmo horário já estiver cadastrado nos dois sistemas, a prévia marca o código da folha como **Só vínculos**. Escalas mantém seu turno atual e usa o identificador da folha apenas para conciliar exportações. O código não aparece como opção alternativa de troca nem autoriza cadastrar um segundo turno. Códigos informados manualmente e em conflito com o catálogo próprio continuam pendentes de conferência.

## Ordem de implantação e retorno

1. Validar a migração aditiva, a cópia e os fluxos administrativo/nominal em PostgreSQL isolado. Conferir as referências já persistidas abaixo de 1300 com a prévia do lote, incluindo suas marcações completas e códigos ausentes. Resolver divergências antes de liberar a operação.
2. Usar o release padrão conforme o runbook. Na primeira promoção sobre o app existente, o wrapper exige `ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED=1`. Essa pausa impede novas escolhas dependentes da folha, novos códigos internos e exportações que consultam a base ainda em conferência. A cópia administrativa continua disponível, assim como PDF/XLSX das publicações congeladas. O atalho emergencial não aplica a migração.
3. Na janela pausada, conferir e copiar o lote no painel administrativo. A conferência de 08/12/2026 encontrou, somente em leitura, 291 códigos na origem, sete horários coincidentes com turnos internos e zero vínculos abaixo de 1300 nas revisões atuais. Refaça a conferência antes de gravar; esses números não são um limite codificado. Complete os dois códigos oficiais informados para a Matriz: `0993; 07:00 13:00` e `0003; 13:00 19:00`. Nenhuma função deve recriar as jornadas de seis horas no TXT de cadastro.
4. Reabra a operação somente após conferir a cópia e as pendências. Use `ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED=0` e recrie somente o App com a mesma imagem/configuração comprovadas. Se necessário, conserve `ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED=1` para pausar novas escolhas na grade sem bloquear leitura e TXT. Verifique TXT de vínculos, TXT de cadastro, PDF/XLSX, herança mensal e permissões. Preserve o estado dos feriados municipais.
5. Para contingência, volte a pausar os fluxos na mesma imagem, sem excluir a base. Depois que a base independente for usada, não volte para uma imagem que consulta a tabela do Validador: ela não garante o mesmo catálogo. Retenha imagem compatível, backup verificado e a prova da cópia inicial.

## Aceite mínimo do calendário

Umuarama e Icaraíma (somente 02) devem resolver as suas próprias datas. Uma edição em apenas um grupo/mês não deve ativar feriados automáticos em um rascunho manual de outro grupo/mês. Uma proposta nominal deve reconhecer feriados fechados obtidos pelo servidor sem admitir datas fabricadas. Publicações e exportações históricas devem manter o calendário congelado.

No painel administrativo, **Conferir impacto** mostra o antes/depois do calendário e separa os rascunhos afetados das publicações preservadas. Salvar muda apenas o calendário global. A auditoria registra município, data e estados anterior e novo. Fechar a loja não concede, por si só, feriado remunerado nem autoriza trabalho em feriado. O armazenamento permanece compatível com a versão anterior: datas manuais continuam com o nome **Feriado cadastrado**.

No rascunho, abra **Conferir feriados**. O operador pode consultar a filial concedida. Para aplicar, precisa poder salvar o rascunho e aplicar a escala. Confirme somente se o recorte e as datas estiverem corretos. O comando não roda o Solver, não altera marcações já preenchidas e não converte um fechamento adicional em folga. Se houver trabalho, jornada entrando pela madrugada, mínimo obrigatório, feriado salvo em dia reaberto ou outra proteção incompatível, o rascunho não muda: revise o conflito indicado. Um XLSX que abrange a data pendente pede a conferência do feriado; arquivos de um recorte não afetado continuam no fluxo normal.
