const {
  app, BrowserWindow, globalShortcut, Tray, Menu, shell, screen,
  session, nativeTheme, nativeImage, ipcMain, safeStorage,
} = require('electron');
const path = require('path');
const fs = require('fs');

// Mesma pasta de dados no "npm start" e no Xadrez.exe (o nome do produto
// mudaria a pasta para %APPDATA%\Xadrez): login, partidas, perfil e chaves
// ficam num lugar só. Tem que vir antes do bloqueio de instância única.
// XF_DADOS troca a pasta (só para testes: uma cópia separada do app, sem
// mexer no login e nos dados de verdade).
app.setPath('userData', process.env.XF_DADOS || path.join(app.getPath('appData'), 'xadrez-flutuante'));
const { Chess } = require('chess.js');
const { Motor } = require('./motor');
const { Treinador } = require('./treinador');
const { Explicador } = require('./explicador');
const { lerJsonl, calcularPerfil, resumoParaIA } = require('./perfil');
const { Backup } = require('./backup');

// ===== Configurações =====
const URL_XADREZ = 'https://www.duolingo.com/chess-matches';
const ATALHO = 'CommandOrControl+Alt+X'; // mostrar/ocultar
const NOME = 'Xadrez';

// UA de Chrome puro, derivado do Chromium embutido no Electron. Evita que o
// site trate a janela como navegador embutido e esconda funções.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  `Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`;
const PARTICAO = 'persist:duolingo'; // mantém o login entre execuções

// Páginas de onde o app volta sozinho para o xadrez quando o modo foco está
// ligado. O Duolingo manda para /learn depois do login e ao fechar partidas.
const VOLTAR_PARA_XADREZ = new Set(['/learn']);

// Popups que abrem dentro do app em vez do navegador: provedores de login.
const DOMINIOS_DE_LOGIN =
  /(^|\.)(duolingo\.com|google\.com|gstatic\.com|facebook\.com|apple\.com|appleid\.apple\.com)$/i;

// O botão "Entrar com Google" usa o FedCM quando o navegador oferece: o
// próprio Chrome desenha a janela de escolha de conta. O Electron expõe a
// API mas não tem essa janela, e o login fica carregando para sempre. Sem o
// FedCM, o Google cai no popup clássico, que abre dentro do app.
app.commandLine.appendSwitch('disable-features', 'FedCm');

// Depuração: XF_DEBUG=9229 abre a porta do DevTools só em 127.0.0.1, para
// inspecionar a janela e os popups de fora do app durante o desenvolvimento.
if (process.env.XF_DEBUG) {
  app.commandLine.appendSwitch('remote-debugging-port', String(process.env.XF_DEBUG));
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
}

// Endereço sem query string nem fragmento: é onde vão tokens de login.
const semQuery = (url) => String(url || '').split(/[?#]/)[0];
const log = (...partes) => console.log(new Date().toISOString().slice(11, 19), ...partes);

let janela = null;
let tray = null;
let bolha = null;           // modo bolha: a janelinha redonda ao minimizar
let bolhaDesejada = false;
let vigiaBolha = null;
let suaVez = false;         // acende o pontinho verde da bolha
const TAMANHO_BOLHA = 44;   // círculo de 30 px + folga da sombra
let saindo = false;
let timerSalvar = null;
let chaveCss = null;

// ===== Instância única =====
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    // "Xadrez.exe --sair" fecha a instância aberta deixando o Chromium gravar
    // a sessão em disco (matar o processo pode perder o login).
    if (argv.includes('--sair')) { saindo = true; app.quit(); return; }
    mostrar();
  });
}

// ===== Preferências =====
const PADRAO = {
  // Layout 2: janela pequena (o tamanho que você escolheu). O tabuleiro
  // encolhe para o painel caber; quem tinha o layout antigo recebe este uma vez.
  layout: 2,
  width: 320,
  height: 530,
  x: null,
  y: null,
  sempreNoTopo: true,
  opacidade: 1,
  zoom: 0.75,
  foco: true,   // esconder tudo que não for os 3 botões / o tabuleiro
  painel: true, // painel do treinador embaixo do tabuleiro
  dicas: true,  // melhor lance ao vivo contra o Óscar (contra pessoas, nunca)
  explicacao: true, // análise da IA no fim da partida (precisa de chave do Gemini ou do Claude)
  iaAoVivo: false,  // IA também a cada lance (um pedido por lance: estoura o plano gratuito)
  ia: null,         // provedor da explicação: 'gemini' ou 'claude'
  bolha: null,      // { x, y } da bolha (modo bolha, ao minimizar)
};
let prefs = { ...PADRAO };

const arquivoConfig = () => path.join(app.getPath('userData'), 'janela.json');
const arquivoPartidas = () => path.join(app.getPath('userData'), 'partidas.jsonl');
const arquivoAnalises = () => path.join(app.getPath('userData'), 'analises.jsonl');

// Cópia em Documentos\Xadrez (backup) (ver backup.js). XF_BACKUP troca a
// pasta nos testes, como o XF_DADOS.
let backup = null;
const pastaBackup = () => process.env.XF_BACKUP || path.join(app.getPath('documents'), 'Xadrez (backup)');
const agendarBackup = () => { if (backup) backup.agendar(); };

