# Escalas: o que dezembro ensinou ao fluxo geral

Base auditada: `281889e49ef050c04a98a0be8a6e471e6fbe84c9`. Inventário dos
planejamentos de 01 a 31/12/2026 consultado em produção somente em leitura.
As revisões abaixo identificam a amostra, não são parâmetros do código. O
levantamento cobre os ajustes verificáveis no histórico Git e nas revisões
atuais: não reconstrói edições manuais antigas sem trilha comprovada.

## Por filial e regra

| Filial e revisão observada | Ajuste, importância e destino |
| --- | --- |
| 01 — Matriz, publicada r47 | **Alta.** Preservação de jornadas parciais e de horários manuais diante da atualização da equipe e da herança (`52157392`, `4dad8343`, `d33561d9`). Mantém-se geral a conservação da jornada/histórico sem inventar relógio. O perfil de fim de semana fixo e o aviso de telefonista para os códigos 0993/0003 permanecem restritos aos critérios originais. |
| 02 — Icaraíma, publicada r49 | **Alta.** Um `T` em folga editável pode aproveitar a escolha manual vigente, ou substituí-la se o arquivo indicar um novo horário válido (`aa8db239`, `281889e4`). Vale para qualquer filial. O domingo fechado e o calendário de Icaraíma são características da filial, não regras a copiar. |
| 06 — Big, publicada r48 | **Alta.** Respeitar recorte de datas, dias protegidos e pausa remunerada sem reinterpretar o relógio (`35ff3729`, `bdb1d518`). O mecanismo de recorte é geral; a obrigatoriedade do pós-12/12/2026 no Big e a retirada controlada do histórico 6×1 são exceções da transição. |
| 07 — Hiper, publicada r33 | **Alta.** Herança vem da origem correta e mantém os feriados e afastamentos; a grade e o XLSX reconhecem a realocação no destino durante sua vigência (`01c2ba9a`, `4cf917e4`, `d33561d9`). Em janeiro, o XLSX revelou casos gerais de `T` antigo, AF pendente, preferências fixas e importação do mês inteiro; veja abaixo. |
| 08 — Tiradentes, publicada r23 | **Alta.** Cobertura histórica de abertura é referência, não um novo mínimo. Preservar demanda configurada e calendário real (`a505e1c8`, `565b1c99`, `b8b00f10`, `9801fffc`). As estimativas de abertura de 01 a 05/12 não substituem estimativas de outros meses. Não há exceção de XLSX exclusiva desta filial. |
| 10 — Atacado, publicada r13 | **Alta.** Perfil de fim de semana fixo e ajuste apenas de entrada conforme sua configuração (`204f17a4`, `bb7bdb7e`). O motor deve obedecer ao perfil configurado; não ativá-lo por semelhança de nome, planilha ou hábito. |
| 11 — Castelo, publicada r38 | **Alta e datada.** Opt-in de uma folga na semana de 13 a 19/12/2026; ENC usa a mesma exceção de distribuição. O aviso publicável para 50h24 exatas no Castelo não é um aumento geral de limite (`e313a5c7`, `5034ea1f`, `3c1d6c39`). Não copiar para janeiro ou autorizar excesso em outra filial por inferência. |
| 16 — Multi Atacado, rascunho r10 | **Alta.** Perfil comum, diferente do Atacado 10. A opção de uma folga consta no rascunho de dezembro, dentro da mesma janela datada. Sem regra específica confirmada para importar ou publicar 50h24. |
| 18 — rascunho r43 | **Alta.** Realocação vinculada aos dois planejamentos. A jornada e o descanso acompanham a pessoa sem duplicar cobertura no destino (`01c2ba9a`, `4cf917e4`, `d33561d9`). A mesma proteção vale em outras filiais e na virada do mês. |

## O que é comum a todos os planejamentos

- **Já geral:** fechamento adicional respeitado pelo Solver sem confundir
  feriado oficial confirmado; herança de mesma filial e meses consecutivos;
  manutenção da virada de feriado quando a folga é herdada; realocação protegida
  na importação; três folgas comuns exatamente na virada da semana como aviso,
  sem liberar sequências maiores ou três na mesma semana; códigos e jornadas da
  folha reconhecidos pela geometria, sem mudar a duração.
- **Neste lote:** `T` legado com horário verificável passa a expressar trabalho;
  importação do mês todo mantém a mesma precedência de um recorte sobre
  preferências individuais; pares fixos de fim de semana só são inferidos com
  três semanas completas e coerentes, sem transformar folgas pontuais em
  preferência; AF pendente não gera uma segunda lista de bloqueios calculados
  como se os dias fossem normais. As regras são conferidas de novo após a
  confirmação. Essas mudanças não consultam código de filial nem mês.
- **Não generalizar:** exclusão do histórico 6×1, calendários/fechamentos
  locais, exceção datada de uma folga, exceção de publicação de 50h24 e exceções
  de jornadas específicas. Casos futuros semelhantes devem partir de
  parâmetros administrativos explícitos, com vigência, sem copiar uma
  autorização anterior. Não alterar publicações nem registrar afastamentos
  sem a confirmação normal do importador.

## Evidência do Hiper, janeiro de 2027

No rascunho r2, a reprodução com o XLSX fornecido, sem gravação, encontrou
41 linhas inicialmente sinalizadas. Com as correções, restaram 12 linhas de
correção imediata e 14 linhas com AF sem lançamento correspondente na Base
Global ou rascunho, a confirmar na prévia. Os grupos são distintos; os 12 não
constituem aprovação da escala nem substituem a validação após confirmar AF.
Entre os bloqueios reais: horário em formato inválido (85), matrícula vazia
(109), carga de 50h24 na semana de 10 a 16/01 (42) e rodízio ou folgas
incompatíveis em outras linhas. Nenhuma planilha ou grade real foi modificada.

## Regressões que protegemos na validação

A primeira rodada integral reproduziu cinco falhas também em `281889e`.
Quatro vinham de expectativas anteriores à retirada do apêndice de horários e
à exclusão de referências sem trabalho da folha `Horarios`. A outra mostrou
que a importação dividia uma vigência de horário idêntico ao passar por novas
folgas entre dois dias trabalhados. O teste mantém a exigência de uma única
vigência nesse caso, sem aplicar horário ao último dia se ele for apenas uma
folga. A capacidade nominal continua no relatório de horários em PDF, separada
da carga efetivamente trabalhada.
