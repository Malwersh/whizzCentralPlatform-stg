'use strict';
const {LambdaClient,InvokeCommand}=require('@aws-sdk/client-lambda');
const {GetCommand}=require('@aws-sdk/lib-dynamodb');
const PATH='/staff/order-management';
const fail=(code,status)=>Object.assign(Error(code),{status});
async function readStoreOrderReference(db, query) {
 const { branchId, businessDate } = query;
 const number = typeof query.storeOrderNumber === 'string'
  ? query.storeOrderNumber.trim().replace(/^#/, '').replace(/[٠-٩۰-۹]/g, digit =>
    String(digit.charCodeAt(0) - (digit <= '٩' ? 0x0660 : 0x06f0))) : '';
 const date = typeof businessDate === 'string' ? Date.parse(businessDate) : NaN;
 if(typeof branchId !== 'string' || !/^[A-Za-z0-9_.:#-]{1,150}$/.test(branchId) ||
    !/^[0-9]{4,16}$/.test(number) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(businessDate) ||
    !Number.isFinite(date) || new Date(date).toISOString().slice(0,10) !== businessDate ||
    query.orderId !== undefined) throw fail('INVALID_STORE_ORDER_REFERENCE',400);

 const operationId = 'STORE_ORDER_NUMBER#' + encodeURIComponent(branchId) + '#' + businessDate + '#' + number;
 const {Item: entry} = await db.send(new GetCommand({
  TableName:'staging-WalletLifecycle', Key:{operationId}, ConsistentRead:true,
 }));
 const orderId = entry?.targetOrderId;
 if(typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,150}$/.test(orderId))
  throw fail('STORE_ORDER_NOT_FOUND',404);
 const {Item: order} = await db.send(new GetCommand({
  TableName:'WizzOrders', Key:{PK:'ORDER#'+orderId,SK:'META'}, ConsistentRead:true,
  ProjectionExpression:'orderId,orderNumber,storeId,storeOrderNumber,storeOrderBusinessDate,isDeleted,deletedAt,deletionRequestId,ttlEpoch',
 }));
 if(order?.orderId !== orderId || order.storeId !== branchId || order.storeOrderNumber !== number ||
    order.storeOrderBusinessDate !== businessDate || order.isDeleted || order.deletedAt || order.deletionRequestId ||
    (Number.isFinite(order.ttlEpoch) && order.ttlEpoch <= Math.floor(Date.now()/1000)))
  throw fail('STORE_ORDER_NOT_FOUND',404);
 return {success:true,orderId,orderNumber:order.orderNumber,storeOrderNumber:number,businessDate,branchId};
}
async function route(ctx,actor,method,path,input={}){
 if(actor.scope?.allRegions!==true||!ctx.allowed(actor,'orders.read'))throw fail('PERMISSION_REQUIRED',403);
 if(path!==PATH||!['GET','POST'].includes(method))throw fail('NOT_FOUND',404);
 if(method==='GET'&&ctx.query?.storeOrderNumber!==undefined)return readStoreOrderReference(ctx.db,ctx.query);
 const body=method==='GET'?{action:'READ',orderId:ctx.query?.orderId}:input;
 if(method==='POST'){
  if(!ctx.enrolled)throw fail('ENROLLMENT_REQUIRED',403);ctx.recent(ctx.claims);
  if(!['REQUEST_CANCELLATION','CANCEL_ORDER','UNASSIGN_REDISPATCH'].includes(body.action))throw fail('INVALID_ORDER_MANAGEMENT',400);
  if(!ctx.allowed(actor,['REQUEST_CANCELLATION','CANCEL_ORDER'].includes(body.action)?'orders.cancel':'orders.assign'))throw fail('PERMISSION_REQUIRED',403);
 }
 const r=await (ctx.lambda||new LambdaClient({region:'us-east-1'})).send(new InvokeCommand({FunctionName:'arn:aws:lambda:us-east-1:699561669180:function:staging-driver-financial-accept',InvocationType:'RequestResponse',Payload:Buffer.from(JSON.stringify({action:'staff_order_management',accessToken:ctx.accessToken,body}))}));
 let data;try{if(r.FunctionError)throw Error();data=JSON.parse(Buffer.from(r.Payload).toString());}catch{throw fail('ORDER_MANAGEMENT_UNAVAILABLE',503);}
 if(data.statusCode!==200||data.result?.success!==true)throw fail(data.code||'ORDER_MANAGEMENT_UNAVAILABLE',[401,403,409,503].includes(data.statusCode)?data.statusCode:409);
 return data.result;
}
module.exports={PATH,route};
