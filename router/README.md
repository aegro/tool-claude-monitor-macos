# claude-auto

Roteador de contas do Claude Code que vem dentro do Monitor Claude. Escolhe a conta com mais folga até renovar ao abrir e, quando o limite bate, reabre a mesma sessão em outra conta e manda continuar.

## Contas

`~/.claude` é a conta principal (o id dela fica em `principal` na config). Cada conta extra mora em `~/.claude-accounts/<id>` e roda com `CLAUDE_CONFIG_DIR` apontando para lá. Ficam na conta só a identidade (`.claude.json`), a credencial no Keychain (`Claude Code-credentials-<sha256(dir)[:8]>`) e os caches da org. Settings, hooks, skills, plugins, memória e transcrições são links para `~/.claude`; MCPs e a confiança dos projetos são copiados da principal a cada abertura.

```bash
claude-accounts add <id> [--name N] [--reserve | --pending]
claude-accounts login <id>
claude-accounts status | pick | switches | release <id> | sync | env <id> | run <id>
claude-accounts as <id> "<pedido>" | accesses   # uma tarefa em outra conta, sem trocar a sessão
claude-accounts on | off      # o mesmo botão de Troca automática do Monitor
```

`add --pending` é o que o assistente do Monitor usa: cria a conta (o login precisa da pasta) marcada `pendente` e fora da rota e da reserva, então nenhuma sessão abre nela. Ela entra na fila quando o assistente conclui; uma pendente que ficou para trás (assistente fechado no meio, Monitor encerrado durante o login) o Monitor apaga ao abrir e a cada assistente fechado.

As sessões de stream (VS Code, T3) da conta de `~/.claude` abrem na pasta própria dela, `~/.claude-accounts/<id>`, quando ali há login: assim a troca dos agentes, que muda o login de `~/.claude`, não leva a sessão aberta junto. Esse login se faz com `claude-accounts login <id> --own-folder`.

**O login tem que ser da conta.** O mesmo e-mail em duas organizações (a Team da empresa e uma Max pessoal, por exemplo) entra sem aviso na organização que o navegador já usa. Por isso:

- `claude-accounts login` confere quem entrou. Se é o login de outra conta da config, ou, na pasta própria da conta de `~/.claude`, não é o login dela, o comando sai com código 3, imprime uma linha `conflict:` com um JSON (a conta repetida em `account`, ou `null`, e o `oauthAccount` de quem entrou) e faz logout da pasta, menos de `~/.claude`, que é o login do terminal e dos agentes: ali o login fica e o erro diz como refazer. Só contam as contas da fila (rota e reserva). O assistente do Monitor mostra a conta repetida e oferece autorizar de novo.
- A conta que já tinha um login conhecido (o que a troca dos agentes guardou para ela, conferido pelo token; sem ele, o da pasta, se não for de outra conta da fila) só aceita um login novo da mesma conta e organização. Um login em outra organização, mesmo fora da fila, sai do mesmo jeito, e a linha `conflict:` leva em `expected` quem a conta devia ser; o Monitor mostra isso e o botão "Autorizar de novo". `--new-org` aceita a organização nova, para quando a conta mudou de verdade.
- `claude-accounts login <id> --agents` passa pela mesma conferência: o login dos agentes de outra conta ou organização não é guardado (saída 3 e a linha `conflict:`). Antes, só um e-mail diferente gerava um aviso, e o mesmo e-mail em outra organização entrava, para depois carregar os agentes na conta errada numa troca.
- Um `~/.claude` com o login de uma conta fora da fila (o vigia confere o token no perfil e marca `foraDaFila` em `.estado/agentes.json`) não empresta os números à principal: ela é lida pela pasta própria, se ali houver o login dela, e senão fica sem números e fora da escolha até o login ser refeito. Se o login é de outra conta da fila, a principal passa a ser ela (veja Conta real do slot).
- Login trocado em qualquer conta gera uma notificação por dia, e o painel põe na linha da conta o botão para autorizar de novo, com a conta e a organização esperadas e a janela anônima como padrão.
- Uma pasta própria que já tem o login de outra conta não recebe sessão: a conta de `~/.claude` abre no `~/.claude`, avisa no log e numa notificação por dia, e `claude-accounts status` mostra o conserto. Fora de `~/.claude`, a conta cujo login na pasta é o de outra conta da fila (e não o que a troca dos agentes guardou para ela) sai da escolha até o login ser refeito.

Config em `~/.claude-accounts/config.json`:

