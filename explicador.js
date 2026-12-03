// Fase 3: uma IA explica, em português, o lance que o Stockfish escolheu (ou
// por que o seu lance foi pior). Funciona com o Gemini (plano gratuito do
// Google AI Studio) ou com o Claude (API paga da Anthropic): usa a chave que
// você salvou por último.
//
// A IA não calcula xadrez aqui: recebe a posição, a linha do motor e os
// fatos já conferidos pelo chess.js (peças atacadas, capturas, xeques) e
// transforma isso numa explicação curta de treinador. A instrução proíbe
// inventar variantes que não estejam nos dados, porque é aí que um modelo de
// linguagem erra em xadrez.
const AnthropicSdk = require('@anthropic-ai/sdk');
const { GoogleGenAI, ApiError: GeminiApiError } = require('@google/genai');

const Anthropic = AnthropicSdk.default || AnthropicSdk;

const MODELO_CLAUDE = 'claude-opus-5-5';
// Apelido do Google para o Flash estável mais recente. Se um dia sumir, o app
// procura o Flash mais novo na lista de modelos da sua chave.
const MODELO_GEMINI = 'gemini-flash-latest';

const NOMES = { claude: 'Claude', gemini: 'Gemini' };

const SISTEMA = `Você é um treinador de xadrez paciente, falando com um aluno brasileiro que está aprendendo enquanto joga contra um bot no Duolingo.

Você recebe a posição e a análise de um motor de xadrez (Stockfish) já calculada, além de fatos conferidos sobre a posição. Sua tarefa é explicar a ideia de forma que o aluno entenda e consiga repetir o raciocínio em outras partidas.

Regras:
- Responda em português do Brasil, em texto corrido curto, sem títulos, listas ou markdown, respeitando o tamanho pedido na mensagem (cabe numa janela pequena).
- Use só o que está nos dados. Não invente lances, variantes, ameaças ou capturas que não apareçam na linha do motor ou nos fatos. Se algo não estiver claro nos dados, fale da ideia geral (atividade das peças, segurança do rei, centro, estrutura de peões) em vez de citar lances.
- Cite casas e peças pelo nome em português (cavalo em f3, bispo de c4). A notação usa R rei, D dama, T torre, B bispo, C cavalo.
- Fale com o aluno na segunda pessoa ("você").
- Ensine o princípio por trás do lance, não só o que ele faz.`;

// ===== Claude =====
class ProvedorClaude {
  constructor(chave) {
    this.cliente = new Anthropic({ apiKey: chave });
  }

  async pedir(pedido) {
    const resposta = await this.cliente.beta.messages.create({
      model: MODELO_CLAUDE,
      max_tokens: 2000,
      // Explicação curta: esforço baixo responde mais rápido, e a qualidade
      // aqui depende mais dos dados do motor que do raciocínio.
      output_config: { effort: 'low' },
      // Se o Claude Opus 5.5 recusar por engano, a API tenta outro modelo.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SISTEMA,
      messages: [{ role: 'user', content: pedido }],
    });
    if (resposta.stop_reason === 'refusal') return { erro: 'O Claude não respondeu a este pedido.' };
    const texto = resposta.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    return texto ? { texto } : { erro: 'Resposta vazia do Claude.' };
  }

  erro(e) {
    if (e instanceof Anthropic.AuthenticationError) return 'Chave do Claude inválida. Troque em "Chave da IA…" na bandeja.';
    if (e instanceof Anthropic.PermissionDeniedError) return 'A chave não tem permissão para usar o Claude.';
    if (e instanceof Anthropic.RateLimitError) return 'Limite de uso da API do Claude atingido; tente de novo em instantes.';
    if (e instanceof Anthropic.APIConnectionError) return 'Sem conexão com a API do Claude.';
    if (e instanceof Anthropic.APIError) {
      if (e.status === 402 || /credit|billing/i.test(e.message)) return 'Sem créditos na conta da API do Claude.';
      return `Erro da API do Claude (${e.status || 'sem código'}).`;
    }
    return null;
  }
}

// ===== Gemini =====
class ProvedorGemini {
  constructor(chave) {
    this.ai = new GoogleGenAI({ apiKey: chave });
    this.modelo = MODELO_GEMINI;
  }

