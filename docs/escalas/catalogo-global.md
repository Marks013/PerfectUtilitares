# Catálogo global de turnos

O catálogo contém apenas o código e as quatro marcações de cada turno. Um código é reutilizado em qualquer empresa ou filial. Consultar e atribuir um turno não autoriza ler ou editar pessoas e planejamentos fora do próprio escopo. A atribuição mantém as validações de jornada, vigência, folgas e dias protegidos.

## Numeração inicial e manutenção

- A migração reúne os horários legados por marcações e numera uma única vez a partir de 1500, pela entrada inicial, saída inicial, retorno e saída final, nessa ordem.
- Depois da migração, os novos cadastros usam a sequência global. As marcações não podem ser reescritas, e o banco impede códigos ou horários duplicados.
- Na preparação, o administrador pode conferir e confirmar a exclusão definitiva de definições sem vínculo em qualquer empresa, ou ordenar novamente os códigos por horário. Um número explicitamente referenciado é protegido; a ordem pode ficar parcial. Nenhuma dessas ações reescreve as escalas publicadas.
- Depois de conferir as filiais, selecione **Em uso nos planejamentos escolhidos** ou **Turnos por colaborador**, confira as linhas e confirme **Fixar códigos e liberar arquivos**. Essa confirmação é irreversível. A preparação não acaba automaticamente em 13/12, ao publicar uma escala ou ao abrir uma prévia. O primeiro TXT emitido só pode vir de uma seleção com turnos usados; uma prévia de todo o catálogo não serve para o primeiro arquivo.
- Após a confirmação, códigos não mudam nem podem ser apagados ou reutilizados. Para corrigir as marcações, cadastre o horário correto e arquive o antigo. Restaurar não cria outro código.
- Arquivar retira o turno das novas escolhas em todas as empresas. Escalas e exportações que já usam suas marcações continuam resolvendo o código. Manifestos e dados de pessoas continuam isolados por empresa.

## Corte de produção

Esta alteração não pode ser implantada com `docker:deploy:emergency`: o comando não roda migrações e recusa mudanças em Prisma. Use o fluxo normal de migração sob o lock de operações, depois de validar o SHA final e o backup recuperável.

1. Repita o pré-corte, sem escrever: conte os horários legados, compare o plano de numeração, verifique publicações, manifestos ativos e referências explícitas em rascunhos, políticas, equipes e base global. Guarde a identidade das revisões dos rascunhos.
2. Pause todos os escritores antigos de Escalas antes da migração. O app antigo não deve gravar rascunhos com os códigos anteriores entre a migração e o início do app novo. Use a etapa exclusiva de migração sem seed de dados, preservando o PostgreSQL e seus volumes.
3. Antes de reabrir escritas, compare códigos, marcações e sequência com o plano. Confira rascunhos intactos, App, Worker PDF e Solver saudáveis na mesma revisão e busca por código como operador. Na fase de preparação, confira a prévia e a recusa do download sem selar o catálogo. Teste a emissão efetiva somente no ambiente descartável.

Não tente corrigir uma recusa da migração apagando referências ou pulando as guardas. As tabelas anteriores permanecem para recuperação, em modo somente leitura. Após novas atribuições, voltar ao binário antigo exige reconciliar os novos códigos ou restaurar sob uma janela de recuperação coordenada; reativar o app antigo diretamente não é retorno seguro.
