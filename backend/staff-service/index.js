'use strict';
const workflow=require('./write-workflow');const direct=()=>workflow.direct?.()===true;
const {randomUUID}=require('crypto');
const {DynamoDBClient}=require('@aws-sdk/client-dynamodb');
const {DynamoDBDocumentClient,GetCommand,TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const {CognitoIdentityProviderClient,AdminGetUserCommand}=require('@aws-sdk/client-cognito-identity-provider');
const {CognitoJwtVerifier}=require('aws-jwt-verify');
const staffManagement=require('./staff-management');
const driverRoutes=require('./drivers');
const settingsRoutes=require('./operational-settings');
const deletionRoutes=require('./account-deletion');
const onboardingPolicy=require('./onboarding-policy');
const {effective,allowed}=require('./catalog');
const db=DynamoDBDocumentClient.from(new DynamoDBClient({}),{marshallOptions:{removeUndefinedValues:true}}),cognito=new CognitoIdentityProviderClient({});
const table=process.env.STAFF_TABLE;
const verifier=CognitoJwtVerifier.create({userPoolId:process.env.USER_POOL_ID,clientId:process.env.CLIENT_ID,tokenUse:'access'});
const validId=id=>typeof id==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
const key=id=>({pk:'EMPLOYEE#'+id,sk:'PROFILE'});
const response=(statusCode,data)=>({statusCode,headers:{'Content-Type':'application/json','Access-Control-Allow-Origin':process.env.FRONTEND_ORIGIN},body:JSON.stringify(data)});
const fail=(code,status=403)=>Object.assign(Error(code),{status});
async function employee(id){return (await db.send(new GetCommand({TableName:table,Key:key(id),ConsistentRead:true}))).Item;}
async function validateRegions(assignment){for(const regionId of assignment.scope.regionIds){const {Item}=await db.send(new GetCommand({TableName:process.env.REGIONS_TABLE,Key:{regionId},ConsistentRead:true,ProjectionExpression:'regionId'}));if(!Item)throw fail('UNKNOWN_REGION',400);}}
function recent(claims){const age=Math.floor(Date.now()/1000)-claims.auth_time;if(!Number.isInteger(claims.auth_time)||age< -30||(age>300&&!(process.env.PLATFORM_ENVIRONMENT==='staging'&&process.env.PLATFORM_SESSION_POLICY==='VALID_SESSION')))throw fail('REAUTH_REQUIRED');}
function guard(person){return {ConditionCheck:{TableName:table,Key:key(person.employeeId),ConditionExpression:'#v = :v AND #s = :active',ExpressionAttributeNames:{'#v':'version','#s':'status'},ExpressionAttributeValues:{':v':person.version,':active':'ACTIVE'}}};}
function audit(actor,action,before,after,id){return require('./audit-trail').write(table,null,actor,action,before,after,id);}
async function handler(event){
 if(event?.action==='home_discovery_tick'&&!event.httpMethod&&!event.requestContext){
  const withReturns=table==='staging-PlatformStaff'&&process.env.RECOMMENDATION_RETURN_STATS_ENABLED==='true';
  const readRecommendationReturns=withReturns?require('./recommendation-return-source').recommendationReturnReader(db):undefined;
  return require('./home-discovery').rebuild({db,table,readRecommendationReturns});
 }
 if(event?.action==='commercial_notice_tick'&&!event.httpMethod&&!event.requestContext)return require('./commercial-notices').tick({db});
 if(event?.action==='commercial_notice_due_tick'&&!event.httpMethod&&!event.requestContext&&table==='staging-PlatformStaff'){
  const result=await require('./commercial-notices').tickDue({db,dryRun:event.dryRun===true});
  console.log(JSON.stringify({event:'commercial_notice_due_tick',dryRun:event.dryRun===true,...result}));
  return result;
 }
 if(event?.action==='merchant_device_payout')return require('./merchant-device-payouts').handle({db,enabled:process.env.SETTLEMENT_SCHEDULE_ADMIN_ENABLED==='true'},event);
 if(event?.action==='settlement_schedule_owner')return require('./commercial-owner').handle({db,cognito,table,financialLockEnabled:process.env.MERCHANT_OWNER_FINANCIAL_LOCK_ENABLED==='true',enabled:process.env.SETTLEMENT_SCHEDULE_ADMIN_ENABLED==='true'},event);
 if(event?.action==='commercial_owner')return require('./commercial-owner').handle({db,cognito,table,audit,financialLockEnabled:process.env.MERCHANT_OWNER_FINANCIAL_LOCK_ENABLED==='true',enabled:process.env.COMMERCIAL_ADMIN_ENABLED==='true',deliveryFundingEnabled:process.env.DELIVERY_FUNDING_MANAGEMENT_ENABLED==='true'},event);
 try{
  if(((event.httpMethod==='GET'&&['/staff/public/home-slideshow','/staff/public/home-offer'].includes(event.path))||(event.httpMethod==='POST'&&event.path==='/staff/public/slideshow-events')))return response(200,await require('./home-slideshow').publicFeed({db,table},event));
  const token=(event.headers?.Authorization||event.headers?.authorization||'').replace(/^Bearer\s+/i,'');let claims;
  try{claims=await verifier.verify(token);}catch(_){return response(401,{error:'UNAUTHORIZED'});}
  const actor=await employee(claims.sub);if(!actor||actor.employeeId!==claims.sub||['DELETING','DELETED'].includes(actor.status))throw fail('EMPLOYEE_INACTIVE');
  const live=await cognito.send(new AdminGetUserCommand({UserPoolId:process.env.USER_POOL_ID,Username:claims.username}));if(!live.Enabled||live.UserAttributes?.find(a=>a.Name==='sub')?.Value!==claims.sub)throw fail('EMPLOYEE_INACTIVE');
  const enrolled=live.UserMFASettingList?.includes('SOFTWARE_TOKEN_MFA')===true;
  const audit=(id,action,before,after,requestId)=>require('./audit-trail').write(table,actor,id,action,before,after,requestId);
  if(event.httpMethod==='POST'&&event.path==='/staff/enrollment/finish'){
   if(actor.status==='ACTIVE')return response(200,{active:true});
   if(actor.status!=='INVITED'||actor.activationApproved!==true||!enrolled||live.UserStatus!=='CONFIRMED')throw fail('ENROLLMENT_REQUIRED');
   const next={...actor,status:'ACTIVE',version:actor.version+1,minimumAuthTime:Math.floor(Date.now()/1000)+1,activatedAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
   await db.send(new TransactWriteCommand({TransactItems:[{Put:{TableName:table,Item:next,ConditionExpression:'#v = :v AND #s = :invited AND activationApproved = :approved',ExpressionAttributeNames:{'#v':'version','#s':'status'},ExpressionAttributeValues:{':v':actor.version,':invited':'INVITED',':approved':true}}},audit(actor.employeeId,'STAFF_ACTIVATED',actor,next,randomUUID())]}));
   return response(200,{active:true,requiresNewLogin:true});
  }
  if(event.httpMethod==='GET'&&event.path==='/staff/me'&&actor.status==='INVITED')return response(200,{employee:actor,permissions:[],activationRequired:true});
  if(actor.status!=='ACTIVE')throw fail('EMPLOYEE_INACTIVE');
  if(actor.mfaRequired&&!enrolled)throw fail('ENROLLMENT_REQUIRED');
  if((actor.minimumAuthTime||0)>(claims.auth_time||0))throw fail('REAUTH_REQUIRED');
  const method=event.httpMethod,path=event.path;const requirePermission=p=>{if(!allowed(actor,p))throw fail('PERMISSION_REQUIRED');};
  if(method==='GET'&&path==='/staff/me')return response(200,{employee:actor,permissions:effective(actor),directWrite:direct()});
  if(path==='/staff/regions/manage'||path.startsWith('/staff/regions/manage/')){
   let regionInput={};if(method==='POST'){try{regionInput=JSON.parse(event.body||'{}');if(!regionInput||typeof regionInput!=='object'||Array.isArray(regionInput))throw Error();}catch{throw fail('INVALID_BODY',400);}}
   try{return response(200,await require('../region-management/api-entry').route({db,table,sdk:require('@aws-sdk/lib-dynamodb'),allowed,guard,audit},actor,method,path,regionInput));}
   catch(error){return response(error.status||503,{error:error.code||'REGION_MANAGEMENT_UNAVAILABLE',...(error.details?{details:error.details}:{})});}
  }

  const managementContext={db,cognito,table,regionsTable:process.env.REGIONS_TABLE,pool:process.env.USER_POOL_ID,financeAuditTable:process.env.FINANCIAL_AUDIT_TABLE,employee,key,guard,audit,validateRegions,recent,requirePermission,response,fail,validId};
  if(method==='GET'&&staffManagement.matches(method,path))return await staffManagement.route(managementContext,event,actor,claims,enrolled);
  if(method==='GET'&&/^\/staff\/drivers\/[^/]+\/vehicles$/.test(path))return response(200,await require('./driver-vehicles').route({db,driversTable:process.env.DRIVERS_TABLE,guard,audit,id:randomUUID},actor,method,path));
  if(method==='GET'&&path.startsWith('/staff/drivers'))return response(200,await driverRoutes.route({db,driversTable:process.env.DRIVERS_TABLE,regionsTable:process.env.REGIONS_TABLE,derivedTable:process.env.DERIVED_REGIONS_TABLE},actor,method,path));
  let input;try{input=JSON.parse(event.body||'{}');if(!input||typeof input!=='object'||Array.isArray(input))throw Error();}catch(_){throw fail('INVALID_BODY',400);}
  if(path==='/staff/offers'||path.startsWith('/staff/offers/'))return response(200,await require('./offers').route({db,table,guard,audit,query:event.queryStringParameters},actor,method,path,input));
  if(path.startsWith('/staff/settings/return-operations'))return response(200,await require('./return-operations-settings').route({settingsRoute:settingsRoutes.route,db,table,employee,guard,audit,enrolled,recent,claims,allowed},actor,method,path,input));
  if(path==='/staff/company-accounts')return response(200,await require('./company-accounts').route({db,table,employee,guard,audit,enrolled,recent,claims,allowed,query:event.queryStringParameters,deadline:Date.now()+22000},actor,method,path,input));
  if(path==='/staff/pickup-issues')return response(200,await require('./pickup-issue-workflow').route({db,guard,audit,enrolled,recent,claims,allowed},actor,method,method==='GET'?event.queryStringParameters||{}:input));
  if(path==='/staff/customer-benefit-compensation')return response(200,await require('./customer-benefit-compensation').route({db,guard,audit,enrolled,recent,claims},actor,method,method==='GET'?event.queryStringParameters||{}:input));
  if(path==='/staff/cancellation-compensation')return response(200,await require('./cancellation-compensation').route({allowed,enrolled,recent,claims,query:event.queryStringParameters,accessToken:token},actor,method,path,input));
  if(path==='/staff/driver-cash-payouts'&&method==='POST')return response(200,await require('./driver-cash-payouts').route({db,allowed,enrolled,recent,claims,accessToken:token},actor,input));
  if(path==='/staff/order-management')return response(200,await require('./order-management').route({db,allowed,enrolled,recent,claims,query:event.queryStringParameters,accessToken:token},actor,method,path,input));
  if(path==='/staff/order-exceptions'||path.startsWith('/staff/order-exceptions/'))return response(200,await require('./order-exception-cases').route({db,table,employee,guard,audit,enrolled,recent,claims,allowed,query:event.queryStringParameters,accessToken:token},actor,method,path,input));
  if(path==='/staff/settings/dispatch-followup'||path.startsWith('/staff/settings/dispatch-followup/'))return response(200,await require('./dispatch-followup').settings({db,table,employee,guard,audit,requirePermission,recent,claims,allowed,enrolled,settingsRoute:require('./operational-settings').route},actor,method,path,input));
  if(path==='/staff/dispatch-reviews'||path.startsWith('/staff/dispatch-reviews/')){const rollout=require('./finance-rollout').createFinanceRollout({db});return response(200,await require('./dispatch-reviews').route({...require('./dispatch-reviews').reviewAccess({db,rollout}),table,employee,guard,audit,enrolled,recent,claims,query:event.queryStringParameters},actor,method,path,input));}
  if(path==='/staff/home-discovery/catalog')return response(200,await require('./home-discovery').route({db,table,guard,audit},actor,method,input));
  if(path==='/staff/home-layout/recommendations'||path.startsWith('/staff/home-layout/recommendations/')){
  const withOutcomes=table==='staging-PlatformStaff'&&process.env.RECOMMENDATION_PURCHASE_OUTCOMES_ENABLED==='true';
  const readRecommendationReturns=withOutcomes?require('./recommendation-return-source').recommendationReturnReader(db):undefined;
  return response(200,await require('./recommendation-policy').route({db,table,guard,audit,readRecommendationReturns},actor,method,path,method==='GET'?event.queryStringParameters:input));
 }
  if(path==='/staff/home-layout/interfaces'||path.startsWith('/staff/home-layout/interfaces/'))return response(200,await require('./interface-layout').route({db,table,guard,audit},actor,method,path,input));
  if(path==='/staff/home-layout'||path.startsWith('/staff/home-layout/'))return response(200,await require('./home-layout').route({db,table,guard,audit},actor,method,path,input));
  if(path==='/staff/slideshow'||path.startsWith('/staff/slideshow/'))return response(200,await require('./home-slideshow').route({db,table,guard,audit},actor,method,path,input));
  if(path==='/staff/benefits')return response(200,await require('./platform-benefits').route({db,table,guard,audit,enrolled,recent,claims},actor,method,method==='GET'?event.queryStringParameters||{}:input));
  if(path==='/staff/promotions'){
   const promotionInput=method==='GET'?event.queryStringParameters||{}:input;
   if(promotionInput.view==='offer-templates')return response(200,await require('./offer-template-catalog').route({
    db,guard,audit,enrolled,catalogTable:process.env.OFFER_TEMPLATE_CATALOG_TABLE,
    enabled:process.env.OFFER_TEMPLATE_CATALOG_ENABLED==='true',
    assets:require('./offer-template-cover-assets').coverAssets(process.env.OFFER_TEMPLATE_COVER_BUCKET),
    canPublish:require('./offer-template-catalog').publicationPolicy(process.env),
   },actor,method,promotionInput));
   return response(200,await require('./promotions').route({db,guard,audit,enrolled},actor,method,promotionInput));
  }
  if(path==='/staff/settlement-schedules/branches')return response(200,await require('./settlement-schedules').branches({db,claims,enrolled,enabled:process.env.SETTLEMENT_SCHEDULE_ADMIN_ENABLED==='true'},actor,method,event.queryStringParameters||{}));
  if(path==='/staff/settlement-schedules')return response(200,await require('./settlement-schedules').staff({db,claims,enrolled,enabled:process.env.SETTLEMENT_SCHEDULE_ADMIN_ENABLED==='true'},actor,method,method==='GET'?event.queryStringParameters||{}:input));
  if(path==='/staff/commercial')return response(200,await require('./commercial-management').service({db,table,employee,guard,audit,enrolled,recent,claims,enabled:process.env.COMMERCIAL_ADMIN_ENABLED==='true',deliveryFundingEnabled:process.env.DELIVERY_FUNDING_MANAGEMENT_ENABLED==='true',stagingNoticeQueue:table==='staging-PlatformStaff'},{kind:'STAFF',actor},method,method==='GET'?event.queryStringParameters||{}:input));
  if(path==='/staff/pricing/cash-rounding'||path.startsWith('/staff/pricing/cash-rounding/'))return response(200,await require('./cash-rounding').route({db,table,guard,audit,enrolled,recent,claims},actor,method,path,input));
  if(path==='/staff/pricing'||path.startsWith('/staff/pricing/'))return response(200,await require('./delivery-pricing').route({db,table,employee,guard,audit,enrolled,recent,claims,query:event.queryStringParameters},actor,method,path,input));
  if(path==='/staff/merchants/staff-policy'||path.startsWith('/staff/merchants/staff-policy/'))return response(200,await require('./merchant-staff-policy').route({db,table,guard,audit,enrolled,recent,claims,query:event.queryStringParameters},actor,method,path,input));
  if(path==='/staff/merchants/changes')return response(200,await require('./merchant-changes').route({db,table,guard,audit},actor,method,input));
  if(['/staff/merchants/menu-categories','/staff/merchants/menu-categories/create'].includes(path)){
   if(method!==(path.endsWith('/create')?'POST':'GET'))throw fail('METHOD_NOT_ALLOWED',405);
   return response(200,await require('./public-menu-categories').route({db,table:'WhizzMerchants_Categories',allowed,guard,audit},actor,method,input));
  }
  if(path==='/staff/merchants/catalog')return response(200,await require('./merchant-catalog').route({db},actor,method,event.queryStringParameters));
  if(path==='/staff/merchants/control')return response(200,await require('./merchant-control').route({db,table,guard,audit},actor,method,input));
  if(['/staff/merchants/ownership-transfer','/staff/merchants/ownership-transfer/reject','/staff/merchants/ownership-transfer/approve','/staff/merchants/ownership-transfer/preflight','/staff/merchants/ownership-transfer/approve-settlement'].includes(path)){
  return response(200,await require('./merchant-ownership-review').route({db,guard,audit,query:event.queryStringParameters,authenticatedAt:claims.auth_time},actor,method,path,input));
 }
 if(path.startsWith('/staff/merchants/'))return response(200,await require('./merchant-onboarding').route({db,table,guard,audit,query:event.queryStringParameters},actor,method,path,input));
  if(path==='/staff/deletions'||path.startsWith('/staff/deletions/'))return response(200,await deletionRoutes.route({db,table,employee,guard,audit,requirePermission,recent,claims,enrolled,allowed,query:event.queryStringParameters},actor,method,path,input));
  if(path==='/staff/settings/onboarding'||path.startsWith('/staff/settings/onboarding/'))return response(200,await settingsRoutes.route({db,table,employee,guard,audit,requirePermission,recent,claims,allowed,enrolled,settingsSpec:{pk:'OPERATIONAL_SETTINGS#MERCHANT_ONBOARDING',validate:onboardingPolicy.validate,actionPrefix:'ONBOARDING',directSave:true}},actor,method,path.replace('/staff/settings/onboarding','/staff/settings/account-deletion'),input));
  if(path==='/staff/settings/legal-documents'||path.startsWith('/staff/settings/legal-documents/'))return response(200,await require('./customer-legal-documents-344').route({db,table,guard,audit,enrolled,recent,claims,allowed},actor,method,path,input));
  if(path==='/staff/settings/driver-map'||path.startsWith('/staff/settings/driver-map/'))return response(200,await require('./driver-map-settings-329').route({db,table,employee,guard,audit,requirePermission,recent,claims,allowed,enrolled},actor,method,path,input));
  if(path==='/staff/settings/delivery-operations'||path.startsWith('/staff/settings/delivery-operations/'))return response(200,await require('./dispatch-settings').route({db,table,employee,guard,audit,requirePermission,recent,claims,allowed,enrolled},actor,method,path,input));
  if(path==='/staff/settings/notification-sounds'||path.startsWith('/staff/settings/notification-sounds/'))return response(200,await require('./notification-settings-contract').route({db,table,employee,guard,audit,requirePermission,recent,claims,allowed,enrolled},actor,method,path,input));
  if(path.startsWith('/staff/settings/'))return response(200,await settingsRoutes.route({db,table,employee,guard,audit,requirePermission,recent,claims,allowed,enrolled},actor,method,path,input));
  if(method==='POST'&&/^\/staff\/drivers\/[^/]+\/vehicles$/.test(path))return response(200,await require('./driver-vehicles').route({db,driversTable:process.env.DRIVERS_TABLE,guard,audit,id:randomUUID},actor,method,path,input));
  if(method==='POST'&&path==='/staff/drivers/edit')return response(200,await driverRoutes.route({db,driversTable:process.env.DRIVERS_TABLE,regionsTable:process.env.REGIONS_TABLE,derivedTable:process.env.DERIVED_REGIONS_TABLE,guard,audit,id:randomUUID},actor,method,path,input));
  if(staffManagement.matches(method,path))return await staffManagement.route(managementContext,event,actor,claims,enrolled,input);
  return response(404,{error:'NOT_FOUND'});
 }catch(e){if(e.name==='TransactionCanceledException')e=fail('VERSION_OR_STATE_CONFLICT',409);console.warn('Staff API request failed',{code:e.message,status:e.status});return response(e.status||500,{error:e.status?e.message:'INTERNAL_ERROR'});}
}
module.exports={handler};
