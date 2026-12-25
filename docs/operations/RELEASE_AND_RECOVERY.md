# Operação segura: release, incidente e recuperação

**Objetivo:** procedimentos de conferência; releases normais dependem de autorização e do recibo de qualidade previsto em `AGENTS.md`. A exceção para incidentes está descrita abaixo.

## Antes de editar / integrar

1. Registrar `git rev-parse HEAD` e `git status --porcelain`; não descartar mudanças locais.
2. Conferir permissões, schemas, snapshots antigos e o que muda no resultado público.
3. Executar testes direcionados, CI do SHA final e revisão do diff. Um PR verde não certifica produção.
4. Confirmar checks obrigatórios em GitHub Rulesets: o simples indicador `protected=true` não basta.

## Antes de implantar

No checkout autorizado, limpo e já na revisão final, mantenha o override operacional do PostgreSQL. Use a versão de Node de `web/.nvmrc` em uma sessão isolada; não altere o Node padrão do servidor. Confira capacidade de disco, memória e disponibilidade do ambiente descartável antes de criar imagens ou iniciar a suíte.

Antes de preparar as imagens e novamente antes de iniciar `quality`, confira o filesystem da raiz e os que receberão arquivos da fase, incluindo o diretório temporário do E2E, a raiz de dados do Docker e o checkout da candidata. Use a reserva da fase e exija pelo menos 30 GiB disponíveis **após** descontá-la em cada filesystem verificado. A ocupação projetada é informativa. A guarda [perfectutilitares-release-space.py](../../web/ops/perfectutilitares-release-space.py) recebe `--reserve-gib N` e um `--filesystem CAMINHO DISPOSITIVO_ESPERADO` por diretório. Obtenha o identificador decimal com `stat -c %d` no ponto de montagem esperado e verificado. Se houver `STORAGE_CAPACITY_LOW`, confira os bytes faltantes e corrija a capacidade no host. Se houver `STORAGE_CAPACITY_UNAVAILABLE`, verifique o caminho e a montagem antes de prosseguir.

Reserve um PostgreSQL exclusivamente para esta validação. A imagem exata consta em [release-test-postgres.mjs](../../web/scripts/release-test-postgres.mjs). O contêiner exige uma rede dedicada (`perfectutilitares-release-net-<nonce>`), nome `perfectutilitares-release-pg-<nonce>`, label `com.perfectutilitares.release-test=<nonce>`, armazenamento de dados em tmpfs, nenhuma porta publicada e verificação de saúde ativa. Use um nonce hexadecimal de 16 caracteres, banco `perfectutilitares_release_test`, usuário `release_quality` e senha descartável forte, sem registrar credenciais. Nunca use o serviço `db` do Compose de produção ou outro banco persistente.

Em `web/`, selecione o ID completo do contêiner autorizado, mantendo o identificador para o consumo do comprovante. Por exemplo, com `release_test_postgres_container` já apontando para esse contêiner:

```sh
export ESCALAS_RELEASE_POSTGRES_ID="$(docker inspect --type container --format '{{.Id}}' "$release_test_postgres_container")"
```

Prepare a imagem do Solver da revisão candidata e informe seu ID em `E2E_ESCALAS_SOLVER_IMAGE`. Confira `AGENTS.md`; prepare as duas imagens PDF e execute a qualidade integral **uma única vez**:

```sh
release_sha="$(git rev-parse HEAD)"
build_date="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export E2E_PDF_WORKER_IMAGE="web-pdf-worker-e2e:$release_sha"
office_candidate="web-pdf-office-sandbox-e2e:$release_sha"
docker build --target pdf-worker --build-arg "SOURCE_REVISION=$release_sha" --build-arg "BUILD_DATE=$build_date" -t "$E2E_PDF_WORKER_IMAGE" .
docker build --build-arg "SOURCE_REVISION=$release_sha" --build-arg "BUILD_DATE=$build_date" -t "$office_candidate" ops/pdf-office-sandbox
export E2E_PDF_OFFICE_SANDBOX_IMAGE="$(docker image inspect --format '{{.Id}}' "$office_candidate")"
npm run quality
```

