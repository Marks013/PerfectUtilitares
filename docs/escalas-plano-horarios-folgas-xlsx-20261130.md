# Plano de correção — horários, folgas e planilha de Escalas

Base de trabalho: `cd79ddc`. Escopo: correções locais, sem gravar escalas reais ou implantar.

## O que encontramos

O PDF de conferência mostra nomes técnicos como `imp-…`, `prep-…`, identificadores longos e duas opções com as mesmas horas (09:20–13:20 / 15:20–19:44). A ação principal de troca aparece misturada às configurações de cadastro. Códigos de integração são úteis para a administração, não para escolher os horários de uma pessoa.

## Ordem de entrega e responsáveis

| Frente | Responsável | Critério de aceite |
|---|---|---|
| Horários cadastrados | Catálogo de turnos | Digitar as horas preenche os campos. Códigos automáticos, sem novos repetidos. Retirar da lista ou restaurar sem apagar o histórico. |
| Novo horário de uma pessoa | Vigência de horários | Uma data inicial basta. O horário vale até outra mudança compatível, preservando os dias protegidos. No modo Só folgas, os relógios já configurados não são refeitos. |
| Ajuste na grade | Edição da grade | Ações claras **Alterar horário** e **Ajustar folga**, sem procurar identificadores internos. Trocar duas folgas não troca o horário de uma pessoa pelo da outra. |
| Usar a planilha anterior | Integração | **Escolher → conferir → aplicar** em rascunho. Folgas vêm do calendário; relógios vêm de **Horário proposto**. Mostrar criação de horários e pedir confirmação. Preservar matrícula, filial, datas protegidas e publicações. |

## Decisões que valem em todas as frentes

- Jornada repartida: até 04:30 em cada período de trabalho e soma dos períodos igual à jornada configurada. Exemplo: 07:36–11:30 (03:54) e 13:30–18:00 (04:30), total 08:24. Para uma jornada comum de mais de 06:00, o almoço tem pelo menos 01:00 e não conta na soma. Jornadas reduzidas, como 04:00 e 05:50, seguem o intervalo correspondente em Jornada > Validar; não recebem almoço de 01:00 automaticamente.
- Na simulação, é possível testar até 04:30 contínuas. Se o trabalho passar de 04:00 sem a pausa de 15 minutos, a proposta aponta a pendência antes de publicar. O descanso entre um dia e o próximo não muda.
- A alternância automática de 08h e 09h é exclusiva das semanas com essa opção ligada. Uma mudança de horário escolhida pela pessoa responsável é um evento com data, não alternância automática.
- A planilha só sugere folga fixa se o mesmo dia se repetir em pelo menos três semanas completas sem contradição. A prévia mostra a sugestão e, depois de aplicada, a folga fixa pode ser editada. O arquivo não muda sozinho a filial, o período, as regras da jornada ou o cadastro global da equipe.
- Se o arquivo só mostrar parte do mês, a prévia lista as datas que podem mudar. Datas ocultas ou ausentes, folgas fixas, bloqueios e horários escolhidos manualmente não são substituídos pela importação parcial.
- Para leigos: mostrar as horas reais, dizer qual será o próximo passo e apontar um problema de cada vez com a linha, matrícula ou data relevante.
- Permissões existentes: quem trabalha em uma filial só pode atuar nela. Criar ou retirar um turno do catálogo e importar a planilha continuam ações administrativas; nenhuma publicação anterior é alterada.

## Aceite

Conferir com dados de teste: rejeição de repetido e jornada inválida; exemplo de 08:24; troca por data inicial e continuidade; geração Só folgas; XLSX exportado e importado de volta com folgas reais, códigos de dia ignorados e confirmação de novos horários; teste de acesso e de datas protegidas. A revisão no navegador deve conferir texto, posição das ações e fluxo em tela pequena. Produção e dados reais ficam fora desta etapa.
