import { type Pixels } from '../../src/utils/computerUse/recipes/visual/candidates.js'
import {bindVisual,dispatchVisual,type VisualHost} from '../../src/utils/computerUse/recipes/visual/host.js'
import {inspectToolbar,describeShape} from '../../src/utils/computerUse/recipes/visual/toolbar.js'
const canvas=document.querySelector<HTMLCanvasElement>('#scene')!, ctx=canvas.getContext('2d',{willReadFrequently:true})!, report=document.querySelector<HTMLElement>('#report')!
const makePattern=(colors:string[]):Pixels=>{const c=document.createElement('canvas');c.width=2;c.height=2;const x=c.getContext('2d')!;colors.forEach((color,i)=>{x.fillStyle=color;x.fillRect(i%2,Math.floor(i/2),1,1)});const data=x.getImageData(0,0,2,2);return {width:2,height:2,data:data.data}}
const anchor=makePattern(['#123456','#553311','#aa4488','#224499']),target=makePattern(['#345678','#aa44bb','#77cc44','#eedd44'])
function draw(p:Pixels,x:number,y:number,scale:number) { const w=Math.round(2*scale),h=Math.round(2*scale);for(let j=0;j<h;j++)for(let i=0;i<w;i++){const at=(Math.floor(j/scale)*2+Math.floor(i/scale))*4;ctx.fillStyle=`rgb(${p.data[at]},${p.data[at+1]},${p.data[at+2]})`;ctx.fillRect(x+i,y+j,1,1)} }
const receiver:string[]=[]
let hit={x:0,y:0,w:0,h:0}
canvas.addEventListener('click',event=>{const r=canvas.getBoundingClientRect(), x=event.clientX-r.left,y=event.clientY-r.top; receiver.push(x>=hit.x&&x<hit.x+hit.w&&y>=hit.y&&y<hit.y+hit.h?'target':'wrong')})
const cases=[]
for(const [scale,ax,ay] of [[1,5,5],[1.25,12,8],[1.5,7,14],[2,19,20]] as const){
 ctx.clearRect(0,0,canvas.width,canvas.height); const tx=ax+8*scale; draw(anchor,ax,ay,scale);draw(target,tx,ay,scale);hit={x:tx,y:ay,w:Math.round(2*scale),h:Math.round(2*scale)}
 const spec={scope:'own-canvas',semantic:'test action',anchor,target,scales:[scale],offset:{x:8,y:0,width:0,height:0}}
 const host:VisualHost={read:()=>{const frame=ctx.getImageData(0,0,canvas.width,canvas.height);return {generation:String(scale),scope:'own-canvas',image:{width:frame.width,height:frame.height,data:frame.data},origin:{x:-300,y:200},visible:'confirmed'}},authorized:(scope,semantic)=>scope==='own-canvas'&&semantic==='test action',isActive:()=>true,hitTest:(_scope,_semantic,point)=>{const r=canvas.getBoundingClientRect();return _semantic==='test action' && point.x+300>=hit.x && point.x+300<hit.x+hit.w && point.y-200>=hit.y && point.y-200<hit.y+hit.h && document.elementFromPoint(r.left+point.x+300,r.top+point.y-200)===canvas},dispatch:(_scope,point)=>{const r=canvas.getBoundingClientRect();canvas.dispatchEvent(new MouseEvent('click',{clientX:r.left+point.x+300,clientY:r.top+point.y-200,bubbles:true}));return 'delivered'}}
 const binding=bindVisual(host,spec), delivery=binding?dispatchVisual(host,spec,binding):'not_sent'
 const found={kind:delivery==='delivered'?'unique':'unknown'}
 cases.push({scale,kind:found.kind})
}

function shapes(invert:boolean,x:number,y:number,scale:number){ctx.fillStyle=invert?'black':'white';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.fillStyle=invert?'white':'black';for(const [dx,dy] of [[0,0],[0,1],[1,1]])ctx.fillRect(x+dx!*scale,y+dy!*scale,scale,scale);ctx.fillRect(42,6,scale*2,scale*2)}
shapes(false,5,5,1)
let frame=ctx.getImageData(0,0,canvas.width,canvas.height), observed=inspectToolbar({width:frame.width,height:frame.height,data:frame.data})
if(observed.kind!=='observed')throw Error('shape observation failed')
const descriptor=describeShape(observed.candidates,1,2);if(!descriptor)throw Error('shape descriptor failed')
shapes(true,25,20,2);hit={x:25,y:20,w:4,h:4}
const shapeSpec={mode:'shape' as const,scope:'own-canvas',semantic:'test action',descriptor,maxPositionDelta:1,allowWrap:true}
const shapeHost:VisualHost={read:()=>{const img=ctx.getImageData(0,0,canvas.width,canvas.height);return {generation:'shape-2',scope:'own-canvas',image:{width:img.width,height:img.height,data:img.data},origin:{x:0,y:0},visible:'confirmed'}},isActive:()=>true,authorized:(scope,semantic)=>scope==='own-canvas'&&semantic==='test action',hitTest:(_scope,_semantic,p)=>{const r=canvas.getBoundingClientRect();return _semantic==='test action' && p.x>=hit.x && p.x<hit.x+hit.w && p.y>=hit.y && p.y<hit.y+hit.h && document.elementFromPoint(r.left+p.x,r.top+p.y)===canvas},dispatch:(_scope,p)=>{const r=canvas.getBoundingClientRect();canvas.dispatchEvent(new MouseEvent('click',{clientX:r.left+p.x,clientY:r.top+p.y,bubbles:true}));return 'delivered'}}
const shapeBinding=bindVisual(shapeHost,shapeSpec);const shapeDelivery=shapeBinding?dispatchVisual(shapeHost,shapeSpec,shapeBinding):'not_sent'

function largeToolbar(invert:boolean,targetX:number,targetY:number,unit:number,duplicate:boolean){
 ctx.fillStyle=invert?'#151515':'#f8f8f8';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.fillStyle=invert?'#f0f0f0':'#101010'
 const icon=(x:number,y:number)=>{ctx.fillRect(x,y,unit,unit*6);ctx.fillRect(x,y+unit*5,unit*6,unit)}
 icon(targetX,targetY);ctx.fillRect(78,5,18,18);ctx.fillRect(115,7,12,3);ctx.fillRect(119,7,3,10)
 if(duplicate)icon(8,50)
}
largeToolbar(false,5,5,3,false);frame=ctx.getImageData(0,0,canvas.width,canvas.height);observed=inspectToolbar({width:frame.width,height:frame.height,data:frame.data});if(observed.kind!=='observed')throw Error('large initial scan')
const largeDescriptor=describeShape(observed.candidates,1,2);if(!largeDescriptor)throw Error('large descriptor')
largeToolbar(true,105,45,4,false);hit={x:105,y:45,w:24,h:24}
const largeSpec={mode:'shape' as const,scope:'own-canvas',semantic:'test action',descriptor:largeDescriptor,maxPositionDelta:1,allowWrap:true}
const largeBinding=bindVisual(shapeHost,largeSpec);const largeDelivery=largeBinding?dispatchVisual(shapeHost,largeSpec,largeBinding):'not_sent'
largeToolbar(true,105,45,4,true)
const duplicateBinding=bindVisual(shapeHost,largeSpec);const duplicate=duplicateBinding?dispatchVisual(shapeHost,largeSpec,duplicateBinding):'not_sent'
report.textContent=JSON.stringify({cases,receiver,shapeDelivery,largeDelivery,duplicate})
