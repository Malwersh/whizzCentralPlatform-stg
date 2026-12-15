'use strict';
const POOL='us-east-1_2sKZ4fGbZ',CLIENT='5l8ng11uudg146crop63926svq';
// API Gateway REST authorizers can return verified Cognito times as UTC dates.
function claimSeconds(value) {
 if(typeof value==='number'||(typeof value==='string'&&/^\d+$/.test(value)))return Number(value);
 return typeof value==='string'&&/(?:GMT|UTC|Z\s*$)/.test(value)?Date.parse(value)/1000:NaN;
}
function createAuthenticator({cognito,AdminGetUserCommand,onDenied=()=>{},now=()=>Date.now()/1000}){
 return async event=>{
  // API Gateway's Cognito authorizer verifies the signature; enforce the exact app as well.
  const c=event.requestContext?.authorizer?.claims;
  const deny=reason=>{onDenied(reason);throw Object.assign(Error('UNAUTHORIZED'),{code:'UNAUTHORIZED',status:401});};
  if(!c)deny('claims_missing');
  if(c.iss!=='https://cognito-idp.us-east-1.amazonaws.com/'+POOL||c.aud!==CLIENT||c.token_use!=='id')deny('token_binding');
  const expires=claimSeconds(c.exp), issued=claimSeconds(c.iat), current=now();
  if(!Number.isFinite(expires)||expires<=current)deny('token_expiration');
  if(!Number.isFinite(issued)||issued<0||issued>current+60)deny('token_issued_at');
  if(!/^[a-f0-9-]{36}$/i.test(c.sub||'')||typeof c['cognito:username']!=='string'||!c['cognito:username'])deny('token_identity');
  const user=await cognito.send(new AdminGetUserCommand({UserPoolId:POOL,Username:c['cognito:username']}));
  const attrs=Object.fromEntries((user.UserAttributes||[]).map(x=>[x.Name,x.Value]));
  if(attrs.sub!==c.sub||user.Enabled!==true||user.UserStatus!=='CONFIRMED')deny('live_identity');
  if(attrs.phone_number_verified!=='true')deny('live_phone_unverified');
  if(attrs.phone_number!==c.phone_number)deny(c.phone_number?'phone_mismatch':'token_phone_missing');
  return {sub:c.sub,user};
 };
}
module.exports={createAuthenticator,POOL,CLIENT};
