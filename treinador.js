// O treinador: transforma a análise do Stockfish em algo que dá para
// entender durante a partida.
//
//  - Na sua vez (só contra o Óscar): o melhor lance, em palavras, com até três
//    motivos tirados da própria posição e a continuação que o motor espera.
//  - Depois de cada lance seu: quanto ele custou em relação ao melhor, numa
//    escala de "Melhor lance" a "Erro grave".
//  - Contra pessoas: nada ao vivo (combinado: dicas só contra o bot).
//
// Os motivos são regras simples sobre a posição (captura, xeque, ameaça,
// peça atacada, desenvolvimento...). A explicação mais rica, em texto livre,
// fica para a fase 3, com o Claude.
const { Chess } = require('chess.js');

const NOME = { p: 'peão', n: 'cavalo', b: 'bispo', r: 'torre', q: 'dama', k: 'rei' };
const DO = { p: 'do peão', n: 'do cavalo', b: 'do bispo', r: 'da torre', q: 'da dama', k: 'do rei' };
const O = { p: 'o peão', n: 'o cavalo', b: 'o bispo', r: 'a torre', q: 'a dama', k: 'o rei' };
const VALOR = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

const maiuscula = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// Notação em português: R rei, D dama, T torre, B bispo, C cavalo.
const sanPt = (san) => san.replace(/[KQRN]/g, (c) => ({ K: 'R', Q: 'D', R: 'T', N: 'C' }[c]));

// Nota do ponto de vista de quem joga na posição, em centipeões. Mate vira um
// número grande, menor quanto mais longe o mate estiver.
function nota(linha) {
  if (!linha) return 0;
  if (linha.mate != null) return Math.sign(linha.mate || -1) * (10000 - Math.abs(linha.mate) * 10);
  return linha.cp || 0;
}

function textoNota(linha, euJogo, adversario) {
  if (!linha) return null;
  // linha é do ponto de vista de quem joga; euJogo diz se sou eu.
  const sinal = euJogo ? 1 : -1;
  if (linha.mate != null) {
    const meu = linha.mate * sinal > 0;
    const n = Math.abs(linha.mate);
    return { tom: meu ? 'bom' : 'ruim', texto: meu ? `Você tem mate em ${n}` : `${adversario} tem mate em ${n}` };
  }
  const cp = (linha.cp || 0) * sinal;
  const peoes = Math.abs(cp) / 100;
  const num = (cp > 0 ? '+' : '−') + peoes.toFixed(1).replace('.', ',');
  if (Math.abs(cp) < 35) return { tom: 'neutro', texto: 'Posição equilibrada' };
  let quanto;
  if (peoes < 1) quanto = 'um pouco';
  else if (peoes < 2.5) quanto = `≈ ${Math.round(peoes)} peão${Math.round(peoes) > 1 ? 'es' : ''}`;
  else if (peoes < 6) quanto = 'uma peça';
  else quanto = 'muito';
  return {
    tom: cp > 0 ? 'bom' : 'ruim',
    texto: cp > 0 ? `Você está melhor (${num}, ${quanto} à frente)` : `Você está pior (${num}, ${quanto} atrás)`,
  };
}

// Aplica uma lista de lances UCI a uma posição e devolve os lances em SAN.
function pvEmSan(fen, pv, max) {
  const j = new Chess(fen);
  const out = [];
  for (const uci of pv.slice(0, max)) {
    try {
      out.push(sanPt(j.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san));
    } catch { break; }
  }
  return out;
}

