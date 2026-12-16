'use strict';
const shared=require('./merchant_login_roles');
const branches='wizz-production-Merchants';

function createProductionRoleReader({db,GetCommand,QueryCommand}) {
 return shared.createRoleReader({db,GetCommand,QueryCommand,platform:'wizz-production-MerchantPlatform',
  branches,lifecycle:'wizz-production-AccountDeletion',
  ownsBranch:async sub=>{
   let cursor;
   do {
    const page=await db.send(new QueryCommand({TableName:branches,IndexName:'ownerId-index',
     KeyConditionExpression:'ownerId=:owner',ExpressionAttributeValues:{':owner':sub},
     ProjectionExpression:'businessId',ExclusiveStartKey:cursor}));
    for(const candidate of page.Items||[]) {
     const b=(await db.send(new GetCommand({TableName:branches,Key:{businessId:candidate.businessId},ConsistentRead:true}))).Item;
     if(b?.ownerId===sub&&b.cognitoUserId===sub&&!b.deletedAt&&!b.isDeleted&&!b.deletionRequestId&&b.status!=='DELETED')return true;
    }
    cursor=page.LastEvaluatedKey;
   } while(cursor);
   return false;
  }});
}

module.exports={...shared,createProductionRoleReader};
