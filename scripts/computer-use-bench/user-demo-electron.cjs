const { app, BrowserWindow, session, protocol } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(process.argv[2] || '')
if (!/^g:\\tmp\\.+\\user-demo-[0-9a-f]{32}\\case-\d+$/i.test(root)) throw Error('invalid task root')
for (const [name, dir] of [['userData','user'], ['sessionData','session'], ['cache','cache'], ['temp','temp']]) {
  const target = path.join(root,dir); fs.mkdirSync(target,{recursive:true}); app.setPath(name,target)
}
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-component-update')
app.commandLine.appendSwitch('disable-sync')
app.commandLine.appendSwitch('disable-extensions')
app.commandLine.appendSwitch('no-proxy-server')
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
app.commandLine.appendSwitch('disk-cache-dir',path.join(root,'cache'))
protocol.registerSchemesAsPrivileged([{scheme:'fixture',privileges:{standard:true,secure:true}}])
const blocked=[]
app.whenReady().then(async()=>{
 const html=`<!doctype html><meta charset="utf-8"><style>button{display:inline-block;width:70px;height:32px}#fixture{padding:10px}</style><section id="fixture"></section><pre id="report">pending</pre>`
 const fixtureUrl='fixture://owned/index.html'
 const ses=session.fromPartition('fixture-'+process.pid,{cache:false})
 ses.protocol.handle('fixture',request=>request.url===fixtureUrl ? new Response(html,{headers:{'content-type':'text/html; charset=utf-8'}}) : new Response('',{status:404}))
 ses.webRequest.onBeforeRequest((details, callback)=>{if(details.url===fixtureUrl && details.resourceType==='mainFrame') return callback({cancel:false}); blocked.push(details.url);callback({cancel:true})})
 ses.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false))
 ses.setPermissionCheckHandler(()=>false)
 ses.on('will-download',event=>event.preventDefault())
 const win=new BrowserWindow({show:false,width:800,height:600,webPreferences:{offscreen:true,session:ses,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,preload:path.join(__dirname,'user-demo-preload.cjs')}})
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
 win.webContents.on('will-navigate',event=>event.preventDefault())
 win.webContents.on('will-redirect',event=>event.preventDefault())

 await win.loadURL(fixtureUrl)
 await win.webContents.executeJavaScript(fs.readFileSync(path.join(root,'web-bundle.js'),'utf8'),true)
 const plan=path.join(root,'plan.json');if(fs.statSync(plan).size>262144)throw Error('plan exceeds byte limit');win.webContents.send('fixture-plan',new Uint8Array(fs.readFileSync(plan)))
 let report='pending'
 for(let i=0;i<100 && report==='pending';i++){await new Promise(r=>setTimeout(r,100));report=await win.webContents.executeJavaScript("document.querySelector('#report').textContent")}
 const captureError=null // No screenshot: external plan content is never rendered into an image.
 const paths=Object.fromEntries(['userData','sessionData','cache','temp'].map(n=>[n,app.getPath(n)]))
 const output={report,blocked,paths,captureError,pageUrl:win.webContents.getURL(),nodeVisible:await win.webContents.executeJavaScript('typeof process')}
 fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(output,null,2),{flag:'wx'})
 win.destroy(); let parsed; try { parsed=JSON.parse(report) } catch {}
 app.exit(blocked.length || !['run','invalid_plan','execution_error'].includes(parsed?.kind) ? 1 : 0)
}).catch(e=>{fs.writeFileSync(path.join(root,'error.txt'),String(e));app.exit(1)})