// Por que este lance é bom: regras simples sobre a posição.
function motivos(fen, uci, linha) {
  const antes = new Chess(fen);
  const cor = antes.turn();
  const outra = cor === 'w' ? 'b' : 'w';
  const depois = new Chess(fen);
  const m = depois.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  const lista = [];

  if (depois.isCheckmate()) return ['Xeque-mate!'];
  if (linha && linha.mate != null && linha.mate > 0) lista.push(`Força o mate em ${linha.mate} lance${linha.mate > 1 ? 's' : ''}`);

  if (m.flags.includes('k') || m.flags.includes('q')) {
    lista.push('Roque: tira o rei do centro e põe a torre em jogo');
  }
  if (m.promotion) lista.push(`Promove o peão a ${NOME[m.promotion]}`);

  if (m.captured) {
    const defendida = antes.attackers(m.to, outra).length > 0;
    if (!defendida) lista.push(`Captura ${O[m.captured]} em ${m.to} de graça`);
    else if (VALOR[m.captured] > VALOR[m.piece]) lista.push(`Troca ${O[m.piece]} ${PELO[m.captured]} (ganha material)`);
    else lista.push(`Captura ${O[m.captured]} em ${m.to}`);
  }

  if (depois.isCheck()) lista.push('Dá xeque');

  // A peça estava sendo atacada e saiu (ou passou a estar protegida).
  if (m.piece !== 'k' && !m.captured) {
    const atacada = antes.attackers(m.from, outra).length > 0;
    const protegidaAntes = antes.attackers(m.from, cor).length > 0;
    const seguraDepois = depois.attackers(m.to, outra).length === 0;
    if (atacada && (!protegidaAntes || VALOR[m.piece] > 1) && seguraDepois) {
      lista.push(`Tira ${O[m.piece]} de ${m.from}, que estava sendo atacad${m.piece === 'q' || m.piece === 'r' ? 'a' : 'o'}`);
    }
  }

  // Novas ameaças da peça que se moveu: peças maiores ou sem defesa.
  // moves() só lista lances de quem joga, e depois do lance a vez é do
  // adversário: as ameaças são calculadas numa cópia com a vez trocada.
  const ameacas = [];
  if (!depois.isCheck()) {
    const partes = depois.fen().split(' ');
    partes[1] = cor; partes[3] = '-';
    try {
      const vez = new Chess(partes.join(' '));
      for (const c of vez.moves({ square: m.to, verbose: true })) {
        if (!c.captured || c.captured === 'k') continue;
        const semDefesa = vez.attackers(c.to, outra).length === 0;
        if (VALOR[c.captured] > VALOR[m.piece] || semDefesa) ameacas.push(`${O[c.captured]} em ${c.to}`);
      }
    } catch { /* posição que o chess.js não aceita com a vez trocada */ }
  }
  if (ameacas.length) lista.push(`Ameaça ${ameacas.slice(0, 2).join(' e ')}`);

  // Abertura: desenvolver peças e ocupar o centro.
  const lanceNum = Number(fen.split(' ')[5]) || 1;
  if (lanceNum <= 12) {
    const filaInicial = cor === 'w' ? '1' : '8';
    if ((m.piece === 'n' || m.piece === 'b') && m.from[1] === filaInicial) lista.push(`Desenvolve ${O[m.piece]}`);
    if (m.piece === 'p' && ['d4', 'e4', 'd5', 'e5', 'c4', 'c5'].includes(m.to)) lista.push('Ocupa o centro');
  }

  // Lance de peão que abre caminho para bispo ou dama (ex.: e6 solta o bispo
  // de f8). Compara quantas casas essas peças alcançam antes e depois.
  if (m.piece === 'p' && lista.length < 3) {
    const partes = depois.fen().split(' ');
    partes[1] = cor; partes[3] = '-';
    try {
      const vez = new Chess(partes.join(' '));
      const alcance = (j, tipo) => j.moves({ verbose: true }).filter((x) => x.piece === tipo).length;
      if (alcance(vez, 'b') - alcance(antes, 'b') >= 2) lista.push('Abre caminho para o bispo');
      else if (alcance(vez, 'q') - alcance(antes, 'q') >= 2) lista.push('Abre caminho para a dama');
    } catch { /* idem */ }
  }

  // Sem motivo imediato: mostra o que o lance prepara (seu próximo lance na
  // linha do motor).
  if (!lista.length && linha && linha.pv && linha.pv.length >= 3) {
    const seguinte = pvEmSan(fen, linha.pv, 3)[2];
    if (seguinte) lista.push(`Prepara ${seguinte}${/x/.test(seguinte) ? ' (captura)' : /\+/.test(seguinte) ? ' (xeque)' : ''}`);
  }
  if (!lista.length) lista.push('Melhora a posição das peças');

  return lista.slice(0, 3);
}

function descrever(fen, uci) {
  const j = new Chess(fen);
  const p = j.get(uci.slice(0, 2));
  const m = j.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  if (m.flags.includes('k')) return 'Roque pequeno';
  if (m.flags.includes('q')) return 'Roque grande';
  return `${maiuscula(NOME[p.type])} de ${m.from} para ${m.to}`;
}

// Quanto um lance seu custou, em centipeões (limitado para que "perdido" e
// "mais perdido" não pareçam erro grave).
function classificar(perda, foiOMelhor) {
  if (foiOMelhor || perda <= 15) return { classe: 'melhor', texto: 'Melhor lance' };
  if (perda <= 50) return { classe: 'bom', texto: 'Bom lance' };
  if (perda <= 120) return { classe: 'impreciso', texto: 'Impreciso' };
  if (perda <= 300) return { classe: 'erro', texto: 'Erro' };
  return { classe: 'grave', texto: 'Erro grave' };
}

const limitar = (v) => Math.max(-1500, Math.min(1500, v));

// ===== Pedidos para o Claude (fase 3) =====
// Só fatos conferidos: a posição, a linha do Stockfish e o que o chess.js
// confirma sobre peças atacadas. O Claude explica; não calcula.
const COR = { w: 'brancas', b: 'pretas' };

function pecasEmPerigo(j, cor) {
  const outra = cor === 'w' ? 'b' : 'w';
  const lista = [];
  for (const fila of j.board()) {
    for (const c of fila) {
      if (!c || c.color !== cor || c.type === 'k') continue;
      const atacantes = j.attackers(c.square, outra);
      if (!atacantes.length) continue;
      const defendida = j.attackers(c.square, cor).length > 0;
      const porMenor = atacantes.some((s) => VALOR[j.get(s).type] < VALOR[c.type]);
      if (!defendida) lista.push(`${O[c.type]} em ${c.square} (atacad${c.type === 'q' || c.type === 'r' ? 'a' : 'o'} e sem defesa)`);
      else if (porMenor) lista.push(`${O[c.type]} em ${c.square} (atacad${c.type === 'q' || c.type === 'r' ? 'a' : 'o'} por peça de menor valor)`);
    }
  }
  return lista;
}

// ===== Por que o seu lance foi pior (revisão) =====
// O Stockfish só dá a nota e a linha que ele espera. O porquê sai de jogar
// essas linhas no chess.js e ver o que acontece: quem perde peça, se há mate,
// o que o melhor lance (ou a resposta do adversário) ameaça.

