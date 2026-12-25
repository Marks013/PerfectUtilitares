# Backup, restauração e hardening

## Contêineres

As imagens-base estão fixadas por digest. Atualize o digest somente após revisar a
imagem oficial, reconstruir e validar o ambiente. Os serviços usam filesystem raiz
somente leitura, capacidades removidas, `no-new-privileges`, `tmpfs` limitados e
logs Docker rotacionados. Dados persistentes continuam em diretórios do host.

O healthcheck da aplicação valida uma consulta `SELECT 1` e a resposta HTTP de
`/login`. O worker valida o heartbeat, a conexão com o banco, os executáveis de
processamento de PDF e os idiomas do Tesseract. O LibreOffice roda em um
sandbox separado, sem rede, com verificação pelo socket Unix.

## Backups

O timer diário mantém todos os snapshots dos primeiros 7 dias e o mais recente
de cada semana ISO até 30 dias em `/home/ubuntu/perfectutilitares-backups`.
Cada snapshot inclui dump PostgreSQL com ACLs, inventário, checksums, a
configuração do host, o arquivo de ambiente do checkout e os modelos Unimed.
O diretório dos modelos vem do Compose efetivo. O backup falha se faltar um
item obrigatório. PDFs temporários ficam fora do snapshot.

A única fonte do script e da unidade de backup é este diretório
(`perfectutilitares-backup` e `perfectutilitares-backup.service`); o
repositório ServerOps não mantém cópia. O script espera a trava
`/run/lock/server-operations.lock` (até `BACKUP_LOCK_WAIT_SECONDS`, padrão
1800 s) e o banco ficar pronto (12 tentativas de 10 s). A unidade roda com o
sistema de arquivos somente leitura e apenas com `CAP_DAC_OVERRIDE`; grava só
na raiz padrão dos backups, em `/run/lock` e em `/root/.config/rclone` (o
rclone regrava ali o token OAuth). Outro `BACKUP_ROOT`, uma cópia "externa" em
pasta local ou outro `RCLONE_CONFIG` precisam de um drop-in em
`/etc/systemd/system/perfectutilitares-backup.service.d/`:

```ini
[Service]
ReadWritePaths=/caminho/usado
```

O instalador e o `--check` leem essas chaves do `.conf` e recusam um caminho que
a unidade não libera. Um remote nomeado do tipo `local` ou `alias` aponta para
uma pasta que essa conferência não vê: ela também precisa do drop-in.

Edite `/etc/perfectutilitares-backup.conf` para mudar retenção. Para uma segunda
cópia, configure um remote do rclone fora do repositório e preencha apenas
`BACKUP_RCLONE_REMOTE`. Use um destino externo com acesso restrito e criptografia,
pois o snapshot contém dados e configurações privadas.

A checagem diária sinaliza em systemd e no journal snapshot ausente ou fora da
janela de `BACKUP_FRESHNESS_HOURS` (32 horas por padrão). Ela ordena pelo
identificador UTC do snapshot. A verificação mensal (dia 1, 05:30) confere o arquivo e
executa a restauração do dump em um banco temporário. Consulte as unidades
`perfectutilitares-backup-freshness.service` e
`perfectutilitares-backup-verify.service` para acompanhar falhas.

Retenção local: no servidor de produção a política do repositório ServerOps
(`server-backup-retention.py`, ativa desde 30/10/2026, timer a cada cinco minutos)
mantém no máximo **dois** snapshots diários concluídos. O script de backup
chama essa política quando ela está instalada; `BACKUP_DAILY_KEEP_DAYS` e
`BACKUP_MAX_AGE_DAYS` só valem onde ela não existe (ou com `BACKUP_ROOT`
diferente do padrão). Por isso restam poucos snapshots locais mesmo com 14
dias configurados; não é perda por falta de disco. A cópia off-site em GitHub
Releases tem retenção própria. Para conferir sem alterar nada:

