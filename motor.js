// Stockfish rodando num processo à parte, falando UCI por stdin/stdout.
//
// Usa a versão "lite single" do pacote npm stockfish (WASM, ~2 MB, sem
// threads): forte o bastante para ensinar e leve para empacotar. O processo é
// o próprio executável do Electron em modo Node (ELECTRON_RUN_AS_NODE), então
// não precisa de Node instalado na máquina.
//
// As análises entram numa fila e rodam uma por vez. Um pedido pode ser
// "descartável": se outro pedido chegar antes de ele começar, ele sai da fila
// (é o caso da sugestão de uma posição que já mudou).
const { spawn } = require('child_process');
const path = require('path');

const MOTOR = path.join(__dirname, 'node_modules', 'stockfish', 'bin', 'stockfish-19-lite-single.js')
  .replace('app.asar', 'app.asar.unpacked');

class Motor {
  constructor() {
    this.fila = [];
    this.atual = null;
    this.proc = null;
    this.buffer = '';
  }

  iniciar() {
    if (this.proc) return;
    this.proc = spawn(process.execPath, [MOTOR], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this.receber(d));
    this.proc.on('exit', () => {
      this.proc = null;
      if (this.atual) { this.atual.falhou(new Error('motor encerrou')); this.atual = null; }
    });
    this.enviar('uci');
    this.enviar('setoption name Hash value 32');
    this.enviar('isready');
  }

  enviar(linha) {
    if (this.proc) this.proc.stdin.write(linha + '\n');
  }

  // Analisa uma posição. Devolve { melhor, linhas: [{ pv, cp, mate }] },
  // com a nota do ponto de vista de quem joga na posição.
  analisar(fen, { ms = 800, linhas = 1, descartavel = false } = {}) {
    this.iniciar();
    if (descartavel) {
      // Pedidos descartados respondem null, para ninguém ficar esperando.
      for (const p of this.fila) if (p.descartavel) p.ok(null);
      this.fila = this.fila.filter((p) => !p.descartavel);
    }
    return new Promise((ok, falhou) => {
      this.fila.push({ fen, ms, linhas, descartavel, ok, falhou, resultado: [] });
      this.proximo();
    });
  }

  proximo() {
    if (this.atual || !this.fila.length || !this.proc) return;
    this.atual = this.fila.shift();
    const p = this.atual;
    this.enviar(`setoption name MultiPV value ${p.linhas}`);
    this.enviar(`position fen ${p.fen}`);
    this.enviar(`go movetime ${p.ms}`);
  }

  receber(dados) {
    this.buffer += dados;
    let fim;
    while ((fim = this.buffer.indexOf('\n')) >= 0) {
      const linha = this.buffer.slice(0, fim).trim();
      this.buffer = this.buffer.slice(fim + 1);
      this.linha(linha);
    }
  }

  linha(l) {
    const p = this.atual;
    if (!p) return;
    if (l.startsWith('info ') && l.includes(' pv ')) {
      const n = Number((l.match(/ multipv (\d+)/) || [])[1] || 1);
      const cp = l.match(/ score cp (-?\d+)/);
      const mate = l.match(/ score mate (-?\d+)/);
      const pv = l.split(' pv ')[1].trim().split(/\s+/);
      p.resultado[n - 1] = {
        pv,
        cp: cp ? Number(cp[1]) : null,
        mate: mate ? Number(mate[1]) : null,
      };
    } else if (l.startsWith('bestmove')) {
      this.atual = null;
      const melhor = l.split(/\s+/)[1];
      p.ok({ melhor: melhor === '(none)' ? null : melhor, linhas: p.resultado.filter(Boolean) });
      this.proximo();
    }
  }

  encerrar() {
    if (!this.proc) return;
    this.enviar('quit');
    const proc = this.proc;
    setTimeout(() => { try { proc.kill(); } catch {} }, 500);
    this.proc = null;
  }
}

module.exports = { Motor };
