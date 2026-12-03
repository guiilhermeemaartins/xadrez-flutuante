// Backup das partidas, análises e preferências fora do AppData.
//
// Em 03/12/2026 a pasta de dados (%APPDATA%\xadrez-flutuante) sumiu inteira
// sem explicação. Agora uma cópia fica em Documentos\Xadrez (backup):
//  - a cada gravação (com alguns segundos de folga) e ao sair, a cópia é
//    atualizada; os .jsonl viram a UNIÃO do que já estava no backup com o que
//    está no app, então o backup nunca encolhe;
//  - ao abrir, o que falta no app volta do backup (arquivo inteiro, se sumiu;
//    ou só as linhas cujo id o app não tem).
// O login fica de fora (é do Chromium) e as chaves da IA também: são cifradas
// para este usuário do Windows e é fácil colar de novo.
const fs = require('fs');
const path = require('path');

const JSONL = ['partidas.jsonl', 'analises.jsonl'];
const SIMPLES = ['janela.json'];

function lerLinhas(arquivo) {
  try {
    return fs.readFileSync(arquivo, 'utf8').split('\n').filter((l) => l.trim());
  } catch {
    return null; // não existe
  }
}

function idDaLinha(linha) {
  try { return JSON.parse(linha).id || null; } catch { return null; }
}

// Linhas de `extra` que não estão em `base` (por id; sem id, pelo texto).
function linhasQueFaltam(base, extra) {
  const ids = new Set();
  const textos = new Set(base);
  for (const l of base) { const id = idDaLinha(l); if (id) ids.add(id); }
  return extra.filter((l) => {
    const id = idDaLinha(l);
    return id ? !ids.has(id) : !textos.has(l);
  });
}

// Grava por inteiro sem deixar arquivo pela metade se algo falhar no meio.
function gravarInteiro(arquivo, conteudo) {
  const tmp = arquivo + '.tmp';
  fs.writeFileSync(tmp, conteudo);
  fs.renameSync(tmp, arquivo);
}

class Backup {
  constructor(pastaDados, pastaBackup, log = () => {}) {
    this.dados = pastaDados;
    this.pasta = pastaBackup;
    this.log = log;
    this.timer = null;
  }

  // Ao abrir, antes de o app ler qualquer arquivo.
  restaurar() {
    const voltou = [];
    try {
      if (!fs.existsSync(this.pasta)) return voltou;
      fs.mkdirSync(this.dados, { recursive: true });
      for (const nome of [...JSONL, ...SIMPLES]) {
        const doBackup = path.join(this.pasta, nome);
        const noApp = path.join(this.dados, nome);
        if (!fs.existsSync(doBackup)) continue;
        if (!fs.existsSync(noApp)) {
          fs.copyFileSync(doBackup, noApp);
          voltou.push(`${nome} (inteiro)`);
          continue;
        }
        if (!JSONL.includes(nome)) continue;
        const faltam = linhasQueFaltam(lerLinhas(noApp) || [], lerLinhas(doBackup) || []);
        if (faltam.length) {
          fs.appendFileSync(noApp, faltam.join('\n') + '\n');
          voltou.push(`${nome} (+${faltam.length})`);
        }
      }
    } catch (e) {
      this.log('backup: não consegui restaurar:', e.message);
    }
    if (voltou.length) this.log('backup: restaurado', voltou.join(', '));
    return voltou;
  }

  // Atualiza a cópia agora.
  copiar() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      fs.mkdirSync(this.pasta, { recursive: true });
      for (const nome of JSONL) {
        const doApp = lerLinhas(path.join(this.dados, nome));
        if (!doApp) continue;
        const destino = path.join(this.pasta, nome);
        const antigas = lerLinhas(destino) || [];
        // O que só existe no backup continua lá (o app pode ter perdido).
        const tudo = [...doApp, ...linhasQueFaltam(doApp, antigas)];
        if (antigas.length === tudo.length && fs.existsSync(destino)) {
          if (linhasQueFaltam(antigas, tudo).length === 0) continue; // nada novo
        }
        gravarInteiro(destino, tudo.join('\n') + '\n');
      }
      for (const nome of SIMPLES) {
        const origem = path.join(this.dados, nome);
        if (fs.existsSync(origem)) gravarInteiro(path.join(this.pasta, nome), fs.readFileSync(origem));
      }
      return true;
    } catch (e) {
      this.log('backup: não consegui copiar:', e.message);
      return false;
    }
  }

  // Depois de cada gravação: junta várias numa cópia só.
  agendar(ms = 10000) {
    if (this.timer) return;
    this.timer = setTimeout(() => this.copiar(), ms);
  }
}

module.exports = { Backup, linhasQueFaltam };
