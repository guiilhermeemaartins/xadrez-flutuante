// Preload da janela do Duolingo.
//
// Faz três coisas:
//  1. Na tela /chess-matches, cobre a página com 3 botões próprios (Óscar,
//     Amigos, Outros) que clicam nos botões reais do Duolingo.
//  2. Na partida (/chess-match), esconde tudo que não for o tabuleiro.
//  3. Injeta no "mundo" da página um leitor que pega o estado da partida no
//     React e devolve por postMessage; daqui ele segue para o main.js.
//
// O preload roda isolado da página: enxerga o mesmo DOM, mas não as
// propriedades que o React pendura nos elementos. Por isso o leitor precisa
// ser injetado com webFrame.executeJavaScript.
const { ipcRenderer, webFrame } = require('electron');

// Janelinhas de login (Google, Facebook, Apple) herdam este preload. Nelas
// nada daqui deve rodar: só na janela principal, numa página do Duolingo.
const ATIVO = /(^|\.)duolingo\.com$/.test(location.hostname) && !window.opener;

let config = { foco: true, painel: true, dicas: true };
let aguardandoPartida = false; // depois de clicar num dos 3 botões
let partidaTerminou = false;   // na tela de resultado o Duolingo aparece inteiro
let caminhoAnterior = location.pathname;

// ===== Leitor (roda no mundo da página) =====
function leitorDaPagina() {
  if (window.__xfLeitor) return;
  window.__xfLeitor = true;

  // O tabuleiro é um <canvas>; subindo pela árvore do React a partir dele
  // chega-se ao componente que recebe a partida inteira nas props.
  function acharComponente() {
    for (const c of document.querySelectorAll('canvas')) {
      const chave = Object.keys(c).find((k) => k.startsWith('__reactFiber$'));
      let f = chave && c[chave];
      for (let i = 0; f && i < 40; i++, f = f.return) {
        const p = f.memoizedProps;
        if (p && p.challenge && p.challenge.match && typeof p.challenge.match.boardFen === 'string') {
          return f;
        }
      }
    }
    return null;
  }

  const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
  const ehListaDeLances = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && UCI.test(x));

  const continua = (lista, base) => base.every((x, i) => lista[i] === x);

  // Fontes da lista de lances, da mais atrasada para a mais viva:
  //  - props.challenge.match.moveHistory: como estava quando a partida abriu;
  //  - props.challengeState.guess.moveHistory: atualiza só no lance do jogador;
  //  - um useRef do componente: inclui o lance do adversário assim que ele
  //    aparece no tabuleiro.
  // O useRef só é aceito se continuar a lista oficial com no máximo 2 lances
  // a mais. Quando você joga, o seu lance entra primeiro no useRef (oficial
  // +2, pois a resposta anterior do adversário ainda não está na oficial) e
  // só depois na lista oficial. Isso descarta outras listas de lances que o
  // componente guarde, como os lances legais.
  function lancesDaPartida(f) {
    const p = f.memoizedProps;
    const g = p.challengeState && p.challengeState.guess;
    let base = ehListaDeLances(p.challenge.match.moveHistory) ? p.challenge.match.moveHistory : [];
    if (g && ehListaDeLances(g.moveHistory) && continua(g.moveHistory, base)) base = g.moveHistory;

    let melhor = base;
    for (let s = f.memoizedState, i = 0; s && i < 60; s = s.next, i++) {
      const v = s.memoizedState;
      const ref = v && typeof v === 'object' && 'current' in v ? v.current : null;
      if (ehListaDeLances(ref) && ref.length > melhor.length && ref.length <= base.length + 2 &&
          continua(ref, base)) {
        melhor = ref;
      }
    }
    return melhor;
  }

  // Momento de cada lance, para os relógios por jogador. Os lances que já
  // existiam quando a partida abriu usam o horário do servidor
  // (match.moveTimestamps); os novos, o momento em que apareceram aqui.
  // O horário fica preso ao lance: se a lista encolher por um instante e o
  // mesmo lance voltar, ele mantém o horário original. (Antes o horário era
  // refeito, e o tempo que você pensava ia para o relógio do adversário.)
  const temposPorPartida = {};
  function temposDosLances(m, lances) {
    let t = temposPorPartida[m.id];
    if (!t) {
      const servidor = Array.isArray(m.moveTimestamps) ? m.moveTimestamps : [];
      t = temposPorPartida[m.id] = { lances: [], tempos: [] };
      servidor.forEach((x, i) => {
        if (typeof x === 'number' && i < lances.length) { t.lances[i] = lances[i]; t.tempos[i] = x; }
      });
    }
    const agora = Date.now();
    lances.forEach((lance, i) => {
      if (t.lances[i] !== lance) {
        t.lances[i] = lance;
        t.tempos[i] = agora;
        t.lances.length = t.tempos.length = i + 1; // o que vinha depois era outra linha
      }
    });
    return t.tempos.slice(0, lances.length);
  }

  // O relógio começa quando o tabuleiro aparece (startTime do desafio), não
  // quando a partida é criada: o carregamento da página não é tempo de jogo.
  // Se o adversário abriu antes disso, o primeiro lance dele conta zero (a
  // conta usa max(0, …)). Sem startTime, usa o segundo de criação que vem
  // no id da partida ("bot|1796244208|…").
  function inicioDaPartida(m, desafio) {
    if (typeof desafio.startTime === 'number') return desafio.startTime;
    const seg = Number(String(m.id).split('|')[1]);
    return seg > 1e9 ? seg * 1000 : null;
  }

  let ultimo = '';
  let ultimoEnvio = 0;
  setInterval(() => {
    let estado = null;
    try {
      const f = acharComponente();
      if (f) {
        const p = f.memoizedProps;
        const m = p.challenge.match;
        const g = p.challengeState && p.challengeState.guess;
        const lances = lancesDaPartida(f);
        estado = {
          id: m.id,
          boardFen: m.boardFen,
          moveHistory: lances.slice(),
          playerColor: m.playerColor,
          status: m.status,
          vivo: g && g.matchState && typeof g.matchState.status === 'string' ? g.matchState.status : null,
          // O resultado aparece em guess.matchState quando a partida acaba
          // aqui ("win"/"loss"/..., do seu ponto de vista); match.* só traz o
          // que já vinha do servidor ao abrir.
          outcome: (g && g.matchState && g.matchState.outcome) || m.outcome || null,
          endCondition: (g && g.matchState && g.matchState.endCondition) || m.endCondition || null,
          tempos: temposDosLances(m, lances),
          inicio: inicioDaPartida(m, p.challenge),
          relogiosDuolingo: m.whitePlayerClock != null || m.blackPlayerClock != null,
        };
      }
    } catch (e) { /* estrutura mudou: segue sem estado */ }

    // Manda quando muda e, por segurança, a cada 5 s mesmo sem mudança: se
    // uma mensagem se perder, o painel e os relógios voltam sozinhos.
    const texto = JSON.stringify(estado);
    const agora = Date.now();
    if (texto !== ultimo || (estado && agora - ultimoEnvio > 5000)) {
      ultimo = texto;
      ultimoEnvio = agora;
      window.postMessage({ __xf: 'estado', estado }, location.origin);
    }
  }, 400);
}

if (ATIVO) {
  webFrame.executeJavaScript(`(${leitorDaPagina.toString()})();`).catch(() => {});

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__xf !== 'estado') return;
    ipcRenderer.send('xf:estado', e.data.estado);
  });
}

// ===== Tela inicial: os 3 botões =====
const ADVERSARIOS = [
  { tipo: 'oscar', rotulo: 'Óscar', detalhe: 'contra o bot' },
  { tipo: 'friend', rotulo: 'Amigos', detalhe: 'convidar um amigo' },
  { tipo: 'anyone', rotulo: 'Outros', detalhe: 'qualquer adversário' },
];

