// Ponte entre a bolha e o processo principal (mesmo esquema do POP-UP).
// contextIsolation fica ligada: a página não enxerga Node, só estes métodos.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bolhaAPI', {
  /** Traz a janela do xadrez de volta e esconde a bolha. */
  expandir: () => ipcRenderer.send('bolha:expandir'),

  /** Desloca a bolha em (dx, dy) pixels de tela. */
  mover: (dx, dy) => ipcRenderer.send('bolha:mover', dx, dy),

  /** Grava a posição atual para a bolha voltar no mesmo canto. */
  fixarPosicao: () => ipcRenderer.send('bolha:fixar-posicao'),

  /** Recebe { suaVez } para o pontinho verde. */
  aoMudarEstado: (cb) => ipcRenderer.on('bolha:estado', (_e, estado) => cb(estado)),
});