```sh
sudo ls -1d ~/perfectutilitares-backups/20* | tail
sudo /usr/local/sbin/server-retention-cleanup --dry-run
```

Verificação manual:

```sh
sudo /usr/local/sbin/perfectutilitares-backup-verify latest
sudo /usr/local/sbin/perfectutilitares-backup-verify --freshness
```

Em host segregado, configure um PostgreSQL compatível e os papéis necessários.
Use o mesmo backend externo que recebe os backups. O ensaio baixa o snapshot
em um diretório privado separado, verifica seu inventário, restaura o dump em um
banco temporário e remove os temporários ao terminar.

```sh
sudo /usr/local/sbin/perfectutilitares-backup-verify --remote latest
```

## Instalar ou atualizar os scripts do host

Primeiro compare, sem alterar nada (saída 1 quando há diferença):

```sh
sudo sh web/ops/install-server-protection.sh --check
```

`DIFERENTE` indica um arquivo do servidor que será substituído. Confira se a
diferença não é um ajuste feito direto no servidor que ainda precisa entrar no
repositório. Depois instale com `sudo sh web/ops/install-server-protection.sh`.
Cada arquivo substituído é copiado antes para
`/var/backups/perfectutilitares-server-protection/<data>/`. As configurações em
`/etc` existentes não são tocadas; o sysctl do host pertence ao repositório
ServerOps e só é criado quando falta. Após instalar, rode um backup
(`sudo systemctl start perfectutilitares-backup.service`) e a verificação
(`sudo systemctl start perfectutilitares-backup-verify.service`) e confira o
journal.

## Limpeza após validação e rebuild

A unidade e o timer `perfectutilitares-completed-release-cleanup` pertencem ao
repositório ServerOps (executam `release-paths-cleanup.py`, que vive lá);
este repositório não mantém cópia.
`perfectutilitares-completed-release-cleanup.timer` reconcilia a cada dois
minutos os comprovantes de qualidade e marcadores terminais dos releases
gerenciados. A rotina usa a mesma trava de builds e implantações. Se a
trava estiver em uso, tenta novamente na próxima rodada. Antes de aplicar,
também adquire o `quality.lock` já existente no release. Os launchers abrem
essa trava antes de instalar dependências e a mantêm até o resultado final.

Após um comprovante ou rebuild, só entram na limpeza rápida os subdiretórios
de compilação do E2E anteriores ao evento, ignorados pelo Git e sem montagem
ou consumidor ativo. Um rebuild separado sinaliza sucesso com `build.exit`
na raiz do release, fora do checkout. A execução mantém diagnósticos,
manifestos e recibos e não remove contêineres ou imagens.

O recibo usa o lockfile instalado em `web/node_modules`. Essas dependências
permanecem disponíveis durante a validade do recibo. A conciliação periódica
também remove instalações npm regeneráveis de testes antigos, quando a
retenção de 24 horas venceu e o checkout está desocupado e sem proteção de
publicação ou reversão. O cache do scanner continua sob a rotina diária.

## Limpeza diária de validações encerradas

A manutenção padrão do host (`server-maintenance-cleanup.timer`) pode remover
os caches do Trivy e as dependências regeneráveis do aplicativo, do migrador
e do worker de PDF nas cópias de release com validação encerrada há pelo menos
24 horas. Cada diretório `node_modules` exige um `package-lock.json` rastreado,
um lockfile de instalação regular e nenhum arquivo rastreado dentro dele.
A mesma etapa retira as partes regeneráveis de compilações de E2E deixadas
por execuções encerradas. Ela exige o nome exato com a fase e o ID da
execução, um manifesto regular de build e caminhos sem arquivos rastreados.
São elegíveis os subdiretórios de compilação e cache do Next.js. Logs,
traces, manifestos, resultados dos testes e a pasta de build normal da
aplicação ficam preservados.
A etapa consulta o índice Git uma vez por checkout avaliado. Durante a
rechecagem, um checkout que voltou a ficar protegido é mantido antes de
consultar o Docker. Candidatos elegíveis passam de novo pelas verificações
de contêineres, processos, montagens e arquivos de retorno.

