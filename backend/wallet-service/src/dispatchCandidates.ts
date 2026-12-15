import {financialDispatchTables,isFinancialOrderProduction} from './walletBindings';
import {dispatchRegionTables} from './checkoutTables';
const workRegions=require('../../shared/driver-work-region-311');
const vehicleRegistry=require('../../shared/driver-vehicles-308');
const {TABLE:PERFORMANCE_TABLE,dispatchMetrics}=require('../../shared/driver-performance-snapshot');
const {PRODUCTION_SNAPSHOT_TABLE}=require('../../driver-performance-projection/bindings');
const {dispatchWaveSK}=require('../../src/utils/dispatch-cycle-keys');
import {DynamoDBDocumentClient,ScanCommand,GetCommand} from '@aws-sdk/lib-dynamodb';
import {validateDispatchCycle} from './dispatchCycle';
import {dispatchWaveRule,dispatchWaveRecovery} from './dispatchPolicy';
import {BoundRoadRoute} from './roadRouting';
import {createStagingDriverOfferOrderReader} from './driverOfferOrderReader';
import {strongGet,equal,FinancialRow as Row} from './driverFinancialTransaction';
import {quoteEntityIdValid,quoteCanonical} from './deliveryQuoteRecord';
const {createDriverSelection}=require('../../../lambda/WaveSystem_StartWave/driver-selection');
const {isDriverApproved}=require('../../../lambda/WaveSystem_StartWave/driver_eligibility');
const fail=():never=>{throw Error('DISPATCH_CANDIDATES_UNAVAILABLE');};
/** Read adapter around the SAME Legacy filter/ranking, not v1.6 Score/Tiers.
 * New-cycle readers finish all bounded pages, fail closed, then strongly hydrate
 * current state/profile before applying the captured rule. No offers or money.
 */
