import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateRecovery} from './r19-recovery-admission.mjs';

const automatic=Object.freeze({mode:'automatic',reachableHosts:2,accessVerified:true,policyCurrent:true,
 oldWritersFenced:true,capacityAdmitted:true,quorumVerified:true,leaseVerified:true,replicaHealthy:true});
const disaster=Object.freeze({mode:'disaster',reachableHosts:1,accessVerified:true,policyCurrent:true,
 oldWritersFenced:true,capacityAdmitted:true,disasterApproved:true,backupVerified:true,dataLossEvaluated:true});
const denied=(input,reason)=>assert.deepEqual(evaluateRecovery(input),{allowed:false,reason});
for(const reachableHosts of [2,3])test('automatic candidate with '+reachableHosts+' reachable hosts',()=>{
 assert.deepEqual(evaluateRecovery({...automatic,reachableHosts}),{allowed:true,reason:'automatic-recovery-candidate'});
});
for(const [reachableHosts,reason] of [[0,'no-hardware'],[1,'no-quorum']])test('automatic denial: '+reason,()=>denied({...automatic,reachableHosts},reason));
for(const [field,reason] of [['accessVerified','unverified-independent-access'],['policyCurrent','stale-policy'],
 ['oldWritersFenced','unfenced-writer'],['capacityAdmitted','insufficient-capacity'],['quorumVerified','unverified-authority'],
 ['leaseVerified','unverified-authority'],['replicaHealthy','unhealthy-replica']])test('automatic requires '+field,()=>{
 for(const value of [false,undefined,1,'true'])denied({...automatic,[field]:value},reason);
});
test('single survivor requires separate disaster path, never quorum override',()=>{
 assert.deepEqual(evaluateRecovery(disaster),{allowed:true,reason:'isolated-disaster-restore-candidate'});
 denied({...disaster,mode:'automatic',quorumVerified:true,leaseVerified:true,replicaHealthy:true},'no-quorum');
});
for(const [field,reason] of [['accessVerified','unverified-independent-access'],['policyCurrent','stale-policy'],
 ['oldWritersFenced','unfenced-writer'],['capacityAdmitted','insufficient-capacity'],['disasterApproved','missing-disaster-approval'],
 ['backupVerified','unverified-backup'],['dataLossEvaluated','unknown-data-loss']])test('disaster requires '+field,()=>{
 for(const value of [false,undefined,1,'true'])denied({...disaster,[field]:value},reason);
});
test('disaster is not a bypass for normal operation or missing hardware',()=>{
 denied({...disaster,reachableHosts:0},'no-hardware');
 for(const reachableHosts of [2,3])denied({...disaster,reachableHosts},'not-single-survivor');
});
test('invalid observations fail closed',()=>{
 for(const reachableHosts of [-1,4,1.5,NaN,'2',undefined])denied({...automatic,reachableHosts},'invalid-observation');
 denied(null,'invalid-observation');denied({...automatic,mode:'override'},'invalid-observation');
});