const botaoReal = (tipo) => document.querySelector(`[data-test="chess-match-button-${tipo}"]`);
const botaoJogar = () => document.querySelector('[data-test="chess-match-play-button"]');

function iniciarPartida(tipo) {
  const b = botaoReal(tipo);
  if (!b) return;
  b.click();
  // O rótulo e a ação do "Jogar" mudam depois que o React processa a escolha.
  setTimeout(() => {
    const jogar = botaoJogar();
    if (!jogar) return;
    aguardandoPartida = true;
    atualizar();
    jogar.click();
  }, 200);
}

function criarInicio() {
  const tela = document.createElement('div');
  tela.id = 'xf-inicio';
  tela.className = 'xf-nosso';
  tela.innerHTML = '<h1>Nova partida</h1><div class="xf-botoes"></div>' +
    '<div id="xf-perfil-resumo"></div><div id="xf-perfil-tela"></div>';
  const caixa = tela.querySelector('.xf-botoes');
  for (const a of ADVERSARIOS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.tipo = a.tipo;
    b.innerHTML = `<strong>${a.rotulo}</strong><span>${a.detalhe}</span>`;
    b.addEventListener('click', () => iniciarPartida(a.tipo));
    caixa.appendChild(b);
  }
  // Botões do perfil (o conteúdo é redesenhado, então o clique é delegado).
  tela.addEventListener('click', (e) => {
    const acao = e.target.closest('[data-acao]');
    if (!acao) return;
    if (acao.dataset.acao === 'buscar') { importarHistorico({ manual: true }); return; }
    if (acao.dataset.acao === 'rever') { abrirAntiga(acao.dataset.id); return; }
    tela.classList.toggle('xf-vendo-perfil', acao.dataset.acao === 'perfil');
  });
  setTimeout(desenharPerfil, 0);
  return tela;
}

// ===== Perfil do jogador (fase 5) =====
// Calculado no main.js a partir das partidas analisadas (xf:perfil).
let perfilAtual = null;
let importacao = null; // progresso da importação do histórico (xf:importacao)

// ===== Importar o histórico do Duolingo =====
// A tela /chess-matches consulta chess/1/<seu id>/matches, que lista as
// partidas já jogadas; chess/1/<seu id>/matches/<partida> traz os lances.
// As requisições rodam na própria página (mesmo login). Do adversário só sai
// o tipo (bot ou pessoa). O main.js diz quais faltam e grava cada uma.
// Roda ao abrir a tela inicial (no máximo a cada 2 minutos) e pelo botão
// "Buscar partidas novas": é assim que entram as partidas jogadas no celular.
let importando = false;
let ultimaImportacao = 0;
let urlHistorico = null; // guardada: a lista de recursos da página pode ser esvaziada
const naPagina = (codigo) => webFrame.executeJavaScript(codigo);
const esperar = (ms) => new Promise((ok) => setTimeout(ok, ms));
const INTERVALO_IMPORTACAO = 2 * 60 * 1000;

async function importarHistorico({ manual = false } = {}) {
  if (importando) return;
  if (!manual && Date.now() - ultimaImportacao < INTERVALO_IMPORTACAO) return;
  urlHistorico = urlHistorico || performance.getEntriesByType('resource').map((e) => e.name)
    .find((n) => /\/chess\/1\/\d+\/matches\?/.test(n));
  const url = urlHistorico;
  if (!url) {
    if (manual) { importacao = { fase: 'erro' }; desenharPerfil(); }
    return;
  }
  importando = true;
  if (manual) { importacao = { fase: 'listando' }; desenharPerfil(); }
  try {
    const lista = await naPagina(`(async (url) => {
      const base = url.split('?')[0];
      const q = new URLSearchParams(url.split('?')[1]);
      q.delete('_');
      q.set('matchesLimit', '100');
      const itens = [];
      for (let pagina = 0; pagina < 30; pagina++) {
        const r = await fetch(base + '?' + q.toString(), { credentials: 'include' });
        if (!r.ok) break;
        const j = await r.json();
        for (const m of j.matchHistory || []) {
          itens.push({ id: m.matchId, tipo: m.opponentType, resultado: m.result, cor: m.userColor });
        }
        if (!j.paginationToken) break;
        q.set('paginationToken', j.paginationToken);
      }
      return { base, itens };
    })(${JSON.stringify(url)})`);
    const faltam = await ipcRenderer.invoke('xf:historico:faltam', lista.itens);
    for (const item of faltam) {
      const dados = await naPagina(`fetch(${JSON.stringify(lista.base)} + '/' + encodeURIComponent(${JSON.stringify(item.id)}), { credentials: 'include' })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null)`);
      if (dados && dados.match) await ipcRenderer.invoke('xf:historico:partida', item, dados.match);
      await esperar(250); // sem pressa: não sobrecarregar o Duolingo
    }
    ultimaImportacao = Date.now();
    if (!faltam.length) {
      importacao = manual ? { fase: 'nada' } : null;
      desenharPerfil();
    }
    ipcRenderer.send('xf:historico:fim');
  } catch (e) {
    if (manual) { importacao = { fase: 'erro' }; desenharPerfil(); }
  } finally {
    importando = false;
  }
}

const PLACAR = { v: 'vitória', d: 'derrota', e: 'empate' };
const RESULTADO_CURTO = { v: 'Vitória', d: 'Derrota', e: 'Empate' };
const nomeDoAdversario = (a) => (a === 'Óscar' ? 'Óscar' : !a || a === 'pessoa' ? 'Pessoa' : a);
function dataCurta(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const dois = (n) => String(n).padStart(2, '0');
  return `${dois(d.getDate())}/${dois(d.getMonth() + 1)} ${dois(d.getHours())}:${dois(d.getMinutes())}`;
}

function numerosDoPerfil(p) {
  return '<div class="xf-numeros">' +
    `<div><strong>${p.partidas}</strong><span>partida${p.partidas > 1 ? 's' : ''}</span></div>` +
    `<div><strong>${p.v}·${p.e}·${p.d}</strong><span>V·E·D</span></div>` +
    `<div><strong>${p.precisaoMedia != null ? `${p.precisaoMedia}%` : '–'}</strong><span>precisão` +
    (p.tendencia ? ` <i class="${p.tendencia > 0 ? 'xf-sobe' : 'xf-desce'}">${p.tendencia > 0 ? '▲' : '▼'}${Math.abs(p.tendencia)}</i>` : '') +
    '</span></div></div>';
}

function barra(rotulo, valor, detalhe) {
  return `<div class="xf-barra"><span>${esc(rotulo)}</span><div><i style="width:${Math.min(100, valor)}%"></i></div><b>${esc(detalhe)}</b></div>`;
}

