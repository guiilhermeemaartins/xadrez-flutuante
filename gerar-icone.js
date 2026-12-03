// Gera icon.png: tabuleiro 4x4 em verde dentro de um quadrado arredondado.
// Rode com `npm run icone` se quiser ajustar cor ou formato.
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const TAM = 256;
const ESCURA = [88, 167, 0];    // casa escura
const CLARA = [215, 255, 184];  // casa clara
const MARGEM = 16;
const RAIO = 40;
const AMOSTRAS = 4;             // supersampling p/ suavizar as bordas

// distância assinada até um retângulo de cantos arredondados
function distRetangulo(px, py, cx, cy, larg, alt, raio) {
  const dx = Math.max(Math.abs(px - cx) - (larg / 2 - raio), 0);
  const dy = Math.max(Math.abs(py - cy) - (alt / 2 - raio), 0);
  return Math.hypot(dx, dy) - raio;
}

const lado = TAM - 2 * MARGEM;
const dentro = (x, y) => distRetangulo(x, y, TAM / 2, TAM / 2, lado, lado, RAIO) <= 0;
const corDe = (x, y) => {
  const col = Math.floor(((x - MARGEM) / lado) * 4);
  const lin = Math.floor(((y - MARGEM) / lado) * 4);
  return (col + lin) % 2 === 0 ? CLARA : ESCURA;
};

// ---- monta os pixels RGBA ----
const bruto = Buffer.alloc(TAM * (TAM * 4 + 1)); // +1 byte de filtro por linha
for (let y = 0; y < TAM; y++) {
  const base = y * (TAM * 4 + 1);
  bruto[base] = 0; // filtro "none"
  for (let x = 0; x < TAM; x++) {
    let cobertura = 0;
    for (let sy = 0; sy < AMOSTRAS; sy++)
      for (let sx = 0; sx < AMOSTRAS; sx++)
        if (dentro(x + (sx + 0.5) / AMOSTRAS, y + (sy + 0.5) / AMOSTRAS)) cobertura++;
    const cor = corDe(x + 0.5, y + 0.5);
    const p = base + 1 + x * 4;
    bruto[p] = cor[0]; bruto[p + 1] = cor[1]; bruto[p + 2] = cor[2];
    bruto[p + 3] = Math.round((cobertura / (AMOSTRAS * AMOSTRAS)) * 255);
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