Também pode remover imagens locais de teste do PDF, Office e Solver quando
a validação daquela revisão falhou e não há outra validação, recibo ou
referência que as proteja.
A lista de tags do Docker é confirmada antes de aceitar um plano com alvos.
Um plano vazio usa somente a primeira leitura das tags.
Ela preserva os clones, os logs, os backups, os volumes e as imagens de
produção ou retorno.

O resumo da aplicação informa os bytes livres na raiz antes e depois da
etapa, quando a leitura está disponível. A diferença é a variação medida
no disco compartilhado e pode refletir escritas de outros serviços.

O auxiliar usa a trava global já adquirida pela rotina. Validação, build ou
scanner ativo adiam essa etapa; contêineres, inclusive parados, montagens e
manifestos de retorno também protegem os artefatos referenciados. Em caso de
inventário incompleto, a etapa recusa a limpeza. O timer de pressão de disco é
independente e não muda.

A preparação iniciada por `qualify.sh` ou `qualify-*.sh` também adia a
limpeza, inclusive antes do início da suíte. Quando o Docker muda de estado
durante o inventário, o auxiliar repete a leitura completa uma vez. Se a
instabilidade persistir, adia a etapa e conserva os alvos ainda pendentes.

O inventário de retorno procura os manifestos conhecidos na raiz de releases,
nas pastas diretas de release e em seus subdiretórios diretos `deploy-*`.
Ele não percorre clones ou árvores arbitrárias. Além de
`deploy.previous-images.jsonl` e `deploy-*.previous-images.jsonl`, reconhece o par histórico
`previous-containers.txt` e `rollback-images.compose.yml`. A barra inicial
presente no nome do contêiner registrado pelo Docker não faz parte da chave do
serviço no Compose. O ID de imagem e a revisão capturados continuam protegidos
se a tag de retorno mudar ou sumir.

O fim de uma implantação registrado em `deploy.exit` ou em `deploy-*.exit`
também protege a cópia, inclusive quando a implantação falhou.
Metadados ilegíveis ou referências que o auxiliar não consegue interpretar
impedem a limpeza; os manifestos nunca são executados.

Não use o total “recuperável” do Docker como lista de remoção. Uma imagem sem
contêiner pode ser necessária para retorno, para uma validação ou para outro
projeto. No armazenamento do Docker baseado em containerd, blobs, snapshots e
leases são referências internas; não remova seus arquivos nem use `ctr` para
excluí-los. A rotina trabalha pelo Docker, com alvos exatos e sem `--force` para
imagens. Não apaga volumes nem redes.

Para investigar o uso do disco compartilhado, confira primeiro a partição
com `df`, as montagens com `findmnt` e o espaço de cada diretório com
`du -x`. O `ncdu -x -rr` é uma opção de inspeção interativa em modo somente
leitura. Compare a estimativa do Docker com o espaço observado em `df`
após uma limpeza. Imagens e cache de build podem compartilhar camadas.

Confronte imagens sem tag exibida com o ID completo, referências por digest,
contêineres parados, comprovantes e manifestos de retorno. Confira também
perfis opcionais do Compose, tarefas agendadas e o registro da imagem antes
de aprovar uma retirada por ID. Preserve uma referência pela qual a mesma
imagem possa ser recuperada. Use `docker buildx du` para inspecionar caches
do builder. `journalctl --disk-usage` e `logrotate --debug` permitem conferir
logs por serviço antes de mudar a retenção.

