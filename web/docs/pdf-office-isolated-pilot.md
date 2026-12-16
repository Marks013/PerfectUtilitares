# Piloto isolado de Office → PDF

Escopo: DOCX/XLSX → PDF. Não interfere em OCR, PDF → Word/Excel, JPG, compactação, fila e banco. A candidata inclui o sandbox no Compose padrão e no fluxo de release. O overlay do piloto foi incorporado e não deve ser reaplicado. A evidência abaixo é do piloto ARM64, não de uma implantação.

## Separação de responsabilidades

O worker autoriza e lê o arquivo já armazenado pelo fluxo atual. Envia somente os bytes e o tipo DOCX/XLSX ao serviço `pdf-office-sandbox` por socket Unix. Em seguida valida o PDF antes de aceitar a saída. O sandbox não recebe nome original, sessão, credenciais ou montagem de armazenamento de jobs. Não há endpoint TCP nem chamada externa.

O sandbox candidato usa Wolfi ARM64, com filesystem base somente leitura, UID 1001 e todas as capabilities removidas. Seu único volume compartilhado contém o socket; o worker o monta somente para leitura. Entrada, perfil LibreOffice e saída ficam no tmpfs privado (768 MiB). O Dockerfile fixa por digest a base Wolfi e a imagem oficial de origem do Node. Usa o LibreOffice 26.8.3.1 dos pacotes assinados Wolfi e copia somente o executável Node 24.24.0 da imagem oficial. O build verifica a versão do executável e a ausência de npm, Yarn e Corepack. Como o Node vem de outro estágio, confira seu digest e sua versão nas atualizações de segurança, além do inventário de pacotes Wolfi do Trivy. A execução em Debian registrada abaixo é histórica.

O serviço processa um documento por vez, com até 100 MiB de entrada e de saída e prazo de 180 s. Não aceita novo documento antes da limpeza. Se a limpeza ou encerramento do grupo de processos falhar, deixa de aceitar trabalhos. O worker também serializa apenas as chamadas Office no mesmo processo; uma espera cancelada não envia arquivo. Indisponibilidade gera erro transitório; documento recusado não repete automaticamente. Se a socket estiver configurada, o worker não executa o LibreOffice antigo como alternativa. Os demais trabalhos PDF não dependem da saúde desse serviço.

## Prazo de processamento de lotes

- O limite de envio não mudou: até 20 arquivos, 100 MiB por documento e 500 MiB por lote. O prazo ativo do pg-boss para DOCX/XLSX → PDF usa a quantidade admitida na transação, com teto de 40 minutos por tentativa. A conversão é interrompida um minuto antes do prazo da fila para registrar o resultado e limpar os arquivos parciais. Se atingir o limite, a aplicação orienta dividir o lote e não repete automaticamente a mesma tentativa. O teto não inclui espera na fila nem é estimativa de duração; o limite por arquivo e o prazo das outras operações PDF não mudaram.
- Uma única vaga por worker atende Office, com preferência; ela pode atender outras operações se não houver Office disponível. A concorrência total configurada e os grupos existentes por proprietário não mudam. Com uma vaga configurada, todos os formatos seguem a ordem da fila. A configuração suportada tem um worker para um sandbox.
- A recuperação de uma interrupção conserva o prazo e a seleção da vaga, com a janela técnica de 30 minutos após o prazo de execução. O resultado fica acessível por 10 minutos após sucesso ou falha definitiva. A expiração de acesso é imediata no prazo; a remoção física é periódica. Rascunhos, deduplicação, cancelamento e o limite de uma recuperação adicional não mudam.
- Antes de ativar este código, conclua ou cancele pela aplicação os lotes DOCX/XLSX → PDF enfileirados no worker antigo. As entregas já existentes não recebem a nova identificação retroativamente. Em retorno à versão anterior, drene também os lotes novos: o código antigo os reconhece, mas não reserva uma única vaga para Office.

Isso reduz o acesso a dados e rede; não é uma garantia de isolamento de código por documento ou ausência de falhas futuras. O cliente mantém a autorização e a validação do documento e o serviço aceita somente entradas pelo volume privado. O overlay destina-se a um worker com uma instância de sandbox. Não escalar réplicas apontando ao mesmo socket.

## Evidência ARM64, 01/12/2026

Imagem candidata do ensaio: `sha256:8f134ba5601fd09122927766a838790194031aac4c71772917d2d42d2c61580a`. Calc e Writer instalados: `4:26.8.3.1-0+deb13u1`. Confrontados o código dentro da imagem e os hashes do checkout. Rede `none`, filesystem base somente leitura, zero portas e nenhum volume de documentos ou segredo foram confirmados por inspeção. Um cliente sob UID diferente conectou pelo volume somente leitura e não conseguiu gravá-lo.

| Ensaio sintético | Caminho anterior | Piloto |
| --- | ---: | ---: |
| DOCX: texto acentuado, tabela e rodapé | 1 página A4, 28.184 bytes, 1,91 s | 1 página A4, mesmo texto extraído, 21.730 bytes, 1,15 s |
| XLSX: mescla, impressão A4 e fórmula com resultado 125 | 1 página A4, 24.695 bytes, 1,44 s | 1 página A4, mesmo texto extraído, 19.506 bytes, 0,73 s |

