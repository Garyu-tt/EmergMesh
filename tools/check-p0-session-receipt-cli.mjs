import {readSync} from 'node:fs';
import {checkSessionReceipt,maxSessionReceiptBytes} from './check-p0-session-receipt.mjs';

// Bounded stdin only. Status 0 is structural PASS reporting, NOT authorization.
// 1: invalid/unreadable receipt; 2: consistent but not all rows PASS; 64: usage.
function readReceipt(){
 const bytes=Buffer.alloc(maxSessionReceiptBytes+1);
 let size=0;
 while(size<bytes.length){
  const count=readSync(0,bytes,size,bytes.length-size,null);
  if(!count)break;
  size+=count;
 }
 if(size>maxSessionReceiptBytes)throw Error('limit');
 return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,size));
}
if(process.argv.length!==2){
 console.error('Usage: node tools/check-p0-session-receipt-cli.mjs < receipt.json');
 process.exitCode=64;
}else{
 let result;
 try{result=checkSessionReceipt(readReceipt());}
 catch{result={consistent:false,allRowsReportedPass:false,errors:['unreadable, invalid UTF-8 or oversized receipt']};}
 console.log(JSON.stringify(result));
 process.exitCode=!result.consistent?1:result.allRowsReportedPass?0:2;
}