export function createStagingDispatchCandidates(options:{db:Pick<DynamoDBDocumentClient,'send'>;now?:()=>number;enableDeliveryFunding?:boolean;enableFullCash?:boolean;performanceMode?:'OFF'|'SHADOW'|'ENFORCE';router?:{getRoute(origin:unknown,destination:unknown):Promise<BoundRoadRoute>}}) {
 const {db}=options,now=options.now??Date.now;
 const tables=financialDispatchTables(),production=isFinancialOrderProduction(process.env);
 return async(input:{job:Row;intent:Row})=>{
  const {job,intent}=input,c=validateDispatchCycle(job.dispatchCycle),profile=c.policy.values.dispatch!.profiles[c.engine],rule=dispatchWaveRule(profile,intent.waveNumber),recovery=dispatchWaveRecovery(profile,intent.waveNumber);
  if(job.dispatchJobId!==c.assignmentId||job.orderId!==c.orderId||job.status!=='searching'||intent.cycleDigest!==c.digest||intent.cycleId!==c.id||job.dispatchTransition?.id!==intent.intentId||!equal(intent.rule,rule)||!rule||Date.parse(intent.waveDeadline)<=now()||!['LEASED','APPLIED'].includes(intent.state))return fail();
  let point:Row,regionId:string;
  if(c.engine==='FINANCIAL'){const order=await createStagingDriverOfferOrderReader({db,enableDeliveryFunding:options.enableDeliveryFunding,enableFullCash:options.enableFullCash}).read({orderId:c.orderId,branchId:job.restaurantId});point=order.snapshot.branchPoint;regionId=order.snapshot.zoneId;}
  else{const branch=await strongGet(db,tables.branch,{businessId:job.restaurantId});if(!branch||branch.status!=='approved')return fail();point={latitude:job.restaurantLat??branch.latitude,longitude:job.restaurantLng??branch.longitude};regionId=job.restaurantRegionId??branch.regionId;}
  if(!quoteEntityIdValid(regionId)||!Number.isFinite(point.latitude)||Math.abs(point.latitude)>90||!Number.isFinite(point.longitude)||Math.abs(point.longitude)>180)return fail();
  const excluded=new Set<string>();for(const list of [job.excludedDrivers??[],job.financialExcludedDriverIds??[]]){if(!Array.isArray(list)||!list.every(quoteEntityIdValid))return fail();for(const id of list)excluded.add(id);}
  const configuredPerformanceMode=options.performanceMode??process.env.DISPATCH_DRIVER_PERFORMANCE_MODE??'OFF';
  const capturedPerformance=c.policy.values.dispatch!.performanceMode;
  if(capturedPerformance==='VERIFIED_SNAPSHOT_V1'&&configuredPerformanceMode!=='ENFORCE')return fail();
  // Explicit deployment cutover replaces the obsolete source, retaining all captured thresholds.
  const performanceMode=recovery?'OFF':configuredPerformanceMode;
  const performanceTable=production ? process.env.DRIVER_PERFORMANCE_TABLE : PERFORMANCE_TABLE;
  if (production && performanceMode!=='OFF' && performanceTable!==PRODUCTION_SNAPSHOT_TABLE) return fail();
  const shadow={checked:0,current:0,different:0,pending:0},pendingPerformance=new Set<string>();
  if(!['OFF','SHADOW','ENFORCE'].includes(performanceMode))return fail();
  const performanceHealth=performanceMode==='OFF'?null:await strongGet(db,performanceTable,{pk:'CONTROL',sk:'HEALTH'});
  const regionAccess=workRegions.create({db,GetCommand,tables:dispatchRegionTables()});
  const previouslyOffered=new Set<string>();
  for(let n=1;n<intent.waveNumber;n++){const wave=await strongGet(db,tables.jobs,{orderId:c.orderId,SK:dispatchWaveSK(c,n)});if(!wave||wave.assignmentId!==c.assignmentId||!Array.isArray(wave.driverIds)||wave.driverIds.length>25||!wave.driverIds.every(quoteEntityIdValid))return fail();for(const id of wave.driverIds)previouslyOffered.add(id);}
  async function read(all:boolean):Promise<Row[]>{
   let cursor:any,rows:Row[]=[],pages=0;const seen=new Set<string>();
   do{
    if(++pages>8)return fail();
    const q={TableName:tables.live,Limit:250,ExclusiveStartKey:cursor,ExpressionAttributeNames:{'#s':'status'},ExpressionAttributeValues:{':available':'available',...(!all?{':region':regionId}:{})}};
    // Live-state staging has no region GSI. Use its existing bounded scan access,
    // retaining the region predicate and strongly hydrating every result below.
    const result:any=await db.send(new ScanCommand({...q,FilterExpression:all?'#s=:available':'current_work_region_id=:region AND #s=:available'}));
    if(!Array.isArray(result.Items??[])||(result.Items?.length??0)>250)return fail();rows.push(...(result.Items??[]));if(rows.length>2000)return fail();cursor=result.LastEvaluatedKey;
    if(cursor){const k=quoteCanonical(cursor);if(seen.has(k))return fail();seen.add(k);}
   }while(cursor);
   const ids=[...new Set(rows.map(r=>r.driverId))];if(!ids.every(quoteEntityIdValid))return fail();
   const live:Row[]=[];
   for(const driverId of ids){const [state,driver]=await Promise.all([strongGet(db,tables.live,{driverId}),(async()=>{const fields=['driverId','cognitoSub','status','registrationStatus','isActive','isVerified','is_verified','documentsVerified','isDeleted','deletedAt','deletionRequestId','isSuspended','isBanned','vehicleType','vehiclePlate','vehicleOperational','personalDocumentReview','registrationPaperUrl','drivingLicenseUrl','nationalIdUrl','work_region_id','home_region_id'];return (await db.send(new GetCommand({TableName:tables.driver,Key:{driverId},ConsistentRead:true,ProjectionExpression:fields.map((_,i)=>'#v'+i).join(','),ExpressionAttributeNames:Object.fromEntries(fields.map((f,i)=>['#v'+i,f]))}))).Item;})()]);
    if(!state||!driver||(driver.isActive!==undefined&&driver.isActive!==true)||!isDriverApproved(driver)||driver.isDeleted===true||driver.deletedAt!=null||driver.deletionRequestId!=null||driver.isSuspended===true||driver.isBanned===true)continue;
    if(c.engine==='FINANCIAL'&&(![driver.status,driver.registrationStatus].some(s=>['APPROVED','VERIFIED'].includes(String(s).toUpperCase()))||state.isActive!==true||state.currentOrderId!=null||(state.activeOrdersCount??0)!==0))continue;
    if(vehicleRegistry.enforce(driver)&&!vehicleRegistry.eligibility(driver,now()).eligible)continue;
    if(workRegions.enforced()){
     const scope=await regionAccess.check(driver,state.current_work_region_id,regionId,intent.waveNumber===1?0:1,{lat:state.lat,lng:state.lng});if(!scope.allowed)continue;
     // Ranking may read these compatibility fields, but authorization came from
     // the approved work region and current authoritative neighbor relation.
     state.home_region_id=driver.work_region_id;state.allowed_region_ids=[regionId];
     state.allowed_region_ids_priority0=scope.priority===0?[regionId]:[];
     state.allowed_region_ids_priority1=scope.priority===1?[regionId]:[];
    }
    const observed=Date.parse(state.locationUpdatedAt);if(profile.positionMaxAgeSeconds!==null&&(!Number.isFinite(observed)||observed>now()||observed+profile.positionMaxAgeSeconds*1000<=now()))continue;
    if(performanceMode!=='OFF'){
     const summary=await strongGet(db,performanceTable,{pk:'DRIVER#'+driverId,sk:'STATE'}),metrics=dispatchMetrics(summary,performanceHealth,now(),profile.newDriverExemption.belowCompletedTrips);
     shadow.checked++;if(metrics){shadow.current++;if(['metricsSnapshot_acceptanceRate','metricsSnapshot_completionRate','metricsSnapshot_consecutiveRejections','metricsSnapshot_totalTrips'].some(k=>state[k]!==metrics[k]))shadow.different++;}else shadow.pending++;
     if(performanceMode==='ENFORCE'){
      // A pending snapshot is infrastructure/data freshness, never an attributed driver rejection.
      if(!metrics){pendingPerformance.add(driverId);continue;}
      Object.assign(state,metrics);
     }
    }
    if(['metricsSnapshot_acceptanceRate','metricsSnapshot_completionRate','metricsSnapshot_responseRate'].some(k=>state[k]!=null&&(!Number.isFinite(state[k])||state[k]<0||state[k]>1)))continue;
    if(['metricsSnapshot_totalTrips','metricsSnapshot_consecutiveRejections'].some(k=>state[k]!=null&&(!Number.isSafeInteger(state[k])||state[k]<0)))continue;
    if(state.rating!=null&&(!Number.isFinite(state.rating)||state.rating<0||state.rating>5))continue;
    if(!recovery&&profile.newDriverExemption.missingHistory==='NOT_EXEMPT'&&!(state.metricsSnapshot_totalTrips!=null&&state.metricsSnapshot_totalTrips<profile.newDriverExemption.belowCompletedTrips)&&[state.metricsSnapshot_acceptanceRate,state.metricsSnapshot_completionRate,state.metricsSnapshot_consecutiveRejections].some(v=>v==null))continue;
    live.push(state);
   }
   return live;
  }
  const selector=createDriverSelection({console:{log(){},warn(){},error(){}},MAX_DISTANCE_KM:20,queryDriversByRegion:()=>read(workRegions.enforced()),queryAllAvailableDrivers:()=>read(true)});
  const thresholds={MIN_ACCEPTANCE_RATE:rule.minimumAcceptancePercent/100,MIN_COMPLETION_RATE:rule.minimumCompletionPercent/100,MAX_CONSECUTIVE_REJECTIONS:rule.maximumConsecutiveDeclines,MAX_DISTANCE_KM:rule.radiusMeters/1000,NEW_DRIVER_BELOW_TRIPS:profile.newDriverExemption.belowCompletedTrips,MISSING_HISTORY:recovery?'LEGACY_COMPAT':profile.newDriverExemption.missingHistory,REOFFER_FROM_WAVE:profile.repeatOffers.reofferFromWave??Number.MAX_SAFE_INTEGER,STRICT_COORDINATES:true,DETERMINISTIC_TIES:true};
  const candidates:Row[]=await selector.getQualifiedDrivers({...job,restaurantLat:point.latitude,restaurantLng:point.longitude,restaurantRegionId:regionId},[...excluded],[...excluded],[...previouslyOffered],rule.recipients==='ALL',Boolean(recovery)&&workRegions.enforced(),intent.waveNumber,thresholds);
  if(rule.recipients==='ALL'&&candidates.length>25)throw Error('DISPATCH_ALL_REQUIRES_PAGED_EXECUTOR');
  if(performanceMode==='ENFORCE'&&!candidates.length&&pendingPerformance.size)throw Error('DISPATCH_PERFORMANCE_REFRESH_PENDING');
  if(performanceMode==='SHADOW')console.info('DRIVER_PERFORMANCE_SHADOW',shadow);
  const selected=candidates.slice(0,rule.recipients==='ALL'?candidates.length:rule.recipients);
  if (!recovery || !selected.length) return selected.map(row => row.driverId);
  const router = options.router;
  if (!router) return fail();
  const routed = await Promise.all(selected.map(async row => ({
    driverId: row.driverId,
    eta: (await router.getRoute({ latitude: row.lat, longitude: row.lng }, point)).route.durationSeconds,
  })));
  return routed.filter(row => row.eta <= recovery.maximumPickupEtaSeconds)
    .sort((left, right) => left.eta - right.eta)
    .map(row => row.driverId);
 };
}
