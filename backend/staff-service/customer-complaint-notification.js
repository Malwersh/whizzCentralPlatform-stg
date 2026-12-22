'use strict';
const {createHash}=require('crypto');
const titles={REQUEST_INFO:'نحتاج معلومات لإكمال مراجعة شكواك',DECIDE:'صدر قرار بشأن شكواك',RESOLVE_APPEAL:'صدر قرار مراجعة اعتراضك',CLOSE:'أُغلقت مراجعة شكواك',CLOSE_GOODS_RETURN:'أُغلقت مراجعة شكواك'};
function complaintBody(action,row){
 let raw='';
 if(action==='REQUEST_INFO')raw=row?.customerRequest?.text||'';
 else if(action==='DECIDE'||action==='RESOLVE_APPEAL')raw=Array.isArray(row?.decisions)?(row.decisions.at(-1)?.publicReason||''):'';
 const clean=typeof raw==='string'?raw.replace(/\s+/g,' ').trim():'';
 if(!clean)return 'افتح تفاصيل الشكوى للاطلاع على التحديث.';
 return clean.length>160?clean.slice(0,159)+'…':clean;
}
function complaintNotification({action,actor,order,row,requestId,at,table='staging-WalletNotifications'}){
 if(actor.kind!=='STAFF'||!titles[action])return null;
 const valid=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,149}$/.test(v);
 if(![order.userSub,order.orderId,row.caseId,row.supportSessionId,requestId].every(valid)||row.customerId!==order.userSub||row.orderId!==order.orderId||!Number.isSafeInteger(row.version)||row.version<1||!Number.isFinite(Date.parse(at)))throw Error('COMPLAINT_NOTIFICATION_INVALID');
 const eventId='CN:'+createHash('sha256').update(JSON.stringify(['complaint',order.userSub,row.caseId,requestId])).digest('hex');
 return {Put:{TableName:table,Item:{eventId,driverId:order.userSub,recipientApp:'user',type:'order_complaint_updated',target:'complaint',orderId:order.orderId,caseId:row.caseId,sessionId:row.supportSessionId,caseVersion:row.version,title:titles[action],body:complaintBody(action,row),createdAt:at,deliveryStatus:'PENDING',nextAttemptAt:0,attempts:0,ttl:Math.floor(Date.parse(at)/1000)+30*86400},ConditionExpression:'attribute_not_exists(eventId)'}};
}
module.exports={complaintNotification};