function desenharPerfil() {
  const resumo = document.getElementById('xf-perfil-resumo');
  const tela = document.getElementById('xf-perfil-tela');
  if (!resumo || !tela) return;
  const p = perfilAtual;
  const i = importacao;
  let progresso = '';
  if (i && (i.fase === 'baixando' || i.fase === 'analisando')) {
    progresso = `<div class="xf-progresso">${i.fase === 'baixando' ? 'Baixando' : 'Analisando'} suas partidas do Duolingo: ` +
      `<b>${i.feitos}/${i.total}</b><div><i style="width:${i.total ? Math.round((i.feitos / i.total) * 100) : 0}%"></i></div></div>`;
  } else if (i && i.fase === 'listando') {
    progresso = '<div class="xf-progresso">Procurando partidas novas no Duolingo…</div>';
  } else if (i && i.fase === 'nada') {
    progresso = '<div class="xf-progresso">Nenhuma partida nova: o perfil já está em dia.</div>';
  } else if (i && i.fase === 'pronto' && i.total) {
    progresso = `<div class="xf-progresso">${i.total} partida${i.total > 1 ? 's' : ''} nova${i.total > 1 ? 's' : ''} analisada${i.total > 1 ? 's' : ''}.</div>`;
  } else if (i && i.fase === 'erro') {
    progresso = '<div class="xf-progresso">Não consegui buscar as partidas agora. Tente de novo em instantes.</div>';
  }
  const ocupado = !!(i && ['listando', 'baixando', 'analisando'].includes(i.fase));
  const botaoBuscar = `<button type="button" class="xf-buscar" data-acao="buscar"${ocupado ? ' disabled' : ''}>` +
    '↻ Buscar partidas novas (celular)</button>';
  if (!p || !p.partidas) {
    resumo.innerHTML = `<div class="xf-card xf-fraco">${progresso || 'Seu perfil aparece aqui depois da primeira partida analisada.'}${botaoBuscar}</div>`;
    tela.innerHTML = '';
    return;
  }

  const destaque = p.foco
    ? `<div class="xf-foco"><b>Foco:</b> ${esc(p.foco)}</div>`
    : p.pontosFracos[0]
      ? `<div class="xf-foco"><b>A melhorar:</b> ${esc(p.pontosFracos[0])}</div>`
      : '<div class="xf-fraco">Jogue mais partidas para o app achar seus padrões.</div>';
  resumo.innerHTML = '<div class="xf-card">' +
    '<div class="xf-card-topo"><b>Seu perfil</b><button type="button" data-acao="perfil">Ver tudo ›</button></div>' +
    numerosDoPerfil(p) + (progresso || destaque) + botaoBuscar + '</div>';

  const partes = [
    '<button type="button" class="xf-voltar-perfil" data-acao="voltar">← Voltar</button>',
    '<h2>Seu perfil</h2>',
    numerosDoPerfil(p),
    progresso,
  ];
  if (p.historico.length) {
    partes.push('<div class="xf-secao">Últimas partidas</div><div class="xf-historico">' +
      p.historico.map((h) => `<i class="xf-h-${h.placar || 'x'}" style="height:${Math.max(8, h.precisao || 0)}%" ` +
        `title="${esc(PLACAR[h.placar] || 'sem resultado')} · ${h.precisao}% · ${esc(h.adversario)}"></i>`).join('') +
      '</div><div class="xf-legenda">altura = precisão · verde vitória · vermelho derrota · cinza empate</div>');
  }
  if (p.recentes && p.recentes.length) {
    partes.push('<div class="xf-secao">Revisar partidas</div>' +
      '<div class="xf-fraco xf-dica-lista">Toque numa partida para ver, lance a lance, onde errou e por quê.</div>' +
      '<div class="xf-lista-partidas">' + p.recentes.map((r) =>
        `<button type="button" class="xf-partida xf-h-${r.placar || 'x'}" data-acao="rever" data-id="${esc(r.id)}">` +
        `<b>${esc(RESULTADO_CURTO[r.placar] || '–')}</b>` +
        `<span>${esc(nomeDoAdversario(r.adversario))} · ${esc(r.minhaCor || '')}<small>${esc(dataCurta(r.data))}</small></span>` +
        `<i>${r.precisao != null ? `${r.precisao}%` : ''}` +
        `${r.erros ? `<em>${r.erros} erro${r.erros > 1 ? 's' : ''}</em>` : ''}</i></button>`).join('') +
      '</div>');
  }
  if (p.foco) partes.push(`<div class="xf-foco"><b>Foco atual:</b> ${esc(p.foco)}</div>`);
  partes.push('<div class="xf-secao">A melhorar</div>' + (p.pontosFracos.length
    ? `<ul>${p.pontosFracos.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>`
    : '<div class="xf-fraco">Ainda sem um padrão claro de erro: precisa de mais partidas jogadas sem a dica.</div>'));
  if (p.pontoForte) partes.push(`<div class="xf-secao">Ponto forte</div><div>${esc(p.pontoForte)}</div>`);
  if (p.porFase.length) {
    partes.push('<div class="xf-secao">Imprecisões e erros por fase</div>' +
      p.porFase.map((f) => barra(f.fase, f.taxa, `${f.taxa}% de ${f.lances}`)).join(''));
  }
  const pecas = p.porPeca.filter((x) => x.lances >= 3);
  if (pecas.length) {
    partes.push('<div class="xf-secao">Imprecisões e erros por peça</div>' +
      pecas.map((x) => barra(x.peca, x.taxa, `${x.taxa}% de ${x.lances}`)).join(''));
  }
  if (p.tempo) {
    partes.push('<div class="xf-secao">Tempo</div>' +
      `<div>Você pensa em média <b>${p.tempo.mediaSeg} s</b> por lance.` +
      (p.tempo.rapidos && p.tempo.lentos
        ? ` Lances rápidos (menos de 5 s): ${p.tempo.taxaRapidos}% imprecisos ou piores; os outros: ${p.tempo.taxaLentos}%.`
        : '') + '</div>');
  }
  if (p.dica) {
    partes.push('<div class="xf-secao">Dica do melhor lance</div>' +
      `<div>Você jogou a dica em <b>${p.dica.pct}%</b> dos lances em que ela estava ligada. A precisão do perfil conta só os lances que você escolheu.</div>`);
  }
  tela.innerHTML = partes.join('');
}

function criarVoltar() {
  const b = document.createElement('button');
  b.id = 'xf-voltar';
  b.className = 'xf-nosso';
  b.type = 'button';
  b.textContent = '← 3 botões';
  b.title = 'Voltar para a tela dos 3 botões';
  b.addEventListener('click', () => { aguardandoPartida = false; atualizar(); });
  return b;
}

// ===== Partida: só o tabuleiro =====
// Marca o caminho do <body> até cada elemento que deve continuar visível
// (.xf-trilha) e o próprio elemento (.xf-alvo). O CSS esconde todo irmão que
// não esteja nesse caminho. Assim não dependemos das classes do Duolingo,
// que mudam a cada versão.
// O relógio escreve "19∶56" com U+2236 (razão), não com dois-pontos, e
// divide o elemento com um ícone: procura pelo nó de texto.
const RELOGIO = /^\d{1,2}[:∶]\d{2}$/;
let relogioDuolingo = null; // o contador do Duolingo, se estiver na tela

function alvosDaPartida() {
  const alvos = [];
  // O maior canvas é o tabuleiro. O balão de fala do Óscar é irmão dele, então
  // o alvo é o canvas em si, não o pai.
  const tabuleiro = [...document.querySelectorAll('canvas')]
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!tabuleiro || tabuleiro.width < 300) return alvos; // ainda carregando
  alvos.push(tabuleiro);

  alvos.push(...relogiosDaPagina());
  // Botão de sair e janelas que o jogo abre por cima (promoção, desistir).
  alvos.push(...document.querySelectorAll(
    '[data-test="quit-button"], [role="dialog"], [aria-modal="true"]'
  ));
  // O "Vai mesmo desistir?" do X (e outras gavetas) é desenhado à parte, em
  // #overlays, fora da árvore do jogo. Vale qualquer filho com conteúdo.
  const camadas = document.getElementById('overlays');
  if (camadas) alvos.push(...[...camadas.children].filter((c) => c.childElementCount > 0));
  return alvos.filter(Boolean);
}

function relogiosDaPagina() {
  const achados = [];
  relogioDuolingo = null;
  const andarilho = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = andarilho.nextNode(); n; n = andarilho.nextNode()) {
    if (RELOGIO.test(n.textContent.trim()) && n.parentElement && !n.parentElement.closest('.xf-nosso')) {
      relogioDuolingo = relogioDuolingo || n.parentElement;
      achados.push(n.parentElement);
    }
  }
  return achados;
}

