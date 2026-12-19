const { app, BrowserWindow, session, protocol } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(process.argv[2] || '')
if (!root.toLowerCase().startsWith('g:\\tmp\\cc-haha-cu-bench-20261219\\')) throw Error('invalid task root')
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
 const win=new BrowserWindow({show:false,width:800,height:600,webPreferences:{offscreen:true,session:ses,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}})
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
 win.webContents.on('will-navigate',event=>event.preventDefault())
 win.webContents.on('will-redirect',event=>event.preventDefault())

 await win.loadURL(fixtureUrl)
 await win.webContents.executeJavaScript(fs.readFileSync(path.join(root,'web-bundle.js'),'utf8'),true)
 let report='pending'
 for(let i=0;i<100 && report==='pending';i++){await new Promise(r=>setTimeout(r,100));report=await win.webContents.executeJavaScript("document.querySelector('#report').textContent")}
 let captureError=null
 try { const png=await win.webContents.capturePage();fs.writeFileSync(path.join(root,'fixture.png'),png.toPNG(),{flag:'wx'}) } catch(e) { captureError=String(e) }
 const paths=Object.fromEntries(['userData','sessionData','cache','temp'].map(n=>[n,app.getPath(n)]))
 const output={report,blocked,paths,captureError,pageUrl:win.webContents.getURL(),nodeVisible:await win.webContents.executeJavaScript('typeof process')}
 fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(output,null,2),{flag:'wx'})
 win.destroy(); let parsed; try { parsed=JSON.parse(report) } catch {}
 const cases=parsed?.results ?? [];const good=cases.length===6 && cases.every(c=>{const expected=c.mode==='skip'?7:(['cancel','unknown','postcheck'].includes(c.mode)?3:10);const names=Array.from({length:expected},(_,j)=>`步骤 ${j+1+(c.mode==='skip'?3:0)}`);const last=c.receipts?.at(-1);const safe=!['cancel','unknown','postcheck'].includes(c.mode) || (last?.effect==='not_verified' && last?.delivery===(c.mode==='unknown'?'unknown':'delivered'));return safe && c.received?.join(',')===names.join(',') && (['cancel','unknown','postcheck'].includes(c.mode)?c.outcome!=='success':c.outcome==='success'&&c.visible==='已完成')})
 app.exit(blocked.length || !good ? 1 : 0)
}).catch(e=>{fs.writeFileSync(path.join(root,'error.txt'),String(e));app.exit(1)})
