'use strict';
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {createRequire} = require('node:module');
const {resolve} = require('node:path');
const {runInNewContext} = require('node:vm');
const {GetCommand,UpdateCommand,TransactWriteCommand} = require('@aws-sdk/lib-dynamodb');

function runDriverProgress(workspace, db) {
 const handler=resolve(workspace,'whizzDrivers-stg/backend/lambda_driver_api_v2.js');
 const driverRequire=createRequire(handler);
 const source=readFileSync(handler,'utf8');
 const context={console,require:driverRequire,Date,GetCommand,UpdateCommand,ORDERS_TABLE:'WizzOrders',
  getDriverInfo:async()=>null,getOrderById:async()=>({statusCode:200}),dynamodb:{async send(command){
   if(command instanceof GetCommand)return db.send(command);
   try{return await db.send(new TransactWriteCommand({TransactItems:[{Update:command.input}]}));}
   catch(error){
    if(error.name==='TransactionCanceledException')error.name='ConditionalCheckFailedException';
    throw error;
   }
  }}};
 const names=['startHeadingToStore','arriveAtStore','pickupOrder','startHeadingToCustomer','arriveAtCustomer'];
 const handlers=names.map(name=>{
  const start=source.indexOf('async function '+name+'(');
  assert.ok(start>=0,name);
  return source.slice(start,source.indexOf('\nasync function ',start+20));
 });
 return runInNewContext(handlers.join('\n')+'\n;['+names.join(',')+']',context);
}

module.exports = {runDriverProgress};
