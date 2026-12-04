// Fase 5: o perfil do jogador, calculado a partir das partidas analisadas
// (analises.jsonl) e dos horários de cada lance (partidas.jsonl).
//
// Nada aqui chama IA: são contas sobre o histórico. O perfil aparece na tela
// inicial, e um resumo dele vai junto do pedido de feedback do fim da
// partida, para a IA comparar a partida com o seu histórico.
const fs = require('fs');

const PECA = { p: 'peões', n: 'cavalo', b: 'bispo', r: 'torre', q: 'dama', k: 'rei' };
const ERROS = new Set(['impreciso', 'erro', 'grave']);
const RAPIDO_MS = 5000; // lance "rápido": menos de 5 s pensando

// Lê um .jsonl; se o mesmo id aparecer mais de uma vez, vale o último.
function lerJsonl(arquivo) {
  const porId = new Map();
  try {
    for (const linha of fs.readFileSync(arquivo, 'utf8').split('\n')) {
      if (!linha.trim()) continue;
      try {
        const r = JSON.parse(linha);
        if (r && r.id) porId.set(r.id, r);
      } catch { /* linha corrompida */ }
    }
  } catch { /* arquivo ainda não existe */ }
  return [...porId.values()];
}

const media = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

function placar(resultado) {
  const r = String(resultado || '');
  if (r.startsWith('Vitória')) return 'v';
  if (r.startsWith('Derrota')) return 'd';
  if (r.startsWith('Empate')) return 'e';
  return null;
}

// Taxa de lances imprecisos ou piores num grupo.
function taxa(lances) {
  return lances.length ? lances.filter((l) => ERROS.has(l.classe)).length / lances.length : 0;
}

const pct = (x) => Math.round(x * 100);

