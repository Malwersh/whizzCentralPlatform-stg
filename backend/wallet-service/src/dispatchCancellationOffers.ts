import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { strongGet, FinancialRow as Row } from './driverFinancialTransaction';
import { financialDispatchTables, isFinancialOrderProduction } from './walletBindings';
import { resolveFinancialOffer } from './financialOfferVersion';
import { quoteEntityIdValid } from './deliveryQuoteRecord';
const {dispatchOfferSK,dispatchWaveSK}=require('../../src/utils/dispatch-cycle-keys');

export async function dismissCancellationOffers({db,orderId,postSocket,now=Date.now}:{
 db:Pick<DynamoDBDocumentClient,'send'>;
 orderId:string;
 postSocket:(connectionId:string,message:Row)=>Promise<unknown>;
 now?:()=>number;
}) {
 if(!quoteEntityIdValid(orderId)) return false;
 const tables=financialDispatchTables();
 const order=await strongGet(db,tables.orders,{PK:'ORDER#'+orderId,SK:'META'});
 if(order?.exceptionCancellation?.state!=='REQUESTED')return false;
 const job=await strongGet(db,tables.jobs,{orderId,SK:'METADATA'});
 if(!job?.dispatchCycle||job.dispatchJobId!==order.deliveryJobId||job.status!=='searching'||
    !Number.isSafeInteger(job.currentWaveNumber)||job.currentWaveNumber<1)return true;
 const cycle=job.dispatchCycle, waveNumber=job.currentWaveNumber;
 const wave=await strongGet(db,tables.jobs,{orderId,SK:dispatchWaveSK(cycle,waveNumber)});
 if(wave?.state!=='READY'||wave.assignmentId!==job.dispatchJobId||!Array.isArray(wave.driverIds)||
    wave.driverIds.length>25)return true;
 const connections=isFinancialOrderProduction(process.env)?'wizz-production-OrderConnections':'WizzUser_websocket_connections_staging';
 await Promise.all(wave.driverIds.filter(quoteEntityIdValid).map(async (driverId:string)=>{
  const [offer,state]=await Promise.all([
   strongGet(db,tables.offers,{orderId,SK:dispatchOfferSK(cycle,driverId,waveNumber)}),
   strongGet(db,tables.live,{driverId}),
  ]);
  if(!offer||!['financial_pending','pending'].includes(offer.responseStatus)||offer.isWinner!==false||
     !quoteEntityIdValid(offer.offerId)||!(Date.parse(offer.expiresAt)>now())||
     typeof state?.connectionId!=='string'||!state.connectionId)return;
  const connection=await strongGet(db,connections,{connectionId:state.connectionId});
  const scope=connection?.identityScope346;
  const subjectId=offer.driverSubjectId??(cycle.engine==='FINANCIAL'?resolveFinancialOffer(offer.financialOffer,true,true).driverSubjectId:null);
  if(!quoteEntityIdValid(subjectId)||scope?.version!==1||scope.role!=='DRIVER'||scope.driverId!==driverId||
     scope.subjectId!==subjectId||!(scope.expiresAt>Math.floor(now()/1000))||
     connection?.isActive===false||connection?.status==='disconnected')return;
  try {
   await postSocket(state.connectionId,{
    type:'offer_no_longer_available',orderId,offerId:offer.offerId,cycleId:cycle.id,
    driverId:subjectId,reason:'ORDER_CANCELLATION_PENDING',
   });
  } catch(error:any) {
   if(error?.statusCode!==410&&error?.$metadata?.httpStatusCode!==410)throw error;
  }
 }));
 return true;
}
