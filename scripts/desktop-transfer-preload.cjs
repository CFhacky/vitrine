// Sandboxed Electron preload. Only fixed status text crosses this boundary.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ipcRenderer } = require("electron");
window.addEventListener("DOMContentLoaded", () => {
  const live = document.querySelector("[role=status]");
  const stop = document.querySelector("button");
  ipcRenderer.on("status", (_event, text) => {
    if (!stop.disabled && typeof text === "string") live.textContent = text;
  });
  function reveal() {
    live.focus({ preventScroll: true });
    live.scrollIntoView({ block: "start" });
  }
  let done = false;
  ipcRenderer.on("finished", (_event, text) => {
    done = true;
    live.textContent = text;
    stop.textContent = "Close";
    stop.disabled = false;
    document.querySelector("main > p:not([role])").hidden = true;
    reveal();
  });
  stop.addEventListener("click", () => {
    if (done) return ipcRenderer.send("stop");
    stop.disabled = true;
    live.textContent = "Stopping after the current operation…";
    reveal();
    ipcRenderer.send("stop");
  });
});