function lerConfig() {
  try {
    const salvo = JSON.parse(fs.readFileSync(arquivoConfig(), 'utf8'));
    if ((salvo.layout || 1) < PADRAO.layout) {
      for (const k of ['layout', 'width', 'height', 'zoom']) delete salvo[k];
    }
    prefs = { ...PADRAO, ...salvo };
  } catch {
    prefs = { ...PADRAO };
  }
}

function salvarConfig() {
  clearTimeout(timerSalvar);
  timerSalvar = setTimeout(() => {
    if (janela && !janela.isDestroyed()) {
      Object.assign(prefs, janela.getBounds(), { sempreNoTopo: janela.isAlwaysOnTop() });
    }
    try {
      fs.writeFileSync(arquivoConfig(), JSON.stringify(prefs, null, 2));
      agendarBackup();
    } catch (e) {
      console.warn('não consegui salvar as preferências:', e.message);
    }
  }, 500);
}

// Evita abrir fora da tela se o monitor salvo não existir mais
function posicaoValida(x, y) {
  if (x == null || y == null) return false;
  return screen.getAllDisplays().some(({ workArea: a }) =>
    x >= a.x && y >= a.y && x < a.x + a.width && y < a.y + a.height
  );
}

// ===== Tema e modo foco =====
async function aplicarTema(wc) {
  if (!wc || wc.isDestroyed()) return;
  try {
    if (chaveCss) {
      await wc.removeInsertedCSS(chaveCss).catch(() => {});
      chaveCss = null;
    }
    chaveCss = await wc.insertCSS(fs.readFileSync(path.join(__dirname, 'tema.css'), 'utf8'));
  } catch (e) {
    console.warn('falha ao aplicar o tema:', e.message);
  }
  enviarConfig();
}

function enviarConfig() {
  if (!janela || janela.isDestroyed()) return;
  janela.webContents.send('xf:config', { foco: prefs.foco, painel: prefs.painel, dicas: prefs.dicas });
  if (perfilAtual) janela.webContents.send('xf:perfil', perfilAtual);
}

function definirZoom(valor) {
  prefs.zoom = Math.min(1.5, Math.max(0.4, Math.round(valor * 100) / 100));
  if (janela && !janela.isDestroyed()) janela.webContents.setZoomFactor(prefs.zoom);
  salvarConfig();
}

function voltarAoXadrezSePreciso(url) {
  if (!prefs.foco) return;
  try {
    const u = new URL(url);
    if (u.hostname.endsWith('duolingo.com') && VOLTAR_PARA_XADREZ.has(u.pathname)) {
      janela.loadURL(URL_XADREZ, { userAgent: USER_AGENT });
    }
  } catch { /* URL estranha: deixa quieto */ }
}

// ===== Leitura da partida =====
// O preload manda o estado bruto que achou no React da página; aqui ele vira
// algo legível com o chess.js, e o treinador (Stockfish) analisa a posição.
const motor = new Motor();
const explicador = new Explicador(() => configDaIa());
const treinador = new Treinador(motor, (dados) => {
  if (janela && !janela.isDestroyed()) janela.webContents.send('xf:treinador', dados);
}, explicador, () => ({ claude: prefs.explicacao, aoVivo: prefs.iaAoVivo, dicas: prefs.dicas }));

// ===== Perfil do jogador (fase 5) =====
// Recalculado a cada partida analisada; vai para a tela inicial e, resumido,
// para o pedido de feedback da IA no fim de cada partida.
let perfilAtual = null;

function atualizarPerfil() {
  perfilAtual = calcularPerfil(lerJsonl(arquivoAnalises()), lerJsonl(arquivoPartidas()));
  if (janela && !janela.isDestroyed()) janela.webContents.send('xf:perfil', perfilAtual);
}

treinador.resumoDoPerfil = () => resumoParaIA(perfilAtual);

// Partidas gravadas antes da análise existir: o Stockfish analisa em segundo
// plano, uma por vez, sem IA, só para entrarem no perfil.
let analisandoAntigas = false;
let pedirDeNovo = false;

function avisarImportacao(estado) {
  if (janela && !janela.isDestroyed()) janela.webContents.send('xf:importacao', estado);
}

async function completarAnalisesAntigas() {
  if (analisandoAntigas) { pedirDeNovo = true; return; }
  analisandoAntigas = true;
  try {
    do {
      pedirDeNovo = false;
      const feitas = new Set(lerJsonl(arquivoAnalises()).map((a) => a.id));
      const pendentes = lerJsonl(arquivoPartidas())
        .filter((p) => !feitas.has(p.id) && Array.isArray(p.lances) && p.lances.length >= 4);
      for (let i = 0; i < pendentes.length; i++) {
        avisarImportacao({ fase: 'analisando', feitos: i, total: pendentes.length });
        try {
          await treinador.analisarRegistroAntigo(pendentes[i]);
        } catch (e) {
          console.warn('não consegui analisar a partida antiga', pendentes[i].id, e.message);
        }
        if (i % 10 === 9) atualizarPerfil(); // o perfil vai crescendo enquanto analisa
      }
      if (pendentes.length) {
        log(`perfil: ${pendentes.length} partida(s) antiga(s) analisada(s)`);
        avisarImportacao({ fase: 'pronto', feitos: pendentes.length, total: pendentes.length });
        atualizarPerfil();
      }
    } while (pedirDeNovo);
  } finally {
    analisandoAntigas = false;
  }
}

