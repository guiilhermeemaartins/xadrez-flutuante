// Gera icon.png: o peão verde do logo (o mesmo de bolha.html) num quadrado
// escuro de cantos arredondados. Rode com `npm run icone` se quiser ajustar.
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const TAM = 256;
const FUNDO = [19, 31, 36];     // #131f24, o fundo da bolha
const BORDA = [55, 70, 79];     // #37464f, o contorno da bolha
const PECA = [88, 204, 2];      // #58cc02, o verde do peão
const MARGEM = 12;
const RAIO = 52;
const ESPESSURA_BORDA = 6;
const AMOSTRAS = 4;             // supersampling p/ suavizar as bordas

// distância assinada até um retângulo de cantos arredondados
function distRetangulo(px, py, cx, cy, larg, alt, raio) {
  const dx = Math.max(Math.abs(px - cx) - (larg / 2 - raio), 0);
  const dy = Math.max(Math.abs(py - cy) - (alt / 2 - raio), 0);
  return Math.hypot(dx, dy) - raio;
}

// ---- o peão, nas coordenadas do viewBox 24x24 do SVG da bolha ----
// Corpo: M10 12.6 h4 c.1 2.4 .9 4.2 2.3 5.6 H7.7 c1.4-1.4 2.2-3.2 2.3-5.6 z
function bezier(p0, p1, p2, p3, n) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    pts.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return pts;
}
const corpo = [
  ...bezier([14, 12.6], [14.1, 15], [14.9, 16.8], [16.3, 18.2], 24),
  ...bezier([7.7, 18.2], [9.1, 16.8], [9.9, 15], [10, 12.6], 24),
];
function dentroPoligono(x, y, pts) {
  let dentro = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) dentro = !dentro;
  }
  return dentro;
}
const retArred = (x, y, rx, ry, w, h, r) => distRetangulo(x, y, rx + w / 2, ry + h / 2, w, h, r) <= 0;
const dentroPeao = (u, v) =>
  Math.hypot(u - 12, v - 6.3) <= 3.3 ||
  retArred(u, v, 8.6, 10.2, 6.8, 1.9, 0.95) ||
  dentroPoligono(u, v, corpo) ||
  retArred(u, v, 6, 18.6, 12, 2.6, 1.3);

// O peão ocupa y 3..21.2 no viewBox; aqui ele vai ocupar ~70% da altura.
const ESCALA = (TAM * 0.70) / 18.2;
const paraViewBox = (x, y) => [12 + (x - TAM / 2) / ESCALA, 12.1 + (y - TAM / 2) / ESCALA];

const lado = TAM - 2 * MARGEM;
// Cor e cobertura de um ponto; null fora do quadrado.
function amostra(x, y) {
  const d = distRetangulo(x, y, TAM / 2, TAM / 2, lado, lado, RAIO);
  if (d > 0) return null;
  if (d > -ESPESSURA_BORDA) return BORDA;
  const [u, v] = paraViewBox(x, y);
  return dentroPeao(u, v) ? PECA : FUNDO;
}

// ---- monta os pixels RGBA ----
const bruto = Buffer.alloc(TAM * (TAM * 4 + 1)); // +1 byte de filtro por linha
const N = AMOSTRAS * AMOSTRAS;
for (let y = 0; y < TAM; y++) {
  const base = y * (TAM * 4 + 1);
  bruto[base] = 0; // filtro "none"
  for (let x = 0; x < TAM; x++) {
    let cobertura = 0;
    const soma = [0, 0, 0];
    for (let sy = 0; sy < AMOSTRAS; sy++)
      for (let sx = 0; sx < AMOSTRAS; sx++) {
        const cor = amostra(x + (sx + 0.5) / AMOSTRAS, y + (sy + 0.5) / AMOSTRAS);
        if (!cor) continue;
        cobertura++;
        soma[0] += cor[0]; soma[1] += cor[1]; soma[2] += cor[2];
      }
    const p = base + 1 + x * 4;
    if (cobertura) {
      bruto[p] = Math.round(soma[0] / cobertura);
      bruto[p + 1] = Math.round(soma[1] / cobertura);
      bruto[p + 2] = Math.round(soma[2] / cobertura);
    }
    bruto[p + 3] = Math.round((cobertura / N) * 255);
  }
}

// ---- escreve o PNG ----
const tabelaCrc = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (const b of buf) c = tabelaCrc[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pedaco(tipo, dados) {
  const corpo = Buffer.concat([Buffer.from(tipo, 'ascii'), dados]);
  const tamanho = Buffer.alloc(4); tamanho.writeUInt32BE(dados.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(corpo));
  return Buffer.concat([tamanho, corpo, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(TAM, 0); ihdr.writeUInt32BE(TAM, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8 bits, RGBA

const destino = path.join(__dirname, 'icon.png');
fs.writeFileSync(destino, Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pedaco('IHDR', ihdr),
  pedaco('IDAT', zlib.deflateSync(bruto, { level: 9 })),
  pedaco('IEND', Buffer.alloc(0)),
]));
console.log('icon.png gerado:', TAM + 'x' + TAM, fs.statSync(destino).size + ' bytes');
