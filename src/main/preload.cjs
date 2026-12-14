const { contextBridge, ipcRenderer } = require('electron');
const methods = [
  'authorTrial','copyAuthorQQ',
  'overview','detail','saveContact','deleteContact','preview','append','editMessage','memory',
  'profile','saveProfile','feedback','getConfig','saveConfig','testModel','generate','reflect','reminder',
  'knowledge','openSource','readImport','ocr','clip','exportData','clearAll',
  'mobileList','mobileStart','mobileStatus','mobileStop','mobileRestart','mobileInject','mobileFixtureState',
  'soulDirectory','soulOpenHistory','soulSuggest','soulSendHistory'
];
const bridge = Object.fromEntries(methods.map(name => [name, (input) => ipcRenderer.invoke('xingliao:' + name, input)]));
contextBridge.exposeInMainWorld('xingliao', bridge);
