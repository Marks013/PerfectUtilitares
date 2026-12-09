# Treinamento temporário em outra filial

## Decisão operacional

- Somente o administrador configura, altera ou cancela a realocação. Não há troca de lotação, cópia de cadastro ou mudança de matrícula.
- O início e o último dia de treinamento são inclusivos. O retorno à filial de origem é no dia seguinte, sem ação manual.
- Horas efetivamente programadas no treinamento contam na jornada individual e nas regras de dias trabalhados e descanso. Não entram na cobertura do setor em nenhuma das duas filiais. Na grade a marcação é treinamento, não folga nem afastamento.
- Uma publicação anterior é imutável. Trabalho já publicado em conflito exige revisão pelo fluxo existente, sem reabertura automática.

## Fluxo administrativo

Na ficha da pessoa em **Equipe e horários por filial → Realocação temporária para treinamento**, o administrador informa destino e datas. A prévia confere as revisões atuais da mesma empresa e identifica rascunhos faltantes ou sobrepostos, marcações protegidas, trabalho já publicado, afastamentos, dupla marcação, virada de madrugada e impacto sobre os mínimos confirmados na origem.

Quando não há bloqueios, **Confirmar realocação** cria em uma transação as novas revisões dos rascunhos envolvidos, sem publicar. Se a vigência cruza a competência, é necessário ter o rascunho correspondente nas duas filiais, em cada competência. O treinamento usa o horário salvo na origem; não cria horas, horários ou folgas. A origem exibe os dias trabalhados como **TR** e o destino recebe o vínculo na seção de **Realocações para treinamento**, somente para consulta. O PDF e o XLSX exibem os treinamentos separadamente, sem mudar as marcações da aba Escala usadas na reimportação.

Para alterar uma realocação ainda não publicada em nenhum dos lados, confira novamente o intervalo original, use **Desfazer realocação** e depois confirme o novo período. Desfazer remove os espelhos nos dois lados e restaura os bloqueios originais, sem trocar a jornada. Uma realocação que já consta de uma escala publicada não pode ser desfeita por esse atalho, mesmo se os rascunhos forem reabertos.

## Contrato técnico

1. Prender a confirmação às revisões das duas filiais e da Base Global. Revalidar permissão, data, matrícula e ausência de conflitos sob o lock do tenant. Confirmar a realocação e o vínculo dos dois rascunhos juntos, ou não gravar nada.
2. Manter uma única jornada individual. A escala de destino pode mostrar o vínculo por data, mas não deve criar outra fonte editável para a mesma marcação. Conferir a carga, o repouso entre jornadas, o semanal, a sequência de dias e os domingos na combinação das duas filiais, inclusive na virada de mês e de madrugada.
3. A jornada continua no rascunho de origem e uma cópia de consulta, fora da equipe usada pelo Solver, aparece no destino. O motor recebe a exclusão por pessoa e dia, sem os dados administrativos da realocação. Ela remove a contribuição apenas da cobertura, preservando a jornada, o descanso e as folgas. Não há alteração de lotação ou de código da folha.
4. Manter as duas grades consistentes na reimportação, na edição de datas e no cancelamento. Uma atualização da Base Global não pode apagar o vínculo de treinamento. Congelar a leitura da publicação na revisão que a originou mesmo depois do retorno ou de uma mudança posterior.
5. O campo novo é opcional para ler dados antigos. Versões anteriores com esquemas JSON estritos não podem ser alvo de retorno depois que a primeira realocação for gravada sem antes provar um leitor compatível. Nenhum comando de confirmação altera a Base Global ou exige uma migração SQL.