// Material que muda ao longo de uma linha, do ponto de vista de `eu`. Não
// para no meio de uma troca: se o último lance contado foi captura, segue um
// pouco mais.
function saldoDaLinha(fen, pv, eu, max = 8) {
  const j = new Chess(fen);
  const r = { saldo: 0, ganhas: [], perdidas: [], sans: [] };
  let captura = false;
  for (let k = 0; k < pv.length; k++) {
    if (k >= max && (!captura || k >= max + 4)) break;
    let m;
    try { m = j.move({ from: pv[k].slice(0, 2), to: pv[k].slice(2, 4), promotion: pv[k][4] }); } catch { break; }
    r.sans.push(sanPt(m.san));
    const sinal = m.color === eu ? 1 : -1;
    if (m.captured) {
      r.saldo += sinal * VALOR[m.captured];
      (sinal > 0 ? r.ganhas : r.perdidas).push({ tipo: m.captured, casa: m.to });
    }
    if (m.promotion) r.saldo += sinal * (VALOR[m.promotion] - 1);
    captura = !!m.captured;
    if (captura) r.ate = k + 1;
  }
  // Trocas (peças de mesmo valor tomadas dos dois lados) se anulam: sobra só
  // o que de fato muda de dono.
  const ganhas = r.ganhas.slice();
  r.perdidas = r.perdidas.filter((p) => {
    const i = ganhas.findIndex((g) => VALOR[g.tipo] === VALOR[p.tipo]);
    if (i < 0) return true;
    ganhas.splice(i, 1);
    return false;
  });
  r.ganhas = ganhas;
  return r;
}

// A linha até a última captura (no mínimo `min` lances, no máximo 8).
const trecho = (sans, ate, inicio, min) => sans.slice(inicio, Math.min(8, Math.max(min, ate || 0))).join(' ');

const PELO = { p: 'pelo peão', n: 'pelo cavalo', b: 'pelo bispo', r: 'pela torre', q: 'pela dama' };
const maiorPeca = (pecas) => pecas.slice().sort((x, y) => VALOR[y.tipo] - VALOR[x.tipo])[0];

// "a torre em e1 pelo bispo", "o cavalo em f6", "2 peões de material".
function material(ganhos, perdas, dif) {
  const g = maiorPeca(ganhos);
  if (g && VALOR[g.tipo] >= 3) {
    const p = maiorPeca(perdas);
    return `${O[g.tipo]} em ${g.casa}${p && VALOR[p.tipo] < VALOR[g.tipo] ? ` ${PELO[p.tipo]}` : ''}`;
  }
  return dif >= 2 ? `${dif} peões de material` : 'um peão';
}

const minuscula = (s) => s.charAt(0).toLowerCase() + s.slice(1);
const GENERICO = new Set(['Melhora a posição das peças']);

// Uma ou duas frases curtas. m: lance do histórico (verbose); antes/depois:
// análises do motor da posição antes e depois do seu lance.
// Devolve { texto, mostraLinha } (mostraLinha: a frase já cita a linha dele).
function porqueDoLance(m, antes, depois, eu) {
  const uci = m.from + m.to + (m.promotion || '');
  const lDepois = depois.linhas[0] || {};
  const lAntes = antes.linhas[0] || {};
  const minha = saldoDaLinha(m.before, [uci, ...(lDepois.pv || [])], eu);
  const melhor = saldoDaLinha(m.before, lAntes.pv || (antes.melhor ? [antes.melhor] : []), eu);
  const san = sanPt(m.san);
  const melhorSan = melhor.sans[0];
  const resposta = trecho(minha.sans, minha.ate, 1, 4);
  const frases = [];
  let citaLinha = false;

  // Só o que é diferente entre as duas linhas conta (as duas podem recapturar
  // a mesma peça, por exemplo).
  const mesma = (lista) => (p) => !lista.some((q) => q.tipo === p.tipo && q.casa === p.casa);
  const dif = melhor.saldo - minha.saldo;
  const soPerdeNaMinha = minha.perdidas.filter(mesma(melhor.perdidas));
  const soGanhaNaMelhor = melhor.ganhas.filter(mesma(minha.ganhas));
  let falouDoMaterial = false;

  if (lDepois.mate != null && lDepois.mate > 0) {
    frases.push(`${san} deixa o adversário dar mate em ${lDepois.mate} (${resposta}).`);
    citaLinha = true;
  } else if (dif >= 1 && soPerdeNaMinha.length) {
    frases.push(`Depois de ${san}, o adversário ganha ${material(soPerdeNaMinha, minha.ganhas.filter(mesma(melhor.ganhas)), dif)} (${resposta}).`);
    citaLinha = falouDoMaterial = true;
  }

  if (melhorSan) {
    if (lAntes.mate != null && lAntes.mate > 0) {
      frases.push(`${melhorSan} levava a mate em ${lAntes.mate} (${melhor.sans.slice(0, 5).join(' ')}).`);
    } else if (dif >= 1 && !falouDoMaterial && soGanhaNaMelhor.length) {
      frases.push(`${melhorSan} ganhava ${material(soGanhaNaMelhor, melhor.perdidas.filter(mesma(minha.perdidas)), dif)} (${trecho(melhor.sans, melhor.ate, 0, 4)}).`);
    } else {
      const ms = motivos(m.before, antes.melhor, lAntes).filter((x) => !GENERICO.has(x));
      if (ms.length) frases.push(`${melhorSan}: ${ms.map(minuscula).join('; ')}.`);
    }
  }

  // Nenhuma perda de material: mostra o que a resposta do adversário faz.
  if (!citaLinha && depois.melhor && m.captured && depois.melhor.slice(2, 4) === m.to && minha.sans[1]) {
    // Ele só retoma a peça que acabou de capturar: é troca, não "de graça".
    frases.push(`Depois de ${san}, ele retoma com ${minha.sans[1]} (troca).`);
    citaLinha = true;
  }
  if (!citaLinha && depois.melhor) {
    const r = motivos(m.after, depois.melhor, lDepois).filter((x) => !GENERICO.has(x));
    if (r.length && minha.sans[1]) {
      frases.push(`Depois de ${san}, ele responde ${minha.sans[1]}: ${r.map(minuscula).join('; ')}.`);
      citaLinha = true;
    }
  }
  if (frases.length < 2 && dif < 1) {
    frases.push('Não perde peça na hora: a diferença é de posição, segundo o motor.');
  }
  return { texto: frases.slice(0, 2).join(' '), citaLinha };
}

