'use strict';

const {DynamoDBClient}=require('@aws-sdk/client-dynamodb');
const {DynamoDBDocumentClient}=require('@aws-sdk/lib-dynamodb');
const {getMessaging}=require('../../../backend/src/utils/firebase');
const {createWorker}=require('../../../backend/wallet-service/notification-worker');
const {handler: reviewEvents}=require('../../../backend/driver-review-notifications');

const db=DynamoDBDocumentClient.from(new DynamoDBClient({}));
exports.handler=async (event,context)=>{
 if(process.env.ENVIRONMENT!=='production'||process.env.AWS_REGION!=='us-east-1')
  throw Error('DRIVER_REVIEW_NOTIFICATIONS_ENVIRONMENT_REQUIRED');
 if(event.action==='verify-provider'){await getMessaging();return {providerReady:true};}
 if(event.Records)return reviewEvents(event);
 if(event.action==='expiry')return reviewEvents({source:'aws.events','detail-type':'Scheduled Event'});
 if(event.action!=='delivery')throw Error('DRIVER_REVIEW_NOTIFICATIONS_ACTION_REQUIRED');
 return createWorker(db,getMessaging,Date.now,{
  driverReviewTables:{
   outbox:'wizz-production-WalletNotifications',
   pushTokens:'wizz-production-PushDeviceTokens',
   lifecycle:'wizz-production-AccountDeletion',
  },
  canRetry:()=>context.getRemainingTimeInMillis()>5000,
 }).handler(event);
};