Esses tempos são de uma execução por cenário, sem fila. Não provam ganho em lote nem fidelidade visual completa de todo documento. Uma entrada inválida foi recusada com 422; o serviço permaneceu saudável e sem temporários. O arquivo-sentinela no cliente não existia no sandbox. Nenhum documento real foi usado.

Na contraprova, dois pedidos reais simultâneos (DOCX e XLSX) concluíram na ordem de chegada, em 0,87 s e 1,58 s a partir do início. Passaram 66 casos do cliente, conversão, cancelamento e regressão da compactação (Vitest focado) e os 8 testes do serviço no Linux ARM64, incluindo proteção e permissões do socket. TypeScript, lint focado e limite de tamanho dos módulos também passaram.

## Antes da promoção

1. Em Linux/ARM64 e com banco de testes isolado, construa as duas imagens de E2E **uma vez** a partir do mesmo checkout/revisão (ver [runbook](../../docs/operations/RELEASE_AND_RECOVERY.md)). O gate do navegador usa o sandbox novo sem LibreOffice no worker e converte DOCX e XLSX sintéticos, verificando A4, texto e fórmula do Excel.
2. O `quality` escaneia o ID imutável de `E2E_PDF_OFFICE_SANDBOX_IMAGE` e usa esse ID no navegador; o recibo vincula essa identidade. O wrapper normal promove a mesma imagem, sem reconstruir o sandbox. Sobe primeiro o conversor e verifica revisão/ID e saúde; ao final confirma o socket de dentro do worker. A primeira ativação e mudanças desse runtime não são elegíveis ao deploy emergencial.
3. Qualifique alcance de fontes, documentos maiores, layouts complexos e tempo de espera no lote. Exercício focal: `node --test ops/pdf-office-sandbox/server.test.mjs` no diretório `web` e Vitest de `src/lib/pdf/office-sandbox-client.test.ts`. Após falha de limpeza o serviço recusa novas conversões; `restart: unless-stopped` não reinicia automaticamente um contêiner apenas `unhealthy`. Investigue a falha e reinicie somente o sandbox autorizado; nunca faça fallback para o binário antigo.

## Validação da integração — 02/12/2026

O Compose resultante foi conferido com valores sintéticos. Passaram 54 testes focados de operações (um skip de socket Unix no Windows), 46 testes Vitest do worker, TypeScript, Knip e sintaxe shell. Os cinco cenários Playwright do spec Office foram descobertos, mas o navegador completo no perfil oficial ainda não rodou nesta revisão.

O primeiro scan da imagem do piloto retornou 86 ocorrências altas/críticas de pacotes Debian e uma no pacote `tar` do npm. A imagem ficou menor em superfície de execução: base Debian oficial por digest, só o executável Node do estágio de origem (sem npm, Corepack ou Yarn) e dependências Trixie atualizadas. Foi corrigida também a priorização do APT: `libssh2-1t64` ficou em `1.11.1-1+deb13u2`, versão corrigida no [tracker Debian](https://security-tracker.debian.org/tracker/CVE-2026-58050).

A imagem `sha256:3b97d5c88ec50ebf09499e452918dec133ac265bc5d1249b0af12b32ed0eec6f` foi construída no ARM64. Confirmados Node 24.23.0, LibreOffice 26.8.3.1, UID 1001 e ausência das ferramentas npm/Corepack/Yarn. Os próprios arquivos DOCX e XLSX sintéticos do spec produziram PDFs de uma página A4 pelo cliente do sandbox. Não é o E2E completo de navegador.

**Resultado da base Debian:** Trivy 0.74.0, com o mesmo critério do projeto e sem exceções, registrou **84 ocorrências** naquela imagem, correspondentes a 36 CVEs: 83 altas e uma crítica. A crítica era [CVE-2026-6653 no libxml2](https://security-tracker.debian.org/tracker/CVE-2026-6653); o Debian ainda lista Trixie como afetado. Esse artefato foi reprovado e não poderá ser promovido.

## Qualificação Wolfi — 02/12/2026

Imagem do ensaio: `sha256:0cd2cdf7da191bad6b7f2d318066a01640be45f4e4d3f5256f1baede3eb298e1`. Esse mesmo ID converteu DOCX e XLSX sintéticos simultâneos, mantendo uma página A4, o texto acentuado e, no XLSX, o resultado da fórmula. O cliente foi separado do sandbox e montou o socket somente leitura; o sandbox permaneceu sem rede, sem portas, sem montagem de documentos e sem credenciais, e limpou os temporários.

No mesmo ID, Trivy inventariou 162 pacotes Wolfi, identificou LibreOffice 26.8.3.1-r0 e Node 24.22.3-r2 e retornou **zero ocorrências altas ou críticas**. A varredura incluiu a análise Java; use cache em disco, não um tmpfs pequeno, para as bases Trivy. O auditor agora rejeita resultados vazios sem inventário de um sistema suportado e, para o sandbox, exige o pacote LibreOffice nesse inventário.

A receita testada foi incorporada à candidata. Ainda é necessário congelar a revisão e executar o `quality` com a imagem final rotulada e o navegador isolado. A varredura e os ensaios não emitiram recibo e não ativaram o serviço em produção.