// Fim da partida: o tabuleiro sai e fica a análise. Do Duolingo continuam o
// X, a pílula de pontos e o rodapé com o resultado e o botão CONTINUAR.
function alvosDoFim() {
  const alvos = [...document.querySelectorAll(
    '[data-test="quit-button"], [data-test^="blame"], [role="dialog"], [aria-modal="true"]'
  )];
  if (!alvos.length) return alvos;
  alvos.push(...relogiosDaPagina());
  const camadas = document.getElementById('overlays');
  if (camadas) alvos.push(...[...camadas.children].filter((c) => c.childElementCount > 0));
  return alvos;
}

// Janelas por cima do jogo não contam para posicionar o tabuleiro.
const SOBREPOSTO = '#overlays, [role="dialog"], [aria-modal="true"]';

function limparMarcas() {
  for (const el of document.querySelectorAll('.xf-trilha, .xf-alvo')) {
    el.classList.remove('xf-trilha', 'xf-alvo');
  }
  soltarTabuleiro();
}

// ===== Subir o tabuleiro =====
// Com o título e o Óscar invisíveis (mas ainda ocupando lugar), sobra um
// buraco entre a barra do relógio e o tabuleiro. O bloco do tabuleiro sobe
// com transform, que não mexe no layout e portanto não muda o tamanho dele.
// O transform também vale para os cliques, então as casas continuam certas.
const FOLGA = 16; // px entre a barra do topo e o tabuleiro
let blocoDeslocado = null;
let deslocamento = 0;
let escala = 1;
// Parte da altura da janela guardada para o painel do treinador. O tabuleiro
// encolhe (scale) para caber no resto. Não varia com o tamanho do texto, para
// o tabuleiro não ficar mudando de tamanho a cada explicação.
const RESERVA_DO_PAINEL = 0.27;

function soltarTabuleiro() {
  if (blocoDeslocado) {
    blocoDeslocado.style.transform = '';
    blocoDeslocado.style.transformOrigin = '';
  }
  blocoDeslocado = null;
  deslocamento = 0;
  escala = 1;
}

function subirTabuleiro(tabuleiro, alvos) {
  const outros = alvos.filter((a) => a !== tabuleiro && !a.closest(SOBREPOSTO));
  // O bloco é o ancestral mais alto do canvas que não contém a barra do topo.
  let bloco = tabuleiro.parentElement;
  while (bloco.parentElement && bloco.parentElement !== document.body &&
         !outros.some((o) => bloco.parentElement.contains(o))) {
    bloco = bloco.parentElement;
  }
  if (bloco !== blocoDeslocado) {
    soltarTabuleiro();
    blocoDeslocado = bloco;
  }

  const baseDaBarra = outros.length
    ? Math.max(...outros.map((o) => o.getBoundingClientRect().bottom))
    : 0;
  const topoDesejado = baseDaBarra + FOLGA;

  // Escala: o tabuleiro ocupa o espaço entre a barra e o painel. Pode encolher
  // (janela baixa) ou crescer até 25% além do tamanho do Duolingo (janela
  // alta), sem passar da largura da janela.
  const ladoNatural = (tabuleiro.getBoundingClientRect().width / escala) * LADO_DO_TABULEIRO;
  const disponivel = innerHeight - topoDesejado - Math.round(innerHeight * RESERVA_DO_PAINEL) - 8;
  const largura = innerWidth - 16;
  const novaEscala = ladoNatural
    ? Math.max(0.45, Math.min(1.25, disponivel / ladoNatural, largura / ladoNatural))
    : 1;
  const mudouEscala = Math.abs(novaEscala - escala) > 0.01;
  if (mudouEscala) escala = novaEscala;

  // O canvas é maior que o tabuleiro (tem folga para animações); o topo do
  // tabuleiro de fato é o topo do contêiner dele. Mede, corrige e mede de
  // novo, tudo antes de a tela ser desenhada.
  bloco.style.transformOrigin = 'top center';
  for (let i = 0; i < 3; i++) {
    const falta = tabuleiro.parentElement.getBoundingClientRect().top - topoDesejado;
    if (Math.abs(falta) < 2 && !(mudouEscala && i === 0)) break;
    deslocamento = Math.max(0, deslocamento + falta);
    const partes = [];
    if (deslocamento) partes.push(`translateY(${-deslocamento}px)`);
    if (escala !== 1) partes.push(`scale(${escala.toFixed(3)})`);
    bloco.style.transform = partes.join(' ');
  }
}

function marcar(alvos) {
  const novas = new Set();
  for (const alvo of alvos) {
    novas.add(alvo);
    for (let el = alvo.parentElement; el && el !== document.documentElement; el = el.parentElement) {
      novas.add(el);
    }
  }
  // Só mexe no DOM quando algo mudou, para não disparar o observer à toa.
  const atuais = new Set(document.querySelectorAll('.xf-trilha, .xf-alvo'));
  const iguais = atuais.size === novas.size && [...novas].every((el) => atuais.has(el));
  if (iguais) return;
  limparMarcas();
  for (const alvo of alvos) alvo.classList.add('xf-alvo');
  for (const el of novas) if (!el.classList.contains('xf-alvo')) el.classList.add('xf-trilha');
}

// ===== Painel da partida =====
function criarPainel() {
  const p = document.createElement('div');
  p.id = 'xf-painel';
  p.className = 'xf-nosso';
  return p;
}

// ===== Tela da análise (fim da partida) =====
// Quando a partida acaba, a análise abre numa tela própria por cima de tudo
// (tudo clicável) em vez de dividir espaço com a tela de resultado do
// Duolingo, que muda conforme o adversário. "Voltar à tela do Duolingo" a
// fecha e deixa o botão "📊 Análise" no canto para reabrir; assim nada nosso
// fica por cima dos botões do Duolingo nem das peças.
const telaFim = { partida: null, aberta: false };

function criarTelaAnalise() {
  const t = document.createElement('div');
  t.id = 'xf-analise';
  t.className = 'xf-nosso';
  t.hidden = true;
  t.addEventListener('click', (e) => {
    const b = e.target.closest('[data-xf]');
    if (b) acaoDaRevisao(b.dataset.xf);
  });
  return t;
}

function criarBotaoAnalise() {
  const b = document.createElement('button');
  b.id = 'xf-abrir-analise';
  b.className = 'xf-nosso';
  b.type = 'button';
  b.hidden = true;
  b.textContent = '📊 Análise';
  b.title = 'Abrir a análise desta partida';
  b.addEventListener('click', () => { telaFim.aberta = true; desenharPainel(); });
  return b;
}

function desenharTelaFim(info) {
  const tela = document.getElementById('xf-analise');
  const botao = document.getElementById('xf-abrir-analise');
  if (!tela || !botao) return;
  if (antiga) { desenharAntiga(); return; } // a revisão de uma partida antiga está aberta
  const terminou = !!(info && info.emPartida && info.terminou);
  if (!terminou) {
    tela.hidden = true;
    botao.hidden = true;
    return;
  }
  // Abre sozinha uma vez por partida (se o painel do treinador estiver ligado).
  if (telaFim.partida !== info.id) {
    telaFim.partida = info.id;
    telaFim.aberta = !!config.painel;
  }
  tela.hidden = !telaFim.aberta;
  botao.hidden = telaFim.aberta;
  if (!telaFim.aberta) return;
  tela.style.setProperty('--xf-alt', `${innerHeight - 40}px`);
  const html = conteudoDoPainel(info, treinadorAtual) +
    '<button type="button" class="xf-voltar-duo" data-xf="fechar-analise">Voltar à tela do Duolingo</button>';
  if (tela.innerHTML !== html) tela.innerHTML = html;
}

