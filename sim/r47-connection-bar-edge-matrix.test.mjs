import {test} from 'node:test';
import assert from 'node:assert/strict';
import {connectionBarGeometry} from './r47-connection-bar-geometry.mjs';

// R47: exercise independent reserved monitor edges, odd centering slack and
// clamping with physical pixels. No native window or taskbar discovery claim.
test('all reserved-edge combinations keep bar and reveal inside the work area',()=>{
 const scaled=(dip,dpi)=>Math.max(1,Number((BigInt(dip)*BigInt(dpi)+48n)/96n));
 for(const [x,y] of [[-1920,0],[0,-1080],[1920,1080]])
 for(const dpi of [96,120,144,192])
 for(let mask=0;mask<16;mask++){
  const left=mask&1?37:0,right=mask&2?71:0,top=mask&4?29:0,bottom=mask&8?53:0;
  const monitor={x,y,width:1279,height:719};
  const workArea={x:x+left,y:y+top,width:monitor.width-left-right,height:monitor.height-top-bottom};
  for(const [widthDip,heightDip,revealDip] of [[601,41,2],[2000,1000,900],[1,1,9]]){
   const {bar,reveal}=connectionBarGeometry({monitor,workArea,dpi,widthDip,heightDip,revealDip});
   assert.equal(bar.width,Math.min(workArea.width,scaled(widthDip,dpi)));
   assert.equal(bar.height,Math.min(workArea.height,scaled(heightDip,dpi)));
   assert.equal(bar.y,workArea.y);
   const l=bar.x-workArea.x,r=workArea.x+workArea.width-bar.x-bar.width;
   assert.ok(l>=0&&r>=0&&r-l>=0&&r-l<=1);
   assert.deepEqual(reveal,{...bar,height:Math.min(bar.height,scaled(revealDip,dpi))});
  }
 }
});
