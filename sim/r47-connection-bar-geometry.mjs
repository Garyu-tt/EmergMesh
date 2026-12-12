// R47 (#949): pure physical-pixel layout for the top-centre connection bar.
// The native adapter supplies monitor/work-area rectangles and per-monitor DPI.
// No window creation, input routing, DPI awareness or taskbar discovery here.
function rectangle(r) {
 if (!r || !['x','y','width','height'].every(k=>Number.isSafeInteger(r[k])) ||
     r.width<=0 || r.height<=0 || !Number.isSafeInteger(r.x+r.width) ||
     !Number.isSafeInteger(r.y+r.height)) throw new RangeError('invalid rectangle');
 return {x:r.x,y:r.y,width:r.width,height:r.height};
}
function pixels(dip,dpi) {
 if (!Number.isSafeInteger(dip)||dip<=0||!Number.isSafeInteger(dip*dpi))
  throw new RangeError('invalid logical size');
 return Math.max(1,Math.round(dip*dpi/96));
}
export function connectionBarGeometry({monitor,workArea,dpi,widthDip,heightDip,revealDip=2}) {
 const m=rectangle(monitor),w=rectangle(workArea);
 if(w.x<m.x||w.y<m.y||w.x+w.width>m.x+m.width||w.y+w.height>m.y+m.height)
  throw new RangeError('work area outside monitor');
 if(!Number.isSafeInteger(dpi)||dpi<=0)throw new RangeError('invalid DPI');
 const width=Math.min(w.width,pixels(widthDip,dpi));
 const height=Math.min(w.height,pixels(heightDip,dpi));
 const x=w.x+Math.floor((w.width-width)/2);
 const revealHeight=Math.min(height,pixels(revealDip,dpi));
 return {bar:{x,y:w.y,width,height},reveal:{x,y:w.y,width,height:revealHeight}};
}
