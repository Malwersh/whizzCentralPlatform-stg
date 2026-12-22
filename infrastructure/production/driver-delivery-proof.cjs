'use strict';
const {DynamoDBClient} = require('@aws-sdk/client-dynamodb');
const {DynamoDBDocumentClient,GetCommand,UpdateCommand} = require('@aws-sdk/lib-dynamodb');
const {CognitoIdentityProviderClient} = require('@aws-sdk/client-cognito-identity-provider');
const {S3Client,PutObjectCommand,GetObjectCommand} = require('@aws-sdk/client-s3');
const {authenticateFinancialIdentity} = require('../../backend/wallet-service/src/financialIdentity');
const {driverRequestContext,driverLifecycleClient,beginDriverUpload} = require('./driver-profile/driver-lifecycle');
const {deliveryProof} = require('../../../whizzDrivers-stg/backend/driver-delivery-proof');
const raw = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const db = driverLifecycleClient(raw);
const cognito = new CognitoIdentityProviderClient({});
const s3 = new S3Client({});
const table = 'wizz-production-Orders';
const bucket = 'wizz-production-driver-documents-746727375268-us-east-1';
const result = (statusCode, body) => ({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});

exports.handler = async event => {
  const path = /^\/driver\/orders\/([-a-zA-Z0-9]{1,100})\/delivery-proof(?:\/([-a-zA-Z0-9]{8,80}))?$/.exec(event.path || '');
  if (process.env.ENVIRONMENT!=='production' || event.requestContext?.stage!=='production' || !path ||
      !['GET','POST'].includes(event.httpMethod) || (event.httpMethod==='POST' && path[2])) {
    return result(404,{code:'NOT_FOUND'});
  }
  const header = event.headers?.authorization ?? event.headers?.Authorization;
  const accessToken = typeof header==='string' && header.length<=16007 && /^Bearer ([^\s]+)$/i.exec(header)?.[1];
  if (!accessToken) return result(401,{code:'UNAUTHORIZED'});
  try {
    const {subjectId:driverId} = await authenticateFinancialIdentity(cognito,accessToken,'DRIVER');
    const active = async () => !(await raw.send(new GetCommand({TableName:'wizz-production-AccountDeletion',
      Key:{pk:'ACCOUNT_LIFECYCLE#DRIVER#'+driverId,sk:'META'},ConsistentRead:true}))).Item;
    if (!await active()) return result(403,{code:'DRIVER_UNAVAILABLE'});
    let body;
    if (event.httpMethod==='POST') {
      try {
        if (event.isBase64Encoded || typeof event.body!=='string' || Buffer.byteLength(event.body)>2010000) throw Error();
        body=JSON.parse(event.body);
        if (!body || typeof body!=='object' || Array.isArray(body)) throw Error();
      } catch {
        return result(400,{code:'INVALID_PHOTO'});
      }
    }
    const outcome = await driverRequestContext.run({sub:driverId},()=>deliveryProof({
      db,s3,GetCommand,UpdateCommand,PutObjectCommand,GetObjectCommand,table,bucket,driverId,orderId:path[1],body,
      proofId:event.httpMethod==='GET' ? path[2] || 'list' : undefined,
      beginUpload:()=>beginDriverUpload(raw,driverId),
    }));
    if (!await active()) return result(403,{code:'DRIVER_UNAVAILABLE'});
    return result(outcome.statusCode,outcome.result);
  } catch(error) {
    return error.code==='UNAUTHORIZED' ? result(401,{code:'UNAUTHORIZED'}) : result(503,{code:'PROOF_UPLOAD_UNCONFIRMED'});
  }
};
