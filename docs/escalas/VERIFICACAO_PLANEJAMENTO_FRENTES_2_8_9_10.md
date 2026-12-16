# Verificação das frentes 2, 8, 9 e 10 do planejamento de Escala

Data: 16/12/2026. Escopo: continuação do PR #91, sem mexer nele.

## O que mudou

- **Frente 2.** Escolher um horário manual para uma pessoa (seleção datada do catálogo) deixa de tornar o cenário obsoleto. A impressão digital do cenário (`generationScenarioBasis`) e a checagem do cliente (`scenarioDefinitionChanged`) ignoram `manualShiftOverrides`, `manualShiftBaseIds` e os turnos criados só por essa escolha. Bases geradas antes da mudança continuam válidas. A revalidação da pessoa e da semana continua na prévia da troca de turno, nas regras `MANUAL_SHIFT_*` e na validação completa antes de aprovar ou publicar. O solver já recebe `manualShiftByDate`, então regenerar mantém as células editadas.
- **Frente 8.** As nove planilhas reais (BIG, Castelo, Hiper, Matriz, Tiradentes, Icaraíma, Hiper e Matriz de janeiro, Multi Atacado) foram lidas e planejadas contra o FPRE136 real: nenhuma tem “Varia no mês” e nenhuma falha na leitura. Duas linhas pedem conferência da equipe: a matrícula 7559 (BIG) não está no FPRE136 e a 7353 (Hiper, aba Treinamento) está em outra filial. Um teste de ida e volta com uma pessoa com dois horários no mês passa nos modos `rest` e `both`.
- **Frente 9.** O FPRE113 passa a valer linha a linha: as linhas válidas são registradas e as divergentes ficam de fora e listadas. Só é recusado quando nenhuma linha pode ser aproveitada. Na importação do FPRE136 para a base global, um arquivo que tira de uma vez 5 ou mais pessoas e 30% ou mais de uma filial mostra um aviso de arquivo parcial antes da confirmação das saídas.
- **Frente 10.** Os 84 códigos de validação emitidos pelos validadores têm orientação própria (o quê, quem, onde corrigir). Um teste lê o código-fonte dos validadores e falha se um código novo nascer sem orientação.

## Verificação feita

- `tsc --noEmit`, `biome lint`, `knip`, `quality:module-size` e `quality:route-tests`: sem pendências.
- Vitest de `src/lib/escalas`, `src/components/escalas` e `src/app/api/escalas`: 297 arquivos, 4518 testes passando.
- Não foram executados nesta sessão: `npm run quality` completo, E2E isolado, build e deploy.

## Não feito, e por quê

- Atualização de código salvo do FPRE113 com confirmação: um código de folha fixado é imutável pela regra do projeto; mudar isso pede decisão do Samuel.
- Ficha única de pessoa e orientação para os 305 códigos de erro de API: exigem desenho de tela e revisão de cada mensagem.
- Decisão 4 (chaves `ESCALAS_HOLIDAY_REST_WRITES` e `ESCALAS_EXTENDED_SNAPSHOT_WRITES` em produção): só dá para conferir no servidor, por Remote Control.
