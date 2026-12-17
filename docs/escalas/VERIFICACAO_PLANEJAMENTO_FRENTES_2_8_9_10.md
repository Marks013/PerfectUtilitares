# Verificação das frentes 2, 8, 9 e 10 do planejamento de Escala

Data: 16/12/2026. Escopo: continuação do PR #91, sem mexer nele.

## O que mudou

- **Frente 2.** Escolher um horário manual para uma pessoa (seleção datada do catálogo) deixa de tornar o cenário obsoleto. A impressão digital do cenário (`generationScenarioBasis`) e a checagem do cliente (`scenarioDefinitionChanged`) ignoram `manualShiftOverrides`, `manualShiftBaseIds` e os turnos criados só por essa escolha. Bases geradas antes da mudança continuam válidas. A revalidação da pessoa e da semana continua na prévia da troca de turno, nas regras `MANUAL_SHIFT_*` e na validação completa antes de aprovar ou publicar. O solver já recebe `manualShiftByDate`, então regenerar mantém as células editadas.
- **Frente 8.** As nove planilhas reais (BIG, Castelo, Hiper, Matriz, Tiradentes, Icaraíma, Hiper e Matriz de janeiro, Multi Atacado) foram lidas e planejadas contra o FPRE136 real: nenhuma tem “Varia no mês” e nenhuma falha na leitura. Duas linhas pedem conferência da equipe: a matrícula 7559 (BIG) não está no FPRE136 e a 7353 (Hiper, aba Treinamento) está em outra filial. Um teste de ida e volta com uma pessoa com dois horários no mês passa nos modos `rest` e `both`.
- **Frente 9.** O FPRE113 passa a valer linha a linha: as linhas válidas são registradas e as divergentes ficam de fora e listadas. Só é recusado quando nenhuma linha pode ser aproveitada. Na importação do FPRE136 para a base global, um arquivo que tira de uma vez 5 ou mais pessoas e 30% ou mais de uma filial mostra um aviso de arquivo parcial antes da confirmação das saídas.
- **Frente 10.** Os 84 códigos de validação emitidos pelos validadores têm orientação própria (o quê, quem, onde corrigir). Um teste lê o código-fonte dos validadores e falha se um código novo nascer sem orientação.

## Verificação feita

- `tsc --noEmit`, `biome lint`, `knip`, `quality:module-size` e `quality:route-tests`: sem pendências.
- Vitest de `src/lib/escalas`, `src/components/escalas` e `src/app/api/escalas`: 301 arquivos, 4837 testes passando (após a terceira leva).
- Não foram executados nesta sessão: `npm run quality` completo, E2E isolado, build e deploy.

## Segunda leva (mesmo PR)

- **Frente 10, erros de API.** `escalaFailure` acrescenta “Onde corrigir: …” (e o próximo passo para pedidos vencidos, sem permissão ou pausados) à mensagem de todo `EscalaError`, sem mudar código nem status. O teste `error-guidance.test.ts` lê o código-fonte e falha se um código lançado (hoje 302) ficar sem área.
- **Ficha única da pessoa.** Cada pessoa da lista da equipe ganha a seção “Ficha da pessoa” com dados, horários (inclusive manuais), folgas, autorizações do administrador e afastamentos. É consulta: a edição continua nos botões ao lado.
- **FPRE113.** Código salvo continua imutável; o conflito agora explica que o código não é alterado e que a revisão é do administrador.

## Terceira leva: cargo, setor e transferência (mesmo PR)

- **FPRE113.** Não reconhece transferência de filial, mudança de cargo nem de setor: lê só código de jornada e marcações. Isso não muda.
- **FPRE136.** O resumo do impacto passa a listar, por pessoa, “Mudaram de cargo ou setor” com o valor antigo e o novo, ao lado das transferências de filial. Vale a partir da importação, como já valia.
- **Planilha XLSX.** Setor e Cargo (colunas A e D) são lidos e comparados com o cadastro pela matrícula; célula vazia, maiúsculas, acentos e espaços repetidos não contam. A prévia mostra “Cargo ou setor diferentes do cadastro” com antes e depois. Só o administrador atualiza, marcando a confirmação; sem marcar, a planilha é aplicada e o cadastro não muda. Em filial com Base Global o cargo e o setor são gravados na base e no rascunho na mesma transação (nova revisão da base, auditoria `IMPORT_WORKBOOK_IDENTITY` sem dados pessoais); em filial sem base, só no rascunho. Afastamentos existentes não são tocados e a transferência de filial continua só pelo FPRE136. Operador que forçar a confirmação recebe 403 (`ESCALA_WORKBOOK_IDENTITY_ADMIN_ONLY`).

## Não feito, e por quê

- Decisão 4 (`ESCALAS_EXTENDED_SNAPSHOT_WRITES` agora é ligada por padrão, sem exigência de prova isolada; `ESCALAS_HOLIDAY_REST_WRITES` em produção): só dá para conferir no servidor; fica com a thread de implantação.
- `npm run quality` completo, E2E isolado, build e deploy.
