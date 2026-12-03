# Xadrez

O xadrez do Duolingo numa janela flutuante, sempre no topo, só com o
essencial: três botões para começar uma partida e, durante ela, só o
tabuleiro.

## Rodar

Precisa do **Node.js 22.12 ou mais novo**.

    npm install
    npm run icone
    npm start

Na primeira vez, faça login no Duolingo dentro da janela. Depois o login
fica salvo.

## Executável

    npm run dist

Gera `dist/Xadrez.exe` (portátil, não precisa instalar). Ele usa a mesma
pasta de dados do `npm start` (`%APPDATA%­rez-flutuante`): login,
partidas, perfil e chaves valem para os dois. Não rode os dois ao mesmo tempo.

## Uso

| Ação | Como |
|---|---|
| Mostrar / ocultar | `Ctrl+Alt+X`, ou clique no ícone da bandeja |
| Nova partida | Um dos 3 botões: Óscar, Amigos, Outros |
| Voltar aos 3 botões | Botão "← 3 botões" no canto, ou menu da bandeja |
| Tamanho | `Ctrl` `+` / `Ctrl` `-` / `Ctrl` `0` |
| Ver a página inteira do Duolingo | Bandeja, desmarcar "Modo foco" |
| Ferramentas do desenvolvedor | `F12` |
| Sair de verdade | Bandeja, "Sair" — ou `Xadrez.exe --sair` |

## Modo bolha

Minimizar a janela (ou "Virar bolha" na bandeja) esconde o xadrez e deixa
uma bolha redonda com um cavalo, sempre no topo, como no POP-UP. Clique nela
para voltar; arraste para mudar de lugar (ela lembra a posição). Um
pontinho verde acende quando é a sua vez numa partida.

## Como funciona

- O tabuleiro do Duolingo é um `<canvas>`, então as peças não estão no HTML.
  O estado da partida é lido do React da página: posição em FEN, lances em
  UCI, cor do jogador, status e resultado (`preload.js`, função
  `leitorDaPagina`).
- O `main.js` reconstrói a partida com o chess.js e passa para o treinador
  (`treinador.js`), que usa o Stockfish (`motor.js`, versão WASM "lite" do
  pacote npm `stockfish`, num processo à parte). Contra o Óscar o painel de
  baixo mostra o melhor lance em palavras, com motivos e a continuação
  esperada, uma seta verde no tabuleiro e a nota do seu último lance (de
  "Melhor lance" a "Erro grave"). A dica pode ser desligada na bandeja.
- Fase 3 (`explicador.js`): uma IA explica em até 3 frases por que o lance
  sugerido é o melhor e, quando o seu lance foi impreciso ou um erro, o que
  ele permitiu. Ela recebe só fatos conferidos (posição, linha do Stockfish,
  peças atacadas pelo chess.js) e é instruída a não inventar variantes.
  Funciona com o **Gemini** (Google AI Studio, tem plano gratuito com limite
  de pedidos; modelo `gemini-flash-latest`) ou com o **Claude** (API paga,
  Claude Opus 5.5, ~1 centavo de dólar por explicação). Bandeja → "Chave da
  IA (Gemini ou Claude)…": a chave fica cifrada pelo Windows na pasta de
  dados (`gemini.chave` / `claude.chave`) e vale a salva por último. Sem
  chave salva, valem `GEMINI_API_KEY` / `ANTHROPIC_API_KEY`. Dá para
  desligar na bandeja. Por padrão a IA é chamada **uma vez por partida**,
  no fim, com a partida inteira anotada (?! ? ??) numa mensagem só; durante
  o jogo ficam o Stockfish e os motivos por regras. "IA também a cada lance"
  na bandeja liga a explicação lance a lance (estoura o plano gratuito).
- Revisão lance a lance: no fim de qualquer partida, "Revisar lance a lance"
  abre um tabuleiro próprio para andar pela partida (botões ou setas do
  teclado), com a nota de cada lance seu e uma seta verde no lance que o
  Stockfish jogaria quando o seu não foi o melhor; "Próximo erro" pula direto.
- Fase 4: quando a partida acaba (contra o Óscar ou contra pessoas), o
  tabuleiro dá lugar à análise: resultado, precisão (fórmula do Lichess),
  contagem de lances por classe, os 3 lances que mais custaram com o melhor
  lance de cada um, e um feedback da IA. Fica gravada em `analises.jsonl`.
- O tabuleiro encolhe para o painel caber na janela (40% da altura fica
  para o painel), e o app não mostra barras de rolagem.
- Fase 5 (`perfil.js`): o perfil do jogador, calculado das partidas analisadas
  (e dos horários de cada lance): placar, precisão média e tendência, erros
  por fase e por peça, tempo pensando (erra mais jogando rápido?), quanto
  você segue a dica (os lances em que seguiu a dica não contam na precisão)
  e pontos a melhorar. Aparece num cartão na tela inicial ("Ver tudo" abre o
  perfil completo). Um resumo dele vai no pedido de feedback do fim da
  partida, e a IA devolve um **foco** para as próximas, que aparece como
  lembrete no início de cada partida.
- Histórico do Duolingo: na tela dos 3 botões, o app lista as partidas que
  o Duolingo guarda (`chess/1/<id>/matches`, paginado) e baixa os lances
  das que faltam (`chess/1/<id>/matches/<partida>`), pela própria página e
  com o seu login. Do adversário só fica o tipo (bot ou pessoa). Depois o
  Stockfish analisa todas em segundo plano (~10 s cada) e o cartão do perfil
  mostra o progresso.
  A busca roda sozinha ao abrir a tela inicial (no máximo a cada 2 minutos)
  e pelo botão "Buscar partidas novas (celular)" no cartão do perfil: é
  assim que entram as partidas jogadas no celular.
- Os relógios de 10 minutos por jogador são calculados pelo app a partir do
  momento de cada lance (contra o Óscar o Duolingo só tem um contador geral).
- Partidas terminadas são gravadas em `partidas.jsonl` (com PGN) na pasta de
  dados do app (bandeja, "Abrir pasta de dados"). É a base do perfil e do
  feedback das próximas fases.
- Uma partida cujo `id` começa com `bot|` é contra o Óscar. Só nessas o coach
  vai dar dicas ao vivo; contra pessoas, a análise vem depois do fim.

## Próximas fases

1. ~~Janela, 3 botões, só o tabuleiro, leitura da partida~~
2. ~~Stockfish: melhor lance ao vivo contra o Óscar~~
3. ~~IA (Gemini ou Claude): explicação do porquê, em português~~
4. ~~Análise e feedback depois de cada partida~~
5. ~~Perfil do jogador que evolui com o histórico~~
