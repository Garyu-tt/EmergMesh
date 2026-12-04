import {runTests} from './model.mjs';
import {runMembershipTests} from './membership.mjs';
import {runAutonomyTests} from './autonomy.mjs';
import {runLayerTests} from './layers.mjs';
import {runPowerTests} from './power.mjs';
import {runAccessTests} from './access.mjs';
const tests=[...runTests(),...runMembershipTests(),...runAutonomyTests(),...runLayerTests(),...runPowerTests(),...runAccessTests()];
for(const t of tests)console.log('PASS '+t);
console.log(tests.length+' tests passed');
