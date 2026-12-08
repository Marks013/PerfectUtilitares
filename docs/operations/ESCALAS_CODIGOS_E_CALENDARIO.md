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
3. Manter `ESCALAS_VALIDATOR_SHIFT_WRITES=0` e `ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES=0` na primeira promoção. O primeiro controle deixa a consulta por geometria do FPRE136 ativa, sem gravar códigos abaixo de 1300 que o app anterior não consegue ler. O segundo permite consultar o cadastro global, sem criar novos ajustes que o app anterior perderia ao recalcular.
4. Antes de habilitar as escritas, comprovar uma imagem de retorno que preserve consulta, edição, herança e exportação com os novos formatos. A imagem anterior à mudança não é um retorno funcional depois do primeiro uso. Conservar backup verificável e não executar geração/publicação pelo app antigo sobre esses dados. Se já houver feriados personalizados, desligar a edição não autoriza uma nova geração que ignore o cadastro; a consulta de publicações continua disponível.
5. Validar a escolha manual em jornada parcial, preservando duração, intervalo e os limites aplicáveis, antes de habilitar a opção. Sem código confirmado para uma jornada específica, manter a referência operacional existente e registrar a pendência.

## Aceite mínimo do calendário

Umuarama e Icaraíma (somente 02) devem resolver as suas próprias datas. Uma edição em apenas um grupo/mês não deve ativar feriados automáticos em um rascunho manual de outro grupo/mês. Uma proposta nominal deve reconhecer feriados fechados obtidos pelo servidor sem admitir datas fabricadas. Publicações e exportações históricas devem manter o calendário congelado.