// ===== Revisão lance a lance (fim da partida) =====
// O tabuleiro do Duolingo não volta no tempo, então a revisão desenha um
// próprio, a partir das posições que o treinador mandou. Nos seus lances que
// não foram os melhores, uma seta verde mostra o que o Stockfish jogaria.
const revisao = { partida: null, aberta: false, ply: 0 };
const PECAS = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const ERRO_DE_VERDADE = new Set(['impreciso', 'erro', 'grave']);

function dadosRevisao() {
  const a = antiga ? antiga.analise : treinadorAtual && treinadorAtual.analise;
  return a && a.revisao && a.revisao.plies ? a.revisao : null;
}

// ===== Revisar uma partida antiga (lista do perfil) =====
// Usa a mesma tela cheia e a mesma revisão lance a lance do fim da partida.
// O main.js analisa com o Stockfish na primeira vez (com progresso) e guarda.
let antiga = null; // { id, titulo, adversario, estado, progresso, analise }

async function abrirAntiga(id) {
  const r = perfilAtual && perfilAtual.recentes ? perfilAtual.recentes.find((x) => x.id === id) : null;
  const adversario = nomeDoAdversario(r && r.adversario);
  antiga = {
    id, adversario, estado: 'carregando', progresso: null, analise: null,
    titulo: r ? `${adversario} · você de ${r.minhaCor} · ${dataCurta(r.data)}` : 'Partida',
  };
  Object.assign(revisao, { partida: `antiga:${id}`, aberta: false, ply: 0 });
  desenharAntiga();
  const analise = await ipcRenderer.invoke('xf:revisar-antiga', id).catch(() => null);
  if (!antiga || antiga.id !== id) return; // fechou ou abriu outra
  antiga.analise = analise;
  antiga.estado = analise ? 'pronta' : 'erro';
  revisao.aberta = !!(analise && analise.revisao); // já entra no lance a lance
  desenharAntiga();
}

function fecharAntiga() {
  antiga = null;
  revisao.aberta = false;
  revisao.partida = null;
  const tela = document.getElementById('xf-analise');
  if (tela) tela.hidden = true;
  desenharPainel();
}

function desenharAntiga() {
  const tela = document.getElementById('xf-analise');
  if (!tela || !antiga) return;
  const botao = document.getElementById('xf-abrir-analise');
  if (botao) botao.hidden = true;
  tela.hidden = false;
  tela.style.setProperty('--xf-alt', `${innerHeight - 40}px`);
  const topo = `<div class="xf-topo"><span>${esc(antiga.titulo)}</span></div>`;
  let html;
  if (antiga.estado === 'carregando') {
    const p = antiga.progresso;
    html = topo + '<div class="xf-sug-titulo">Revisão da partida</div>' +
      `<div class="xf-aviso">Analisando seus lances com o Stockfish… ${p ? `${p.feitos}/${p.total}` : ''}</div>` +
      '<div class="xf-aviso">Só na primeira vez: depois ela abre na hora.</div>';
  } else if (antiga.estado === 'erro') {
    html = topo + '<div class="xf-aviso">Não consegui analisar esta partida.</div>';
  } else if (revisao.aberta && dadosRevisao()) {
    html = htmlRevisao(dadosRevisao(), antiga.adversario);
  } else {
    html = topo + htmlAnalise(antiga.analise);
  }
  html += '<button type="button" class="xf-voltar-duo" data-xf="fechar-antiga">← Voltar ao perfil</button>';
  if (tela.innerHTML !== html) tela.innerHTML = html;
}

ipcRenderer.on('xf:revisar-antiga:progresso', (_e, p) => {
  if (!antiga || antiga.id !== p.id || antiga.estado !== 'carregando') return;
  antiga.progresso = p;
  desenharAntiga();
});

function acaoDaRevisao(acao) {
  if (acao === 'fechar-antiga') { fecharAntiga(); return; }
  if (acao === 'fechar-analise') {
    telaFim.aberta = false;
    revisao.aberta = false;
    desenharPainel();
    return;
  }
  const r = dadosRevisao();
  if (!r) return;
  const total = r.plies.length;
  if (acao === 'revisar') { revisao.aberta = true; revisao.ply = 0; }
  else if (acao === 'fechar') revisao.aberta = false;
  else if (acao === 'inicio') revisao.ply = 0;
  else if (acao === 'ant') revisao.ply = Math.max(0, revisao.ply - 1);
  else if (acao === 'prox') revisao.ply = Math.min(total, revisao.ply + 1);
  else if (acao === 'fim') revisao.ply = total;
  else if (acao === 'erro') {
    // Próximo lance seu impreciso ou pior (dá a volta no fim).
    const achar = (de) => r.plies.findIndex((p, i) => i >= de && ERRO_DE_VERDADE.has(p.classe));
    let i = achar(revisao.ply);
    if (i < 0) i = achar(0);
    if (i >= 0) revisao.ply = i + 1;
  }
  if (antiga) desenharAntiga();
  else desenharPainel();
}

// Gancho de teste: simula o fim de uma partida com dados de revisão, para
// conferir o visual sem jogar até o fim. Só existe no mundo isolado do
// preload (a página do Duolingo não enxerga) e só é usado pelo DevTools.
globalThis.__xfTesteRevisao = (dados) => {
  config.foco = false;
  infoAtual = { emPartida: true, terminou: true, id: 'teste-revisao', adversario: 'Óscar', ...dados.info };
  treinadorAtual = { modo: 'fim', analise: dados.analise };
  atualizar();
  desenharPainel();
  return 'ok';
};
globalThis.__xfAcaoRevisao = (acao) => { acaoDaRevisao(acao); return document.getElementById('xf-painel').innerText; };

document.addEventListener('keydown', (e) => {
  if (!revisao.aberta || (!telaFim.aberta && !antiga)) return;
  const acao = { ArrowLeft: 'ant', ArrowRight: 'prox', Home: 'inicio', End: 'fim', Escape: 'fechar' }[e.key];
  if (!acao) return;
  e.preventDefault();
  acaoDaRevisao(acao);
});

function tabuleiroHtml(fen, cor, destaque, seta) {
  const linhas = fen.split(' ')[0].split('/');
  const casas = [];
  for (let fil = 0; fil < 8; fil++) {
    let col = 0;
    for (const ch of linhas[fil]) {
      if (/\d/.test(ch)) { for (let k = 0; k < Number(ch); k++) casas.push({ fil, col: col++, peca: null }); }
      else casas.push({ fil, col: col++, peca: ch });
    }
  }
  // fil 0 = fileira 8. Com as pretas, o tabuleiro gira.
  const nome = (c) => 'abcdefgh'[c.col] + (8 - c.fil);
  const pos = (c) => (cor === 'w' ? [c.col, c.fil] : [7 - c.col, 7 - c.fil]);
  const html = casas.map((c) => {
    const [x, y] = pos(c);
    const clara = (c.col + c.fil) % 2 === 0;
    const marcada = destaque && (destaque.includes(nome(c)));
    const peca = c.peca
      ? `<span class="${c.peca === c.peca.toUpperCase() ? 'xf-pb' : 'xf-pp'}">${PECAS[c.peca.toLowerCase()]}︎</span>`
      : '';
    return `<div class="xf-casa ${clara ? 'xf-clara' : 'xf-escura'}${marcada ? ' xf-marcada' : ''}" style="grid-column:${x + 1};grid-row:${y + 1}">${peca}</div>`;
  }).join('');
  let svg = '';
  if (seta) {
    const centro = (casa) => {
      const c = { col: casa.charCodeAt(0) - 97, fil: 8 - Number(casa[1]) };
      const [x, y] = pos(c);
      return [x + 0.5, y + 0.5];
    };
    const [x1, y1] = centro(seta.de);
    const [x2, y2] = centro(seta.para);
    const d = Math.hypot(x2 - x1, y2 - y1) || 1;
    svg = '<svg class="xf-rev-seta" viewBox="0 0 8 8"><defs><marker id="xf-rev-ponta" viewBox="0 0 10 10" refX="5" refY="5" ' +
      'markerWidth="2.6" markerHeight="2.6" orient="auto"><path d="M0,0 L10,5 L0,10 z"/></marker></defs>' +
      `<line x1="${x1}" y1="${y1}" x2="${x2 - ((x2 - x1) / d) * 0.32}" y2="${y2 - ((y2 - y1) / d) * 0.32}" marker-end="url(#xf-rev-ponta)"/></svg>`;
  }
  return `<div class="xf-rev-tab">${html}${svg}</div>`;
}