// ===== Revisar partidas antigas (lista do perfil) =====
// Clicar numa partida da lista refaz a análise com a profundidade do fim de
// partida (as antigas foram analisadas rápido, só para o perfil) e monta a
// revisão lance a lance. Fica guardada em userData/revisoes para abrir na
// hora da próxima vez. VERSAO_REVISAO muda quando o conteúdo da revisão muda.
const VERSAO_REVISAO = 2;
const pastaRevisoes = () => path.join(app.getPath('userData'), 'revisoes');
const arquivoRevisao = (id) => path.join(pastaRevisoes(), `${String(id).replace(/[^\w.-]/g, '_')}.json`);
const revisoesEmAndamento = new Map();

ipcMain.handle('xf:revisar-antiga', (e, id) => {
  if (!daJanela(e) || typeof id !== 'string') return null;
  try {
    const salva = JSON.parse(fs.readFileSync(arquivoRevisao(id), 'utf8'));
    if (salva.versao === VERSAO_REVISAO && salva.analise) return salva.analise;
  } catch { /* ainda não foi feita */ }
  if (revisoesEmAndamento.has(id)) return revisoesEmAndamento.get(id);
  const partida = lerJsonl(arquivoPartidas()).find((p) => p.id === id);
  if (!partida || !Array.isArray(partida.lances)) return null;
  const tarefa = treinador.revisaoDeRegistro(partida, (feitos, total) => {
    if (janela && !janela.isDestroyed()) janela.webContents.send('xf:revisar-antiga:progresso', { id, feitos, total });
  }).then((analise) => {
    if (analise) {
      try {
        fs.mkdirSync(pastaRevisoes(), { recursive: true });
        fs.writeFileSync(arquivoRevisao(id), JSON.stringify({ versao: VERSAO_REVISAO, analise }));
      } catch (err) { console.warn('não consegui guardar a revisão:', err.message); }
    }
    return analise;
  }).catch((err) => {
    console.warn('não consegui revisar a partida', id, err.message);
    return null;
  }).finally(() => revisoesEmAndamento.delete(id));
  revisoesEmAndamento.set(id, tarefa);
  return tarefa;
});

// ===== Importar o histórico do Duolingo =====
// O preload lista as partidas que o Duolingo guarda e baixa as que faltam;
// aqui elas viram registros de partidas.jsonl (marcados como importados).
let importacaoAtual = null;
const daJanela = (e) => janela && !janela.isDestroyed() && e.sender === janela.webContents;

ipcMain.handle('xf:historico:faltam', (e, itens) => {
  if (!daJanela(e) || !Array.isArray(itens)) return [];
  const ja = new Set(lerJsonl(arquivoPartidas()).map((p) => p.id));
  const faltam = itens.filter((i) => i && typeof i.id === 'string' && !ja.has(i.id));
  importacaoAtual = { fase: 'baixando', feitos: 0, total: faltam.length };
  if (faltam.length) avisarImportacao(importacaoAtual);
  return faltam.map(({ id, tipo, resultado, cor }) => ({ id, tipo, resultado, cor }));
});

function registroImportado(item, m) {
  if (!m || m.status !== 'completed' || !Array.isArray(m.moveHistory) || m.moveHistory.length < 4) return null;
  if (!reconstruir({ moveHistory: m.moveHistory }).lancesOk) return null;
  const ms = (t) => (typeof t === 'number' ? (t < 1e12 ? t * 1000 : t) : null);
  const tempos = Array.isArray(m.moveTimestamps) ? m.moveTimestamps.map(ms) : [];
  const seg = Number(String(item.id).split('|')[1]);
  const quando = seg > 1e9 ? seg * 1000 : (tempos.find((t) => t) || Date.now());
  const resultado = ['win', 'loss', 'draw'].includes(item.resultado)
    ? item.resultado
    : m.outcome === 'draw' ? 'draw' : m.outcome ? (m.outcome === m.playerColor ? 'win' : 'loss') : null;
  return {
    id: item.id,
    data: new Date(quando).toISOString(),
    adversario: item.tipo === 'bot' ? 'Óscar' : 'pessoa',
    minhaCor: m.playerColor === 'white' ? 'brancas' : 'pretas',
    resultado,
    fim: m.endCondition || null,
    lances: m.moveHistory,
    tempos,
    inicio: null,
    importada: true,
  };
}

ipcMain.handle('xf:historico:partida', (e, item, match) => {
  if (!daJanela(e) || !item || typeof item.id !== 'string') return false;
  if (importacaoAtual) {
    importacaoAtual.feitos++;
    avisarImportacao(importacaoAtual);
  }
  const registro = registroImportado(item, match);
  if (!registro || partidasSalvas.has(registro.id)) return false;
  try {
    fs.appendFileSync(arquivoPartidas(), JSON.stringify(registro) + '\n');
    partidasSalvas.add(registro.id);
    agendarBackup();
    return true;
  } catch (err) {
    console.warn('não consegui gravar a partida importada:', err.message);
    return false;
  }
});