function historicoSan(hist, max = 24) {
  const partes = [];
  const inicio = Math.max(0, hist.length - max);
  for (let i = inicio; i < hist.length; i++) {
    const n = Math.floor(i / 2) + 1;
    if (i % 2 === 0) partes.push(`${n}. ${sanPt(hist[i].san)}`);
    else partes.push(i === inicio ? `${n}... ${sanPt(hist[i].san)}` : sanPt(hist[i].san));
  }
  return partes.join(' ') || '(nenhum lance ainda)';
}

function blocoPosicao(fen, eu, adversario) {
  const j = new Chess(fen);
  const outra = eu === 'w' ? 'b' : 'w';
  const minhas = pecasEmPerigo(j, eu);
  const dele = pecasEmPerigo(j, outra);
  return [
    `Posição (FEN): ${fen}`,
    'Diagrama (maiúsculas = brancas; letras em inglês: K rei, Q dama, R torre, B bispo, N cavalo, P peão):',
    j.ascii(),
    `Suas peças em perigo agora: ${minhas.length ? minhas.join('; ') : 'nenhuma'}.`,
    `Peças do ${adversario} em perigo agora: ${dele.length ? dele.join('; ') : 'nenhuma'}.`,
  ].join('\n');
}

function pedidoDaSugestao({ fen, eu, adversario, hist, melhor, linha, motivosLista, nota }) {
  const san = pvEmSan(fen, [melhor], 1)[0];
  return [
    `Você (o aluno) joga de ${COR[eu]} contra o ${adversario}. É a sua vez.`,
    `Lances da partida: ${historicoSan(hist)}`,
    blocoPosicao(fen, eu, adversario),
    `Avaliação do motor: ${nota ? nota.texto : 'indisponível'}.`,
    `Melhor lance segundo o Stockfish: ${san} (${descrever(fen, melhor)}).`,
    `Linha principal esperada (alternando você e o ${adversario}): ${pvEmSan(fen, (linha && linha.pv) || [melhor], 6).join(' ')}`,
    `Fatos conferidos sobre ${san}: ${motivosLista.join('; ')}.`,
    '',
    `Explique ao aluno, em até 3 frases curtas (até 60 palavras), por que ${san} é o melhor lance nesta posição e qual princípio ele deve levar daqui.`,
  ].join('\n');
}

function pedidoDoErro({ lance, eu, adversario, hist, antes, depois, classe, perda }) {
  const meu = sanPt(lance.san);
  const melhorSan = pvEmSan(lance.before, [antes.melhor], 1)[0];
  const respostaDele = pvEmSan(lance.after, (depois.linhas[0] && depois.linhas[0].pv) || [], 4);
  return [
    `Você (o aluno) joga de ${COR[eu]} contra o ${adversario}.`,
    `Lances da partida: ${historicoSan(hist)}`,
    'Posição antes do lance do aluno:',
    blocoPosicao(lance.before, eu, adversario),
    `O aluno jogou ${meu}. O motor classificou como "${classe}" (perdeu cerca de ${(perda / 100).toFixed(1).replace('.', ',')} peões de vantagem).`,
    `O melhor era ${melhorSan} (${descrever(lance.before, antes.melhor)}), com a linha: ${pvEmSan(lance.before, (antes.linhas[0] && antes.linhas[0].pv) || [antes.melhor], 5).join(' ')}`,
    `Depois de ${meu}, a melhor continuação para o ${adversario} segundo o motor é: ${respostaDele.join(' ') || '(indisponível)'}`,
    `Peças do aluno em perigo depois de ${meu}: ${pecasEmPerigo(new Chess(lance.after), eu).join('; ') || 'nenhuma'}.`,
    '',
    `Explique ao aluno, em até 2 frases, o que ${meu} deixou de lado ou permitiu, por que ${melhorSan} era melhor, e o que observar para não repetir.`,
  ].join('\n');
}

const CLASSES_COM_EXPLICACAO = new Set(['impreciso', 'erro', 'grave']);

// ===== Análise da partida inteira (fase 4) =====
// Chance de vitória (0–100) a partir da nota, e precisão de um lance pela
// queda dessa chance: as fórmulas que o Lichess publica.
const chanceDeVitoria = (cp) => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
function precisaoDoLance(antes, depois) {
  const queda = Math.max(0, chanceDeVitoria(antes) - chanceDeVitoria(depois));
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * queda) - 3.1669));
}

const RESULTADO = { win: 'Vitória', loss: 'Derrota', lose: 'Derrota', draw: 'Empate' };
const FIM = {
  checkmate: 'por xeque-mate', resign: 'por desistência', resignation: 'por desistência',
  timeout: 'por tempo', disconnection: 'por desconexão', stalemate: 'por afogamento', abandon: 'por abandono', abandonment: 'por abandono',
  insufficient_material: 'por material insuficiente', repetition: 'por repetição', agreement: 'por acordo',
};

function textoResultado(info, jogo) {
  let r = RESULTADO[String(info.resultado || '').toLowerCase()];
  let fim = FIM[String(info.fim || '').toLowerCase()];
  if (!r && jogo.isCheckmate()) {
    r = jogo.turn() === info.minhaCorLetra ? 'Derrota' : 'Vitória';
    fim = FIM.checkmate;
  } else if (!r && jogo.isDraw()) {
    r = 'Empate';
  }
  if (!r) return 'Partida encerrada';
  return fim ? `${r} ${fim}` : r;
}