function calcularPerfil(analises, partidas) {
  const jogos = [...analises].sort((a, b) => String(a.data).localeCompare(String(b.data)));
  const partidaPorId = new Map(partidas.map((p) => [p.id, p]));
  const perfil = {
    partidas: jogos.length,
    v: 0, d: 0, e: 0,
    porAdversario: {},
    historico: [],
    foco: null,
    focoData: null,
    pontosFracos: [],
    pontoForte: null,
    porFase: [],
    porPeca: [],
    dica: null,
    tempo: null,
  };
  if (!jogos.length) return perfil;

  const todos = []; // todos os seus lances, com a partida de origem
  for (const a of jogos) {
    const p = placar(a.resultado);
    if (p) perfil[p]++;
    const chaveAdv = a.adversario === 'Óscar' ? 'Óscar' : 'pessoas';
    const adv = perfil.porAdversario[chaveAdv] || (perfil.porAdversario[chaveAdv] = { v: 0, d: 0, e: 0, partidas: 0 });
    adv.partidas++;
    if (p) adv[p]++;

    const lances = Array.isArray(a.lances) ? a.lances : [];
    // Precisão "de verdade": só os lances que você escolheu (não a dica).
    const proprios = lances.filter((l) => !l.seguiuDica && typeof l.precisao === 'number');
    const precisaoReal = proprios.length ? Math.round(media(proprios.map((l) => l.precisao))) : a.precisao;
    perfil.historico.push({ id: a.id, data: a.data, placar: p, precisao: precisaoReal, adversario: chaveAdv });
    if (a.foco) { perfil.foco = a.foco; perfil.focoData = a.data; }

    // Tempo pensando em cada lance, a partir dos horários gravados.
    const partida = partidaPorId.get(a.id);
    const tempos = partida && Array.isArray(partida.tempos) ? partida.tempos : null;
    for (const l of lances) {
      let pensou = null;
      if (tempos && typeof tempos[l.indice] === 'number') {
        const antes = l.indice > 0 ? tempos[l.indice - 1] : partida.inicio;
        if (typeof antes === 'number') pensou = tempos[l.indice] - antes;
      }
      todos.push({ ...l, pensou, dicasLigadas: a.dicasLigadas });
    }
  }

  // Precisão média e tendência (últimas 5 contra as 5 anteriores).
  const precisoes = perfil.historico.map((h) => h.precisao).filter((x) => typeof x === 'number');
  perfil.precisaoMedia = precisoes.length ? Math.round(media(precisoes)) : null;
  const recentes = precisoes.slice(-5);
  const anteriores = precisoes.slice(-10, -5);
  perfil.precisaoRecente = recentes.length ? Math.round(media(recentes)) : null;
  perfil.tendencia = anteriores.length >= 2 ? Math.round(media(recentes) - media(anteriores)) : null;
  // Lista "Revisar partidas": as 20 mais recentes que têm os lances gravados
  // (dá para refazer a análise lance a lance).
  const analisePorId = new Map(jogos.map((a) => [a.id, a]));
  perfil.recentes = perfil.historico.slice(-20).reverse()
    .filter((h) => partidaPorId.has(h.id) && Array.isArray(partidaPorId.get(h.id).lances))
    .map((h) => {
      const a = analisePorId.get(h.id);
      const c = a.contagem || {};
      return {
        id: h.id, data: h.data, placar: h.placar, precisao: h.precisao,
        adversario: a.adversario, minhaCor: a.minhaCor,
        lances: partidaPorId.get(h.id).lances.length,
        erros: (c.erro || 0) + (c.grave || 0),
        imprecisos: c.impreciso || 0,
      };
    });
  perfil.historico = perfil.historico.slice(-10);

  // Daqui para baixo, só os lances que você escolheu sozinho.
  const proprios = todos.filter((l) => !l.seguiuDica);

  // Uso da dica: só partidas em que se sabe que ela estava ligada (as
  // gravadas antes disso não registraram).
  const comDica = todos.filter((l) => l.dicasLigadas === true);
  const seguiu = comDica.filter((l) => l.seguiuDica).length;
  if (comDica.length) perfil.dica = { lances: comDica.length, seguiu, pct: pct(seguiu / comDica.length) };

  // Por fase e por peça: taxa de lances imprecisos ou piores.
  for (const fase of ['abertura', 'meio-jogo', 'final']) {
    const ls = proprios.filter((l) => l.fase === fase);
    if (ls.length) perfil.porFase.push({ fase, lances: ls.length, taxa: pct(taxa(ls)) });
  }
  for (const [p, nome] of Object.entries(PECA)) {
    const ls = proprios.filter((l) => l.peca === p);
    if (ls.length) perfil.porPeca.push({ peca: nome, lances: ls.length, taxa: pct(taxa(ls)) });
  }

  // Tempo: erra mais quando joga rápido?
  const rapidos = proprios.filter((l) => typeof l.pensou === 'number' && l.pensou < RAPIDO_MS);
  const lentos = proprios.filter((l) => typeof l.pensou === 'number' && l.pensou >= RAPIDO_MS);
  const comTempo = proprios.filter((l) => typeof l.pensou === 'number');
  if (comTempo.length) {
    perfil.tempo = {
      mediaSeg: Math.round(media(comTempo.map((l) => l.pensou)) / 1000),
      rapidos: rapidos.length, taxaRapidos: pct(taxa(rapidos)),
      lentos: lentos.length, taxaLentos: pct(taxa(lentos)),
    };
  }

  // Pontos a melhorar: só o que tem dados suficientes para não ser acaso.
  const fracos = [];
  const fasesValidas = perfil.porFase.filter((f) => f.lances >= 8);
  const piorFase = [...fasesValidas].sort((a, b) => b.taxa - a.taxa)[0];
  if (piorFase && piorFase.taxa >= 12) {
    fracos.push(`Mais imprecisões e erros no ${piorFase.fase === 'abertura' ? 'início (abertura)' : piorFase.fase}: ${piorFase.taxa}% dos lances`);
  }
  const pecasValidas = perfil.porPeca.filter((p) => p.lances >= 5);
  const piorPeca = [...pecasValidas].sort((a, b) => b.taxa - a.taxa)[0];
  if (piorPeca && piorPeca.taxa >= 15) {
    fracos.push(`Lances de ${piorPeca.peca} são os mais imprecisos (${piorPeca.taxa}%)`);
  }
  const errosProprios = proprios.filter((l) => l.classe === 'erro' || l.classe === 'grave');
  const deixou = errosProprios.filter((l) => l.deixouPeca).length;
  if (errosProprios.length >= 3 && deixou / errosProprios.length >= 0.4) {
    fracos.push(`Em ${pct(deixou / errosProprios.length)}% dos erros ficou uma peça sua atacada`);
  }
  if (perfil.tempo && rapidos.length >= 8 && lentos.length >= 8 &&
      perfil.tempo.taxaRapidos >= perfil.tempo.taxaLentos * 1.5 && perfil.tempo.taxaRapidos >= 10) {
    fracos.push(`Erra mais jogando rápido: ${perfil.tempo.taxaRapidos}% em lances de menos de 5 s, ${perfil.tempo.taxaLentos}% nos outros`);
  }
  if (perfil.dica && perfil.dica.lances >= 10 && perfil.dica.pct >= 60) {
    fracos.push(`Seguiu a dica em ${perfil.dica.pct}% dos lances: jogue algumas partidas com a dica desligada`);
  }
  perfil.pontosFracos = fracos;

  const melhorFase = [...fasesValidas].sort((a, b) => a.taxa - b.taxa)[0];
  if (melhorFase && (!piorFase || melhorFase.fase !== piorFase.fase || fasesValidas.length === 1)) {
    perfil.pontoForte = `Mais sólido no ${melhorFase.fase === 'abertura' ? 'início (abertura)' : melhorFase.fase}: ${100 - melhorFase.taxa}% de lances bons`;
  }
  perfil.lancesProprios = proprios.length;
  return perfil;
}

// Texto curto do perfil para ir junto do pedido de feedback à IA.
function resumoParaIA(p) {
  if (!p || !p.partidas) return null;
  const linhas = [
    `${p.partidas} partida${p.partidas > 1 ? 's' : ''} analisada${p.partidas > 1 ? 's' : ''}: ${p.v} vitórias, ${p.e} empates, ${p.d} derrotas.`,
  ];
  if (p.precisaoMedia != null) {
    linhas.push(`Precisão média (só lances escolhidos sem a dica): ${p.precisaoMedia}%` +
      (p.tendencia != null ? `; nas últimas 5 partidas ${p.tendencia >= 0 ? 'subiu' : 'caiu'} ${Math.abs(p.tendencia)} pontos.` : '.'));
  }
  if (p.porFase.length) linhas.push(`Erros por fase: ${p.porFase.map((f) => `${f.fase} ${f.taxa}% (${f.lances} lances)`).join(', ')}.`);
  if (p.pontosFracos.length) linhas.push(`Pontos a melhorar detectados: ${p.pontosFracos.join('; ')}.`);
  if (p.foco) linhas.push(`Foco combinado na última análise: ${p.foco}`);
  return linhas.join('\n');
}

module.exports = { lerJsonl, calcularPerfil, resumoParaIA };
