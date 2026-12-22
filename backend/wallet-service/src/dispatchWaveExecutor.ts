import {financialDispatchTables} from './walletBindings';
import {financialOfferSK} from './financialOfferKey';
import {financialWaveSK} from './financialDispatchKeys';
import {createStagingDispatchCandidates} from './dispatchCandidates';
import {DynamoDBDocumentClient,TransactWriteCommand} from '@aws-sdk/lib-dynamodb';
import {createStagingDispatchCoordinator} from './dispatchCoordinator';
import {createStagingDriverFinancialWave} from './driverFinancialWave';
import {createStagingDriverOfferContext} from './driverOfferContext';
import {validateDispatchCycle} from './dispatchCycle';
import {composeDispatchTransaction} from './dispatchTransaction';
import {strongGet,updateChecked,exactCheck,detach,FinancialRow as Row} from './driverFinancialTransaction';
import {quoteEntityIdValid,quoteHash} from './deliveryQuoteRecord';
/** Server-only adapter over the existing producer and sender. APPLIED means READY
 * in storage, not notification delivery. delivered[] resumes fixed-event-ID sends.
 * Selection and route/identity dependencies must be trusted, never HTTP data.
 */
export function createStagingDispatchWaveExecutor(options:{db:Pick<DynamoDBDocumentClient,'send'>;now?:()=>number;enableDeliveryFunding?:boolean;enableFullCash?:boolean;
 waitForPerformance?:(milliseconds:number)=>Promise<void>;
 selectDrivers:(input:{job:Row;intent:Row})=>Promise<string[]>;
 context:(input:{db:Pick<DynamoDBDocumentClient,'send'>;offerDeadline:string;offerTtlSeconds:number;positionMaxAgeSeconds:number;enableDeliveryFunding?:boolean;enableFullCash?:boolean})=>ReturnType<typeof createStagingDriverOfferContext>;
 sendOffer:(driverId:string,message:Row)=>Promise<void>}) {
 const {db}=options,now=options.now??Date.now,coordinator=createStagingDispatchCoordinator({db,now,enableDeliveryFunding:options.enableDeliveryFunding,enableFullCash:options.enableFullCash});
 const tables=financialDispatchTables();
 return {async run(input:{orderId:string;assignmentId:string;owner:string;leaseSeconds:number}) {
  if(!input||Object.keys(input).sort().join(',')!=='assignmentId,leaseSeconds,orderId,owner'||![input.orderId,input.assignmentId,input.owner].every(quoteEntityIdValid)||!Number.isSafeInteger(input.leaseSeconds)||input.leaseSeconds<1||input.leaseSeconds>120)throw Error('INVALID_DISPATCH_EXECUTOR');
  const planned=await coordinator.plan({orderId:input.orderId,assignmentId:input.assignmentId,source:'START'});
  if(['STOP','REVIEW'].includes(planned.action))return planned;
  const job=await strongGet(db,tables.jobs,{orderId:input.orderId,SK:'METADATA'}),cycle=validateDispatchCycle(job?.dispatchCycle);
  if(cycle.engine!=='FINANCIAL')throw Error('LEGACY_CYCLE_EXECUTOR_NOT_READY');
  const intentId=job!.dispatchTransition?.id;
  const lease=await coordinator.acquire({...input,intentId});if(!lease.acquired)return {handled:true,action:'LEASE_BUSY'};
  const selector={orderId:input.orderId,assignmentId:input.assignmentId,intentId,owner:input.owner,leaseVersion:lease.leaseVersion!};
  const first=await coordinator.executionFence(selector),intent=first.intent,profile=cycle.policy.values.dispatch!.profiles.FINANCIAL;
  const key={orderId:input.orderId,SK:financialWaveSK(job,intent.waveNumber)},saved=await strongGet(db,tables.jobs,key);
  let driverIds=saved?.driverIds;
  if(!driverIds){
   const delays=[200,500,1000];
   for(let attempt=0;;attempt++){
    try{driverIds=await options.selectDrivers({job:detach(job!),intent:detach(intent)});break;}
    catch(error:any){
     if(error?.message!=='DISPATCH_PERFORMANCE_REFRESH_PENDING'||attempt>=delays.length||now()+delays[attempt]>=Math.min(Date.parse(intent.waveDeadline),Date.parse(lease.leaseUntil!)))throw error;
     await (options.waitForPerformance??((ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms))))(delays[attempt]);
     await coordinator.executionFence(selector);
    }
   }
  }
  if(!Array.isArray(driverIds)||driverIds.length>25||new Set(driverIds).size!==driverIds.length||!driverIds.every(quoteEntityIdValid)||(intent.rule.recipients!=='ALL'&&driverIds.length>intent.rule.recipients))throw Error('INVALID_PINNED_RECIPIENTS');
  if(saved&&(saved.transitionId!==intentId||saved.cycleDigest!==cycle.digest||saved.waveNumber!==intent.waveNumber))throw Error('PINNED_WAVE_CONFLICT');
  const fencedDb={send:async(command:any)=>{
   if(!(command instanceof TransactWriteCommand))return db.send(command);
   const fence=await coordinator.executionFence(selector),tx:Row[]=detach(command.input.TransactItems as Row[]);
   for(const op of tx){if(op.Put?.TableName===tables.jobs&&op.Put.Item.SK===key.SK)Object.assign(op.Put.Item,{waveNumber:intent.waveNumber,transitionId:intentId,cycleDigest:cycle.digest});
    if(op.Put?.TableName===tables.offers&&Date.parse(op.Put.Item.expiresAt)>Date.parse(intent.waveDeadline))throw Error('PINNED_OFFER_DEADLINE_EXCEEDED');}
   const ready=tx.some(op=>op.Update?.TableName===tables.jobs&&op.Update.Key.SK===key.SK&&op.Update.UpdateExpression.replace(/^SET /,'').split(',').some((term:string)=>{const [field,value]=term.trim().split(/\s*=\s*/);return op.Update.ExpressionAttributeNames?.[field]==='state'&&op.Update.ExpressionAttributeValues?.[value]==='READY';}));
   let guards=fence.guards;
   if(ready){
    for(const driverId of driverIds){const offerKey={orderId:input.orderId,SK:await financialOfferSK(db,input.orderId,driverId,intent.waveNumber,input.assignmentId)},offer=await strongGet(db,tables.offers,offerKey);if(!offer||offer.responseStatus!=='financial_pending'||offer.dispatchJobId!==input.assignmentId||offer.waveNumber!==intent.waveNumber||!Number.isFinite(Date.parse(offer.expiresAt))||Date.parse(offer.expiresAt)<=now()||Date.parse(offer.expiresAt)>Date.parse(intent.waveDeadline))throw Error('PINNED_OFFERS_NOT_READY');guards.push(exactCheck(tables.offers,offerKey,offer));}
    const intentGuard=guards.find(g=>g.ConditionCheck?.TableName===tables.jobs&&g.ConditionCheck.Key.SK==='DISPATCH_TRANSITION#'+intentId)!;
    if(fence.intent.state==='APPLIED')throw Error('PINNED_READY_ALREADY_APPLIED');
    guards=guards.filter(g=>g!==intentGuard);tx.push(updateChecked(intentGuard,'SET #applyState=:applyState, #applyAt=:applyAt',{'#applyState':'state','#applyAt':'appliedAt'},{':applyState':'APPLIED',':applyAt':new Date(now()).toISOString()}));
   }
   const operations=composeDispatchTransaction(tx,guards,[tables.jobs,tables.offers]);
   return db.send(new TransactWriteCommand({TransactItems:operations as any,ClientRequestToken:quoteHash(operations).slice(0,36)}));
  }} as Pick<DynamoDBDocumentClient,'send'>;
  const context=options.context({db:fencedDb,enableDeliveryFunding:options.enableDeliveryFunding,enableFullCash:options.enableFullCash,offerDeadline:intent.waveDeadline,offerTtlSeconds:profile.offerTtlSeconds,positionMaxAgeSeconds:profile.positionMaxAgeSeconds!});
  const producer=createStagingDriverFinancialWave({db:fencedDb,context,enableDeliveryFunding:options.enableDeliveryFunding,enableFullCash:options.enableFullCash,pinnedTransitionId:intentId,operating:{...cycle.policy,condition:null},now,sendOffer:async(driverId,message)=>{
   await coordinator.executionFence(selector);await options.sendOffer(driverId,message);
  }});
  try{return await producer.run({orderId:input.orderId,branchId:job!.restaurantId,waveNumber:intent.waveNumber,driverIds});}
  catch(error){
   const latest=await strongGet(db,tables.jobs,{orderId:input.orderId,SK:'METADATA'});
   if(latest?.dispatchJobId===input.assignmentId&&latest.status==='assigned')return {handled:true,action:'STOP',reason:'ASSIGNED'};
   throw error;
  }
 }};
}

/** Production dependency shape, still not an activated runtime entry point.
 * Candidate selection uses the shared Legacy algorithm with captured policy.
 */
export function createStagingPinnedFinancialRunner(options:Omit<Parameters<typeof createStagingDriverOfferContext>[0],'positionMaxAgeSeconds'|'offerTtlSeconds'|'offerDeadline'> & {sendOffer:(driverId:string,message:Row)=>Promise<void>}) {
 const selectDrivers=createStagingDispatchCandidates({db:options.db,now:options.now,enableDeliveryFunding:options.enableDeliveryFunding,enableFullCash:options.enableFullCash,router:options.router});
 return createStagingDispatchWaveExecutor({db:options.db,now:options.now,enableDeliveryFunding:options.enableDeliveryFunding,enableFullCash:options.enableFullCash,selectDrivers,sendOffer:options.sendOffer,
  context:input=>createStagingDriverOfferContext({...input,cognito:options.cognito,router:options.router,now:options.now})});
}
