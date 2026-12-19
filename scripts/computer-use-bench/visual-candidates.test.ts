import { test, expect } from 'bun:test'
import { findAnchoredCandidates, type Pixels } from '../../src/utils/computerUse/recipes/visual/candidates.js'
function image(w:number,h:number):Pixels { return {width:w,height:h,data:new Uint8Array(w*h*4)} }
function pattern(colors:number[]):Pixels {const p=image(2,2);colors.forEach((c,i)=>{p.data.set([c,255-c,c^0x55,255],i*4)});return p}
function draw(dst:Pixels,src:Pixels,x:number,y:number,scale:number) {const w=Math.round(src.width*scale),h=Math.round(src.height*scale);for(let j=0;j<h;j++)for(let i=0;i<w;i++){const from=(Math.floor(j/scale)*src.width+Math.floor(i/scale))*4;dst.data.set(src.data.slice(from,from+4),((y+j)*dst.width+x+i)*4)}}
const anchor=pattern([11,22,33,44]),target=pattern([90,110,130,150])
const locate=(frame:Pixels,scale:number,origin={x:0,y:0})=>findAnchoredCandidates(frame,anchor,target,[scale],{x:8,y:0,width:0,height:0},origin)
for (const scale of [1,1.25,1.5,2]) test(`pixel anchor and target survive movement at ${scale}`,()=>{
 const frame=image(50,30), ax=7,ay=9,tx=ax+8*scale; draw(frame,anchor,ax,ay,scale);draw(frame,target,tx,ay,scale)
 const result=locate(frame,scale,{x:-200,y:350});expect(result.kind).toBe('unique');if(result.kind==='unique'){expect(result.candidate.anchor.x).toBe(-193);expect(result.candidate.target.x).toBe(tx-200);expect(result.candidate.target.y).toBe(359)}
})
test('duplicate candidate is ambiguous',()=>{const f=image(50,30);draw(f,anchor,3,4,1);draw(f,target,11,4,1);draw(f,anchor,3,16,1);draw(f,target,11,16,1);expect(locate(f,1)).toMatchObject({kind:'unknown',reason:'ambiguous'})})
test('cover, wrong neighbor, and layout change stop',()=>{const f=image(50,30);draw(f,anchor,3,4,1);draw(f,target,11,4,1);f.data[(4*f.width+11)*4]=0;expect(locate(f,1)).toMatchObject({kind:'unknown',reason:'not_found'});const changed=image(50,30);draw(changed,anchor,3,4,1);draw(changed,target,20,4,1);expect(locate(changed,1)).toMatchObject({kind:'unknown',reason:'not_found'})})
test('bad geometry and bounded search stop',()=>{expect(locate({width:2,height:2,data:new Uint8Array(1)},1)).toMatchObject({kind:'unknown',reason:'invalid_input'});expect(findAnchoredCandidates(image(1000,1000),image(10,10),target,[1],{x:0,y:0,width:0,height:0},{x:0,y:0})).toMatchObject({kind:'unknown',reason:'search_limit'})})
test('one region cannot self-confirm as both anchor and target',()=>{const f=image(20,20);draw(f,anchor,4,4,1);expect(findAnchoredCandidates(f,anchor,anchor,[1],{x:0,y:0,width:0,height:0},{x:0,y:0})).toMatchObject({kind:'unknown',reason:'not_found'})})