function htmlRevisao(r, adversario) {
  const total = r.plies.length;
  const k = Math.min(revisao.ply, total);
  const p = k ? r.plies[k - 1] : null;
  const fen = p ? p.fen : r.inicial;
  const seta = p && p.melhorDe && ERRO_DE_VERDADE.has(p.classe) ? { de: p.melhorDe, para: p.melhorPara } : null;
  let info;
  if (!p) {
    info = '<div class="xf-aviso">Posição inicial. Use ▶ ou a seta → do teclado.</div>';
  } else if (p.cor === r.cor) {
    info = `<div class="xf-rev-lance xf-c-${esc(p.classe || 'bom')}"><b>${esc(p.numero)} ${esc(p.san)}</b> (você)` +
      (p.texto ? ` · <strong>${esc(p.texto)}</strong>` : '') +
      (p.melhorSan && ERRO_DE_VERDADE.has(p.classe) ? ` · melhor era <b>${esc(p.melhorSan)}</b> (seta verde)` : '') + '</div>' +
      (p.porque ? `<div class="xf-porque"><b>Por quê:</b> ${esc(p.porque)}</div>` : '') +
      (p.respostaDele ? `<div class="xf-aviso">Depois disso o motor esperava: ${esc(p.respostaDele)}</div>` : '');
  } else {
    info = `<div class="xf-rev-lance"><b>${esc(p.numero)} ${esc(p.san)}</b> (${esc(adversario)})</div>`;
  }
  const temErros = r.plies.some((x) => ERRO_DE_VERDADE.has(x.classe));
  return '<div class="xf-rev">' +
    `<div class="xf-rev-topo"><span class="xf-sug-titulo">Revisão · lance ${k}/${total}</span>` +
    '<button type="button" data-xf="fechar">Fechar</button></div>' +
    tabuleiroHtml(fen, r.cor, p ? [p.de, p.para] : null, seta) +
    `<div class="xf-rev-botoes"><button type="button" data-xf="inicio" title="Início">⏮</button>` +
    `<button type="button" data-xf="ant" title="Anterior (←)">◀</button>` +
    `<button type="button" data-xf="prox" title="Próximo (→)">▶</button>` +
    `<button type="button" data-xf="fim" title="Fim">⏭</button>` +
    (temErros ? '<button type="button" data-xf="erro" class="xf-rev-erro">Próximo erro</button>' : '') + '</div>' +
    info + '</div>';
}

// O painel junta duas fontes: o estado da partida (xf:painel) e o que o
// treinador concluiu (xf:treinador). Tudo é texto nosso ou vindo do motor,
// mas passa por esc() mesmo assim.
let treinadorAtual = null;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Explicação da IA (fase 3, Gemini ou Claude), na sugestão e na avaliação do seu lance.
function htmlExplicacao(x) {
  if (!x) return '';
  if (x.semChave) return '<div class="xf-explica xf-fraco">Para a IA explicar: bandeja → "Chave da IA (Gemini ou Claude)…".</div>';
  if (x.pensando) return `<div class="xf-explica xf-fraco">O ${esc(x.nome || 'IA')} está escrevendo a explicação…</div>`;
  if (x.erro) return `<div class="xf-explica xf-falha">${esc(x.erro)}</div>`;
  return `<div class="xf-explica">${esc(x.texto)}${x.nome ? ` <span class="xf-fonte">— ${esc(x.nome)}</span>` : ''}</div>`;
}

// Fase 4: análise da partida inteira, no lugar do tabuleiro, quando acaba.
const ROTULO_CLASSE = { melhor: 'melhores', bom: 'bons', impreciso: 'imprecisos', erro: 'erros', grave: 'graves' };

function htmlAnalise(a) {
  if (!a) return '<div class="xf-aviso">Preparando a análise da partida…</div>';
  if (a.erro) return `<div class="xf-aviso">${esc(a.erro)}</div>`;
  const partes = ['<div class="xf-sug-titulo">Análise da partida</div>'];
  if (a.resultado) partes.push(`<div class="xf-resultado">${esc(a.resultado)}</div>`);
  if (a.estado === 'analisando') {
    const p = a.progresso || { feitos: 0, total: 0 };
    partes.push(`<div class="xf-aviso">Analisando seus lances com o Stockfish… ${p.feitos}/${p.total}</div>`);
    return partes.join('');
  }
  partes.push(`<div class="xf-precisao">Precisão <b>${a.precisao}%</b> em ${a.meusLances} lance${a.meusLances === 1 ? '' : 's'}</div>`);
  if (a.seguiuDica) {
    partes.push(`<div class="xf-aviso">Você jogou a dica em ${a.seguiuDica} de ${a.meusLances} lances` +
      (a.precisaoPropria != null ? `; nos seus próprios, <b>${a.precisaoPropria}%</b>.` : '.') + '</div>');
  }
  partes.push('<div class="xf-contagem">' + Object.keys(ROTULO_CLASSE)
    .filter((c) => a.contagem[c])
    .map((c) => `<span class="xf-chip xf-c-${c}">${a.contagem[c]} ${ROTULO_CLASSE[c]}</span>`)
    .join('') + '</div>');
  if (a.revisar && a.revisar.length) {
    partes.push('<div class="xf-revisar-titulo">Para revisar</div><ul class="xf-revisar">' +
      a.revisar.map((r) => `<li class="xf-c-${r.classe}"><b>${esc(r.numero)} ${esc(r.san)}</b> <strong>${esc(r.texto)}</strong>` +
        (r.melhorSan ? ` <span>· melhor era <b>${esc(r.melhorSan)}</b></span>` : '') +
        (r.porque ? `<div class="xf-porque">${esc(r.porque)}</div>` : '') + '</li>').join('') +
      '</ul>');
  } else {
    partes.push('<div class="xf-aviso">Nenhum erro: todos os seus lances foram bons.</div>');
  }
  if (a.revisao) {
    partes.push('<button type="button" class="xf-btn-revisar" data-xf="revisar">▶ Revisar lance a lance</button>');
  }
  partes.push(htmlExplicacao(a.feedback));
  if (a.feedback && a.feedback.foco) {
    partes.push(`<div class="xf-foco"><b>Foco para as próximas:</b> ${esc(a.feedback.foco)}</div>`);
  }
  return partes.join('');
}

