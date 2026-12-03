// Preload da janelinha "Chave da IA": só expõe consultar, salvar e escolher.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chave', {
  status: () => ipcRenderer.invoke('xf:chave:status'),
  salvar: (provedor, valor) => ipcRenderer.invoke('xf:chave:salvar', provedor, valor),
  usar: (provedor) => ipcRenderer.invoke('xf:chave:usar', provedor),
});
