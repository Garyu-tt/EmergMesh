import {runTests} from './model.mjs';
const tests=runTests();
for(const t of tests)console.log('PASS '+t);
console.log(tests.length+' tests passed');