function conteudoDoPainel(info, t) {
  const partes = [];
  const nota = t && t.nota;
  partes.push(`<div class="xf-topo"><span>${esc(info.adversario)} · você de ${esc(info.minhaCor)}</span>` +
    (nota && info.contraOscar && !info.terminou ? `<span class="xf-nota xf-${nota.tom}">${esc(nota.texto)}</span>` : '') +
    '</div>');

  if (info.terminou) {
    if (revisao.partida !== info.id) Object.assign(revisao, { partida: info.id, aberta: false, ply: 0 });
    const r = dadosRevisao();
    if (revisao.aberta && r) return htmlRevisao(r, info.adversario);
    partes.push(htmlAnalise(t && t.analise));
    return partes.join('');
  }
  // Nos primeiros lances, o lembrete do foco que a última análise combinou.
  if (perfilAtual && perfilAtual.foco && info.lances < 6) {
    partes.push(`<div class="xf-foco"><b>Foco desta partida:</b> ${esc(perfilAtual.foco)}</div>`);
  }
  if (!info.contraOscar) {
    partes.push('<div class="xf-aviso">Contra pessoas não há dicas durante a partida. A análise vem depois que ela terminar.</div>');
    return partes.join('');
  }

  const u = t && t.ultimo;
  if (u) {
    partes.push(u.pendente
      ? `<div class="xf-ultimo">Seu lance <b>${esc(u.san)}</b>: avaliando…</div>`
      : `<div class="xf-ultimo xf-c-${u.classe}">Seu lance <b>${esc(u.san)}</b>: <strong>${esc(u.texto)}</strong>` +
        (u.melhorSan ? ` <span>· o melhor era <b>${esc(u.melhorSan)}</b></span>` : '') +
        htmlExplicacao(u.explicacao) + '</div>');
  }

  if (info.vezCor !== info.minhaCorLetra) {
    partes.push(`<div class="xf-aviso">${esc(info.adversario)} está pensando…</div>`);
  } else if (!config.dicas) {
    partes.push('<div class="xf-aviso">Sua vez. (Dica do melhor lance desligada no menu da bandeja.)</div>');
  } else if (!t || !t.sugestao || t.sugestao.pensando) {
    partes.push('<div class="xf-aviso">Sua vez. Calculando o melhor lance…</div>');
  } else {
    const s = t.sugestao;
    partes.push('<div class="xf-sug">' +
      '<div class="xf-sug-titulo">Melhor lance agora</div>' +
      `<div class="xf-sug-lance">${esc(s.texto)} <code>${esc(s.san)}</code></div>` +
      (s.explicacao && s.explicacao.texto ? '' : `<ul>${s.motivos.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>`) +
      htmlExplicacao(s.explicacao) +
      (s.ideia && s.ideia.length > 1
        ? `<div class="xf-ideia">Continuação esperada: ${s.ideia.map((x, i) =>
          `<span class="${i % 2 ? 'xf-dele' : 'xf-meu'}">${esc(x)}</span>`).join(' ')}</div>`
        : '') +
      '</div>');
  }
  return partes.join('');
}

function desenharPainel() {
  const info = infoAtual;
  const terminou = !!(info && info.emPartida && info.terminou);
  if (terminou !== partidaTerminou) {
    partidaTerminou = terminou;
    atualizar();
  }
  const p = document.getElementById('xf-painel');
  if (!p) return;
  if (!info || !info.emPartida) {
    p.hidden = true;
    return;
  }
  desenharTelaFim(info);
  // No fim, a análise vai na tela própria; o painel de baixo sai.
  p.hidden = !config.painel || terminou;
  if (p.hidden) return;
  const html = conteudoDoPainel(info, treinadorAtual);
  if (p.innerHTML !== html) p.innerHTML = html;
}

// ===== Seta do melhor lance =====
// O tabuleiro é um quadrado centrado no canvas, com 89,2% da largura dele
// (medido na tela; o resto do canvas é folga para animações).
const LADO_DO_TABULEIRO = 0.892;

function caixaDoTabuleiro() {
  const c = document.querySelector('canvas.xf-alvo');
  if (!c) return null;
  const r = c.getBoundingClientRect();
  if (!r.width) return null;
  const lado = r.width * LADO_DO_TABULEIRO;
  return { left: r.left + (r.width - lado) / 2, top: r.top + (r.height - lado) / 2, lado };
}

function criarSeta() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.id = 'xf-seta';
  svg.setAttribute('class', 'xf-nosso');
  svg.setAttribute('viewBox', '0 0 8 8');
  svg.innerHTML =
    '<defs><marker id="xf-ponta" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="2.6" markerHeight="2.6" orient="auto">' +
    '<path d="M0,0 L10,5 L0,10 z"/></marker></defs>' +
    '<line marker-end="url(#xf-ponta)"/>';
  return svg;
}

function centroDaCasa(casa, cor) {
  const col = casa.charCodeAt(0) - 97;
  const fil = Number(casa[1]);
  return cor === 'w' ? [col + 0.5, 8 - fil + 0.5] : [7 - col + 0.5, fil - 0.5];
}

function desenharSeta() {
  const svg = document.getElementById('xf-seta');
  if (!svg) return;
  const t = treinadorAtual;
  const s = t && t.sugestao;
  const raiz = document.documentElement;
  const caixa = caixaDoTabuleiro();
  const mostrar = config.dicas && raiz.classList.contains('xf-foco-partida') && caixa &&
    infoAtual && infoAtual.emPartida && infoAtual.contraOscar && !infoAtual.terminou &&
    t && t.modo === 'oscar' && t.minhaVez && s && s.de && infoAtual.vezCor === infoAtual.minhaCorLetra;
  svg.style.display = mostrar ? 'block' : 'none';
  if (!mostrar) return;
  Object.assign(svg.style, {
    left: `${caixa.left}px`, top: `${caixa.top}px`, width: `${caixa.lado}px`, height: `${caixa.lado}px`,
  });
  const [x1, y1] = centroDaCasa(s.de, t.minhaCor);
  const [x2, y2] = centroDaCasa(s.para, t.minhaCor);
  // A linha para antes do centro da casa de destino, para a ponta caber nela.
  const d = Math.hypot(x2 - x1, y2 - y1) || 1;
  const recuo = 0.32;
  const linha = svg.querySelector('line');
  linha.setAttribute('x1', x1); linha.setAttribute('y1', y1);
  linha.setAttribute('x2', x2 - ((x2 - x1) / d) * recuo);
  linha.setAttribute('y2', y2 - ((y2 - y1) / d) * recuo);
}

// O painel fica embaixo, sem cobrir o tabuleiro.
function posicionarPainel() {
  const p = document.getElementById('xf-painel');
  if (!p || p.hidden) return;
  // No fim: entre a barra do topo e o rodapé do Duolingo (resultado + CONTINUAR).
  if (document.documentElement.classList.contains('xf-fim')) {
    const barra = document.querySelector('[data-test="quit-button"]');
    const rodape = document.querySelector('[data-test^="blame"]');
    const topo = barra ? barra.getBoundingClientRect().bottom + 14 : 12;
    const base = rodape ? rodape.getBoundingClientRect().top - 10 : innerHeight - 10;
    Object.assign(p.style, { top: `${topo}px`, bottom: 'auto', maxHeight: `${Math.max(80, base - topo)}px` });
    // A revisão usa a altura disponível para o tamanho do tabuleiro.
    p.style.setProperty('--xf-alt', `${Math.max(80, base - topo)}px`);
    return;
  }
  // Durante a partida: preso embaixo da janela (como no CSS), podendo crescer
  // para cima até encostar no tabuleiro. O espaço que sobrar fica entre os dois.
  const caixa = caixaDoTabuleiro();
  const topo = caixa ? caixa.top + caixa.lado + 12 : null;
  p.style.top = '';
  p.style.bottom = '';
  p.style.maxHeight = topo && innerHeight - topo > 90 ? `${innerHeight - topo - 10}px` : '';
}

// ===== Relógios de 10 minutos por jogador =====
// Contra o Óscar o Duolingo só tem um contador da sessão (20:00). O app
// calcula o tempo de cada lado a partir do momento de cada lance e desenha
// os dois relógios por cima do contador. Contra pessoas, se a partida trouxer
// relógios do próprio Duolingo, o dele continua valendo e nada é desenhado.
const TEMPO_POR_JOGADOR = 10 * 60 * 1000;
let infoAtual = null;

