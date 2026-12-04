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

Edite `/etc/perfectutilitares-backup.conf` para mudar retenção. Para uma segunda
cópia, configure um remote do rclone fora do repositório e preencha apenas
`BACKUP_RCLONE_REMOTE`. Use um destino externo com acesso restrito e criptografia,
pois o snapshot contém dados e configurações privadas.

A checagem diária sinaliza em systemd e no journal snapshot ausente ou fora da
janela de `BACKUP_FRESHNESS_HOURS` (32 horas por padrão). Ela ordena pelo
identificador UTC do snapshot. A verificação trimestral confere o arquivo e
executa a restauração do dump em um banco temporário. Consulte as unidades
`perfectutilitares-backup-freshness.service` e
`perfectutilitares-backup-verify.service` para acompanhar falhas.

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
