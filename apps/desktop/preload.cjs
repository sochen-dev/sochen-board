// The only bridge between the pages and the main process.
const { contextBridge, ipcRenderer } = require("electron");

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld("sochen", {
  state: call("state:get"),
  start: call("task:start"),
  answer: call("task:answer"),
  prompt: call("task:prompt"),
  enqueue: call("task:enqueue"),
  dequeue: call("task:dequeue"),
  sendNext: call("task:sendNext"),
  cancel: call("task:cancel"),
  close: call("task:close"),
  seen: call("task:seen"),
  openFolder: call("task:openFolder"),
  openIn: call("task:openIn"),
  run: call("task:run"),
  stopRun: call("task:stopRun"),
  openPreview: call("task:openPreview"),
  merge: call("task:merge"),
  discard: call("task:discard"),
  workflows: call("workflows:list"),
  startRun: call("run:start"),
  answerRun: call("run:answer"),
  cancelRun: call("run:cancel"),
  retryRun: call("run:retry"),
  pickRepo: call("repo:pick"),
  setSettings: call("settings:set"),
  refreshAgents: call("agents:refresh"),
  hooksPlan: call("hooks:plan"),
  hooksEnable: call("hooks:enable"),
  hooksDisable: call("hooks:disable"),
  dismissDigest: call("digest:dismiss"),
  panelHeight: (height) => ipcRenderer.send("panel:height", height),
  openFull: (focusId) => ipcRenderer.send("view:full", focusId),
  openPanel: (focusId) => ipcRenderer.send("view:panel", focusId),
  pillExpand: (open) => ipcRenderer.send("pill:expand", Boolean(open)),
  hidePanel: () => ipcRenderer.send("view:hidePanel"),
  quit: () => ipcRenderer.send("app:quit"),
  onState: (fn) => {
    const listener = (_e, state) => fn(state);
    ipcRenderer.on("state", listener);
    return () => ipcRenderer.removeListener("state", listener);
  },
  onFocus: (fn) => {
    const listener = (_e, id) => fn(id);
    ipcRenderer.on("focus", listener);
    return () => ipcRenderer.removeListener("focus", listener);
  },
});