  async gerar(pedido) {
    const r = await this.ai.models.generateContent({
      model: this.modelo,
      contents: pedido,
      config: {
        systemInstruction: SISTEMA,
        // Folga para o raciocínio interno do modelo, que também conta aqui.
        maxOutputTokens: 2048,
      },
    });
    const texto = (r.text || '').trim();
    return texto ? { texto } : { erro: 'O Gemini não devolveu texto (pode ter bloqueado a resposta).' };
  }

  async pedir(pedido) {
    // 500/503 do Google costumam ser sobrecarga passageira: tenta de novo
    // duas vezes, com uma pausa crescente.
    const esperas = [1500, 4000];
    for (let tentativa = 0; ; tentativa++) {
      try {
        return await this.gerar(pedido);
      } catch (e) {
        // Apelido indisponível: escolhe o Flash estável mais novo da lista.
        if (e instanceof GeminiApiError && e.status === 404 && this.modelo === MODELO_GEMINI) {
          this.modelo = await this.escolherModelo();
          if (this.modelo) continue;
        }
        const passageiro = e instanceof GeminiApiError && [500, 502, 503, 504].includes(e.status);
        if (!passageiro || tentativa >= esperas.length) throw e;
        await new Promise((ok) => setTimeout(ok, esperas[tentativa]));
      }
    }
  }

  async escolherModelo() {
    const candidatos = [];
    const pagina = await this.ai.models.list();
    for await (const m of pagina) {
      const nome = String(m.name || '').replace(/^models\//, '');
      const gera = !m.supportedActions || m.supportedActions.includes('generateContent');
      if (gera && /^gemini-[\d.]+-flash$/.test(nome)) candidatos.push(nome);
    }
    const versao = (n) => Number(n.match(/gemini-([\d.]+)/)[1]);
    candidatos.sort((a, b) => versao(b) - versao(a));
    return candidatos[0] || null;
  }

  erro(e) {
    if (!(e instanceof GeminiApiError)) return null;
    const msg = String(e.message || '');
    if (/API key not valid|API_KEY_INVALID/i.test(msg) || e.status === 401) return 'Chave do Gemini inválida. Troque em "Chave da IA…" na bandeja.';
    if (e.status === 403) return 'A chave não tem permissão para usar o Gemini.';
    if (e.status === 429) return 'Limite gratuito do Gemini atingido; espere um pouco (ou até amanhã, se for o limite diário).';
    if (e.status === 404) return 'Nenhum modelo Flash do Gemini disponível para esta chave.';
    if ([500, 502, 503, 504].includes(e.status)) return 'O Gemini está sobrecarregado agora; a próxima explicação tenta de novo.';
    return `Erro da API do Gemini (${e.status || 'sem código'}).`;
  }
}

const PROVEDORES = { claude: ProvedorClaude, gemini: ProvedorGemini };

class Explicador {
  // obterConfig(): { provedor: 'gemini'|'claude'|null, chave: string|null }.
  constructor(obterConfig) {
    this.obterConfig = obterConfig;
    this.atual = null; // { provedor, chave, instancia }
    this.cache = new Map();
  }

  provedor() {
    const c = this.obterConfig();
    return c && c.chave && PROVEDORES[c.provedor] ? c.provedor : null;
  }

  temChave() {
    return !!this.provedor();
  }

  nome() {
    return NOMES[this.provedor()] || 'IA';
  }

  instancia() {
    const c = this.obterConfig();
    if (!this.atual || this.atual.provedor !== c.provedor || this.atual.chave !== c.chave) {
      this.atual = { provedor: c.provedor, chave: c.chave, instancia: new PROVEDORES[c.provedor](c.chave) };
      this.cache.clear();
    }
    return this.atual.instancia;
  }

  // Devolve { texto } ou { erro }. O mesmo pedido é respondido do cache.
  explicar(pedido) {
    if (!this.temChave()) return Promise.resolve({ erro: 'Nenhuma chave de IA configurada.' });
    const inst = this.instancia();
    let p = this.cache.get(pedido);
    if (!p) {
      p = inst.pedir(pedido).catch((e) => ({ erro: inst.erro(e) || `Não consegui pedir a explicação ao ${this.nome()}.` }));
      this.cache.set(pedido, p);
      if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value);
      // Erros não ficam no cache: a próxima tentativa pode dar certo.
      p.then((r) => { if (r.erro) this.cache.delete(pedido); });
    }
    return p;
  }
}

module.exports = { Explicador, MODELO_CLAUDE, MODELO_GEMINI, NOMES };