O `quality` mede cobertura com a suíte inteira; por isso cada teste do Vitest tem 15 s (`web/vitest.config.ts`). Um teste que estoure esse limite no servidor indica travamento ou lentidão a investigar.

O recibo local da qualidade vale 24 horas. Ele vincula o commit, o conteúdo, o runtime, a seleção do PostgreSQL isolado e o ID da imagem Office escaneada e usada no E2E. Preserve a imagem e o perfil da execução (sem copiar credenciais), inclusive os IDs exportados acima. Execute **um único** `npm run docker:deploy`, que constrói App, worker PDF, Solver e migrador e promove a **mesma** imagem Office já aprovada, sem reconstruí-la. O sandbox precisa ficar saudável na revisão e imagem esperadas antes da atualização do app e do worker. O smoke do script confirma acesso ao socket a partir do worker. Faça também smoke funcional DOCX/XLSX com dados sintéticos. Nunca substituir uma imagem aprovada por outra com apenas o mesmo rótulo de commit.

Não copiar `.env`, dumps ou credenciais para a CI. Verificar volumes e schema antes de alterações de banco.

A varredura das imagens com Trivy não filtra severidades: o log conta críticas, altas, médias, baixas e sem classificação. O release continua bloqueado por achados altos ou críticos, falha do scanner, fim de suporte ou inventário incompleto. Achados médios, baixos e sem classificação são visíveis para triagem e não bloqueiam por si só. O deploy varre os IDs exatos das imagens construídas antes de promovê-las.

Escalas: o lançamento de afastamentos pelo XLSX grava motivos opcionais no rascunho e, quando vinculado, na Base Global. Após a primeira gravação, não restaure imagens anteriores a `bdb1d51`: elas rejeitam o formato. A revisão `bdb1d51` permite consultar esses registros em contingência, mas não é uma versão segura para editar ou reprojetar afastamentos com motivo. Para retomar essas escritas após um incidente, use uma revisão que preserve o motivo tanto na edição quanto na projeção da Base Global.

Escalas — FPRE113: antes de liberar o uso de códigos de folha de 1300 a 1499, qualifique uma imagem de retorno que leia essas referências no catálogo e em `manualShiftOverrides[].catalogCode`. A revisão anterior que só aceita 1–1299 pode rejeitar a leitura de um rascunho após a primeira gravação nessa faixa. A reversão não deve apagar referências, checkpoints de emissão ou ajustes de jornada. Confira em PostgreSQL isolado tanto a migração sobre dados existentes quanto a reabertura do mesmo rascunho pelo destino de contingência. O importador só deve receber um arquivo real depois de confirmar seu leiaute em prévia, sem emissão ou aplicação automática.

A opção de uma folga de 13 a 19/12/2026 fica desligada por padrão e é salva na configuração daquela filial e competência, inclusive nos snapshots aprovados. Após o primeiro uso, preserve uma revisão de retorno que leia `allowSingleRestDec2026Transition`; imagens anteriores rejeitam esse campo. A reversão da decisão operacional é feita em Ajustes, com nova conferência e aprovação, sem editar versões publicadas nem apagar o histórico.

### Corte de Escalas: realocação e exceção individual de domingo

1. A gravação de realocações e da exceção individual de domingo fica **sempre ligada**: `ESCALAS_EXTENDED_SNAPSHOT_WRITES` assume `1` quando não definida. Só o valor `0` pausa novas gravações (uso de contingência), sem alterar rascunhos ou publicações já gravados. O deploy não exige mais prova isolada nem a mesma revisão já em execução para essa chave.
2. Uma pausa de contingência (`=0`) impede novos vínculos e mudanças da exceção individual, inclusive por requisição direta, mas continua lendo e preservando os valores já salvos.
3. Depois da primeira gravação nova, **não volte para `3c1d6c39`**: ele não lê `employees[].allowTwoConsecutiveSundays` ou `trainingTransfers`. Se houver um incidente na funcionalidade, pause novas gravações usando o runtime compatível de retorno, sem apagar dados nem restaurar o banco para antes das edições. Caso o runtime compatível também falhe, corrija para frente. Restaurar um backup anterior pode descartar novas edições e não substitui a reversão de código.

