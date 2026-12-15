'use strict';
const {createHmac, randomInt, randomUUID, timingSafeEqual} = require('node:crypto');
const sec = require('../../merchant-platform/branch-device-security');

const lifetime = 300;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const limits = {createSource:40, createGlobal:600, ownerSearch:12, ownerMiss:5,
  manualSource:60, qrOwner:20, qrSource:120, approveOwner:6, approveBranch:12, statusRequest:75, claimRequest:15};

function pairing({get, put, tx, branch, guards, transferGuard, issueDevice, reception, table, now,
  key = process.env.MERCHANT_DEVICE_ACTIVATION_KEY,
  config = process.env.MERCHANT_DEVICE_PAIRING_LIMITS}) {
  const policy = {...limits, ...(config ? JSON.parse(config) : {})};
  if (Object.keys(policy).some(k => !(k in limits) || !Number.isSafeInteger(policy[k]) || policy[k] < 1 || policy[k] > 5000)) {
    throw new Error('Invalid device pairing policy');
  }
  const unavailable = () => sec.fail('DEVICE_ACTIVATION_UNAVAILABLE',503);
  const invalid = () => sec.fail('PAIRING_UNAVAILABLE',404);
  function digest(scope, value) {
    if (typeof key !== 'string' || key.length < 32) unavailable();
    return createHmac('sha256', key).update(scope + '\0' + value).digest();
  }
  const idKey = id => ({pk:'PAIR_V2#'+id,sk:'META'});
  const indexKey = (scope,value) => ({pk:'PAIR_V2_'+scope+'#'+digest(scope,value).toString('hex'),sk:'META'});
  const read = k => get(table,k);
  const tokenFor = id => digest('claim-token',id).toString('base64url');
  const proofFor = id => digest('request-secret',id).toString('base64url');
  function safeEqual(a,b) {
    return typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
      timingSafeEqual(Buffer.from(a), Buffer.from(b));
  }
  function source(event) {
    const value = event.requestContext?.identity?.sourceIp;
    if (typeof value !== 'string' || !value || value.length > 64) unavailable();
    return value;
  }
  async function reserve(entries) {
    for (let retry=0;retry<8;retry++) {
      const at=now();
      const writes=[];
      for (const [scope,value] of entries) {
        const k=indexKey('RATE',scope+':'+value);
        const old=await read(k);
        const times=(old?.times||[]).filter(time => time>at-lifetime);
        if (times.length>=policy[scope] ||
            (scope==='statusRequest'&&times.some(time=>time>at-4))) sec.fail('PAIRING_RATE_LIMIT',429);
        writes.push(put({...k,times:[...times,at],expiresAt:at+lifetime,version:(old?.version??0)+1},old));
      }
      try { await tx(writes); return; }
      catch (e) {
        if (e.message!=='VERSION_OR_STATE_CONFLICT') throw e;
        await new Promise(resolve=>setTimeout(resolve,randomInt(3,Math.min(65,8*(retry+1)))));
      }
    }
    sec.fail('PAIRING_RATE_LIMIT',429);
  }
  function values(row) {
    const qr=digest('qr-token',row.requestId).toString('base64url');
    // Use rejection sampling to obtain a uniform code without storing it.
    let n, step=0;
    do { n=digest('manual-code',row.requestId+':'+step++).readUInt32BE(0); }
    while (n>=4294000000);
    return {qr:'wizz-pair-v2.'+qr,manual:String(n%1000000).padStart(6,'0')};
  }
  const createResult = row => ({requestId:row.requestId, ...values(row),
    requestSecret:proofFor(row.requestId), expiresAt:row.expiresAt, state:row.state});
  async function create(event,input) {
    if (typeof input.createSecret!=='string'||!secretPattern.test(input.createSecret)) invalid();
    const install=indexKey('START',input.createSecret);
    let previous=await read(install);
    if (previous && previous.expiresAt>now()) {
      const row=await read(idKey(previous.requestId));
      if (row?.state==='PENDING' || row?.state==='APPROVED_AWAITING_DEVICE') return createResult(row);
      invalid();
    }
    if(previous) invalid();
    await reserve([['createSource',source(event)],['createGlobal','environment']]);
    for (let attempt=0;attempt<5;attempt++) {
      const requestId=randomUUID(), expiresAt=now()+lifetime;
      const row={...idKey(requestId),requestId,state:'PENDING',version:1,expiresAt,
        platform:['android','ios'].includes(input.platform)?input.platform:null};
      const {manual,qr}=values(row);
      const indexes=[];
      for (const [scope,value] of [['MANUAL',manual],['QR',qr]]) {
        const k=indexKey(scope,value),old=await read(k);
        if (old && old.expiresAt>now()) break;
        indexes.push(put({...k,requestId,expiresAt,version:(old?.version??0)+1},old));
      }
      if(indexes.length!==2) continue;
      try {
        await tx([put(row),...indexes,put({...install,requestId,expiresAt,version:(previous?.version??0)+1},previous)]);
        return createResult(row);
      } catch(e) {
        if(e.message!=='VERSION_OR_STATE_CONFLICT') throw e;
        previous=await read(install);
        if(previous?.expiresAt>now()){
          const existing=await read(idKey(previous.requestId));
          if(existing?.state==='PENDING'||existing?.state==='APPROVED_AWAITING_DEVICE') return createResult(existing);
          invalid();
        }
      }
    }
    unavailable();
  }
  async function device(event,action,input) {
    if(action==='create') return create(event,input);
    const id=input.requestId, proof=input.requestSecret;
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id)||!secretPattern.test(proof??'')||!safeEqual(proof,proofFor(id))) invalid();
    let row=await read(idKey(id));
    if(!row) invalid();
    if(action==='status'&&(row.state==='CANCELLED'||row.expiresAt<=now())) {
      return {state:row.state==='CANCELLED'?'CANCELLED':'EXPIRED'};
    }
    if(row.expiresAt<=now()||row.state==='CANCELLED') invalid();
    if(action==='status') {
      await reserve([['statusRequest',id]]);
      return {state:row.state,expiresAt:row.expiresAt,...(row.state==='APPROVED_AWAITING_DEVICE'?{name:row.name,
        businessName:row.businessName,branchName:row.branchName,approvalVersion:row.version}:{})};
    }
    if(action==='cancel'&&row.state!=='ACTIVATED'){
      const cancel=put({...row,state:'CANCELLED',version:row.version+1},row);
      cancel.Put.ConditionExpression+=' AND expiresAt>:now';
      cancel.Put.ExpressionAttributeValues[':now']=now();
      await tx([cancel]);
      return {state:'CANCELLED'};
    }
    if(action!=='claim'||input.confirmed!==true||!Number.isSafeInteger(input.approvalVersion)) invalid();
    await reserve([['claimRequest',id]]);
    async function recover() {
      const token=row.businessId+':'+row.deviceId+':'+tokenFor(id);
      const {b,d}=await reception(token);
      return {device:d, businessId:b.businessId,businessName:b.businessName||b.name,deviceToken:token};
    }
    if(row.state==='ACTIVATED'&&input.approvalVersion===row.version-1) return recover();
    if(row.state!=='APPROVED_AWAITING_DEVICE'||input.approvalVersion!==row.version) invalid();
    const b=await branch(row.businessId);
    if(b.ownerId!==row.ownerId) invalid();
    const common=guards(b);
    transferGuard(b,common);
    const deviceId=randomUUID();
    const consume=put({...row,state:'ACTIVATED',deviceId,version:row.version+1},row);
    consume.Put.ConditionExpression+=' AND expiresAt>:now';
    consume.Put.ExpressionAttributeValues[':now']=now();
    try { return await issueDevice(b,row.ownerId,row.name,[...common,consume],{deviceId,token:tokenFor(id),issuer:row.ownerId,pairingVersion:2}); }
    catch(e) {
      if(e.message!=='VERSION_OR_STATE_CONFLICT') throw e;
      row=await read(idKey(id));
      if(row?.state==='ACTIVATED'&&row.expiresAt>now()&&input.approvalVersion===row.version-1) return recover();
      throw e;
    }
  }
  async function owner(context,event,input,challenge) {
    const b=await branch(input.businessId);
    const {sub,identity}=context;
    if(input.action!=='review_pairing_v2'&&
       (typeof input.requestId!=='string'||!/^[a-f0-9-]{36}$/.test(input.requestId))) invalid();
    if(b.ownerId!==sub) sec.fail('OWNER_REQUIRED');
    if(['pairing_approval_status_v2','cancel_approved_pairing_v2'].includes(input.action)){
      const row=await read(idKey(input.requestId));
      if(row?.ownerId!==sub||row.businessId!==b.businessId) invalid();
      if(input.action==='cancel_approved_pairing_v2'){
        if(row.state==='CANCELLED')return {state:'CANCELLED'};
        if(row.state!=='APPROVED_AWAITING_DEVICE'||row.expiresAt<=now())invalid();
        const cancel=put({...row,state:'CANCELLED',version:row.version+1},row);
        cancel.Put.ConditionExpression+=' AND expiresAt>:now';
        cancel.Put.ExpressionAttributeValues[':now']=now();
        await tx([...guards(b),cancel]);
        return {state:'CANCELLED'};
      }
      return {state:row.expiresAt<=now()&&row.state!=='ACTIVATED'?'EXPIRED':row.state};
    }
    if(input.action==='review_pairing_v2'){
      const method=input.method;
      if(!['QR','MANUAL'].includes(method)) invalid();
      const rate=method==='QR'?[['qrOwner',sub],['qrSource',source(event)]]:
        [['ownerSearch',sub],['manualSource',source(event)]];
      await reserve(rate);
      if(method==='MANUAL'){
        const misses=await read(indexKey('RATE','ownerMiss:'+sub));
        if((misses?.times||[]).filter(time=>time>now()-lifetime).length>=policy.ownerMiss) sec.fail('PAIRING_RATE_LIMIT',429);
      }
      const value=typeof input.value==='string'?input.value:'';
      const valid=method==='QR'?/^wizz-pair-v2\.[A-Za-z0-9_-]{43}$/.test(value):/^\d{6}$/.test(value);
      const index=valid?await read(indexKey(method,value)):null;
      const row=index?await read(idKey(index.requestId)):null;
      if(!row||row.expiresAt<=now()||row.state!=='PENDING'){
        if(method==='MANUAL') await reserve([['ownerMiss',sub]]);
        invalid();
      }
      const review=digest('review',JSON.stringify([sub,row.requestId,row.version])).toString('base64url');
      return {requestId:row.requestId,review,version:row.version,manual:values(row).manual,platform:row.platform,expiresAt:row.expiresAt,businessName:b.organizationName||b.businessName||b.name,branchName:b.branchName||b.businessName||b.name};
    }
    if(input.action!=='approve_pairing_v2'||input.confirmed!==true) invalid();
    const authTime=identity?.claims?.auth_time;
    if(!Number.isFinite(authTime)||authTime>now()+60||authTime<now()-300) sec.fail('RECENT_SIGN_IN_REQUIRED',401);
    const row=await read(idKey(input.requestId));
    if(!row||row.expiresAt<=now()) invalid();
    const expected=digest('review',JSON.stringify([sub,row.requestId,input.version])).toString('base64url');
    if(!safeEqual(input.review,expected)) invalid();
    const name=typeof input.name==='string'?input.name.trim():'';
    if(!name||name.length>60) sec.fail('INVALID_DEVICE_NAME',400);
    if(row.state!=='PENDING'){
      if(row.ownerId===sub&&row.businessId===b.businessId&&row.name===name) return {state:row.state};
      invalid();
    }
    if(input.version!==row.version) invalid();
    await reserve([['approveOwner',sub],['approveBranch',b.businessId]]);
    const common=guards(b);
    transferGuard(b,common);
    const approval=put({...row,ownerId:sub,businessId:b.businessId,
      businessName:b.organizationName||b.businessName||b.name||'',
      branchName:b.branchName||b.businessName||b.name||'',name,
      state:'APPROVED_AWAITING_DEVICE',version:row.version+1},row);
    approval.Put.ConditionExpression+=' AND expiresAt>:now';
    approval.Put.ExpressionAttributeValues[':now']=now();
    if(challenge){
      const consume=put({...challenge,status:'USED',version:challenge.version+1},challenge);
      consume.Put.ConditionExpression+=' AND expiresAt>:now';
      consume.Put.ExpressionAttributeValues[':now']=now();
      common.push(consume);
    }
    await tx([...common,approval]);
    return {state:'APPROVED_AWAITING_DEVICE'};
  }
  return {device,owner};
}

function expiredEntryDelete(table, row, timestamp) {
  const scopedKey = /^PAIR_V2#[a-f0-9-]{36}$/.test(row?.pk??'') ||
    /^PAIR_V2_(MANUAL|QR|START|RATE)#[a-f0-9]{64}$/.test(row?.pk??'');
  if(!scopedKey || row.sk!=='META' || !Number.isSafeInteger(row.version) ||
     !Number.isSafeInteger(timestamp) || !Number.isSafeInteger(row.expiresAt) ||
     row.expiresAt>timestamp-86400) return null;
  return {
    TableName:table, Key:{pk:row.pk,sk:row.sk},
    ConditionExpression:'#v=:version AND expiresAt=:expiresAt AND expiresAt<=:cutoff',
    ExpressionAttributeNames:{'#v':'version'},
    ExpressionAttributeValues:{':version':row.version,':expiresAt':row.expiresAt,':cutoff':timestamp-86400},
  };
}

module.exports={pairing,expiredEntryDelete};