ipcMain.on('xf:historico:fim', (e) => {
  if (!daJanela(e)) return;
  if (importacaoAtual && importacaoAtual.total) log(`histórico: ${importacaoAtual.total} partida(s) baixada(s) do Duolingo`);
  importacaoAtual = null;
  completarAnalisesAntigas();
});

// Análises de partidas terminadas (fase 4), uma por linha: a base do perfil
// do jogador (fase 5).
let analisesGravadas = null; // ids já no arquivo (lido na primeira gravação)
treinador.aoAnalisar = (registro) => {
  if (!analisesGravadas) analisesGravadas = new Set(lerJsonl(arquivoAnalises()).map((a) => a.id));
  if (analisesGravadas.has(registro.id)) return;
  try {
    fs.appendFileSync(arquivoAnalises(), JSON.stringify(registro) + '\n');
    analisesGravadas.add(registro.id);
    agendarBackup();
  } catch (e) {
    console.warn('não consegui gravar a análise:', e.message);
  }
  atualizarPerfil();
};

// ===== Chaves da IA (Gemini ou Claude) =====
// Você cola a chave numa janelinha do app; ela fica cifrada pelo Windows
// (safeStorage) na pasta de dados, um arquivo por provedor. Vale a chave do
// provedor salvo por último (prefs.ia). Sem chave salva, valem as variáveis
// GEMINI_API_KEY / ANTHROPIC_API_KEY do sistema.
const PROVEDORES_IA = {
  gemini: { arquivo: 'gemini.chave', ambiente: 'GEMINI_API_KEY', formato: /^[!-~]{20,}$/, dica: 'uma chave do Google AI Studio' },
  claude: { arquivo: 'claude.chave', ambiente: 'ANTHROPIC_API_KEY', formato: /^sk-ant-[!-~]{20,}$/, dica: 'a chave da Anthropic (começa com sk-ant-)' },
};
const chavesEmMemoria = {};
let janelaChave = null;

const arquivoChave = (p) => path.join(app.getPath('userData'), PROVEDORES_IA[p].arquivo);

function chaveSalva(p) {
  if (p in chavesEmMemoria) return chavesEmMemoria[p];
  chavesEmMemoria[p] = null;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      chavesEmMemoria[p] = safeStorage.decryptString(fs.readFileSync(arquivoChave(p))) || null;
    }
  } catch { /* ainda não salva */ }
  return chavesEmMemoria[p];
}

const chaveDe = (p) => chaveSalva(p) || process.env[PROVEDORES_IA[p].ambiente] || null;

// O provedor escolhido, se tiver chave; senão o primeiro que tiver.
function configDaIa() {
  const ordem = [prefs.ia, 'gemini', 'claude'].filter((p) => PROVEDORES_IA[p]);
  for (const p of ordem) {
    const chave = chaveDe(p);
    if (chave) return { provedor: p, chave };
  }
  return { provedor: null, chave: null };
}

function gravarChave(p, chave) {
  if (chave) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('o Windows não liberou a criptografia');
    fs.writeFileSync(arquivoChave(p), safeStorage.encryptString(chave));
  } else {
    try { fs.unlinkSync(arquivoChave(p)); } catch { /* já não existia */ }
  }
  chavesEmMemoria[p] = chave || null;
}

