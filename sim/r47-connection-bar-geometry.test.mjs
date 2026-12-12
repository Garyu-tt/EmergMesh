import {test} from 'node:test';
import assert from 'node:assert/strict';
import {connectionBarGeometry} from './r47-connection-bar-geometry.mjs';
const monitor={x:-1920,y:-1080,width:1920,height:1080};
const workArea={x:-1880,y:-1040,width:1880,height:1000};
const input={monitor,workArea,widthDip:600,heightDip:40};

test('100/125/150 percent: physical dimensions and top-centre placement avoid reserved edges',()=>{
 for(const [dpi,width,height,reveal] of [[96,600,40,2],[120,750,50,3],[144,900,60,3]]){
  const x=workArea.x+(workArea.width-width)/2;
  assert.deepEqual(connectionBarGeometry({...input,dpi}),{
   bar:{x,y:workArea.y,width,height},reveal:{x,y:workArea.y,width,height:reveal}
  });
 }
});
test('narrow or short work area clamps both rectangles; odd slack rounds left',()=>{
 const small={x:-1910,y:-1070,width:101,height:2};
 assert.deepEqual(connectionBarGeometry({...input,workArea:small,dpi:144}),{
  bar:{x:-1910,y:-1070,width:101,height:2},reveal:{x:-1910,y:-1070,width:101,height:2}
 });
 assert.equal(connectionBarGeometry({...input,workArea:{...small,height:100},widthDip:50,dpi:96}).bar.x,-1885);
});
test('fresh monitor and DPI inputs replace previous geometry without mutating caller data',()=>{
 const first=connectionBarGeometry({...input,dpi:96});
 first.bar.x=0;
 const second=connectionBarGeometry({monitor:{x:0,y:0,width:2560,height:1440},workArea:{x:0,y:0,width:2560,height:1400},dpi:144,widthDip:600,heightDip:40});
 assert.deepEqual(second.bar,{x:830,y:0,width:900,height:60});
 assert.equal(connectionBarGeometry({...input,dpi:96}).bar.x,-1240);
 assert.deepEqual(workArea,{x:-1880,y:-1040,width:1880,height:1000});
});
test('reject malformed, overflowing or out-of-monitor inputs before returning geometry',()=>{
 for(const bad of [
  {dpi:0},{dpi:NaN},{dpi:96.5},{dpi:'96'}, {widthDip:0},{heightDip:-1},{revealDip:Infinity},
  {widthDip:Number.MAX_SAFE_INTEGER}, {workArea:{...workArea,x:monitor.x-1}},
  {workArea:{...workArea,width:monitor.width+1}}, {workArea:{...workArea,height:0}},
  {monitor:{...monitor,x:Number.MAX_SAFE_INTEGER}}, {workArea:{...workArea,y:-1040.5}}
 ])assert.throws(()=>connectionBarGeometry({...input,dpi:96,...bad}),RangeError);
});