function faseDoLance(indice, fenDepois) {
  const pecas = fenDepois.split(' ')[0].replace(/[^nbrqNBRQ]/g, '').length;
  if (indice < 20) return 'abertura';
  return pecas <= 6 ? 'final' : 'meio-jogo';
}

// A partida inteira numa mensagem só, com os lances do aluno marcados como
// num livro de xadrez (?! impreciso, ? erro, ?? erro grave) e o melhor lance
// entre colchetes quando ele errou. É o único pedido à IA por partida.
const SINAL = { impreciso: '?!', erro: '?', grave: '??' };

function partidaAnotada(hist, lances) {
  const porIndice = new Map(lances.map((l) => [l.indice, l]));
  const partes = [];
  hist.forEach((m, i) => {
    const l = porIndice.get(i);
    let txt = sanPt(m.san) + (l && SINAL[l.classe] ? SINAL[l.classe] : '');
    if (l && SINAL[l.classe] && l.melhorSan) txt += ` [melhor: ${l.melhorSan}]`;
    partes.push(i % 2 === 0 ? `${Math.floor(i / 2) + 1}. ${txt}` : txt);
  });
  return partes.join(' ') || '(nenhum lance)';
}

function pedidoDoFeedback({ info, hist, lances, resultado, precisao, contagem, revisar, adversario, seguiuDica, precisaoPropria, perfil }) {
  const linhas = revisar.map((r) => `- ${r.numero} ${r.san} (${r.texto}, na ${r.fase}, perdeu cerca de ${(r.perda / 100).toFixed(1).replace('.', ',')} peões): o melhor era ${r.melhorSan}. Depois do lance do aluno, o motor esperava: ${r.respostaDele || '(indisponível)'}. Peças do aluno em perigo depois do lance: ${r.emPerigo || 'nenhuma'}.${r.porque ? ` Conferido no tabuleiro: ${r.porque}` : ''}`);
  const dica = seguiuDica
    ? `Atenção: o app mostrava o melhor lance ao vivo e o aluno jogou exatamente a dica em ${seguiuDica} de ${lances.length} lances. ${precisaoPropria != null ? `Nos lances que ele escolheu sozinho, a precisão foi ${precisaoPropria}%.` : 'Ele não escolheu nenhum lance sozinho.'} Comente isso com tato: o objetivo é aprender a achar os lances sem a dica.`
    : null;
  return [
    `O aluno jogou de ${COR[info.minhaCorLetra]} contra ${adversario === 'Óscar' ? 'o Óscar (bot do Duolingo)' : 'outra pessoa'}. Resultado: ${resultado}.`,
    `Partida completa, com os lances do aluno avaliados pelo Stockfish (?! impreciso, ? erro, ?? erro grave; sem sinal = bom ou melhor lance):`,
    partidaAnotada(hist, lances),
    `Precisão do aluno: ${precisao}%. Lances do aluno: ${contagem.melhor || 0} melhores, ${contagem.bom || 0} bons, ${contagem.impreciso || 0} imprecisos, ${contagem.erro || 0} erros, ${contagem.grave || 0} erros graves.`,
    dica,
    revisar.length ? `Detalhes dos lances que mais custaram:\n${linhas.join('\n')}` : 'Nenhum lance do aluno foi impreciso ou erro.',
    perfil ? `Histórico do aluno nas partidas anteriores (perfil calculado pelo app):\n${perfil}` : null,
    '',
    'Analise a partida para o aluno em até 6 frases curtas (até 120 palavras): uma coisa que ele fez bem; para cada lance que mais custou, uma frase citando o número do lance e o que ele deixou passar; o padrão principal dos erros (se houver)' +
      (perfil ? ', dizendo se ele se repete do histórico ou se melhorou' : '') + '; e uma dica concreta para a próxima partida.',
    'Depois do texto, numa linha separada, escreva "FOCO: " seguido do único ponto em que o aluno deve se concentrar nas próximas partidas (até 12 palavras).',
  ].filter((x) => x != null).join('\n');
}

// Tira a linha "FOCO: ..." do fim da resposta da IA: o texto vai para o
// painel e o foco vira o lembrete do perfil.
function separarFoco(resp) {
  if (!resp || !resp.texto) return resp;
  const m = resp.texto.match(/^\s*\**\s*FOCO\s*:?\**\s*:?\s*(.+?)\s*$/im);
  if (!m) return resp;
  const texto = resp.texto.replace(m[0], '').trim();
  return { ...resp, texto: texto || resp.texto, foco: m[1].replace(/\*+/g, '').trim() };
}

class Treinador {
  // explicador: a IA que explica (fase 3); opcoes(): { claude: bool, aoVivo: bool }
  // liga a IA (no fim da partida) e, opcionalmente, também a cada lance.
  constructor(motor, enviar, explicador, opcoes) {
    this.motor = motor;
    this.enviar = enviar; // (dados) => manda para a janela
    this.explicador = explicador;
    this.opcoes = opcoes || (() => ({ claude: true }));
    this.cache = new Map(); // fen → Promise<análise>
    this.partida = null;
    this.info = null;
    this.avaliacoes = new Map(); // índice do lance → avaliação
    this.sugestao = null;
    this.notaAtual = null;
    this.ultimaChave = '';
    this.analises = new Map(); // id da partida → análise da partida inteira
    this.aoAnalisar = null; // (registro) => grava a análise (main.js)
    this.resumoDoPerfil = null; // () => texto do perfil para a IA (main.js)
    this.sugeridas = new Map(); // fen → lance que a dica mostrou nessa posição
  }

