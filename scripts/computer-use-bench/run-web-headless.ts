import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, lstatSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

const [browser, runDir] = process.argv.slice(2)
if (!browser || !runDir || !isAbsolute(browser) || !isAbsolute(runDir)) throw Error('Usage: bun run-web-headless.ts <browser.exe> <fresh-run-dir>')
const root = realpathSync(runDir), profile = resolve(root, 'profile')
if (!relative(root,profile) || relative(root,profile).startsWith('..')) throw Error('Invalid profile path')
mkdirSync(profile) // exclusive: do not use a user profile or overwrite old evidence
const bundle=readFileSync(join(root,'web-bundle.js'))
const page=`<!doctype html><meta charset="utf-8"><style>body{margin:20px}#panel{position:relative}button{width:120px;height:40px}#overlay{position:absolute;left:0;top:0;width:120px;height:40px;background:#fff}</style><section id="fixture"><section id="panel" aria-label="设置"><button id="open">打开</button><div id="overlay">遮挡</div><input id="status" readonly aria-label="结果" value="未完成"></section></section><pre id="report">pending</pre><script type="module" src="/bundle.js"></script>`
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
  const url=new URL(request.url)
  if(url.pathname==='/') return new Response(page,{headers:{'content-type':'text/html; charset=utf-8'}})
  if(url.pathname==='/bundle.js') return new Response(bundle,{headers:{'content-type':'text/javascript; charset=utf-8'}})
  return new Response('not found',{status:404})
}})
let output='', error='', exitCode:number|null=null
try {
  const child=spawn(browser,['--headless=new','--disable-gpu','--disable-extensions','--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--no-default-browser-check','--metrics-recording-only','--host-resolver-rules=MAP * ~NOTFOUND',`--user-data-dir=${profile}`,'--virtual-time-budget=10000','--dump-dom',`http://127.0.0.1:${server.port}/`],{windowsHide:true,stdio:['ignore','pipe','pipe']})
  const deadline=setTimeout(()=>child.kill(),30000)
  child.stdout.on('data',chunk=>{output+=String(chunk)})
  child.stderr.on('data',chunk=>{error=(error+String(chunk)).slice(-2000)})
  exitCode=await new Promise<number|null>((resolveExit,reject)=>{child.once('error',reject);child.once('exit',resolveExit)}).finally(()=>clearTimeout(deadline))
  writeFileSync(join(root,'headless-dom.html'),output,{flag:'wx'})
  writeFileSync(join(root,'headless-stderr.txt'),error,{flag:'wx'})
  if(exitCode!==0) throw Error(`headless browser exit ${exitCode}: ${error.slice(-300)}`)
  const text=output.match(/<pre id="report">([^<]*)<\/pre>/)?.[1]
  if(!text || text==='pending') throw Error('headless page did not finish')
  const result=JSON.parse(text.replaceAll('&quot;','"').replaceAll('&amp;','&'))
  if(result.covered!=='unknown' || result.stale!=='stopped' || result.runOutcome!=='success' || result.receiver?.join(',')!=='打开,继续') throw Error(`headless test failed: ${JSON.stringify(result)}`)
  console.log(JSON.stringify({backend:'isolated-headless-page',...result}))
} finally {
  server.stop(true)
  try {
    if(lstatSync(profile).isSymbolicLink() || !realpathSync(profile).startsWith(root+'\\')) throw Error('profile path is not inside task directory')
    rmSync(profile,{recursive:true})
    console.log('Owned isolated browser profile removed')
  } catch { console.log('Owned profile cleanup unconfirmed; retained inside task directory') }
}