function abrirJanelaChave() {
  if (janelaChave && !janelaChave.isDestroyed()) { janelaChave.focus(); return; }
  janelaChave = new BrowserWindow({
    width: 480,
    height: 420,
    parent: janela,
    alwaysOnTop: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    title: 'Chave da IA',
    backgroundColor: '#131f24',
    webPreferences: {
      preload: path.join(__dirname, 'chave-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  janelaChave.loadFile(path.join(__dirname, 'chave.html'));
  janelaChave.on('closed', () => { janelaChave = null; });
}

const daJanelaChave = (e) => janelaChave && !janelaChave.isDestroyed() && e.sender === janelaChave.webContents;

ipcMain.handle('xf:chave:status', (e) => {
  if (!daJanelaChave(e)) return null;
  const status = { ativo: configDaIa().provedor };
  for (const p of Object.keys(PROVEDORES_IA)) {
    status[p] = { salva: !!chaveSalva(p), ambiente: !!process.env[PROVEDORES_IA[p].ambiente] };
  }
  return status;
});

ipcMain.handle('xf:chave:salvar', (e, provedor, chave) => {
  if (!daJanelaChave(e)) return { ok: false, erro: 'origem inválida' };
  const info = PROVEDORES_IA[provedor];
  if (!info) return { ok: false, erro: 'provedor desconhecido' };
  // Chaves não têm espaços: tira quebras de linha e aspas que vêm junto ao colar.
  const limpa = String(chave || '').replace(/\s+/g, '').replace(/^["'“”]+|["'“”]+$/g, '');
  if (limpa && !info.formato.test(limpa)) {
    return { ok: false, erro: `Isso não parece ${info.dica}.` };
  }
  try {
    gravarChave(provedor, limpa || null);
    if (limpa) { prefs.ia = provedor; salvarConfig(); }
    return { ok: true };
  } catch (err) {
    return { ok: false, erro: 'Não consegui salvar: ' + err.message };
  }
});

ipcMain.handle('xf:chave:usar', (e, provedor) => {
  if (!daJanelaChave(e) || !PROVEDORES_IA[provedor]) return { ok: false };
  prefs.ia = provedor;
  salvarConfig();
  return { ok: true };
});

const partidasSalvas = new Set();

function carregarIdsSalvos() {
  try {
    for (const linha of fs.readFileSync(arquivoPartidas(), 'utf8').split('\n')) {
      if (!linha.trim()) continue;
      try { partidasSalvas.add(JSON.parse(linha).id); } catch { /* linha corrompida */ }
    }
  } catch { /* arquivo ainda não existe */ }
}

function reconstruir(estado) {
  const jogo = new Chess();
  let lancesOk = true;
  for (const uci of estado.moveHistory || []) {
    try {
      jogo.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    } catch {
      lancesOk = false;
      break;
    }
  }
  // Partida que não começa da posição inicial: fica com a FEN da página.
  if (!lancesOk && estado.boardFen) {
    try { jogo.load(estado.boardFen); } catch { /* FEN inválida */ }
  }
  return { jogo, lancesOk };
}

function analisar(estado) {
  if (!estado) return { emPartida: false };

  const { jogo, lancesOk } = reconstruir(estado);
  const minhaCor = estado.playerColor === 'white' ? 'w' : 'b';
  const contraOscar = typeof estado.id === 'string' && estado.id.startsWith('bot|');
  // Só conta como terminada com um sinal claro de fim: um resultado, um motivo
  // de fim ou o status "completed". Antes, qualquer status diferente de
  // "playing"/"active" contava, e partidas contra pessoas ainda esperando o
  // primeiro lance apareciam como encerradas (o painel de fim cobria as
  // peças). "vivo" é o status do desafio na página; "status", o do servidor.
  const FIM = new Set(['completed', 'complete', 'finished', 'ended']);
  const terminou = !!estado.outcome || !!estado.endCondition ||
    FIM.has(String(estado.vivo || '').toLowerCase()) || FIM.has(String(estado.status || '').toLowerCase());

  // A boardFen da página é a posição de quando a partida abriu, não a atual;
  // a posição atual vem dos lances reconstruídos.
  return {
    emPartida: true,
    id: estado.id,
    adversario: contraOscar ? 'Óscar' : 'pessoa',
    contraOscar,
    minhaCor: minhaCor === 'w' ? 'brancas' : 'pretas',
    minhaCorLetra: minhaCor,
    vezCor: jogo.turn(),
    vez: terminou ? null : (jogo.turn() === minhaCor ? 'sua' : 'adversário'),
    tempos: Array.isArray(estado.tempos) ? estado.tempos : [],
    inicio: estado.inicio || null,
    relogiosDuolingo: !!estado.relogiosDuolingo,
    lances: (estado.moveHistory || []).length,
    ultimoLance: jogo.history().at(-1) || null,
    fen: jogo.fen(),
    lancesOk,
    status: estado.vivo || estado.status,
    resultado: estado.outcome,
    fim: estado.endCondition,
    terminou,
  };
}

function salvarPartida(estado, info) {
  if (!info.terminou || !info.id || partidasSalvas.has(info.id)) return;
  if (!info.lancesOk) return; // sem a lista de lances não dá para analisar depois
  if ((estado.moveHistory || []).length < 2) return; // nada para analisar (partida abortada)

  const { jogo } = reconstruir(estado);
  jogo.header(
    'Event', `Duolingo - ${info.adversario}`,
    'Date', new Date().toISOString().slice(0, 10).replace(/-/g, '.'),
    'White', info.minhaCor === 'brancas' ? 'Eu' : info.adversario,
    'Black', info.minhaCor === 'pretas' ? 'Eu' : info.adversario,
  );
  const registro = {
    id: info.id,
    data: new Date().toISOString(),
    adversario: info.adversario,
    minhaCor: info.minhaCor,
    resultado: info.resultado,
    fim: info.fim,
    lances: estado.moveHistory,
    tempos: info.tempos, // momento de cada lance (ms), para ver onde o tempo foi gasto
    inicio: info.inicio,
    pgn: jogo.pgn(),
  };
  try {
    fs.appendFileSync(arquivoPartidas(), JSON.stringify(registro) + '\n');
    partidasSalvas.add(info.id);
    agendarBackup();
  } catch (e) {
    console.warn('não consegui salvar a partida:', e.message);
  }
}

ipcMain.on('xf:estado', (e, estado) => {
  if (!janela || e.sender !== janela.webContents) return;
  let info;
  try {
    info = analisar(estado);
  } catch (err) {
    info = { emPartida: false, erro: err.message };
  }
  if (info.emPartida) salvarPartida(estado, info);
  janela.webContents.send('xf:painel', info);
  atualizarSuaVez(!!(info.emPartida && !info.terminou && info.vezCor === info.minhaCorLetra));
  try {
    treinador.atualizar(info, info.emPartida ? reconstruir(estado).jogo : null);
  } catch (err) {
    console.warn('treinador:', err.message);
  }
});

// ===== Janela =====
// Em depuração, registra as requisições que importam para o login: as que
// enviam dados (POST) e as que falharam. Só o endereço, sem query string.
function registrarRequisicoes(sessao) {
  if (!process.env.XF_DEBUG) return;
  const filtro = { urls: ['https://*.duolingo.com/*', 'https://*.google.com/*', 'https://*.recaptcha.net/*'] };
  sessao.webRequest.onCompleted(filtro, (d) => {
    if (d.method !== 'GET' || d.statusCode >= 400) {
      log('req', d.method, d.statusCode, semQuery(d.url));
    }
  });
  sessao.webRequest.onErrorOccurred(filtro, (d) => log('req erro', d.method, d.error, semQuery(d.url)));
}

function criarJanela() {
  session.fromPartition(PARTICAO).setUserAgent(USER_AGENT);
  registrarRequisicoes(session.fromPartition(PARTICAO));

  const bounds = { width: prefs.width, height: prefs.height };
  if (posicaoValida(prefs.x, prefs.y)) Object.assign(bounds, { x: prefs.x, y: prefs.y });

  janela = new BrowserWindow({
    ...bounds,
    minWidth: 320,
    minHeight: 400,
    title: NOME,
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#131f24',
    webPreferences: {
      partition: PARTICAO,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  janela.setAlwaysOnTop(prefs.sempreNoTopo !== false, 'floating');
  janela.setOpacity(prefs.opacidade ?? 1);

  // O Duolingo reescreve o título; o app mantém o próprio.
  janela.on('page-title-updated', (e) => { e.preventDefault(); janela.setTitle(NOME); });

  janela.webContents.setUserAgent(USER_AGENT);
  janela.loadURL(URL_XADREZ, { userAgent: USER_AGENT });

  janela.webContents.on('dom-ready', () => aplicarTema(janela.webContents));
  janela.webContents.on('did-finish-load', () => {
    aplicarTema(janela.webContents);
    janela.webContents.setZoomFactor(prefs.zoom ?? 1); // volta a 1 a cada carga
  });
  janela.webContents.on('did-navigate', (_e, url) => voltarAoXadrezSePreciso(url));
  janela.webContents.on('did-navigate-in-page', (_e, url) => voltarAoXadrezSePreciso(url));

  // Ctrl + / Ctrl - / Ctrl 0 para o tamanho; F12 abre as ferramentas
  janela.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12') { janela.webContents.toggleDevTools(); e.preventDefault(); return; }
    if (!input.control) return;
    if (input.key === '+' || input.key === '=') { definirZoom(prefs.zoom + 0.1); e.preventDefault(); }
    else if (input.key === '-') { definirZoom(prefs.zoom - 0.1); e.preventDefault(); }
    else if (input.key === '0') { definirZoom(1); e.preventDefault(); }
  });

  // O login com Google/Facebook/Apple abre um popup que devolve o resultado
  // para a janela que o abriu (window.opener). Se ele for parar no navegador
  // padrão, a confirmação acontece lá e nunca chega aqui. Por isso esses
  // popups abrem como janelinha do próprio app, na mesma sessão. O resto
  // segue para o navegador padrão.
  janela.webContents.setWindowOpenHandler(({ url }) => {
    let host = '';
    try { host = new URL(url).hostname; } catch { /* about:blank etc. */ }
    if (!host || DOMINIOS_DE_LOGIN.test(host)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 500,
          height: 680,
          parent: janela,
          alwaysOnTop: true,
          autoHideMenuBar: true,
          title: 'Entrar',
          backgroundColor: '#ffffff',
          webPreferences: { partition: PARTICAO, contextIsolation: true, nodeIntegration: false },
        },
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  janela.webContents.on('did-create-window', (filho, { url }) => {
    log('popup aberto:', semQuery(url));
    const wc = filho.webContents;
    wc.on('did-navigate', (_e, u) => log('popup navegou:', semQuery(u)));
    wc.on('did-fail-load', (_e, codigo, desc, u) => log('popup falhou:', codigo, desc, semQuery(u)));
    wc.on('console-message', (e) => {
      if (e.level === 'error' || e.level === 'warning') log('popup console:', String(e.message).slice(0, 200));
    });
    filho.on('closed', () => log('popup fechado'));
  });
  janela.webContents.on('console-message', (e) => {
    const relevante = process.env.XF_DEBUG
      ? e.level === 'error' || e.level === 'warning'
      : e.level === 'error' && /gsi|google|login|auth|COOP|opener/i.test(String(e.message));
    if (relevante) log('página console:', String(e.message).replace(/\S+@\S+/g, '[email]').slice(0, 300));
  });

  // Durante a partida o Duolingo pede "sair da página?" (beforeunload). Numa
  // janela sem caixa de diálogo isso só trava a saída e o recarregar, então
  // o app libera. A partida continua no servidor e volta ao reabrir.
  janela.webContents.on('will-prevent-unload', (e) => e.preventDefault());

  // Minimizar vira bolha (como no POP-UP)
  janela.on('minimize', () => {
    if (saindo) return;
    entrarBolha();
  });

  // Fechar = esconder na bandeja
  janela.on('close', (e) => {
    if (!saindo) { e.preventDefault(); janela.hide(); }
  });
  janela.on('resize', salvarConfig);
  janela.on('move', salvarConfig);
}

// ===== Mostrar / ocultar =====
function mostrar() {
  if (!janela || janela.isDestroyed()) return;
  esconderBolha();
  if (janela.isMinimized()) janela.restore();
  janela.show();
  janela.focus();
}

// ===== Modo bolha =====
// Mesmo esquema do POP-UP: ao minimizar, a janela some e fica uma bolha
// redonda (um cavalo claro em fundo escuro), sempre no topo. Clicar traz a
// janela de volta; arrastar move a bolha, que lembra onde ficou. Um pontinho
// verde acende quando é a sua vez numa partida.
// Sem posição salva, a bolha nasce no canto do monitor onde a janela está.
function cantoInferiorDireito({ width, height }, margem = 24) {
  const tela = janela && !janela.isDestroyed()
    ? screen.getDisplayMatching(janela.getBounds())
    : screen.getPrimaryDisplay();
  const a = tela.workArea;
  return { x: a.x + a.width - width - margem, y: a.y + a.height - height - margem };
}

function criarBolha() {
  const salva = prefs.bolha;
  const posicao = salva && posicaoValida(salva.x, salva.y)
    ? salva
    : cantoInferiorDireito({ width: TAMANHO_BOLHA, height: TAMANHO_BOLHA });

  bolha = new BrowserWindow({
    ...posicao,
    width: TAMANHO_BOLHA,
    height: TAMANHO_BOLHA,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    show: false,
    title: NOME,
    webPreferences: {
      preload: path.join(__dirname, 'preload-bolha.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // 'screen-saver' é o nível mais alto: com 'floating' a bolha ficava atrás
  // do overlay da Ferramenta de Captura (Win+Shift+S) no POP-UP.
  bolha.setAlwaysOnTop(true, 'screen-saver');

  // O Windows minimiza janelas topmost quando um overlay de tela cheia
  // assume; a bolha não tem botão de minimizar, então isso só vem do SO.
  bolha.on('minimize', () => {
    if (!bolhaDesejada || bolha.isDestroyed()) return;
    bolha.restore();
    bolha.showInactive();
  });

  // No Windows, janela transparente só aparece de fato depois do
  // ready-to-show: mostrar antes disso não faz nada.
  bolha.once('ready-to-show', () => {
    if (bolhaDesejada && !bolha.isDestroyed()) bolha.showInactive();
  });

  bolha.loadFile(path.join(__dirname, 'bolha.html'));
  bolha.webContents.on('did-finish-load', () => {
    bolha.webContents.send('bolha:estado', { suaVez });
  });
  bolha.on('close', (e) => { if (!saindo) e.preventDefault(); });

  // A posição é gravada pelo evento da janela, não pelo pointerup do
  // arraste: se o ponteiro escapa da bolha o pointerup não chega.
  bolha.on('moved', () => {
    if (bolha.isDestroyed()) return;
    const [x, y] = bolha.getPosition();
    prefs.bolha = { x, y };
    salvarConfig();
  });
}

function mostrarBolha() {
  bolhaDesejada = true;
  if (!bolha || bolha.isDestroyed()) {
    criarBolha(); // aparece sozinha no ready-to-show
    return;
  }
  bolha.showInactive(); // não rouba o foco de onde você está
  bolha.setAlwaysOnTop(true, 'screen-saver');
}

function esconderBolha() {
  bolhaDesejada = false;
  if (bolha && !bolha.isDestroyed()) bolha.hide();
}

function entrarBolha() {
  if (janela && !janela.isDestroyed()) janela.hide();
  mostrarBolha();
}

function atualizarSuaVez(valor) {
  if (valor === suaVez) return;
  suaVez = valor;
  if (bolha && !bolha.isDestroyed()) bolha.webContents.send('bolha:estado', { suaVez });
}

// Rede de segurança: overlays do sistema (captura de tela, UAC, projeção)
// conseguem esconder ou rebaixar a bolha sem avisar. Aqui ela volta.
function iniciarVigiaBolha() {
  clearInterval(vigiaBolha);
  vigiaBolha = setInterval(() => {
    if (!bolhaDesejada || !bolha || bolha.isDestroyed()) return;
    if (bolha.isMinimized()) bolha.restore();
    if (!bolha.isVisible()) bolha.showInactive();
    if (!bolha.isAlwaysOnTop()) bolha.setAlwaysOnTop(true, 'screen-saver');
  }, 1500);
}

const daBolha = (e) => bolha && !bolha.isDestroyed() && e.sender === bolha.webContents;

ipcMain.on('bolha:expandir', (e) => { if (daBolha(e)) mostrar(); });

ipcMain.on('bolha:mover', (e, dx, dy) => {
  if (!daBolha(e)) return;
  const [x, y] = bolha.getPosition();
  const ddx = Number.isFinite(Number(dx)) ? Number(dx) : 0;
  const ddy = Number.isFinite(Number(dy)) ? Number(dy) : 0;
  bolha.setPosition(Math.round(x + ddx), Math.round(y + ddy));
});

ipcMain.on('bolha:fixar-posicao', (e) => {
  if (!daBolha(e)) return;
  const [x, y] = bolha.getPosition();
  prefs.bolha = { x, y };
  salvarConfig();
});

function alternar() {
  if (!janela || janela.isDestroyed()) return;
  if (janela.isVisible() && janela.isFocused()) janela.hide();
  else mostrar();
}

// ===== Bandeja =====
function menuBandeja() {
  const zoom = (v) => ({
    label: `${Math.round(v * 100)}%`,
    type: 'radio',
    checked: Math.abs((prefs.zoom ?? 1) - v) < 0.01,
    click: () => definirZoom(v),
  });
  const opacidade = (v) => ({
    label: `${Math.round(v * 100)}%`,
    type: 'radio',
    checked: Math.abs((prefs.opacidade ?? 1) - v) < 0.01,
    click: () => { prefs.opacidade = v; janela.setOpacity(v); salvarConfig(); },
  });

  return Menu.buildFromTemplate([
    { label: 'Mostrar / ocultar', accelerator: 'Ctrl+Alt+X', click: alternar },
    { label: 'Virar bolha', click: entrarBolha },
    { label: 'Voltar aos 3 botões', click: () => { mostrar(); janela.loadURL(URL_XADREZ, { userAgent: USER_AGENT }); } },
    { type: 'separator' },
    {
      label: 'Sempre no topo',
      type: 'checkbox',
      checked: janela.isAlwaysOnTop(),
      click: (item) => { janela.setAlwaysOnTop(item.checked, 'floating'); salvarConfig(); },
    },
    {
      label: 'Modo foco (só botões e tabuleiro)',
      type: 'checkbox',
      checked: prefs.foco,
      click: (item) => { prefs.foco = item.checked; enviarConfig(); salvarConfig(); },
    },
    {
      label: 'Painel do treinador',
      type: 'checkbox',
      checked: prefs.painel,
      click: (item) => { prefs.painel = item.checked; enviarConfig(); salvarConfig(); },
    },
    {
      label: 'Mostrar o melhor lance (só contra o Óscar)',
      type: 'checkbox',
      checked: prefs.dicas,
      click: (item) => { prefs.dicas = item.checked; enviarConfig(); salvarConfig(); },
    },
    { label: 'Tamanho', submenu: [0.6, 0.7, 0.8, 0.9, 1].map(zoom) },
    { label: 'Opacidade', submenu: [1, 0.9, 0.8, 0.7, 0.6, 0.5].map(opacidade) },
    { type: 'separator' },
    {
      label: 'Análise da IA no fim da partida',
      type: 'checkbox',
      checked: prefs.explicacao,
      click: (item) => { prefs.explicacao = item.checked; salvarConfig(); },
    },
    {
      label: 'IA também a cada lance (gasta muitos pedidos)',
      type: 'checkbox',
      checked: prefs.iaAoVivo,
      click: (item) => { prefs.iaAoVivo = item.checked; salvarConfig(); },
    },
    { label: 'Chave da IA (Gemini ou Claude)…', click: () => abrirJanelaChave() },
    { type: 'separator' },
    { label: 'Abrir pasta de dados', click: () => shell.openPath(app.getPath('userData')) },
    { label: 'Abrir pasta do backup', click: () => { if (backup) backup.copiar(); shell.openPath(pastaBackup()); } },
    { label: 'Recarregar', click: () => janela.webContents.reload() },
    { label: 'Ferramentas do desenvolvedor', click: () => janela.webContents.toggleDevTools() },
    { type: 'separator' },
    { label: 'Sair', click: () => { saindo = true; app.quit(); } },
  ]);
}

function criarBandeja() {
  const icone = nativeImage
    .createFromPath(path.join(__dirname, 'icon.png'))
    .resize({ width: 16, height: 16 });

  tray = new Tray(icone);
  tray.setToolTip(NOME);
  tray.on('click', alternar);
  tray.on('right-click', () => tray.popUpContextMenu(menuBandeja()));
}

// ===== Ciclo de vida =====
app.whenReady().then(() => {
  app.setAppUserModelId('com.gui.xadrez-flutuante');
  // Primeiro o backup: se a pasta de dados perdeu algo, volta antes de ler.
  backup = new Backup(app.getPath('userData'), pastaBackup(), log);
  backup.restaurar();
  backup.copiar();
  lerConfig();
  carregarIdsSalvos();
  nativeTheme.themeSource = 'dark';

  criarJanela();
  criarBandeja();
  iniciarVigiaBolha();
  atualizarPerfil();
  // Espera o app abrir antes de ocupar o Stockfish com partidas antigas.
  setTimeout(() => { completarAnalisesAntigas(); }, 8000);

  if (!globalShortcut.register(ATALHO, alternar)) {
    console.warn(`Atalho ${ATALHO} já está em uso por outro programa.`);
  }
});

app.on('before-quit', () => { saindo = true; });
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  motor.encerrar();
  if (timerSalvar) { // preferências que ainda iam ser gravadas
    clearTimeout(timerSalvar);
    try { fs.writeFileSync(arquivoConfig(), JSON.stringify(prefs, null, 2)); } catch { /* segue */ }
  }
  if (backup) backup.copiar();
});
app.on('window-all-closed', () => { /* mantém rodando na bandeja */ });
