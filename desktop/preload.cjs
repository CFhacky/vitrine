// Sandboxed Electron preload for the main Vitrine window.
// Only fixed actions and sanitized summaries cross this boundary — no raw paths.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("vitrineDesktop", {
  info: () => ipcRenderer.invoke("desktop:info"),
  pickCatalog: () => ipcRenderer.invoke("desktop:pickCatalog"),
  pickSource: () => ipcRenderer.invoke("desktop:pickSource"),
  importFolder: (mode) => ipcRenderer.invoke("desktop:importFolder", mode),
  stopCopy: () => ipcRenderer.invoke("desktop:stopCopy"),
  startWatch: (mode) => ipcRenderer.invoke("desktop:startWatch", mode),
  stopWatch: () => ipcRenderer.invoke("desktop:stopWatch"),
  verify: () => ipcRenderer.invoke("desktop:verify"),
  openReader: () => ipcRenderer.invoke("desktop:openReader"),
  exportBackup: () => ipcRenderer.invoke("desktop:exportBackup"),
  onStatus: (listener) => {
    if (typeof listener !== "function") return () => {};
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("desktop:status", handler);
    return () => ipcRenderer.removeListener("desktop:status", handler);
  },
});
