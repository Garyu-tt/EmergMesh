import {runTests} from './model.mjs';
import {runMembershipTests} from './membership.mjs';
const tests=[...runTests(),...runMembershipTests()];
for(const t of tests)console.log('PASS '+t);
console.log(tests.length+' tests passed');
