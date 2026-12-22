const {randomUUID,createHash}=require('crypto');
const {DynamoDBClient}=require('@aws-sdk/client-dynamodb');
const {DynamoDBDocumentClient,GetCommand,QueryCommand,UpdateCommand,DeleteCommand}=require('@aws-sdk/lib-dynamodb');
const {SecretsManagerClient,GetSecretValueCommand}=require('@aws-sdk/client-secrets-manager');
const {unmarshall}=require('@aws-sdk/util-dynamodb');
const admin=require('firebase-admin');
const db=DynamoDBDocumentClient.from(new DynamoDBClient({}));
let messagingPromise;
const {recordNotice} = require('./merchant-inbox');
const {merchantBranchNoticeAllowed} = require('./merchant-financial-device');

function merchantFinancialCopy(type, status) {
  if (type === 'merchant_payout_updated' && status === 'AWAITING_RECEIPT') return {
    title: 'طلب صرف بانتظار تأكيد الاستلام',
    body: 'راجع سند الصرف وأكّد الاستلام بعد استلام المبلغ فعليًا.',
  };
  if (type === 'merchant_payout_updated' && status === 'PAID') return {
    title: 'اكتمل صرف مستحقات الفرع',
    body: 'يمكنك مراجعة تفاصيل الصرف في مستحقات الفرع.',
  };
  if (type === 'merchant_payout_updated') return {
    title: 'تحديث على مستحقات الفرع',
    body: 'راجع حالة طلب الصرف بعد التحقق المالي.',
  };
  if (type === 'wallet_transfer_completed') return {
    title: 'اكتمل تحويل المحفظة',
    body: 'راجع حركة التحويل بعد التحقق المالي.',
  };
  return {
    title: 'تحديث على حساب المتجر',
    body: 'راجع تفاصيل الحركة بعد التحقق المالي.',
  };
}

