import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButton} from './r47-pointer-ownership.mjs';

// Each invalid field must be refused independently of all legal other fields.
test('pointer routing refuses noncanonical values without coercion',()=>{
 let coercions=0;
 const disguised={ [Symbol.toPrimitive](){coercions++;return 'guest';} };
 const {proxy,revoke}=Proxy.revocable({},{}); revoke();
 const shared=[undefined,0,1,NaN,1n,Symbol('guest'),{},[],disguised,proxy];
 const domains=[[null,'bar','guest'],['down','up','cancel'],[false,true]];
 const invalid=[
  [...shared,false,true,'','BAR',' guest',new String('guest')],
  [...shared,null,false,true,'','DOWN','up ',new String('up')],
  [...shared,null,'','true','false',new Boolean(false),new Boolean(true)]
 ];
 for(let field=0;field<domains.length;field++){
  for(const owner of domains[0])for(const event of domains[1])for(const overBar of domains[2]){
   const args=[owner,event,overBar];
   for(const value of invalid[field]){
    const malformed=args.slice(); malformed[field]=value;
    assert.throws(()=>routeButton(...malformed),{name:'TypeError',message:'invalid pointer transition'});
   }
  }
 }
 assert.equal(coercions,0);
 assert.deepEqual(routeButton(null,'down',false),{owner:'guest',target:'guest',event:'down'});
 assert.deepEqual(routeButton('guest','cancel',true),{owner:null,target:'guest',event:'up'});
});