  analise(fen, opcoes) {
    let p = this.cache.get(fen);
    if (!p) {
      p = this.motor.analisar(fen, opcoes).then((r) => {
        if (!r) this.cache.delete(fen); // descartada: pode ser pedida de novo
        return r;
      }).catch(() => { this.cache.delete(fen); return null; });
      this.cache.set(fen, p);
      if (this.cache.size > 400) this.cache.delete(this.cache.keys().next().value);
    }
    return p;
  }

  // Estado da explicação da IA (Gemini ou Claude): null (desligada), { semChave },
  // { pensando }, { texto } ou { erro }. A promessa só é chamada se der.
  // Por padrão a IA é chamada uma vez por partida, no fim (aoVivo = false): o
  // plano gratuito do Gemini estourava com um pedido por lance.
  pedirExplicacao(pedido, aplicar, { aoVivo = false } = {}) {
    const op = this.opcoes();
    if (!this.explicador || !op.claude) return null;
    if (aoVivo && !op.aoVivo) return null;
    if (!this.explicador.temChave()) return { semChave: true };
    const nome = this.explicador.nome();
    this.explicador.explicar(pedido).then((r) => { if (aplicar({ ...r, nome })) this.publicar(); });
    return { pensando: true, nome };
  }

  // info: o que o main.js já calculou; jogo: a partida no chess.js.
  atualizar(info, jogo) {
    if (!info.emPartida) {
      if (this.partida) { this.partida = null; this.info = null; this.enviar(null); }
      return;
    }
    if (info.id !== this.partida) {
      this.partida = info.id;
      this.avaliacoes.clear();
      this.sugeridas.clear();
      this.sugestao = null;
      this.notaAtual = null;
    }
    this.info = info;
    const chave = `${info.id}|${info.fen}|${info.terminou}`;
    if (chave === this.ultimaChave) return;
    this.ultimaChave = chave;

    // Fim da partida (contra o Óscar ou contra pessoas): análise completa.
    if (info.terminou) {
      this.sugestao = null;
      if (!info.lancesOk) this.analises.set(info.id, { erro: 'Não consegui ler os lances desta partida para analisar.' });
      else if (jogo.history().length < 2) this.analises.set(info.id, { erro: 'A partida terminou sem lances: não há o que analisar.' });
      else this.analisarPartida(info, jogo);
      this.publicar();
      return;
    }
    // Partida em andamento: uma análise de "fim" desta partida não vale mais.
    this.analises.delete(info.id);
    if (!info.contraOscar) {
      this.enviar({ modo: 'pessoa' });
      return;
    }
    if (!info.lancesOk) {
      this.sugestao = null;
      this.publicar();
      return;
    }

    const hist = jogo.history({ verbose: true });
    const eu = info.minhaCorLetra;

    // Avalia o seu último lance (uma vez por lance).
    for (let i = hist.length - 1; i >= 0; i--) {
      if (hist[i].color !== eu) continue;
      if (!this.avaliacoes.has(i)) this.avaliarLance(info, hist, i);
      break;
    }

    const minhaVez = info.vezCor === eu;
    this.sugestao = minhaVez ? { pensando: true } : null;
    this.publicar();
    if (!minhaVez) {
      // Nota da posição enquanto o Óscar pensa.
      this.analise(info.fen, { ms: 500 }).then((r) => {
        if (!r || this.ultimaChave !== chave) return;
        this.notaAtual = textoNota(r.linhas[0], false, info.adversario);
        this.publicar();
      });
      return;
    }

    const fen = info.fen;
    this.analise(fen, { ms: 1200, descartavel: true }).then((r) => {
      if (this.ultimaChave !== chave) return; // a posição já mudou
      if (!r || !r.melhor) { this.sugestao = null; this.publicar(); return; }
      const linha = r.linhas[0];
      this.notaAtual = textoNota(linha, true, info.adversario);
      const motivosLista = motivos(fen, r.melhor, linha);
      const s = {
        de: r.melhor.slice(0, 2),
        para: r.melhor.slice(2, 4),
        san: pvEmSan(fen, [r.melhor], 1)[0],
        texto: descrever(fen, r.melhor),
        motivos: motivosLista,
        ideia: pvEmSan(fen, (linha && linha.pv) || [r.melhor], 5),
      };
      s.explicacao = this.pedirExplicacao(
        pedidoDaSugestao({ fen, eu, adversario: info.adversario, hist, melhor: r.melhor, linha, motivosLista, nota: this.notaAtual }),
        (resp) => {
          if (this.sugestao !== s) return false; // a posição já mudou
          s.explicacao = resp;
          return true;
        },
        { aoVivo: true },
      );
      this.sugestao = s;
      if (this.opcoes().dicas) this.sugeridas.set(fen, r.melhor);
      this.publicar();
    });
  }

  avaliarLance(info, hist, indice) {
    const lance = hist[indice];
    this.avaliacoes.set(indice, { pendente: true, san: sanPt(lance.san) });
    const partida = info.id;
    Promise.all([
      this.analise(lance.before, { ms: 900 }),
      this.analise(lance.after, { ms: 600 }),
    ]).then(([antes, depois]) => {
      if (this.partida !== partida || !antes || !depois) return;
      const melhorAntes = limitar(nota(antes.linhas[0]));
      const depoisDoLance = limitar(-nota(depois.linhas[0])); // depois joga o adversário
      const perda = Math.max(0, melhorAntes - depoisDoLance);
      const uci = lance.from + lance.to + (lance.promotion || '');
      const foiOMelhor = antes.melhor === uci;
      const c = classificar(perda, foiOMelhor);
      const a = {
        san: sanPt(lance.san),
        ...c,
        melhorSan: foiOMelhor || !antes.melhor ? null : pvEmSan(lance.before, [antes.melhor], 1)[0],
      };
      if (CLASSES_COM_EXPLICACAO.has(c.classe) && antes.melhor) {
        a.explicacao = this.pedirExplicacao(
          pedidoDoErro({
            lance, eu: info.minhaCorLetra, adversario: info.adversario, hist: hist.slice(0, indice),
            antes, depois, classe: c.texto, perda,
          }),
          (resp) => {
            if (this.avaliacoes.get(indice) !== a) return false;
            a.explicacao = resp;
            return true;
          },
          { aoVivo: true },
        );
      }
      this.avaliacoes.set(indice, a);
      this.publicar();
    });
  }

