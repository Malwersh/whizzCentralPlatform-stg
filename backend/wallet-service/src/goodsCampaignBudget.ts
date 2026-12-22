import {GetCommand,type DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import {strongGet, equal} from './driverFinancialTransaction';
import {checkoutTables} from './checkoutTables';
import {toWholeIqdExact, type Money} from './money';

const budget = require('../../staff-service/goods-campaign-budget');
type Db = Pick<DynamoDBDocumentClient,'send'>;
type Scope = {policyId:string;policyVersion:number;branchId:string;campaignId:string;campaignVersion:number};
type Amounts = {merchantIqd:number;platformIqd:number};
type Pin = Scope & Amounts;

const unavailable=():never=>{
  throw Object.assign(Error('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE'),{code:'GOODS_CAMPAIGN_BUDGET_UNAVAILABLE',statusCode:409});
};
const exhausted=():never=>{
  throw Object.assign(Error('GOODS_CAMPAIGN_BUDGET_EXHAUSTED'),{code:'GOODS_CAMPAIGN_BUDGET_EXHAUSTED',statusCode:409});
};

export async function reserveGoodsCampaignBudget(
  db:Db, scope:Scope, amounts:{merchant:Money;platform:Money}, at:string, orderId?:string,
) {
  const pin:Pin={...scope,merchantIqd:toWholeIqdExact(amounts.merchant),platformIqd:toWholeIqdExact(amounts.platform)};
  const {operation}=await plan(db,scope,'RESERVE',pin,at);
  return {pin,operation,records:orderId?[budget.movementRecord(operation,'RESERVE',pin,at,orderId)]:[]};
}

export async function guardMerchantLifetime(
  db:Db, shared:Awaited<ReturnType<typeof reserveGoodsCampaignBudget>>, lifetimeIqd:number,
) {
  const {platform}=checkoutTables();
  const scope=budget.selfScope(shared.pin.branchId,shared.pin.campaignId);
  const key=budget.keyFor(scope.policyId);
  const row=await strongGet(db,platform,key);
  const self=budget.read(row,scope);
  if(self.merchant.allocatedIqd!==lifetimeIqd||self.platform.allocatedIqd!==0)return unavailable();
  if(row!.closedAt)return exhausted();
  // Evaluate the balance after the proposed shared reservation. The shared
  // ledger is already fenced by the reservation's conditional write.
  const next=budget.read(shared.operation.Put.Item,scopeForShared(shared.pin));
  if(budget.merchantLifetime(self.merchant,next.merchant).overspentIqd>0)return exhausted();
  return {ConditionCheck:{TableName:platform,Key:key,
    ConditionExpression:'#v=:v AND #m=:m AND #p=:p',
    ExpressionAttributeNames:{'#v':'version','#m':'merchant','#p':'platform'},
    ExpressionAttributeValues:{':v':row!.version,':m':row!.merchant,':p':row!.platform}}};
}

function scopeForShared({merchantIqd:_merchant,platformIqd:_platform,...scope}:Pin):Scope {
  return scope;
}

async function plan(db:Db,scope:Scope,operation:'RESERVE'|'CONSUME'|'RELEASE'|'REVERSE',amounts:Amounts,at:string) {
  const {policy,platform}=checkoutTables();
  const self=budget.isSelfFunded(scope.policyId);
  if(self&&(amounts.platformIqd!==0||!equal(scope,budget.selfScope(scope.branchId,scope.campaignId))))return unavailable();
  const table=self?platform:policy;
  const row=await strongGet(db,table,budget.keyFor(scope.policyId));
  return {table,row,operation:budget.movement(table,row,scope,operation,amounts,at)};
}

export async function resolveGoodsCampaignBudget(
  db:Db, committed:Pin|null|undefined, orderPin:Pin|null|undefined, branchId:string,
  operation:'CONSUME'|'RELEASE'|'REVERSE', at:string, reversal?:Amounts, reference?:{orderId:string;refundId?:string},
) {
  if(!equal(committed??null,orderPin??null))return unavailable();
  if(!committed)return [];
  const {merchantIqd,platformIqd,...scope}=committed;
  if(scope.branchId!==branchId)return unavailable();
  if(operation==='REVERSE'&&(!reversal||reversal.merchantIqd>merchantIqd||reversal.platformIqd>platformIqd))return unavailable();
  const amounts=reversal??{merchantIqd,platformIqd};
  const planned=await plan(db,scope,operation,amounts,at);
  const operations=[planned.operation];
  if(reference)operations.push(budget.movementRecord(planned.operation,operation,amounts,at,reference.orderId,reference.refundId));
  const closingGrant=planned.row?.closedDelegation;
  if(operation!=='RELEASE'||!closingGrant||!merchantIqd)return operations;
  if(!planned.row?.closedAt||
     (!budget.isSelfFunded(scope.policyId)&&!(/^[a-f0-9]{40}$/.test(planned.row.campaignGroupId)))||
     typeof closingGrant.ownerId!=='string'||typeof closingGrant.subjectId!=='string')return unavailable();
  const {ownerId,subjectId}=closingGrant;
  const {platform}=checkoutTables();
  const {Item:grant}=await db.send(new GetCommand(budget.delegationRead(platform,ownerId,subjectId)));
  return [...operations,budget.releaseDelegation(platform,grant,ownerId,subjectId,merchantIqd)];
}
