# Escalas: conciliação de códigos e entrada do calendário global

Este procedimento complementa [Release e recuperação](RELEASE_AND_RECOVERY.md). Não autoriza alterar dados, publicar escalas ou executar deploy.

## Conciliar códigos sem recalcular

- Use matrícula e horário de origem já identificados no FPRE136. Resolva os códigos até 1299 pelo Validador, apenas para marcações idênticas e não ambíguas. O vínculo da importação é consultado por marcações; não é necessário alterar um dia de trabalho para resolver o código.
- Separe códigos inexistentes, duplicados, com marcações conflitantes ou sem referência comprovada. Não deduza código por duração nem converta jornada reduzida para 8h24. Não use uma planilha arquivada como fonte oficial de gravação.
- No catálogo de Escalas, a manutenção atua a partir de 1500 e somente durante o estado provisório. Confira a prévia, proteja os códigos e as marcações ainda referenciados e revalide o identificador da prévia na aplicação. Código referenciado, catálogo permanente e exportações já emitidas não podem ser reaproveitados para outro horário.
- Vínculos do Validador são destinados ao arquivo de atualização de horários, não ao de cadastro de jornadas. Uma verificação em leitura não deve emitir arquivos finais nem fechar o catálogo.
- Compare rascunhos, por filial, competência e revisão, antes e depois da operação autorizada. Compare as marcações completas, vigências, atribuições, bloqueios, afastamentos, folgas e feriados. O resultado da conciliação deve mudar só a identificação aplicável; não use Solver, importação substitutiva nem remoção de revisões para esse fim. Preserve publicações e historize o antes/depois dos códigos sem dados de pessoas.

## Ordem de implantação e retorno

1. Validar a migração aditiva e os fluxos administrativo/nominal em PostgreSQL isolado. Verificar concorrência de uma atualização do Validador durante a conferência de um código, usando a role da aplicação, e verificar a resposta de nova prévia quando a tabela estiver ocupada.
2. Executar uma vez o `npm run quality` da candidata exata e a implantação padrão com o comprovante correspondente, conforme o runbook. A nova tabela de feriados exclui o atalho emergencial.
3. Promover primeiro a revisão compatível com `ESCALAS_VALIDATOR_SHIFT_WRITES=0` e `ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES=0`. Essas chaves pausam novas escolhas no Validador e a edição do cadastro global de feriados. Datas já cadastradas, vínculos já confirmados, a continuidade mensal revalidada e as exportações continuam funcionando com as chaves em zero.
4. Em ambiente isolado, gravar os dois formatos com as chaves em `1` e voltar para `0` sem restaurar o banco. Conferir leitura, edição não relacionada, herança mensal e TXT do vínculo já confirmado; para feriados, conferir nova proposta, aplicação, vínculo de aprovação e leitura histórica. O editor deve recusar novas mudanças, e uma nova proposta não pode ignorar feriados existentes nem modificar uma publicação anterior. Registre revisão, ID da imagem compatível e prova de retorno antes de habilitar.
5. Fixar o ID da imagem de retorno compatível e a configuração com as duas chaves em zero. Voltar essa configuração pausa novas escolhas sem excluir dados ou tocar o PostgreSQL. Não use `ee91789a` nem `e23ae641` como retorno operacional após a primeira escrita: a primeira revisão não entende todos os dados; a segunda não preserva a herança ou a geração em modo pausado. Guarde backup verificável e valide qualquer retorno de versão com a mesma prova.
6. Validar a escolha manual em jornada parcial, preservando duração, intervalo e os limites aplicáveis, antes de habilitar a opção. Sem código confirmado para uma jornada específica, manter a referência operacional existente e registrar a pendência.

## Aceite mínimo do calendário

Umuarama e Icaraíma (somente 02) devem resolver as suas próprias datas. Uma edição em apenas um grupo/mês não deve ativar feriados automáticos em um rascunho manual de outro grupo/mês. Uma proposta nominal deve reconhecer feriados fechados obtidos pelo servidor sem admitir datas fabricadas. Publicações e exportações históricas devem manter o calendário congelado.