  // Avalia cada lance seu com o Stockfish. Muitas posições já estão no cache
  // (foram analisadas durante a partida); as outras levam ~0,35 s cada.
  // aoAvancar(feitos) é chamado a cada lance; devolver false interrompe.
  async avaliarLances(hist, eu, aoAvancar, sugeridas, ms = 350) {
    const lances = [];
    let feitos = 0;
    for (let i = 0; i < hist.length; i++) {
      const m = hist[i];
      if (m.color !== eu) continue;
      const [antes, depois] = await Promise.all([
        this.analise(m.before, { ms }),
        this.analise(m.after, { ms }),
      ]);
      feitos++;
      if (aoAvancar && aoAvancar(feitos) === false) return null;
      if (!antes || !depois) continue;
      const melhorAntes = limitar(nota(antes.linhas[0]));
      const depoisDoLance = limitar(-nota(depois.linhas[0]));
      const perda = Math.max(0, melhorAntes - depoisDoLance);
      const uci = m.from + m.to + (m.promotion || '');
      const foiOMelhor = antes.melhor === uci;
      const c = classificar(perda, foiOMelhor);
      const emPerigo = pecasEmPerigo(new Chess(m.after), eu);
      let porque = null;
      if (CLASSES_COM_EXPLICACAO.has(c.classe) && !foiOMelhor && antes.melhor) {
        try { porque = porqueDoLance(m, antes, depois, eu); } catch { /* posição estranha: fica sem o porquê */ }
      }
      lances.push({
        indice: i,
        numero: `${Math.floor(i / 2) + 1}.${eu === 'b' ? '..' : ''}`,
        san: sanPt(m.san),
        peca: m.piece,
        ...c,
        perda,
        precisao: precisaoDoLance(melhorAntes, depoisDoLance),
        melhorSan: foiOMelhor || !antes.melhor ? null : pvEmSan(m.before, [antes.melhor], 1)[0],
        melhorUci: foiOMelhor ? null : antes.melhor,
        fase: faseDoLance(i, m.after),
        respostaDele: pvEmSan(m.after, (depois.linhas[0] && depois.linhas[0].pv) || [], 3).join(' '),
        emPerigo: emPerigo.join('; '),
        deixouPeca: emPerigo.length > 0,
        porque: porque && porque.texto,
        porqueCitaLinha: !!(porque && porque.citaLinha),
        // Você jogou exatamente o lance que a dica mostrava?
        seguiuDica: sugeridas ? sugeridas.get(m.before) === uci : null, // null = não se sabe
      });
    }
    return lances;
  }

  // Revisão lance a lance (no fim da partida): a posição depois de cada
  // lance e, nos seus, a nota e o melhor lance para desenhar a seta.
  static dadosDaRevisao(hist, lances, eu) {
    const porIndice = new Map(lances.map((l) => [l.indice, l]));
    return {
      cor: eu,
      inicial: hist.length ? hist[0].before : new Chess().fen(),
      plies: hist.map((m, i) => {
        const l = porIndice.get(i);
        const p = {
          numero: `${Math.floor(i / 2) + 1}.${i % 2 ? '..' : ''}`,
          san: sanPt(m.san), cor: m.color, de: m.from, para: m.to, fen: m.after,
        };
        if (l) {
          Object.assign(p, { classe: l.classe, texto: l.texto, melhorSan: l.melhorSan });
          if (l.melhorUci) { p.melhorDe = l.melhorUci.slice(0, 2); p.melhorPara = l.melhorUci.slice(2, 4); }
          if (l.porque) p.porque = l.porque;
          if (CLASSES_COM_EXPLICACAO.has(l.classe) && l.respostaDele && !l.porqueCitaLinha) p.respostaDele = l.respostaDele;
        }
        return p;
      }),
    };
  }

  // Resumo numérico de uma lista de lances avaliados.
  static resumir(lances) {
    const contagem = {};
    for (const l of lances) contagem[l.classe] = (contagem[l.classe] || 0) + 1;
    const precisao = lances.length
      ? Math.round(lances.reduce((s, l) => s + l.precisao, 0) / lances.length)
      : 0;
    // Os 3 que mais custaram, na ordem em que aconteceram.
    const revisar = lances
      .filter((l) => CLASSES_COM_EXPLICACAO.has(l.classe))
      .sort((x, y) => y.perda - x.perda)
      .slice(0, 3)
      .sort((x, y) => x.indice - y.indice);
    return { contagem, precisao, revisar };
  }