| campo | padrão | uso |
| --- | --- | --- |
| `ativo` | `true` | desligado, o `claude-auto` só repassa para o `claude` |
| `principal` | `"principal"` | id da conta que usa o próprio `~/.claude` |
| `rota` | `["principal"]` | contas usadas normalmente; vence a de mais folga até renovar (veja [Qual conta](#qual-conta)) |
| `reserva` | `[]` | só entra quando todas da rota estão abaixo de `limites.reserva` |
| `preferida` | nenhuma | conta usada primeiro sempre que tem folga; veja [Conta preferida](#conta-preferida). A fila do Monitor grava aqui a primeira da rota na regra “A do topo primeiro” e tira a chave na “A de mais folga” |
| `fixada` | nenhuma | conta escolhida à mão (o **Usar esta agora** do Monitor): as sessões novas abrem nela acima da regra e da preferida enquanto ela tiver login e folga; esgotada, a regra decide de novo, e ninguém volta sozinho para a preferida enquanto a chave existir |
| `contas.<id>.nome` | o id | nome da conta nas notificações, no `status` e no Monitor |
| `contas.<id>.sigla` | iniciais do nome | duas letras que o Monitor mostra no avatar e na barra de menu; o roteador não usa |
| `limites.reserva` | `3` | folga (%) abaixo da qual a reserva entra e a preferida deixa de ser escolhida |
| `limites.preventiva` | `5` | folga (%) abaixo da qual a troca preventiva dispara (stream-json no fim do turno; `claude agents` só enquanto o ritmo de uso é desconhecido) |
| `limites.horizonteMinutos` | `2` | minutos à frente que o `claude agents` projeta a folga pelo ritmo de uso |
| `limites.margem` | `2` | folga (%) projetada no horizonte que dispara a troca preventiva do `claude agents`; com a folga já nesse valor, troca sempre |
| `limites.voltar` | `20` | folga (%) que a preferida precisa recuperar para as sessões voltarem para ela; também a folga a partir da qual a conta é confortável e passa a ser comparada pela folga por hora até renovar |
| `cacheUsoSegundos` | `60` | idade máxima da leitura de cota antes de consultar de novo |
| `notificar` | `true` | notificação do macOS a cada troca |

`claude-accounts`, a troca dos agentes e os Ajustes do Monitor só mudam `config.json` e o `.claude.json` do slot (`~/.claude.json`) dentro de uma trava `<arquivo>.lock`, o mesmo diretório que o Claude Code usa para o `.claude.json`, e releem o arquivo dentro dela. Trava sem atividade há mais de 10 s é tratada como abandonada; trava ocupada por mais de alguns segundos faz a mudança desistir com erro, sem gravar. Arquivo com JSON inválido não é sobrescrito.

Folga é 100% menos o maior uso entre as janelas de 5h e de 7 dias; conta sem janela de 5h (Ultra verificada: a API manda `five_hour: null`) vale pela semana, e a troca preventiva mede o ritmo dela. Conta que bateu o limite fica marcada como esgotada até o horário de renovação, e sai antes se uma leitura feita depois da marca mostra aquela janela (5h, semana ou semana do modelo) com outra hora de renovação e abaixo de 98%: a janela que encheu já renovou. A marca de login recusado (`auth`, 6 h) sai quando o login é refeito (`claude-accounts login`, o assistente do Monitor) ou renovado (`refresh`); cobrança e conta suspensa só vencem no prazo ou com `release`.

### Qual conta

A folga sozinha não diz quanto a conta aguenta até renovar: 8% com dois dias pela frente rendem menos que 90% com cinco, e 40% que renovam em 10 h se perdem se ninguém usar. Por isso a escolha também usa a **folga por hora até renovar**: o que sobra da janela de 7 dias dividido pelas horas até ela renovar (janela já renovada ou sem hora de renovação conta como a semana inteira; o divisor é de pelo menos 1 h). Entre as contas que podem receber a sessão:

1. a fixada, depois a preferida, como antes;
2. conta com folga de pelo menos `limites.voltar` (confortável) vem antes da que está perto de um limite, de 5h ou da semana;
3. entre as confortáveis vence a de mais folga por hora até renovar, o que gasta primeiro a cota que renova antes; entre as outras, a de mais folga agora, porque mandar uma sessão longa para uma conta perto do limite é pedir uma troca no meio dela;
4. empate fica com a ordem da fila, e a reserva só entra quando a melhor da rota está abaixo de `limites.reserva`.

`claude-accounts status` e o Monitor usam a mesma regra.

## Como troca

- **Stream-json (T3 Code, Agent SDK).** O `claude-auto` fica entre o cliente e o `claude`, lendo as mensagens. Num `rate_limit_event` rejeitado ou num erro de conta (autenticação, cobrança), ele segura o erro, encerra o processo, reabre a mesma sessão com `--resume` na próxima conta, repete o `initialize` e os ajustes da sessão e manda continuar. Subagentes e Workflows que estavam rodando entram na mensagem, com a instrução de relançar (Workflow com `resumeFromRunId`). No fim de cada turno, se a folga ficou abaixo de `limites.preventiva`, troca antes de falhar, esperando as tarefas em segundo plano acabarem.
- **Terminal.** Com `alias claude=claude-auto`, a sessão interativa roda dentro de um supervisor com pty (`lib/tui.py`). Quando a tela mostra o aviso de limite (`You've hit your … limit`), ele fecha o processo, reabre a mesma sessão com `--resume` na conta com mais folga e digita a mensagem de continuação. `CLAUDE_AUTO_SEM_SUPERVISOR=1` desliga.
- **VS Code.** Com `claudeCode.claudeProcessWrapper` apontando para o `claude-auto` (o Monitor grava isso em Ajustes → Integrações), a extensão roda `claude-auto <claude da extensão> <argumentos>`. Um primeiro argumento que é um caminho absoluto para um executável chamado `claude` vira o binário a usar (`CLAUDE_AUTO_CLAUDE_BIN`) e sai da lista de argumentos; se esse caminho é o próprio `claude-auto`, ele só sai da lista. O resto segue como no stream-json.
- **T3 abrindo sessão nova numa thread.** Se o T3 manda `--session-id` novo numa thread que já tinha conversa, o `claude-auto` acha a sessão anterior em `~/.t3/userdata/statev2.sqlite` e abre com `--resume=<anterior> --fork-session --session-id=<nova>`: o histórico volta e o id que o T3 espera é mantido. Se o run que abriu essa sessão pediu contexto limpo (`freshContext`, como o `/clear`, o `t3_thread_send` com `freshContext` e o `schedule_task` com `freshSession`), nada é retomado.
- **`claude agents`.** Veja a seção abaixo.
- **`-p`** só escolhe a conta ao abrir.

Em stream-json, cada `rate_limit_event` que o `claude` emite (os números de limite lidos dos cabeçalhos da resposta) vai para `~/.claude-accounts/.estado/ao-vivo/<conta>.json`, com `usado` em porcentagem e `renovaEm` em ms por janela (`five_hour`, `seven_day`) e o login em `conta` (`accountUuid:organizationUuid`), o da pasta em que a sessão roda. O arquivo traz só as janelas do último evento, todas com a hora dele: o Monitor junta cada uma à última leitura completa, que guarda as outras, e deixa de fora números gravados com outro login. Ele lê esses arquivos antes de consultar o `/usage`.

Cada troca vai para `~/.claude-accounts/.estado/trocas.jsonl`, para o log `claude-auto.log` e vira notificação, com o nome das contas, o motivo e a hora em que a anterior volta: “Trocou para Thomas (Max)” e “Thomas (Aegro) bateu o limite de 5h. Volta às 18:59.” A volta para a preferida diz “Voltou para …”, e a troca dos agentes acrescenta “Os agentes seguiram junto.”

## Conta de cada thread do T3

Quem roda várias contas ao mesmo tempo precisa saber em qual delas cada thread do T3 está gastando. O T3 passa o id da thread no ambiente do `claude` (`T3CODE_THREAD_ID`), e o `claude-auto` grava, por thread, um arquivo pequeno em `~/.claude-accounts/.estado/t3-threads/<id da thread com [^A-Za-z0-9._-] trocado por _>.json` (modo 0600, gravado por arquivo temporário e `rename`). O T3 e a UI dele só leem.

| chave | conteúdo |
| --- | --- |
| `versao` | `1` |
| `thread` | id da thread do T3 |
| `conta` | id da conta no Monitor; é a chave de `uso.json` e de `ao-vivo/<conta>.json` |
| `nome` | nome da conta na config (`contas.<id>.nome`) |
| `email` | e-mail do login da conta, ou `null` |
| `chave` | `accountUuid:organizationUuid` do login, ou `null`; é o `conta` dos arquivos de `ao-vivo` |
| `sessao` | uuid da sessão do claude no momento, ou `null` |
| `desde` | epoch ms em que a thread passou a gastar essa conta |
| `em` | epoch ms da última gravação |
| `fim` | epoch ms em que o `claude-auto` saiu, ou `null` |
| `pid` | pid do `claude-auto` |

A gravação acontece na abertura, depois de toda troca de conta e no fim de cada turno, que reconfere a conta que a sessão gasta de fato (aberta no `~/.claude`, é a que está lá agora). A identidade (`email` e `chave`) sai do login da pasta em que a sessão roda, quando ela tem uma. Só regrava quando `conta`, `email`, `chave` ou `sessao` mudam ou quando o arquivo no disco é de outro `pid`, e marca `fim` ao sair só se o arquivo ainda é dele. Um `claude-auto` que está saindo não toma o arquivo de outro, e o aberto de dentro da própria thread (um script que o `claude` rodou) não grava: o filho recebe `CLAUDE_AUTO_THREAD_T3` com o id da thread. Arquivos com mais de 60 dias saem na abertura de uma sessão. Sem `T3CODE_THREAD_ID` (terminal, VS Code, `-p`) não grava nada.

## Troca no `claude agents`

O daemon dos agentes sempre usa o login de `~/.claude`. Cada conta extra precisa de um login só para agentes, separado do login do terminal:

```bash
claude-accounts login <nome> --agents   # navegador; use janela anônima se já estiver logado em outra conta
claude-accounts agents                  # login de agentes de cada conta e onde os agentes rodam
```

A troca acontece antes do limite. A cada checagem (cerca de 30 s, com algum agente em segundo plano), o Monitor guarda a leitura de uso da conta dos agentes e mede o ritmo, em pontos percentuais por minuto, da janela que limita (5h ou 7 dias) pelas leituras dos últimos 10 minutos; leituras de antes de uma renovação da janela são descartadas. Quando a folga projetada para daqui a `limites.horizonteMinutos` (folga menos ritmo vezes horizonte) chega a `limites.margem`, ou a folga já está nesse valor, o login de `~/.claude` troca para a conta da rota com mais folga, ou para a da reserva com mais folga se nenhuma da rota servir. Só serve uma conta com login de agentes, mais folga que a atual e folga que, no mesmo ritmo, não dispararia a troca de novo; a preferida não tem prioridade aqui, só na volta. Sem conta que sirva, as outras contas só são consultadas de novo depois de 5 minutos, enquanto a dos agentes for a mesma. Com os padrões, uma conta gastando 4 pontos por minuto troca com 10% de folga e uma gastando pouco troca com 2%. Sem ritmo conhecido (menos de duas leituras, ou menos de 2 minutos entre a primeira e a última), vale a regra fixa: folga abaixo de `limites.preventiva`. Os agentes ociosos são reiniciados na conta nova na hora; o que está no meio de um turno não é interrompido e muda quando ficar ocioso. A conta anterior não é marcada como esgotada, e folga desconhecida não dispara a troca.

O endpoint de uso costuma responder 429 quando o próprio Claude Code também o consulta, e aí o router fica sem leituras novas. Por isso, com a troca ligada, o Monitor publica em `~/.claude-accounts/.estado/ritmo.json`, a cada checagem, o ritmo que ele mede para a conta de `~/.claude` na janela que limita, junto com o uso que ele conhece e quando o leu. O ritmo e o uso vêm só das leituras que ele mesmo faz da API com o login de `~/.claude`, e o ritmo só das feitas depois da última vez em que outro login esteve no slot: o arquivo do app desktop identifica só a organização, e duas contas na mesma organização têm limites separados. Quando não dá para publicar (leitura da API falhando, uso vindo do app desktop ou ritmo ainda sem leituras suficientes), ele apaga o arquivo. Se o arquivo tem até 2 minutos e é da conta que está no slot, a troca preventiva usa esse ritmo no lugar do medido pelas leituras do router e projeta a folga a partir da leitura mais nova, a do router ou a do Monitor: folga menos ritmo vezes os minutos desde essa leitura. Quando a mais nova é a do Monitor, a folga de partida é a menor entre a dele e a da última leitura do router, para que a outra janela continue contando; se a leitura do router mostra que a janela do Monitor renovou depois da leitura dele, o uso do Monitor é descartado. Sem o arquivo, com ele velho ou de outra conta, vale a regra de antes. Depois de uma troca preventiva, a volta para a conta que saiu só considera uma leitura dela feita depois da troca, ou uma em que a janela que limitava já renovou.

Um login que não cabe no `security -i` (cerca de 4 KB) é recusado, com uma exceção: o item do slot (`Claude Code-credentials`) é gravado em argv com `security add-generic-password`, porque o próprio Claude Code grava esse mesmo item assim quando ele passa do limite, então não há exposição nova; os logins guardados de cada conta continuam recusados.

**Troca por equilíbrio.** Sem ela, os agentes só saíam de uma conta quando ela quase acabava. Agora, a cada 15 minutos com algum agente em segundo plano, e a cada `claude agents`/`--bg`, a conta dos agentes é comparada com as outras da rota pela folga por hora até renovar: se outra conta da rota com login de agentes, não esgotada e com pelo menos 50% de folga nas duas janelas tem pelo menos o dobro, o login de `~/.claude` troca para ela (motivo `equilibrio`, "tinha pouca folga até renovar"). Exemplo de 05/11/2026: Team em 92% da semana com dois dias até renovar (0,19 por hora) contra Ultra em 10% com cinco (0,78). Os 50% evitam que a troca, que custa o cache das conversas, caia numa conta com a janela de 5h pela metade e leve a uma troca preventiva logo depois. Agentes que estão na reserva voltam para a rota assim que uma conta dela tem esses 50%, sem exigir o dobro. Não há equilíbrio com `preferida` ou `fixada` na config (as regras delas decidem), enquanto os agentes estão na conta escolhida com `claude-accounts agents use`, nos 30 minutos depois de qualquer troca dos agentes, nem quando a conta de `~/.claude` não tem login na pasta própria (ela sairia da rota do terminal até um novo login). Como na preventiva, os ociosos são reiniciados na conta nova e o que está no meio de um turno muda quando ficar ocioso; a leitura de uma conta que saiu por troca preventiva só vale se for de depois da saída.

Se um turno gasta o resto da folga antes disso, vale a troca por limite: o Monitor troca o login de `~/.claude` para a conta escolhida pela regra de [Qual conta](#qual-conta) (ou usa a que já entrou pela troca preventiva), reinicia o agente e manda continuar. Conta sem login de agentes não entra na troca.

**Login dos agentes caiu.** Agente em segundo plano parado com `authentication_failed` (a mensagem é "Login reached its time limit · Please run /login", ou outra que peça `/login`) também leva a troca, como o limite. Antes, o vigia confere o login que está em `~/.claude`: recusado pelo perfil da API (401) ou com o access token já vencido é login morto, porque o Claude Code renova o token no primeiro uso e, se os agentes foram recusados com ele vencido, o refresh token caiu. Morto, o login de `~/.claude` vai para a conta escolhida pela regra de [Qual conta](#qual-conta), a troca entra em `trocas.jsonl` com o motivo `agents auth` e os agentes parados são retomados com uma continuação que fala do login. O login morto não é guardado como login de agentes da conta que saiu, e o que ela tinha guardado fica marcado como inválido (`claude-accounts agents` mostra `stopped working: claude-accounts login <id> --agents` e ela sai da troca até o novo login), menos quando foi guardado depois da recusa: um `claude-accounts login <id> --agents` feito enquanto os agentes estavam parados fica valendo. A conta que saiu não é marcada como esgotada, porque o login de terminal dela, na pasta própria, é outro. Se o login de `~/.claude` responde ao perfil (alguém refez o login depois da parada), não há troca e os agentes só são retomados; se, na hora seguinte, esse mesmo login for recusado de novo por um agente reiniciado depois da conferência, ele conta como morto, para não virar um laço de retomar e cair. Sem resposta do perfil, nada muda, uma notificação por hora avisa, e a próxima checagem confere de novo. Parada por limite na mesma leva segue a troca por limite, sem esperar a conferência do login. Sem outra conta com folga e login de agentes, a notificação pede `/login` numa sessão em `~/.claude`: é o único jeito de trazer de volta a conta que está no slot, porque `claude-accounts login <id> --agents` só guarda o login dela para quando ela voltar ao slot. Caso de 25/11/2026: o login de agentes da squad.financeiro2 caiu às 04:10, o vigia só olhava `rate_limit`, e os agentes ficaram parados até as 07:15 com duas contas com folga.

`claude-accounts refresh <id>` não renova a conta que está em `~/.claude` (o slot dos agentes): esse login só os processos `claude` de lá renovam. Pedida assim, a resposta diz isso e aponta `/login` numa sessão em `~/.claude`, em vez de dizer que o login não venceu.

Quando a troca muda o login de `~/.claude`, `principal` passa a ser a conta que entrou. A anterior segue na rota do terminal e do T3 pelo próprio diretório, `~/.claude-accounts/<id>`, com o login que tiver ali. Sem login nesse diretório, a troca avisa (log e notificação) e `claude-accounts status` e os Ajustes mostram `claude-accounts login <id>` no lugar do e-mail, em vez de a conta sumir da escolha sem explicação.

Antes de carregar o login guardado de uma conta em `~/.claude`, a troca confere o access token dele no perfil da API, sem renovar nada: o router nunca renova token por conta própria (a renovação de conta parada, abaixo, é feita pelo CLI e só na pasta da conta), porque a cópia guardada divide o refresh token com os processos `claude` que ainda estão vivos, e dois renovadores do mesmo token disparam a *reuse detection* e derrubam a família inteira. Se o access token já venceu (pelo `expiresAt`), ou vence em menos de cinco minutos, o login só entra depois de provar que renova: a troca grava a cópia guardada numa pasta descartável em `.estado/prova/` e roda ali o mesmo `claude -p /usage` da renovação de conta parada (abaixo), então quem gasta o refresh token é o próprio Claude Code, uma vez, como faria no slot no primeiro uso. Renovado, o login novo substitui a cópia guardada na hora, antes de qualquer outra conferência (a antiga deixa de valer quando o refresh token gira); com o perfil da API na conta esperada, é ele que entra no slot. Refresh recusado (o `claudeAiOauth` some do item, ou o CLI roda, o token segue vencido e a saída pede novo login): nada muda no slot, a conta fica marcada como precisando de `claude-accounts login <id> --agents` e o motivo, com a última linha do CLI (sem nada que pareça token), vai para o log. CLI que falha, não termina ou sai sem renovar nem pedir login, ou perfil sem resposta: nada muda, uma notificação avisa uma vez, e a conta fica fora da troca automática por 30 min (`claude-accounts agents use` tenta de novo na hora). A pasta e o item descartáveis são apagados em seguida; os que um processo morto deixou para trás saem na prova seguinte, depois de 10 min. A abertura de uma sessão não espera essa prova: com o login da conta escolhida vencido, ela abre na conta que já está no slot e a checagem em segundo plano faz a troca. Caso de 14/12/2026: a volta para a preferida carregou um login guardado 13 dias antes, com o refresh token já recusado, por cima de um login vivo, e todos os agentes pararam até um `/login` à mão. A folga de cinco minutos evita que um relógio adiantado confunda token velho com token revogado. Ela vale só para o login que vai entrar; para descobrir de quem é o login que já está no slot, a troca usa o vencimento exato, para não cair na conta declarada em `~/.claude.json` sem necessidade. Um 403 é tratado como falta de resposta (costuma ser bloqueio de rede, não de credencial). Token recusado (401) ou de outra conta: o login não é carregado, a conta fica marcada como precisando de `claude-accounts login <id> --agents` (aparece em `claude-accounts agents` e nos Ajustes), uma notificação avisa uma vez e a conta sai da troca até o novo login; na troca por limite, a próxima conta é tentada na hora. Sem resposta da API, na troca por limite essa conta é pulada e a próxima é tentada; se nenhuma servir, nada é trocado, o aviso diz que a conferência não respondeu e a próxima checagem tenta de novo.

A troca guarda uma impressão (hash) do refresh token que está em `~/.claude` no início e relê o item antes de guardar o login da conta que sai. A cópia guardada e o slot novo saem dessa mesma leitura, e logo antes de carregar o login novo o item tem que estar idêntico a ela. Se ele mudou no meio (o Claude Code renovou o login), nada é carregado e a próxima checagem tenta de novo. Se a gravação parece ter falhado, a troca relê o item: com o login novo lá (mesmo já renovado pelo Claude Code), ela segue e atualiza `~/.claude.json` e a principal; sem ele, o item só volta ao texto anterior quando ainda contém o que a troca gravou. Gravado o slot, a troca confere de novo o login que ficou lá no perfil da API: recusado, de outra conta ou apagado pelo Claude Code, o login anterior volta para o slot (se ninguém gravou outro no meio), a conta de destino fica marcada como precisando de novo login e a troca conta como recusada, então a troca por limite tenta a próxima conta. Sem resposta do perfil, a troca segue.

**Slot sem login.** Com o login de `~/.claude` apagado (o Claude Code apaga o `claudeAiOauth` quando o refresh é recusado), nenhuma troca funciona. Só conta como sem login o item ausente ou sem `claudeAiOauth`; um Keychain que não responde deixa a checagem para a próxima, sem contar. O vigia não tenta: registra uma linha no log, avisa uma vez, depois de três checagens seguidas, com uma notificação que pede `/login` numa sessão em `~/.claude` na conta que o Monitor mostra com os agentes, e avisa de novo quando o login volta. **Conta real do slot.** Sempre que o login de `~/.claude` muda fora de uma troca do Monitor (um `/login`, por exemplo), o vigia pergunta ao perfil da API de quem ele é; se for outra conta da fila, a principal passa a ser ela, como numa troca dos agentes (motivo `agents login` em `trocas.jsonl`): a principal é quem está logada em `~/.claude`, e os números dela são lidos com esse token. A leitura guardada da principal antiga sai de `uso.json`, porque foi feita com o token da outra; ela segue com as sessões na pasta própria, ou recebe o aviso de login que falta. Sem isso, de 17 a 21/12/2026 o `~/.claude` ficou com o login da Ultra e a principal seguiu sendo a Aegro: o painel mostrava os números da Ultra (13%, sem janela de 5h, selo Ultra) com o nome da Aegro, alternando com os números ao vivo da Aegro conforme as sessões paravam e voltavam. Se o login for de uma conta fora da fila, uma notificação diz de quem é (uma vez por par de contas, mesmo com o token renovando) e `claude-accounts agents` mostra a divergência. O mesmo e-mail em duas organizações entra sem aviso na que o navegador já usa: faça o `/login` numa janela anônima.

## Conta preferida

`preferida` na config. No Monitor, é a primeira conta da fila na regra **A do topo primeiro**; a regra **A de mais folga** remove a chave. Ela é escolhida sempre que está logada, não está esgotada e tem folga de pelo menos `limites.reserva`; fora isso vale a conta com mais folga, como sem preferida.

- **Sessão nova** (terminal, T3 e `-p`) começa nela.
- **`claude agents`**: o login de `~/.claude` é um só para todos os agentes, então ele só volta para a preferida pela regra de volta. A cada 5 minutos, sem agente parado por limite, e a cada `claude agents`/`--bg`, a preferida é conferida; mudar a primeira da fila ou a regra no Monitor dispara a conferência na hora. Se ela não está esgotada, está logada e voltou a ter `limites.voltar` de folga, o login de `~/.claude` volta para ela e os agentes ociosos são reiniciados nela. Agente no meio de um turno não é interrompido: muda quando ficar ocioso. Precisa do login de agentes da preferida.
- **T3 e stream-json**: no fim de um turno, sem subagente nem Workflow rodando, confere a mesma regra no máximo uma vez por minuto e volta como na troca preventiva, sem mensagem de continuação. Instância com `CLAUDE_AUTO_CONTA` fica na conta pedida.
- **Terminal já aberto** não volta: fica na conta atual até o próximo limite.

## Tarefa em outra conta (`as`)

Às vezes uma sessão precisa da org de outra conta só por um momento: ler ou publicar um artefato da org da empresa a partir de uma sessão que roda na Max pessoal, por exemplo. Trocar a conta da própria sessão reabriria o processo duas vezes, perderia o cache nas duas e trocaria os conectores do claude.ai no meio do trabalho. Em vez disso:

```bash
claude-accounts as principal "publique /caminho/relatorio.html como artefato privado e me dê o link"
claude-accounts as principal --tools Artifact,Read "leia https://claude.ai/artifact/… e resuma"
echo "<pedido longo>" | claude-accounts as principal
claude-accounts accesses          # as últimas tarefas, com quem pediu, em que conta e com que ferramentas
claude-accounts as principal --check [--json]   # onde a tarefa rodaria, sem rodar nada
```

**Antes de publicar, `--check`.** `claude-accounts as <id> --check` faz a mesma conferência que precede uma tarefa (a pasta que uma sessão nova da conta usaria, o login que ela declara e o token no perfil da API) e para aí: não roda o `claude`, não gasta cota e não entra no registro. Sai 0 com uma linha `<id>: <e-mail>, <org> (folder <pasta>, token checked|unchecked)`, ou 2 com o motivo e o conserto quando a tarefa não rodaria. Para a conferência, faltar a ferramenta de artefato (chamada de fora do VS Code e do app desktop com as ferramentas padrão) também é "não rodaria", porque a publicação falharia. Com `--json`, sai um objeto `{account, ok, login, organization, folder, token, warnings, error}`, sempre, até numa falha inesperada ou num erro de argumento (conta vazia, pedido junto com `--check`), este com `ok: false` e só `account` e `error` preenchidos (também saída 2 quando não rodaria); quando a conferência do login recusa, `login`, `organization` e `token` vêm vazios, porque o que a pasta declara foi desmentido ou não pôde ser confirmado; quando falta só a ferramenta de artefato, o login foi conferido e eles vêm preenchidos, com `ok: false` e o motivo em `error`. `--check` com pedido é erro, e as opções (`--check`, `--json`, `--tools`, `--model`) só valem antes do pedido. Depois dele recusam com saída 2 em vez de virar texto: com `--tools`/`--model` a tarefa rodaria com mais do que quem chamou pediu, e com `--check`/`--json` ela rodaria quando não devia rodar nada. Para mandá-las como texto, use `--` antes do pedido (`as principal -- resuma o --check do relatório`) ou passe o pedido num argumento só, entre aspas. É o único jeito confiável de saber a org antes: ler o `.claude.json` à mão erra na conta do `~/.claude`, cuja sessão nova abre na pasta própria, e depois de uma troca dos agentes o `~/.claude.json` fala da conta que entrou no slot. `token unchecked` (token vencido, ou API sem resposta) quer dizer que a org veio só do que a pasta declara.

O `as` roda um `claude -p` de uma vez na pasta em que uma sessão nova da conta abriria (`envDaSessao`), no diretório atual (caminhos relativos funcionam), e devolve a saída. O filho é estreito de propósito:

- só as ferramentas de `--tools`; padrão `Artifact,ArtifactComments,ArtifactData,Read`. Elas são as únicas liberadas (`--allowedTools`), menos a leitura sem escopo (`Read`, `Glob`, `Grep`): o filho lê artefatos de terceiros, e um com instrução embutida não pode levá-lo a ler `~/.ssh` ou um `.env` e devolver o conteúdo. Sem regra, o `-p` lê só o diretório atual e nega o resto sem perguntar; um caminho absoluto citado no pedido (`publique /caminho/relatorio.html`) que existe ganha a regra só para ele (`Read(//caminho)`, ou `/**` numa pasta), na forma citada e na resolvida. A regra nunca sai para a raiz, o home ou um ancestral dele, para o que está dentro de uma pasta sensível ou a contém (`.ssh`, `.gnupg`, `.aws`, `.claude`, `.claude-accounts`, `.config/aegro`, `Library/Keychains`) nem para pasta com menos de 3 níveis, então um " / " solto no pedido não libera nada. Uma regra com escopo em `--tools` (`Read(//dados/**)`) vale como escrita;
- sem os settings do usuário (`--setting-sources project`), que podem liberar Bash ou MCP inteiros, e sem os servidores MCP locais (`--strict-mcp-config`);
- modelo `haiku` (o alias do CLI, que acompanha o Haiku vigente) por padrão (`--model` troca), sem transcrição (`--no-session-persistence`);
- o prompt de sistema pede que ele termine dizendo em que conta e organização fez a operação e o link de cada artefato.

O pedido vai pela entrada padrão do filho, nunca em argv, então um pedido que começa com `-` funciona. O filho não herda nenhuma credencial da sessão que pediu (`CLAUDE_CODE_*`, `CLAUDECODE`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`), menos o `CLAUDE_CODE_ENTRYPOINT`: as ferramentas de artefato só existem nas sessões do VS Code e do app desktop (`claude-vscode`, `claude-desktop`; no `cli` não), e o `as` avisa quando é chamado de fora delas.

Antes de rodar, ele confere o login da pasta duas vezes: pelo que ela declara (sem login, ou com o login de outra conta da fila, o mesmo e-mail em outra org, recusa com saída 2) e pelo token, no perfil da API, sem renovar nada (token de outra conta também recusa; token vencido, que o CLI renova ao rodar, segue com aviso). Na primeira linha do stderr sai `claude-accounts as <id>: <e-mail>, <org>, …`, para quem pediu ver onde a tarefa rodou. Cada tarefa vai para `.estado/acessos.jsonl` (só do dono, últimas 500, sob a trava de arquivo): a linha nasce antes de o filho rodar e é completada no fim, com quando, a conta da sessão que pediu (`CLAUDE_AUTO_CONTA`), a conta usada, o login, as ferramentas, a pasta, o começo do pedido e o código de saída. A tarefa gasta a cota da conta em que roda.

Artefato criado assim pertence à org daquela conta: mudá-lo depois também passa pelo `as`. Apagar não passa: a exclusão de um artefato pede a confirmação da pessoa, que um `claude -p` não tem como dar (medido em 05/11/2026). Apague pelo link, logado na conta dona, ou pelo `claude.ai`.

## Login de conta parada

`claude-accounts refresh [<id>]`, e o `_vigiar` a cada checagem, renovam o login vencido das contas fora de `~/.claude` pelo próprio CLI: `claude -p /usage --no-session-persistence --strict-mcp-config --setting-sources project`, com `CLAUDE_CONFIG_DIR` na pasta da conta e cwd em `.estado/renovar/`. Só roda sem nenhum processo com aquela pasta no ambiente (`ps -E`) nem sessão viva em `<pasta>/sessions/`, uma tentativa a cada 30 min por conta (5 min quando a pasta estava em uso), sob a trava `.estado/renovar.trava`. O resultado de cada conta vai para `.estado/renovacoes.json` (`renovado`, `em-uso` ou `falhou` com o motivo, que inclui a última linha que o CLI escreveu), que o Monitor mostra na linha da conta. A primeira falha de uma conta, depois de um resultado que não era falha, também sai numa notificação com o conserto.

## O que ele não faz

- Não intermedia credencial nem usa proxy: cada conta roda o CLI oficial com o próprio login.
- A troca forçada mata o processo; o que estava em segundo plano é relançado, não continuado.

## Instalar a partir do repositório

O app instala os comandos sozinho. Para usar direto do fonte: `router/install.sh`, que cria os links em `~/.local/bin`. Precisa de Node 18+ e, para o supervisor do terminal, do `python3` do sistema.

## Testes

```bash
node router/test/teste-proxy.js
node router/test/teste-agentes.js
python3 router/test/teste-tui.py
node router/test/teste-renovar.js
```
