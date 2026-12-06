// R19/R18 (#376): synthetic decision contract only, no authority or side effects.
// Inputs are observations supplied by the lab; a host count never proves quorum.
// A denial permits no stateful cutover. Rollback: remove this isolated module.
export function evaluateRecovery(input) {
 const deny=reason=>({allowed:false,reason});
 if(!input || !Number.isInteger(input.reachableHosts) || input.reachableHosts<0 || input.reachableHosts>3 ||
    !['automatic','disaster'].includes(input.mode))return deny('invalid-observation');
 const {reachableHosts,mode}=input;
 if(reachableHosts===0)return deny('no-hardware');
 if(mode==='automatic' && reachableHosts<2)return deny('no-quorum');
 if(mode==='disaster' && reachableHosts!==1)return deny('not-single-survivor');
 if(input.accessVerified!==true)return deny('unverified-independent-access');
 if(input.policyCurrent!==true)return deny('stale-policy');
 if(input.oldWritersFenced!==true)return deny('unfenced-writer');
 if(input.capacityAdmitted!==true)return deny('insufficient-capacity');
 if(mode==='automatic'){
  if(input.quorumVerified!==true || input.leaseVerified!==true)return deny('unverified-authority');
  if(input.replicaHealthy!==true)return deny('unhealthy-replica');
  return {allowed:true,reason:'automatic-recovery-candidate'};
 }
 if(input.disasterApproved!==true)return deny('missing-disaster-approval');
 if(input.backupVerified!==true)return deny('unverified-backup');
 if(input.dataLossEvaluated!==true)return deny('unknown-data-loss');
 return {allowed:true,reason:'isolated-disaster-restore-candidate'};
}
