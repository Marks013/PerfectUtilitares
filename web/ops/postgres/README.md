# PostgreSQL

O CI constrói uma imagem ARM64 por revisão. A imagem contém o PostgreSQL oficial
17.12, TLS, LZ4, Zstd, XML, `pg_trgm` e `btree_gist`. O Dockerfile fixa as imagens
de origem por digest e verifica o SHA-256 da distribuição oficial. O Trivy
verifica a imagem resultante junto às quatro imagens da aplicação.

Use o artefato do CI aprovado para o commit real do release. Baixe o tar e o JSON
para um diretório privado e execute `node web/scripts/postgres-image-artifact.mjs
load DIRETORIO` a partir do checkout. O comando confere a revisão, o checksum,
a plataforma, os metadados e o ID efetivo. Use o ID devolvido como
`PERFECTUTILITARES_POSTGRES_IMAGE_ID` para a qualidade isolada e para o deploy.
O Compose usa a imagem local. O wrapper só começa o deploy quando o banco
existente estiver saudável e na imagem aprovada.

## Troca de imagem de um banco existente

A glibc desta imagem pode ter versão de collation diferente da imagem anterior.
Confira a versão registrada e a versão efetiva. Se diferirem, valide uma
restauração lógica em um volume novo. A restauração recria os índices com a
collation do destino. Preserve o volume de origem e a imagem anterior durante
a janela de recuperação.

A cópia operacional precisa incluir cada banco do projeto, roles, proprietários,
grants, privilégios padrão e as extensões instaladas. O backup periódico sem
ownership e grants não basta para qualificar essa troca. Mantenha dumps e roles
somente em armazenamento privado no servidor. Valide a autenticação da role de
runtime, permissões de `pgboss`, migrações, ordenação, unicidade e saúde antes
de liberar escritas novamente. Se houver novas escritas no destino, a volta ao
volume anterior exige planejar a recuperação dessas escritas.

`python3 web/ops/postgres/verify-restore.py` verifica uma restauração sintética
com a imagem aprovada no ambiente e a referência Debian 17.10 fixada. O teste
sobe dois bancos descartáveis, sem mounts de produção e sem portas publicadas.
