const {contextBridge,ipcRenderer}=require('electron')
contextBridge.exposeInMainWorld('demoInput',Object.freeze({onPlan(callback){if(typeof callback!=='function')throw Error('callback required');ipcRenderer.once('fixture-plan',(_event,bytes)=>callback(bytes))}}))
