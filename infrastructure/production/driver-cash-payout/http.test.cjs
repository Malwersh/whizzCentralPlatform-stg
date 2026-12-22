'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createPayoutHttp}=require('./http.cjs');

test('driver and staff routes select server-owned actors and require authenticated production requests',async()=>{
 const calls=[];
 const handler=createPayoutHttp(async input=>{
  calls.push(input);
  return {statusCode:200,result:{success:true,enabled:true}};
 });
 const event={path:'/driver/cash-payouts',httpMethod:'POST',requestContext:{stage:'production'},headers:{Authorization:'Bearer fixture'},body:'{"action":"CAPABILITIES"}'};
 for(const bad of [
  {...event,path:'/staff/me'},
  {...event,httpMethod:'GET'},
  {...event,requestContext:{stage:'staging'}},
  {...event,headers:{}},
  {...event,body:'[]'},
 ])assert.ok((await handler(bad)).statusCode>=400);
 assert.equal(calls.length,0);
 assert.equal((await handler(event)).statusCode,200);
 assert.equal((await handler({...event,path:'/staff/driver-cash-payouts'})).statusCode,200);
 assert.deepEqual(calls.map(call=>call.action),['driver_cash_payout','staff_driver_cash_payout']);
});