async function getMessaging(){
 if(!messagingPromise) messagingPromise=(async()=>{
  const secret=await new SecretsManagerClient({}).send(new GetSecretValueCommand({SecretId:process.env.FIREBASE_ADMIN_SA_SECRET_ID}));
  if(!admin.apps.length)admin.initializeApp({credential:admin.credential.cert(JSON.parse(secret.SecretString))});
  return admin.messaging();
 })().catch(error=>{messagingPromise=null;throw error;});
 return messagingPromise;
}
const digest=token=>createHash('sha256').update(token).digest('hex');
const merchantPayoutPrefix='MERCHANT_PAYOUT_NOTICE#';
const merchantPayoutEvent=/^MERCHANT_PAYOUT_NOTICE#[a-f0-9]{64}$/;
const returnNoticeEvent=/^(?:(?:RETURN_TASK_NOTICE|EXCEPTION_FINANCIAL_NOTICE)#[a-f0-9]{64}|DRIVER_PAYOUT#DPO:[a-f0-9]{48}#[1-9][0-9]*)$/;
const {returnNoticeAllowed,returnNoticeDeviceAllowed}=require('./return-notice-device');
const supportReplyPrefix='CN:';
const supportReplyEvent=/^CN:[a-f0-9]{64}$/;
const {supportReplyAllowed,supportReplyDeviceAllowed}=require('./support-reply-device');
async function codNoticeAllowed(client,item,at,supportReplyTables){
 if(item.type==='order_complaint_updated'){
  const valid=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,149}$/.test(v);
  if(item.recipientApp!=='user'||item.target!=='complaint'||![item.driverId,item.orderId,item.caseId,item.sessionId].every(valid))return false;
  const {Item:row}=await client.send(new GetCommand({TableName:supportReplyTables?.cases??'staging-Holds',Key:{orderId:item.orderId,sk:'CUSTOMER_POST_DELIVERY'},ConsistentRead:true,ProjectionExpression:'customerId,caseId,supportSessionId,kind,version'}));
  if(!row||row.customerId!==item.driverId||row.caseId!==item.caseId||row.supportSessionId!==item.sessionId ||
     supportReplyTables && (row.kind!=='CUSTOMER_POST_DELIVERY_CASE' || !Number.isSafeInteger(item.caseVersion) ||
      item.caseVersion<1 || !Number.isSafeInteger(row.version) || row.version<item.caseVersion))return false;
  return !(await client.send(new GetCommand({TableName:supportReplyTables?.deletion??'staging-AccountDeletion',Key:{pk:'ACCOUNT_LIFECYCLE#CUSTOMER#'+item.driverId,sk:'META'},ConsistentRead:true,ProjectionExpression:'pk,sk'}))).Item;
 }

 if(item.type==='wallet_cash_payout'){
  if(typeof item.driverId!=='string'||!/^[A-Za-z0-9_-]{1,150}$/.test(item.driverId)||!/^DPO:[a-f0-9]{48}$/.test(item.payoutId||''))return false;
  const {Item:driver}=await client.send(new GetCommand({TableName:'WhizzDrivers_staging',Key:{driverId:item.driverId},ConsistentRead:true,ProjectionExpression:'driverId,cognitoSub,isDeleted,deletedAt,deletionRequestId'}));
  if(!driver||(driver.cognitoSub??driver.driverId)!==item.driverId||driver.isDeleted===true||driver.deletedAt!=null||driver.deletionRequestId!=null)return false;
  return !(await client.send(new GetCommand({TableName:'staging-AccountDeletion',Key:{pk:'ACCOUNT_LIFECYCLE#DRIVER#'+item.driverId,sk:'META'},ConsistentRead:true,ProjectionExpression:'pk,sk'}))).Item;
 }
 const returnTask=item.type==='driver_return_task_updated';
 const exceptionFinance=item.type==='driver_exception_financial_updated';
 const dispatch=item.type==='dispatch_offer_closed';
 if(item.type!=='wallet_cod_lifecycle'&&!dispatch&&!returnTask&&!exceptionFinance)return true;
 const mode=dispatch?process.env.DISPATCH_RESPONSE_NOTIFICATIONS_MODE:process.env.FINANCIAL_COD_NOTIFICATIONS_MODE;
 if(mode!=='REQUIRED'||process.env.STAGE!=='staging'||process.env.AWS_REGION!=='us-east-1'||process.env.FINANCIAL_COD_ACCOUNT_ID!=='699561669180')throw Error(dispatch?'DISPATCH_NOTICE_DISABLED':'COD_NOTICE_DISABLED');
 const driverId=dispatch?item.dispatchDriverId:item.financialDriverId,subjectId=dispatch?item.dispatchSubjectId:item.financialSubjectId;
 const rollout=require('./finance-rollout').createFinanceRollout({db:client,now:()=>at});await rollout.order(item.orderId,'NOTIFY');rollout.driver(item.orderId,driverId,subjectId);
 const valid=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_:#.-]{0,149}$/.test(v);
 if(![driverId,subjectId,item.branchId].every(valid)||item.driverId!==subjectId||item.recipientApp!=='driver')return false;
 if(exceptionFinance&&(!/^EXCEPTION_FINANCIAL_NOTICE#[a-f0-9]{64}$/.test(item.eventId||'')||!valid(item.caseId)||!valid(item.orderId)))return false;
 if(returnTask&&(!/^RETURN_TASK_NOTICE#[a-f0-9]{64}$/.test(item.eventId||'')||!valid(item.orderId)||!valid(item.returnId)))return false;
 if(dispatch&&(!Number.isFinite(Date.parse(item.dispatchNoticeExpiresAt))||Date.parse(item.dispatchNoticeExpiresAt)<=at))return false;
 if(dispatch&&(![item.offerId,item.orderId,item.cycleId].every(valid)||!/^DR:[a-f0-9]{48}:EVENT$/.test(item.responseOperationId||'')))return false;
 const {Item:driver}=await client.send(new GetCommand({TableName:'WhizzDrivers_staging',Key:{driverId},ConsistentRead:true,
  ProjectionExpression:'driverId,cognitoSub,isDeleted,deletedAt,deletionRequestId'}));
 if(!driver||(driver.cognitoSub??driver.driverId)!==subjectId||driver.isDeleted===true||driver.deletedAt!=null||driver.deletionRequestId!=null)return false;
 for(const pk of new Set(['ACCOUNT_LIFECYCLE#DRIVER#'+driverId,'ACCOUNT_LIFECYCLE#DRIVER#'+subjectId,'BUSINESS_LIFECYCLE#MERCHANT#'+item.branchId])){
  if((await client.send(new GetCommand({TableName:'staging-AccountDeletion',Key:{pk,sk:'META'},ConsistentRead:true,ProjectionExpression:'pk,sk'}))).Item)return false;
 }
 return true;
}

function createWorker(client,messaging,clock=()=>Date.now(),{merchantPayoutTables,supportReplyTables,returnNoticeTables,driverReviewTables,canRetry=()=>true}={}){
 if([merchantPayoutTables,supportReplyTables,returnNoticeTables,driverReviewTables].filter(Boolean).length>1)throw Error('AMBIGUOUS_NOTICE_SCOPE');
 const binding=merchantPayoutTables??supportReplyTables??returnNoticeTables??driverReviewTables;
 const table=binding?.outbox??process.env.WALLET_NOTIFICATIONS_TABLE;
 const pushTokens=binding?.pushTokens??process.env.PUSH_TOKENS_TABLE;
 const scopedNotice=merchantPayoutTables
  ? {prefix:merchantPayoutPrefix,event:merchantPayoutEvent,type:'merchant_payout_updated',app:'merchant'}
  : supportReplyTables
   ? {prefix:supportReplyPrefix,event:supportReplyEvent,type:'support_reply',app:'user'}
   : returnNoticeTables?{event:returnNoticeEvent}:driverReviewTables
     ? {prefix:'DRIVER_REVIEW#',event:/^DRIVER_REVIEW#[A-Za-z0-9:#_-]{1,240}$/}
     : null;
 const scope=driverReviewTables?{
  expression:' AND (#type = :account OR #type = :documents) AND recipientApp = :driver',
  names:{'#type':'type'},
  values:{':account':'driver_review_changed',':documents':'driver_document_review_changed',':driver':'driver'},
 }:merchantPayoutTables?{
  expression:' AND #type = :payout AND recipientApp = :merchant',
  names:{'#type':'type'},
  values:{':payout':'merchant_payout_updated',':merchant':'merchant'},
 }:returnNoticeTables?{
  expression:' AND ((#type IN (:task, :driverFinance, :driverPayout) AND recipientApp = :driver) OR (#type = :merchantFinance AND recipientApp = :merchant))',
  names:{'#type':'type'},
  values:{':task':'driver_return_task_updated',':driverFinance':'driver_exception_financial_updated',
   ':driverPayout':'wallet_cash_payout',':merchantFinance':'merchant_exception_financial_updated',':driver':'driver',':merchant':'merchant'},
 }:supportReplyTables?{
  expression:' AND #type IN (:noticeType, :complaintType) AND recipientApp = :noticeApp',
  names:{'#type':'type'},
  values:{':noticeType':scopedNotice.type,':complaintType':'order_complaint_updated',':noticeApp':scopedNotice.app},
 }:{expression:'',values:{}};
 async function noticeAllowed(item) {
  if(driverReviewTables){
   const key={pk:'ACCOUNT_LIFECYCLE#DRIVER#'+item.driverId,sk:'META'};
   const {Item}=await client.send(new GetCommand({TableName:driverReviewTables.lifecycle,
    Key:key,ConsistentRead:true,ProjectionExpression:'pk'}));
   return !Item;
  }
  return returnNoticeTables?returnNoticeAllowed(client,item,returnNoticeTables):
   await codNoticeAllowed(client,item,clock(),supportReplyTables)&&(!supportReplyTables||await supportReplyAllowed(client,item,supportReplyTables));
 }
 async function processEvent(eventId){
  if(scopedNotice&&!scopedNotice.event.test(eventId))return;
  const now=Math.floor(clock()/1000),owner=randomUUID();
  let item;
  // Scope discovery precedes taking a lease on a new financial/dispatch notice.
  if(!returnNoticeTables&&(process.env.FINANCIAL_COD_NOTIFICATIONS_MODE==='REQUIRED'||process.env.DISPATCH_RESPONSE_NOTIFICATIONS_MODE==='REQUIRED')){
   const selected=(await client.send(new GetCommand({TableName:table,Key:{eventId},ConsistentRead:true}))).Item;
   if(selected&&['wallet_cod_lifecycle','dispatch_offer_closed','driver_return_task_updated','driver_exception_financial_updated'].includes(selected.type)){
    const rollout=require('./finance-rollout').createFinanceRollout({db:client,now:clock});
    if(!rollout.containsOrder(selected.orderId))return;
    await rollout.order(selected.orderId,'NOTIFY');rollout.driver(selected.orderId,selected.dispatchDriverId??selected.financialDriverId,selected.dispatchSubjectId??selected.financialSubjectId);
   }
  }
  try{
   const result=await client.send(new UpdateCommand({TableName:table,Key:{eventId},UpdateExpression:'SET leaseOwner = :owner, leaseUntil = :lease ADD attempts :one',ConditionExpression:'deliveryStatus = :pending AND nextAttemptAt <= :now AND (attribute_not_exists(leaseUntil) OR leaseUntil < :now)'+scope.expression,ExpressionAttributeValues:{':owner':owner,':lease':now+120,':one':1,':pending':'PENDING',':now':now,...scope.values},ExpressionAttributeNames:scope.names,ReturnValues:'ALL_NEW'}));
   item=result.Attributes;
  }catch(error){if(error.name==='ConditionalCheckFailedException')return;throw error;}
  const delivered=new Set(item.deliveredTokenHashes || []);
  let retry=false,hadToken=false,suppressed=false;
  try{
   if(!await noticeAllowed(item))suppressed=true;
   if (!suppressed && process.env.MERCHANT_INBOX_TABLE && item.recipientApp === 'merchant' &&
       item.type === 'merchant_payout_updated' && merchantPayoutEvent.test(item.eventId) &&
       await merchantBranchNoticeAllowed(client, item, item.branchId, merchantPayoutTables)) {
     await recordNotice(client, {branch: item.branchId, owner: item.driverId, recipient: item.driverId,
       eventId: item.eventId, type: item.type, ...merchantFinancialCopy(item.type, item.payoutStatus),
       data: {payoutId: item.payoutId}});
   }
   let cursor;
   do{
    if(suppressed)break;
    const result=await client.send(new QueryCommand({TableName:pushTokens,IndexName:'SubjectIdIndex',KeyConditionExpression:'subjectId = :driver',ExpressionAttributeValues:{':driver':item.driverId},ExclusiveStartKey:cursor}));
    for(const record of result.Items || []){
     if(record.app!==(item.recipientApp || 'driver') || !record.token)continue;
     if(driverReviewTables&&(record.env!=='production'||record.subjectId!==item.driverId||
       (record.ttl!=null&&record.ttl<=Math.floor(clock()/1000))))continue;
     if(returnNoticeTables&&!await returnNoticeDeviceAllowed(client,item,record,returnNoticeTables,clock()))continue;
     if(supportReplyTables&&!await supportReplyDeviceAllowed(client,item,record,supportReplyTables,clock()))continue;
     hadToken=true;
     const hash=digest(record.token);
     if(delivered.has(hash))continue;
     try{
      if(!await noticeAllowed(item)){suppressed=true;break;}
      if(driverReviewTables){
       const {Item:current}=await client.send(new GetCommand({TableName:pushTokens,
        Key:{token:record.token},ConsistentRead:true}));
       if(current?.subjectId!==item.driverId||current.app!=='driver'||current.env!=='production'||
         (current.ttl!=null&&current.ttl<=Math.floor(clock()/1000)))continue;
      }
      const financialDevicePolicy=merchantPayoutTables||returnNoticeTables||process.env.MERCHANT_FINANCIAL_DEVICE_POLICY_ENABLED==='true';
      if(['merchant_payout_updated','merchant_exception_financial_updated'].includes(item.type)&&!financialDevicePolicy)continue;
      if(financialDevicePolicy&&!await require('./merchant-financial-device').merchantFinancialDeviceAllowed(client,item,record,clock(),merchantPayoutTables??returnNoticeTables))continue;
      const sender=await messaging();
      await sender.send({token:record.token,notification:item.recipientApp==='merchant'?merchantFinancialCopy(item.type, item.payoutStatus):supportReplyTables?(item.type==='support_reply'?{title:item.title || 'رد جديد من الدعم',body:item.body || 'وصل رد على محادثتك.'}:{title:item.title || 'تحديث على شكوى طلبك',body:item.body || 'افتح تفاصيل الشكوى للاطلاع على التحديث.'}):{title:item.title,body:item.body},data:item.recipientApp==='merchant'?{type:item.type,eventId:item.eventId,driverId:item.driverId,...(item.type==='merchant_payout_updated'?{branchId:item.branchId,payoutId:item.payoutId}:{}),action:'open_wallet'}:item.type==='dispatch_offer_closed'?{type:'offer_taken',action:'remove_offer',eventId:item.eventId,driverId:item.driverId,offerId:item.offerId,orderId:item.orderId,cycleId:item.cycleId}:{type:item.type,eventId:item.eventId,driverId:item.driverId,...(item.orderId?{orderId:item.orderId}:{}),...(item.sessionId?{sessionId:item.sessionId}:{}),topupId:item.topupId || '',amount:['wallet_cod_lifecycle','driver_return_task_updated','driver_exception_financial_updated'].includes(item.type)?'':String(item.amount || 0),reviewStatus:item.reviewStatus || '',action:item.type==='driver_return_task_updated'?'open_notifications':item.type==='order_complaint_updated'?'open_complaint':item.type==='support_reply'?'open_support':item.type==='driver_review_changed'?'refresh_profile':item.type==='driver_document_review_changed'?'open_driver_documents':'open_wallet'},android:{priority:'high',notification:{tag:item.eventId}},apns:{headers:{'apns-priority':'10','apns-push-type':'alert','apns-collapse-id':digest(item.eventId).slice(0,48)},payload:{aps:{sound:'default','content-available':1}}}});
      await client.send(new UpdateCommand({TableName:table,Key:{eventId},UpdateExpression:'ADD deliveredTokenHashes :hash',ConditionExpression:'leaseOwner = :owner',ExpressionAttributeValues:{':hash':new Set([hash]),':owner':owner}}));
      delivered.add(hash);
     }catch(error){
      if(['messaging/registration-token-not-registered','messaging/invalid-registration-token'].includes(error.code)){
       if(!binding)await client.send(new DeleteCommand({TableName:pushTokens,Key:{token:record.token}}));
      }else{retry=true;console.warn('Wallet push attempt failed',{eventId,code:error.code || error.name});}
     }
    }
    cursor=result.LastEvaluatedKey;
   }while(cursor&&!suppressed);
  }catch(error){retry=true;console.warn('Wallet push registry unavailable',{eventId,code:error.code || error.name});}
  if(!hadToken)retry=true;
  const expired=now-Math.floor(Date.parse(item.createdAt)/1000)>=86400 || item.attempts>=24;
  const status=suppressed?'SUPPRESSED':retry?(expired?'UNDELIVERABLE':'PENDING'):(delivered.size?'SENT':'UNDELIVERABLE');
  const values={':owner':owner,':status':status,':next':now+Math.min(3600,60*Math.pow(2,Math.min(item.attempts-1,6))),':updated':new Date(clock()).toISOString()};
  let expression='SET deliveryStatus = :status, nextAttemptAt = :next, updatedAt = :updated';
  if(status!=='PENDING'){expression+=', #ttl = :ttl';values[':ttl']=now+30*86400;}
  await client.send(new UpdateCommand({TableName:table,Key:{eventId},UpdateExpression:expression+' REMOVE leaseOwner, leaseUntil',ConditionExpression:'leaseOwner = :owner',ExpressionAttributeValues:values,...(status!=='PENDING'?{ExpressionAttributeNames:{'#ttl':'ttl'}}:{})}));
 }
 async function handler(event){
  const failures=[];
  if(event.Records){
   for(const record of event.Records){
    if(record.eventName!=='INSERT')continue;
    try{await processEvent(unmarshall(record.dynamodb.Keys).eventId);}catch(error){console.warn('Wallet outbox processing failed',{code:error.name});failures.push({itemIdentifier:record.dynamodb.SequenceNumber});}
   }
  }else{
   let cursor,processed=0;
   do{
    const values={':pending':'PENDING',':now':Math.floor(clock()/1000)};
    const filter=scopedNotice?{
     FilterExpression:scopedNotice.prefix?'begins_with(eventId, :prefix)'+scope.expression:scope.expression.slice(5),
     ExpressionAttributeNames:scope.names,
     ExpressionAttributeValues:{...values,...(scopedNotice.prefix?{':prefix':scopedNotice.prefix}:{}),...scope.values},
    }:{ExpressionAttributeValues:values};
    const result=await client.send(new QueryCommand({TableName:table,IndexName:'PendingDelivery',KeyConditionExpression:'deliveryStatus = :pending AND nextAttemptAt <= :now',Limit:25-processed,ExclusiveStartKey:cursor,...filter}));
    for(const item of result.Items || []){
     if(!canRetry())break;
     try{await processEvent(item.eventId);}catch(error){console.warn('Wallet retry failed',{eventId:item.eventId,code:error.name});}
     processed++;
    }
    cursor=result.LastEvaluatedKey;
   }while(scopedNotice&&cursor&&processed<25&&canRetry());
  }
  return {batchItemFailures:failures};
 }
 return {handler,processEvent};
}
exports.createWorker=createWorker;
exports.handler=(event)=>createWorker(db,getMessaging).handler(event);