function tempoUsado(info, cor, agora) {
  let usado = 0;
  let anterior = info.inicio;
  info.tempos.forEach((t, i) => {
    const quem = i % 2 === 0 ? 'w' : 'b';
    if (quem === cor && anterior != null) usado += Math.max(0, t - anterior);
    anterior = t;
  });
  if (!info.terminou && info.vezCor === cor && anterior != null) usado += Math.max(0, agora - anterior);
  return usado;
}

function formatar(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function criarRelogios() {
  const r = document.createElement('div');
  r.id = 'xf-relogios';
  r.className = 'xf-nosso';
  r.innerHTML = '<span data-lado="eu"><b>Você</b> <time></time></span>' +
    '<span data-lado="ele"><b></b> <time></time></span>';
  return r;
}

function desenharRelogios() {
  const r = document.getElementById('xf-relogios');
  if (!r) return;
  const info = infoAtual;
  const raiz = document.documentElement;
  const mostrar = raiz.classList.contains('xf-foco-partida') && info && info.emPartida &&
    !info.relogiosDuolingo && info.inicio && !info.terminou;
  r.hidden = !mostrar;
  if (!mostrar) return;

  // Fica exatamente sobre a pílula do contador do Duolingo.
  const contador = relogioDuolingo && relogioDuolingo.isConnected ? relogioDuolingo : null;
  const caixa = contador && contador.parentElement && contador.parentElement.getBoundingClientRect();
  if (caixa && caixa.width) {
    Object.assign(r.style, {
      left: `${caixa.left}px`, top: `${caixa.top}px`,
      width: `${caixa.width}px`, height: `${caixa.height}px`,
    });
  }

  const agora = Date.now();
  const eu = info.minhaCorLetra;
  const ele = eu === 'w' ? 'b' : 'w';
  for (const [lado, cor, nome] of [['eu', eu, 'Você'], ['ele', ele, info.adversario]]) {
    const span = r.querySelector(`[data-lado="${lado}"]`);
    const resta = TEMPO_POR_JOGADOR - tempoUsado(info, cor, agora);
    span.querySelector('b').textContent = nome;
    span.querySelector('time').textContent = formatar(resta);
    span.classList.toggle('xf-vez', !info.terminou && info.vezCor === cor);
    span.classList.toggle('xf-acabando', resta < 60 * 1000);
  }
}

// ===== Coordenação =====
function garantir(id, criar) {
  if (!document.body) return;
  if (!document.getElementById(id)) document.body.appendChild(criar());
}

function atualizar() {
  if (!document.body) return;
  const caminho = location.pathname;
  if (caminho !== caminhoAnterior) {
    caminhoAnterior = caminho;
    aguardandoPartida = false;
    partidaTerminou = false;
  }

  garantir('xf-inicio', criarInicio);
  garantir('xf-voltar', criarVoltar);
  garantir('xf-painel', criarPainel);
  garantir('xf-relogios', criarRelogios);
  garantir('xf-seta', criarSeta);
  garantir('xf-analise', criarTelaAnalise);
  garantir('xf-abrir-analise', criarBotaoAnalise);

  const raiz = document.documentElement;
  const naInicial = caminho === '/chess-matches' && !!botaoReal('oscar');
  const naPartida = caminho === '/chess-match';
  if (naInicial) importarHistorico();

  raiz.classList.toggle('xf-inicio-ativo', config.foco && naInicial && !aguardandoPartida);
  raiz.classList.toggle('xf-aguardando', config.foco && naInicial && aguardandoPartida);

  let focoNaPartida = false;
  // O layout de fim (tabuleiro some, painel clicável) só entra quando o
  // próprio Duolingo mostra o resultado (rodapé "blame" com CONTINUAR). Se o
  // app achar que acabou e o Duolingo não, o tabuleiro continua jogável.
  const telaDeResultado = !!document.querySelector('[data-test^="blame"]');
  if (config.foco && naPartida && partidaTerminou && telaDeResultado) {
    const alvos = alvosDoFim();
    if (alvos.length) {
      marcar(alvos);
      soltarTabuleiro();
      focoNaPartida = true;
    }
  } else if (config.foco && naPartida) {
    const alvos = alvosDaPartida();
    if (alvos.length) {
      marcar(alvos);
      subirTabuleiro(alvos[0], alvos);
      focoNaPartida = true;
    }
  }
  raiz.classList.toggle('xf-fim', focoNaPartida && partidaTerminou && telaDeResultado);
  if (!focoNaPartida) limparMarcas();
  raiz.classList.toggle('xf-foco-partida', focoNaPartida);
  // Com a confirmação de desistir (ou outra gaveta) aberta, painel e seta saem da frente.
  const camadas = document.getElementById('overlays');
  raiz.classList.toggle('xf-sobreposto', focoNaPartida && !!camadas &&
    [...camadas.children].some((c) => c.childElementCount > 0));
  desenharRelogios();
  desenharSeta();
}

// A cada lance o Duolingo recria parte da página. Os elementos novos chegam
// sem as nossas marcas e, se a correção esperasse o próximo quadro, a página
// inteira apareceria por um instante (a "piscada"). O callback do
// MutationObserver roda antes da tela ser desenhada, então a correção vai
// junto com a mudança. Mudanças dentro dos nossos próprios elementos não
// contam (o relógio, por exemplo, muda de texto a todo segundo).
//
// O React também reescreve o className de elementos do caminho até o
// tabuleiro (uma div em volta dele ganha e perde uma classe a cada lance).
// Isso apaga a nossa .xf-trilha, a div passa a contar como "irmã fora do
// caminho" e some com o tabuleiro dentro. Por isso a perda de uma marca
// nossa também dispara a correção, no mesmo instante.
const MARCAS = /\bxf-(trilha|alvo)\b/;

function perdeuMarca(m) {
  return m.type === 'attributes' && MARCAS.test(m.oldValue || '') &&
    !MARCAS.test(m.target.getAttribute('class') || '');
}

function aoMudar(mudancas) {
  const doSite = mudancas.some((m) =>
    (m.type === 'childList' && !(m.target.closest && m.target.closest('.xf-nosso'))) || perdeuMarca(m));
  if (doSite) atualizar();
}

function iniciar() {
  // Só a classe é observada entre os atributos, e só a perda das nossas
  // marcas conta: as classes que nós mesmos pomos não disparam de novo.
  new MutationObserver(aoMudar).observe(document.body, {
    childList: true, subtree: true,
    attributes: true, attributeFilter: ['class'], attributeOldValue: true,
  });
  setInterval(atualizar, 1000); // navegação interna do site não dispara eventos
  setInterval(() => { desenharRelogios(); desenharSeta(); posicionarPainel(); }, 250);
  atualizar();
}

if (ATIVO) {
  if (document.body) iniciar();
  else document.addEventListener('DOMContentLoaded', iniciar);

  ipcRenderer.on('xf:config', (_e, c) => { config = { ...config, ...c }; atualizar(); desenharPainel(); });
  ipcRenderer.on('xf:painel', (_e, info) => {
    infoAtual = info;
    // Cada parte isolada: um erro no painel não apaga relógios nem seta.
    for (const desenhar of [desenharRelogios, desenharPainel, desenharSeta]) {
      try { desenhar(); } catch (e) { console.warn('xadrez-flutuante:', e && e.message); }
    }
  });
  ipcRenderer.on('xf:importacao', (_e, estado) => {
    importacao = estado;
    desenharPerfil();
  });
  ipcRenderer.on('xf:perfil', (_e, perfil) => {
    perfilAtual = perfil;
    desenharPerfil();
    desenharPainel();
  });
  ipcRenderer.on('xf:treinador', (_e, dados) => {
    treinadorAtual = dados;
    desenharPainel();
    desenharSeta();
  });
}