O migrador da publicação aplica o esquema. Execute a carga inicial somente na
[primeira instalação com banco novo](../../web/DEPLOY_ORACLE_UBUNTU.md#publicar).

### Corte de Escalas: folga individual em feriado fechado

A liberação individual de folga em feriado fechado fica **sempre ligada**: `ESCALAS_HOLIDAY_REST_WRITES` assume `1` quando não definida, no código e no Compose principal. Só o valor `0` pausa novas aprovações (uso de contingência), sem remover as já gravadas, e a retirada de uma aprovação continua permitida. O deploy não exige prova isolada nem um segundo passo para essa chave. O override `web/ops/escalas-holiday-rest.compose.yml` continua aceito em configurações que já o incluem e também assume `1`. Não retorne para imagens que rejeitem `assignments[].holidayRestApproved` depois da primeira gravação.

### Escalas: jornada de 42 horas sem sugestão de horários

Na jornada de 42 horas a geração sugere só folgas e mantém os horários cadastrados (os códigos a partir de 1500 já fixam os horários de 42h). Os modos "Folgas e horários" e "Só horários" são recusados nessa jornada (`ESCALA_CLOCK_SUGGESTION_DISABLED`), e um novo mês herdado de um planejamento de 42h já nasce em "Só folgas". Em 40h e 44h nada muda. A chave `ESCALAS_42H_CLOCK_SUGGESTIONS=1` reativa a sugestão só no servidor, como contingência; a tela continua oferecendo apenas folgas em 42h. Planilha e PDF exportados não mudam.

Na operação, `F` no feriado fechado solicita conferência; a cor da célula não autoriza nada. O administrador aprova ou retira na célula da Grade de folgas. A decisão vale apenas para aquela pessoa e data, não lança trabalho nem publica automaticamente. Se a data ainda estiver sem marcação, primeiro preencha os feriados da grade.

### Registro da release na retenção do servidor

Depois que a implantação fica saudável, `docker-production.mjs` (fluxo normal e emergencial) chama `server-release-retention.py --record-only <sha>`, que grava a produção e seus predecessores no registro de reversão. Isso exige root com a trava `/run/lock/server-operations.lock` no descritor 9. Dentro de `perfectutilitares-recorded-deploy <sha> -- <comando>` o wrapper registra no fim e o script não repete (`PERFECTUTILITARES_RETENTION_RECORDED_BY_WRAPPER=1`). Sem a trava, sem root ou com o script ausente, o deploy continua saudável e o log mostra uma linha `Aviso:` com o comando para repetir o registro. Confira essa linha ao fim de cada implantação; sem o registro a retenção adia a limpeza.

Forma recomendada de lançar (o lançador segura a trava no descritor 9 e o wrapper registra no fim; o comando de deploy roda como o usuário do checkout, nunca como root, com o Node fixado em `.nvmrc` no PATH):

```sh
SHA=<sha-completo>
sudo bash -c 'exec 9<>/run/lock/server-operations.lock; flock -n 9 || exit 75
  cd /home/ubuntu/PerfectUtilitares/web
  exec /usr/local/sbin/perfectutilitares-recorded-deploy "$0" -- runuser -u ubuntu -- env HOME=/home/ubuntu PATH=/home/ubuntu/node-iso/node-v24.24.0-linux-arm64/bin:/usr/bin:/bin npm run docker:deploy' "$SHA"
```

Para a emergência troque o final por `npm run docker:deploy:emergency -- "$SHA" "<motivo>"`. Lançar sem o wrapper (`nohup bash ~/script.sh` sem a trava) continua funcionando, mas o registro não acontece e o aviso aparece no log.

### Implantação emergencial sem migração

Use apenas para incidente urgente com autorização explícita do responsável para dispensar a suíte e o recibo. Registre o incidente, o motivo sem dados sensíveis, o SHA integral a implantar e os IDs do App, worker PDF, Solver e sandbox Office. Confirme a distribuição do ambiente e os mounts de produção sem imprimir segredos. Execute o comando abaixo no checkout autorizado e limpo, com a composição de produção carregada, sob o lock exclusivo `/run/lock/server-operations.lock`. O exemplo deve receber o SHA aprovado, não um SHA descoberto implicitamente durante a execução.

```sh
npm run docker:deploy:emergency -- <sha-completo> "<motivo-do-incidente>"
```

O comando não cria recibo nem serve como validação para outra implantação. Ele recusa um SHA diferente de `HEAD`, uma origem divergente ou mudanças em `web/prisma` e `web/prisma7.config.ts` desde a revisão ativa do app. Se o código exigir migração ou seed, use o fluxo normal com qualidade e preparo de banco; não há opção para forçar essa operação em emergência.

Com Compose válido, banco saudável e conversor isolado previamente aprovado e saudável, a emergência constrói somente App, PDF e Solver. A primeira promoção do sandbox e mudanças de sua imagem, contrato de socket ou Compose exigem o fluxo normal. Na emergência o sandbox é preservado no mesmo ID e revisão; ele não é reconstruído ou atualizado. A atualização usa `--no-deps`, sem migração, seed, recriação do banco ou limpeza de cache. Preserve o log e faça conferência imediata dos fluxos afetados.

## Diagnóstico de Escalas

1. Registrar apenas SHA, filial/código autorizado, mês, modo, revisão, fase, status e métricas agregadas. Oculte matrículas, nomes e conteúdo privado.
2. Separar problema de regras, solver, timeout, importação, concorrência ou cobertura.
3. Verificar se há setores vazios em datas abertas e se a referência é `estimated` ou mínimo confirmado; uma estimativa não é obrigação operacional.
4. Conferir períodos domingo–sábado, folgas fixas expressas, feriados, histórico, vínculos parciais e turnos noturnos cruzando domingos.
5. Diante de proposta inválida, preservar a última revisão conferida. Não publicar ou aplicar resposta do solver sem verificador independente. `HOURS_ONLY` não gera folgas.
6. Referências só são válidas para o contexto e revisão em que foram geradas. No calendário de dezembro de 2026, as estimativas novas consideram três dias de trabalho na abertura de 1 a 5/12 (menos feriados aplicáveis para a equipe elegível). Para uma referência antiga, use **Recalcular apenas estimativas** na área Cobertura: revise os valores antes de salvar. O comando não altera mínimos cadastrados nem dias da grade.
7. Compare separadamente mínimos não atendidos, equipes inteiras de folga e desfalque estimado por faixa. Referência mantida e busca sem conclusão não equivalem a nova proposta nem provam inviabilidade. Em dezembro, a recuperação tenta primeiro as semanas com mais setores/dia vazios, sem relaxar as proteções ou ampliar os orçamentos de 12/23 s.

## Backups: verificação read-only

Conforme acesso autorizado ao servidor, consultar sem imprimir conteúdo confidencial:

```sh
systemctl list-timers --all | grep perfectutilitares-backup
systemctl status perfectutilitares-backup.timer perfectutilitares-backup-verify.timer
journalctl -u perfectutilitares-backup.service -u perfectutilitares-backup-verify.service -n 80 --no-pager
```

O script diário gera `pg_dump` custom, SHA256 e, se configurado, `rclone check`. O verificador mensal restaura em banco de **verificação**. Não execute restauração em produção para testes; não ative remoto nem rotacione segredos sem política aprovada.

Registrar última execução válida, última restauração isolada, existência de cópia off-site e objetivos RPO/RTO definidos pelo proprietário. Caso desconhecidos, indicar **não verificado**, nunca "backup garantido".

## Incidente / rollback

- Interromper novas publicações **somente por procedimento operacional autorizado** e preservar logs sem PII.
- Registrar o SHA da aplicação e das imagens, revision do banco, resultado da última CI e último snapshot íntegro.
- Verificar a compatibilidade de dados novos com versão anterior. Reversão não pode usar leitor legado incapaz de interpretar schemas/calendários recentes.
- Para reverter após a promoção Office, use a última combinação compatível e aprovada de worker PDF, sandbox e montagem de socket; não use o LibreOffice antigo como fallback. Preserve os dados e o PostgreSQL. O socket é efêmero e não requer backup; nunca use `down -v` para recuperá-lo.
- Validar login, permissões, geração, exportação, Unimed, PDF, presença e jobs após qualquer rollback autorizado.
