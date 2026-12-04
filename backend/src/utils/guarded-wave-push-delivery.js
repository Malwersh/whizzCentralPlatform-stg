'use strict';
const {GetCommand,QueryCommand}=require('@aws-sdk/lib-dynamodb');
const {ok}=require('./http');
const {isProduction}=require('./notification-provider-bindings');
const {isOfferDeviceId}=require('./driver-offer-device');
const fail=()=>{throw Error('GUARDED_WAVE_PUSH_NOT_ALLOWED');};
async function sendGuardedWavePush({db,getMessaging,now,env,data,allowed,echo}){
 const production=isProduction(env), stage=production?'production':'staging';
 if(production&&env.PUSH_TOKENS_TABLE!=='wizz-production-PushDeviceTokens')return fail();
 async function get(TableName,Key,fields){const names=Object.fromEntries(fields.map((k,i)=>['#p'+i,k]));return (await db.send(new GetCommand({TableName,Key,ConsistentRead:true,ProjectionExpression:Object.keys(names).join(','),ExpressionAttributeNames:names}))).Item;}
  const targetDeviceId=await allowed();
  try {
   await require('./driver-inbox').recordOffer(db, env, data, now());
  } catch (error) {
   console.warn('DRIVER_INBOX_OFFER_WRITE_FAILED', error.name);
  }
  const noDevice=()=>ok({...echo,success:false,skipped:'NO_ACTIVE_DEVICE',tokensCount:0,successCount:0});
  if(!isOfferDeviceId(targetDeviceId))return noDevice();
  let cursor,tokens=[],pages=0;const cursors=new Set();
  do{
   if(++pages>5)return fail();
   const r=await db.send(new QueryCommand({TableName:env.PUSH_TOKENS_TABLE,IndexName:'SubjectIdIndex',KeyConditionExpression:'subjectId=:sid',ExpressionAttributeValues:{':sid':data.driverId},Limit:100,ExclusiveStartKey:cursor}));
   if(!Array.isArray(r.Items??[])||r.Items?.length>100)return fail();
   for(const row of r.Items||[])if(row.app==='driver'&&row.env===stage&&row.subjectId===data.driverId&&row.deviceId===targetDeviceId&&typeof row.token==='string'&&row.token.length>0&&row.token.length<=4096)tokens.push(row.token);
   cursor=r.LastEvaluatedKey;if(cursor){const s=JSON.stringify(cursor);if(cursors.has(s))return fail();cursors.add(s);}
  }while(cursor);
  tokens=[...new Set(tokens)];if(tokens.length>500)return fail();
  if(!tokens.length)return noDevice();
  const messaging=await getMessaging(),eligible=[];
  const tokenFields=['token','subjectId','app','env','ttl','soundReady','soundEnabled','deviceId','updatedAt'];
  const getToken=token=>get(env.PUSH_TOKENS_TABLE,{token},tokenFields);
  const ownsToken=(row,token)=>row?.token===token&&row.subjectId===data.driverId&&
   row.app==='driver'&&row.env===stage&&row.deviceId===targetDeviceId&&
   Number.isSafeInteger(row.ttl)&&row.ttl>Math.floor(now()/1000);
  // Strongly hydrate after the eventual index and Firebase initialization.
  for(const token of tokens){
   const row=await getToken(token);
   if(ownsToken(row,token))eligible.push(row);
  }
  eligible.sort((a,b)=>String(b.updatedAt??'').localeCompare(String(a.updatedAt??''))||a.token.localeCompare(b.token));
  const device=eligible[0];
  if(!device)return noDevice();
  if(await allowed()!==targetDeviceId)return noDevice();
  const message={tokens:[device.token],notification:{title:'عرض توصيل جديد',body:data.restaurantName?`من ${data.restaurantName} - افتح التطبيق للقبول`:'افتح التطبيق لمراجعة العرض والقبول'},data,
   android:{collapseKey:`wave-offer:${data.offerId}`,priority:'high',ttl:Math.max(0,Date.parse(data.expiresAt)-now()),notification:{sound:'default'}},
   apns:{headers:{'apns-priority':'10','apns-push-type':'alert','apns-collapse-id':require('crypto').createHash('sha256').update(data.offerId).digest('hex'),'apns-expiration':String(Math.floor(Date.parse(data.expiresAt)/1000))},payload:{aps:{sound:'default','content-available':1,'mutable-content':1,category:'new_wave_offer'},type:data.type,action:data.action,driverId:data.driverId,offerId:data.offerId,orderId:data.orderId,cycleId:data.cycleId,eventId:data.eventId}}};
  if(Buffer.byteLength(JSON.stringify({notification:message.notification,data:message.data,apns:message.apns.payload}))>4096)return fail();
  const policy=await require('../handlers/notification-sound-policy').readPolicy(db,production?'wizz-production-PlatformStaff':undefined);
  const currentToken=await getToken(device.token);
  if(!ownsToken(currentToken,device.token)||await allowed()!==targetDeviceId)return noDevice();
  const file=require('../handlers/notification-sound-policy').soundFile(policy,'driverNewOffer',currentToken.soundEnabled!==false,currentToken.soundReady??[]);
  const {successCount}=await messaging.sendEachForMulticast(require('./notification-sound-message').applySound(message,file||null,'driver_offers'));
  if(![0,1].includes(successCount))return fail();
  return ok({...echo,success:successCount===1,tokensCount:1,successCount,failureCount:1-successCount});
}
module.exports={sendGuardedWavePush};