Para recursos de testes deixados por uma execução encerrada, identifique o
ID exato e reconcilie com o log, o resultado, o comprovante e o histórico de
retorno antes de agir. Nome de teste, idade e ausência de clientes não bastam.
Mantenha bancos respaldados por `tmpfs` enquanto a rodada ou o comprovante
correspondente estiver vigente. Preservar os logs não exige deixar toda a
infraestrutura de teste ativa indefinidamente; a retirada deve ser seletiva e
sob a mesma trava, fora de uma validação.

- Simulação no host: `sudo /usr/local/sbin/server-maintenance-cleanup --dry-run`.
- Consulte `sudo journalctl -u server-maintenance-cleanup.service` e procure
  `retired-release-cleanup: summary`. O resumo diferencia alvos previstos,
  removidos e preservados na segunda checagem, e informa se houve adiamento
  ou recusa. Quando o motivo é `active_work`, `blocking_activity` identifica
  a primeira atividade detectada: `validation`, `image_build` ou
  `security_scan`. O resumo não inclui argumentos nem PIDs do processo.
  `retained_by_reason` agrega o motivo da retenção sem expor os IDs
  ou caminhos preservados. Se o auxiliar recusar ou falhar, a rotina ainda
  confere os serviços e os contêineres antes de registrar a falha. A variação
  em bytes é a observada no disco raiz durante a etapa; atividades concorrentes
  podem influenciar esse número.
- Para instalar ou atualizar a integração, use `install-retired-release-cleanup.py`
  ao lado de `perfectutilitares-retired-release-cleanup.py`. Informe o
  SHA-256 atual da rotina em `--expected-sha256` e o SHA-256 do auxiliar em
  `--helper-sha256`. Ao atualizar, informe também o SHA-256 do auxiliar
  instalado em `--expected-helper-sha256`. Execute primeiro com `--dry-run` e depois com
  `--apply`. Essa instalação não dispara a limpeza.
- A instalação guarda a versão anterior em
  `/var/backups/perfectutilitares-maintenance`. Se precisar desfazer, restaure
  a rotina e, numa atualização, o auxiliar anterior sob a mesma trava global.

## Restauração

Ensaie a recuperação integral em ambiente segregado. Registre o horário de
início, a abertura do banco, o retorno do HTTP, o login e o processamento de
um PDF sintético. Em uma intervenção de produção, pause a entrada de tráfego e
aguarde o fim dos trabalhos de PDF antes da troca.

A restauração mantém os locks de manutenção e backup durante a operação.
Antes de parar app e worker, o script restaura em um banco candidato,
compara os nomes e checksums das migrações concluídas com os do banco ativo
e valida consultas essenciais de usuários, PDFs, Escalas e Unimed. No ambiente
com papéis separados, essas consultas usam as permissões do papel `perfect_runtime`.
Um snapshot incompatível requer preparação em banco segregado; o script não
aplica migrações automaticamente. A verificação periódica da integridade do
backup continua separada dessa checagem de compatibilidade para a troca.

Após essas verificações, o script para app e worker e troca os nomes em
uma transação PostgreSQL. O nome do banco anterior aparece na saída.
O script aguarda a saúde dos serviços e verifica a consulta do app com a
credencial de runtime. Uma falha antes da confirmação tenta restaurar a base
anterior e retomar os serviços. Preserve a base anterior até o aceite e
verifique os fluxos autenticados antes de liberar tráfego.

Para recuperar também os arquivos de configuração e os modelos, use um
snapshot com inventário de host cujos destinos correspondam ao Compose
atual. O script preserva cópias dos arquivos anteriores e informa o caminho
do inventário de reversão. Snapshots antigos permanecem disponíveis para
recuperação em ambiente segregado ou restauração direta quando compatíveis
com as migrações do banco ativo. Antes de executar o comando em outro host, prepare
o Compose, os diretórios de destino, os papéis PostgreSQL e as imagens
aprovadas nesse ambiente.

```sh
sudo /usr/local/sbin/perfectutilitares-restore --confirm \
  /home/ubuntu/perfectutilitares-backups/AAAAMMDDTHHMMSSZ \
  --include-host-files
```
