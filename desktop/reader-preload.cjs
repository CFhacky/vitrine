// Sandboxed Electron preload for the offline disk reader window.
// Matches the OfflineReaderView fixture contract with no filesystem paths exposed.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("closeReaderSession", () => ipcRenderer.send("reader:close"));
const snapshot = ipcRenderer.sendSync("reader:snapshot");
contextBridge.exposeInMainWorld("fixturePages", snapshot.pages);
contextBridge.exposeInMainWorld("fixtureStart", snapshot.start);
contextBridge.exposeInMainWorld("fixtureReadOnly", snapshot.readOnly);
contextBridge.exposeInMainWorld("fixtureShown", (...args) => {
  if (args.length === 1 && Number.isSafeInteger(args[0])) return ipcRenderer.invoke("reader:shown", args[0]);
  return false;
});
contextBridge.exposeInMainWorld("cancelFixtureRead", (...args) => {
  if (!args.length) ipcRenderer.send("reader:cancelRead");
});
contextBridge.exposeInMainWorld("readFixturePage", (...args) =>
  args.length === 1 && Number.isSafeInteger(args[0]) ? ipcRenderer.invoke("reader:readPage", args[0]) : null,
);
