// Synthetic receipt preflight only. Do not commit private receipts.
// Usage: node tools/check-p0-session-stdin.mjs < receipt.json
// Exit 0: consistent and all rows report PASS (NOT approval).
// Exit 2: consistent but at least one required row does not report PASS.
// Exit 1: malformed input or I/O failure. Never print receipt values.
import {readSync} from 'node:fs';
import {checkSessionReceipt} from './check-p0-session-receipt.mjs';

const limit=65536;
let result;
try {
 const bytes=Buffer.alloc(limit+1);
 let used=0;
 while(used<bytes.length){
  const n=readSync(0,bytes,used,bytes.length-used,null);
  if(n===0)break;
  used+=n;
 }
 if(used>limit)throw Error('oversized');
 const json=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,used));
 result=checkSessionReceipt(json);
} catch {
 result={consistent:false,allRowsReportedPass:false,errors:['receipt input unreadable or exceeds byte limit']};
}
console.log(JSON.stringify(result));
process.exitCode=!result.consistent?1:result.allRowsReportedPass?0:2;
