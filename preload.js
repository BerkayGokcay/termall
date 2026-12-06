const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  setLayout: layout => ipcRenderer.send('state:set', layout),
  spawn: opts => ipcRenderer.invoke('pty:spawn', opts),
  write: (id, data) => ipcRenderer.send('pty:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  kill: id => ipcRenderer.send('pty:kill', id),
  menu: () => ipcRenderer.send('menu'),
  aiSession: (cli, cwd, since) => ipcRenderer.invoke('ai:session', cli, cwd, since),
  aiList: cwd => ipcRenderer.invoke('ai:list', cwd),
  aiResume: (cli, id) => ipcRenderer.invoke('ai:resume', cli, id),
  listDir: dir => ipcRenderer.invoke('fs:list', dir),
  attention: (paneId, title, body) => ipcRenderer.send('attention', paneId, title, body),
  openUrl: url => ipcRenderer.invoke('open:url', url),
  openPath: p => ipcRenderer.invoke('fs:open', p),
  fsMenu: (path, dir) => ipcRenderer.invoke('fs:menu', { path, dir }),
  on: (channel, fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args)),
});