  // Analisa a partida quando ela acaba e pede UM feedback à IA.
  async analisarPartida(info, jogo) {
    const id = info.id;
    if (this.analises.has(id)) return;
    const hist = jogo.history({ verbose: true });
    const eu = info.minhaCorLetra;
    const a = {
      estado: 'analisando',
      resultado: textoResultado(info, jogo),
      progresso: { feitos: 0, total: hist.filter((m) => m.color === eu).length },
    };
    this.analises.set(id, a);
    this.publicar();

    const dicasLigadas = !!(info.contraOscar && this.opcoes().dicas);
    const lances = await this.avaliarLances(hist, eu, (feitos) => {
      if (this.analises.get(id) !== a) return false; // outra análise tomou o lugar
      a.progresso.feitos = feitos;
      if (feitos % 3 === 0) this.publicar();
      return true;
    }, this.sugeridas);
    if (!lances) return;

    Object.assign(a, Treinador.resumir(lances), { meusLances: lances.length, estado: 'pronta' });
    a.revisao = Treinador.dadosDaRevisao(hist, lances, eu);
    const proprios = lances.filter((l) => !l.seguiuDica);
    a.seguiuDica = lances.length - proprios.length;
    a.precisaoPropria = proprios.length ? Treinador.resumir(proprios).precisao : null;

    a.feedback = this.pedirExplicacao(
      pedidoDoFeedback({
        info, hist, lances, resultado: a.resultado, precisao: a.precisao, contagem: a.contagem,
        revisar: a.revisar, adversario: info.adversario,
        seguiuDica: a.seguiuDica, precisaoPropria: a.precisaoPropria,
        perfil: this.resumoDoPerfil ? this.resumoDoPerfil() : null,
      }),
      (resp) => {
        if (this.analises.get(id) !== a) return false;
        a.feedback = separarFoco(resp);
        this.registrar(id, info, a, lances, dicasLigadas);
        return true;
      },
    );
    if (!a.feedback || a.feedback.semChave) this.registrar(id, info, a, lances, dicasLigadas);
    this.publicar();
  }

  // Partidas antigas sem análise (gravadas antes da fase 4): analisa em
  // silêncio, sem IA, só para o perfil ter os dados.
  async analisarRegistroAntigo(partida) {
    const j = new Chess();
    try {
      for (const u of partida.lances) j.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    } catch { return false; }
    const eu = partida.minhaCor === 'brancas' ? 'w' : 'b';
    const info = {
      id: partida.id, adversario: partida.adversario, contraOscar: partida.adversario === 'Óscar',
      minhaCor: partida.minhaCor, minhaCorLetra: eu, resultado: partida.resultado, fim: partida.fim,
    };
    // Mais rápido que no fim da partida (são muitas): ~profundidade 12.
    const lances = await this.avaliarLances(j.history({ verbose: true }), eu, null, null, 150);
    if (!lances) return false;
    const a = { ...Treinador.resumir(lances), resultado: textoResultado(info, j), feedback: null };
    this.registrar(partida.id, info, a, lances, null, partida.data);
    return true;
  }

  // Revisão lance a lance de uma partida gravada (lista do perfil), com a
  // mesma profundidade do fim da partida. Sem IA. aoAvancar(feitos, total).
  async revisaoDeRegistro(partida, aoAvancar) {
    const j = new Chess();
    try {
      for (const u of partida.lances) j.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    } catch { return null; }
    const eu = partida.minhaCor === 'brancas' ? 'w' : 'b';
    const hist = j.history({ verbose: true });
    const total = hist.filter((m) => m.color === eu).length;
    const lances = await this.avaliarLances(hist, eu, (feitos) => { if (aoAvancar) aoAvancar(feitos, total); }, null, 350);
    if (!lances) return null;
    const info = { adversario: partida.adversario, minhaCorLetra: eu, resultado: partida.resultado, fim: partida.fim };
    return {
      ...Treinador.resumir(lances),
      meusLances: lances.length,
      estado: 'pronta',
      resultado: textoResultado(info, j),
      revisao: Treinador.dadosDaRevisao(hist, lances, eu),
    };
  }

  // Grava a análise (base do perfil do jogador, fase 5).
  registrar(id, info, a, lances, dicasLigadas, data) {
    if (!this.aoAnalisar) return;
    const fb = a.feedback && a.feedback.texto ? a.feedback : null;
    this.aoAnalisar({
      id,
      data: data || new Date().toISOString(),
      adversario: info.adversario,
      minhaCor: info.minhaCor,
      resultado: a.resultado,
      precisao: a.precisao,
      contagem: a.contagem,
      dicasLigadas,
      lances: lances.map(({ indice, san, peca, classe, perda, precisao, melhorSan, fase, deixouPeca, seguiuDica }) =>
        ({ indice, san, peca, classe, perda, precisao: Math.round(precisao), melhorSan, fase, deixouPeca, seguiuDica })),
      feedback: fb ? fb.texto : null,
      foco: fb && fb.foco ? fb.foco : null,
    });
  }

  montar() {
    const info = this.info;
    if (!info) return null;
    let ultimo = null;
    for (const [i, a] of this.avaliacoes) if (!ultimo || i > ultimo.i) ultimo = { i, ...a };
    return {
      modo: info.terminou ? 'fim' : (info.contraOscar ? 'oscar' : 'pessoa'),
      minhaCor: info.minhaCorLetra,
      minhaVez: !info.terminou && info.vezCor === info.minhaCorLetra,
      nota: this.notaAtual,
      ultimo,
      sugestao: this.sugestao,
      analise: this.analises.get(info.id) || null,
    };
  }

  // Sempre a partir do estado mais recente (respostas assíncronas chegam
  // depois que a posição já mudou). Contra pessoas, só depois do fim.
  publicar() {
    if (this.info && (this.info.contraOscar || this.info.terminou)) this.enviar(this.montar());
  }
}

module.exports = {
  Treinador, motivos, descrever, sanPt, textoNota, classificar, pedidoDaSugestao, pedidoDoErro,
  pedidoDoFeedback, precisaoDoLance, textoResultado, separarFoco, NOME,
};
