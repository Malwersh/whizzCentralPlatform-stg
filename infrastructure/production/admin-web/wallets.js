 'use strict';
(()=>{
const $=id=>document.getElementById(id), base='https://44rmfvjxp8.execute-api.us-east-1.amazonaws.com/production/wallet/funding/admin/';
let generation=0,selection=0,walletCursor=null,transactionCursor=null,walletId=null;
const money=n=>{const v=typeof n==='string'&&n.trim()!==''?Number(n):n;return Number.isFinite(v)?new Intl.NumberFormat('ar-IQ').format(v)+' د.ع':'غير متاح';};
const topupAmount=t=>t?.amountIQD??t?.amount??t?.requestedAmount;
const types={DRIVER:'سائق',CUSTOMER:'زبون',MERCHANT:'متجر',PLATFORM:'المنصة'};
const topupMethods={MANUAL_VERIFICATION:'تحويل يدوي (وصل)',ZAINCASH:'زين كاش',QI_CARD:'كي كارد',CASH:'نقدي'};
let driverDirectoryPromise=null;
const driverDirectory=new Map();
function ownerIdFromWallet(wid){const m=typeof wid==='string'&&wid.match(/^WALLET#(?:DRIVER|CUSTOMER|MERCHANT)#(.+)$/);return m?m[1]:'';}
async function ensureDriverDirectory(){
 if(driverDirectoryPromise)return driverDirectoryPromise;
 driverDirectoryPromise=(async()=>{
  try{
   await window.Auth.ensureSession();
   const token=window.Auth.getToken('accessToken');
   let cursor=null;
   for(let page=0;page<4;page++){
    const r=await fetch('/staff/drivers'+(cursor?'?cursor='+encodeURIComponent(cursor):''),{headers:{Authorization:'Bearer '+token},cache:'no-store'});
    if(!r.ok)break;
    const data=await r.json();
    for(const item of data.items||[]){
     if(item.driverId)driverDirectory.set(item.driverId,{name:item.name||'',phone:item.phone||'',region:item.region||item.governorate||''});
    }
    cursor=data.nextCursor||null;
    if(!cursor)break;
   }
  }catch(_){/* Directory lookup is optional enrichment */}
 })();
 return driverDirectoryPromise;
}
function topupOwnerInfo(t){
 const role=types[t.createdByRole]||types[t.ownerType]||'سائق';
 const id=t.driverId||t.createdById||ownerIdFromWallet(t.walletId);
 const dir=id?driverDirectory.get(id):null;
 const name=t.driverName||t.ownerName||dir?.name||'';
 const phone=t.driverPhone||t.ownerPhone||dir?.phone||'';
 const region=dir?.region||'';
 return {role,id,name,phone,region};
}
let topupGeneration=0,topupCursor=null,topupBusy=false;
const topupStates={PENDING:'بانتظار المراجعة',APPROVED:'معتمد',POSTED:'تم الشحن',REJECTED:'مرفوض',CANCELED:'ملغى'};
async function topups(append=false){
 if(append&&topupBusy)return;
 const version=++topupGeneration,status=$('topup-status').value;
 topupBusy=true;$('topup-more').hidden=true;$('topup-refresh').disabled=true;
 $('topup-message').textContent='جارٍ تحميل طلبات الشحن…';
 if(!append){topupCursor=null;$('topups').replaceChildren();}
 try{
  const [d]=await Promise.all([read('../../topup/requests',{status,cursor:append?topupCursor:null}),ensureDriverDirectory()]);
  if(version!==topupGeneration)return;
  for(const t of d.requests||[]){
   const owner=topupOwnerInfo(t);
   const amount=topupAmount(t);
   const row=node('article','');row.className='driver-card';
   row.style.cssText='display:flex;flex-direction:column;gap:10px;padding:18px;border:1px solid #dce3ef;border-radius:16px;background:#fff;margin-bottom:12px;';

   const header=document.createElement('div');
   header.style.cssText='display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;border-bottom:1px solid #eef2f7;padding-bottom:10px;';
   const titleBox=document.createElement('div');
   const whoTitle=owner.name?`${owner.role}: ${owner.name}`:`طلب شحن (${owner.role})`;
   const h3=node('h3',whoTitle);h3.style.margin='0';
   titleBox.append(h3);
   if(owner.phone||owner.region){
    const sub=node('p',[owner.phone,owner.region].filter(Boolean).join(' · '));
    sub.style.cssText='margin:4px 0 0;color:#475569;font-size:0.95rem;';
    titleBox.append(sub);
   }
   const badge=node('span',topupStates[t.status]||'حالة غير معروفة');badge.className='status';
   header.append(titleBox,badge);
   row.append(header);

   const amountBox=document.createElement('div');
   amountBox.style.cssText='background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;';
   const amtLabel=node('span','المبلغ المطلوب شحنه');amtLabel.style.color='#475569';
   const amtVal=node('strong',money(amount));amtVal.style.cssText='font-size:1.25rem;color:#00296b;';
   amountBox.append(amtLabel,amtVal);
   row.append(amountBox);

   const infoGrid=document.createElement('div');
   infoGrid.style.cssText='display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px 16px;font-size:0.95rem;';
   const date=new Date(t.createdAt);
   const formattedDate=!isNaN(date)?date.toLocaleString('ar-IQ',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Baghdad'}):'—';
   const receiver=t.fundingSnapshot?[t.fundingSnapshot.name,t.fundingSnapshot.phone].filter(Boolean).join(' · '):'';
   const rowsInfo=[
    ['مرجع التحويل',t.transferReference||'غير مذكور'],
    ['طريقة التحويل',topupMethods[t.method]||t.method||'تحويل يدوي'],
    ['تاريخ الطلب',formattedDate],
    ...(receiver?[['المستلم (حساب الشركة)',receiver]]:[]),
    ...(t.approvalNote?[['ملاحظة الاعتماد',t.approvalNote]]:[]),
    ...(t.rejectionReason?[['سبب الرفض',t.rejectionReason]]:[]),
   ];
   for(const [lbl,val] of rowsInfo){
    const p=document.createElement('p');p.style.margin='0';
    const strong=node('strong',lbl+': ');strong.style.color='#334155';
    p.append(strong,document.createTextNode(String(val)));
    infoGrid.append(p);
   }
   row.append(infoGrid);

   const actions=document.createElement('div');
   actions.style.cssText='display:flex;flex-wrap:wrap;gap:8px;padding-top:6px;';
   if(/^receipts\/[a-zA-Z0-9-]+\/[a-f0-9-]+\.(jpg|png)$/.test(t.evidenceRef||'')){
    const button=node('button','عرض الوصل');button.type='button';button.onclick=()=>previewReceipt(t.evidenceRef);actions.append(button);
   }
   if(t.status==='PENDING')for(const [action,label] of [['approve','اعتماد الشحن'],['reject','رفض الطلب']]){const b=node('button',label);b.type='button';b.onclick=()=>reviewTopup(t,action);actions.append(b);}
   if(actions.childElementCount)row.append(actions);

   const details=node('details','');details.style.cssText='font-size:0.85rem;color:#64748b;margin-top:4px;';
   details.append(node('summary','مراجع النظام (للتدقيق)'));
   for(const [label,value] of [['رقم الطلب',t.topupId],['معرّف المحفظة',t.walletId],['معرّف الحساب',owner.id]])if(value)details.append(node('p',label+': '+value));
   row.append(details);
   $('topups').append(row);
  }
  topupCursor=d.cursor||null;$('topup-more').hidden=!topupCursor;
  $('topup-message').textContent=$('topups').childElementCount?'التوقيت بتوقيت بغداد. اعتماد الشحن يضيف المبلغ للمحفظة بعد التحقق من الوصل.':'لا توجد طلبات شحن بهذه الحالة.';
 }catch(e){if(version===topupGeneration)$('topup-message').textContent=e.name==='AbortError'?'تأخر الاتصال. أعد المحاولة.':e.message;}
 finally{if(version===topupGeneration){topupBusy=false;$('topup-refresh').disabled=false;}}
}
function reviewTopup(t,action){
 const approve=action==='approve',dialog=document.createElement('dialog');
 const owner=topupOwnerInfo(t),amount=topupAmount(t);
 dialog.dir='rtl';dialog.style.cssText='width:min(90vw,560px);border:1px solid #dce3ef;border-radius:24px;padding:24px;color:#062b68';
 const input=document.createElement('textarea'),result=node('p',''),confirm=node('button',approve?'تأكيد الاعتماد':'تأكيد الرفض'),cancel=node('button','رجوع');
 input.maxLength=1000;input.rows=3;input.placeholder=approve?'ملاحظة المراجعة (اختياري)':'سبب الرفض (مطلوب)';input.setAttribute('aria-label',input.placeholder);
 let busy=false;cancel.onclick=()=>dialog.close();dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});dialog.addEventListener('close',()=>dialog.remove());
 confirm.onclick=async()=>{
  if(busy)return;const reason=input.value.trim();if(!approve&&!reason){result.textContent='اكتب سبب الرفض.';input.focus();return;}
  busy=true;confirm.disabled=cancel.disabled=true;result.textContent='جارٍ تأكيد النتيجة…';
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
  try{
   await window.Auth.ensureSession();const response=await fetch(new URL('../../topup/'+encodeURIComponent(t.topupId)+'/'+action,base),{method:'POST',headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken'),'Content-Type':'application/json'},body:JSON.stringify(approve?{note:reason}:{rejectionReason:reason}),cache:'no-store',signal:controller.signal});
   if(!response.ok)throw Error(response.status===409?'تغيرت حالة الطلب. أغلق النافذة وراجع القائمة.':response.status===403?'لا تملك صلاحية هذا القرار.':'تعذر تأكيد النتيجة. أغلق النافذة وراجع حالة الطلب قبل المحاولة.');
   dialog.close();await topups();$('topup-message').textContent=approve?'تم اعتماد الشحن بنجاح.':'تم رفض طلب الشحن.';wallets();
  }catch(e){result.textContent=e.name==='AbortError'?'تأخر الاتصال. أغلق النافذة وراجع حالة الطلب قبل المحاولة.':e.message;await topups();}
  finally{clearTimeout(timer);busy=false;cancel.disabled=false;}
 };
 const who=owner.name?`${owner.role} (${owner.name})`:owner.role;
 dialog.append(node('h2',approve?'اعتماد الشحن':'رفض طلب الشحن'),node('p',approve?`سيُضاف ${money(amount)} إلى محفظة ${who}. تحقق من وصول التحويل ومطابقة الوصل أولًا.`:`لن يضاف أي رصيد لطلب ${who}.`),input,result,confirm,cancel);document.body.append(dialog);dialog.showModal();
}
let receiptVersion=0;
const receiptDialog=document.createElement('dialog');
receiptDialog.style.cssText='width:min(90vw,720px);border:1px solid #dce3ef;border-radius:24px;padding:24px;color:#062b68;';
const receiptClose=node('button','إغلاق'),receiptMessage=node('p',''),receiptImage=document.createElement('img');
receiptImage.alt='وصل طلب الشحن';receiptImage.style.cssText='display:block;max-width:100%;max-height:75vh;margin:auto;object-fit:contain';
receiptDialog.append(receiptClose,receiptMessage,receiptImage);document.body.append(receiptDialog);
receiptClose.onclick=()=>receiptDialog.close();
receiptDialog.addEventListener('close',()=>{receiptVersion++;receiptImage.removeAttribute('src');receiptMessage.textContent='';});
async function previewReceipt(key){
 const version=++receiptVersion;receiptImage.removeAttribute('src');receiptMessage.textContent='جارٍ تحميل الوصل…';
 if(!receiptDialog.open)receiptDialog.showModal();
 try{
  await window.Auth.ensureSession();const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
  let response;try{response=await fetch(base+'receipt',{method:'POST',headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken'),'Content-Type':'application/json'},body:JSON.stringify({key}),cache:'no-store',signal:controller.signal});}finally{clearTimeout(timer);}
  if(!response.ok)throw Error('تعذر عرض الوصل. تحقق من صلاحيتك ثم أعد المحاولة.');
  const body=await response.json(),url=new URL((body.data||body).url);
  if(url.protocol!=='https:'||url.hostname!=='wizz-production-funding-receipts-746727375268-us-east-1.s3.us-east-1.amazonaws.com')throw Error('تعذر التحقق من رابط الوصل.');
  if(version!==receiptVersion||!receiptDialog.open)return;
  receiptImage.onload=()=>{if(version===receiptVersion)receiptMessage.textContent='';};
  receiptImage.onerror=()=>{if(version===receiptVersion)receiptMessage.textContent='تعذر تحميل صورة الوصل. أغلق المعاينة وأعد المحاولة.';};
  receiptImage.src=url.href;
 }catch(e){if(version===receiptVersion)receiptMessage.textContent=e.name==='AbortError'?'تأخر تحميل الوصل. أعد المحاولة.':e.message;}
}
async function read(route,params={}){
 await window.Auth.ensureSession(); const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
 try{const u=new URL(base+route);for(const [k,v] of Object.entries(params))if(v)u.searchParams.set(k,v);
 const response=await fetch(u,{headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken')},signal:controller.signal,cache:'no-store'});
 if(!response.ok)throw Error(response.status===403?'لا تملك صلاحية عرض البيانات المالية.':response.status===401?'تعذر التحقق من جلسة الدخول. أعد تسجيل الدخول.':'تعذر تحميل البيانات. أعد المحاولة.');
 const body=await response.json();return body.data||body;
 }finally{clearTimeout(timer);}
}
function node(tag,text){const n=document.createElement(tag);n.textContent=text;return n;}
async function transactions(append=false){
 const version=++selection,id=walletId;$('transactions-more').hidden=true;$('transaction-message').textContent='جارٍ تحميل الحركات…';
 if(!append)$('transactions').replaceChildren();
 try{const d=await read('transactions',{walletId:id,cursor:append?transactionCursor:null});if(version!==selection)return;
 for(const t of d.transactions||[]){const row=node('article','');row.className='driver-card';row.append(node('p',t.description||'حركة مالية'),node('strong',money(t.amount)));const date=new Date(t.createdAt||t.timestamp);if(!isNaN(date))row.append(node('p',date.toLocaleString('ar-IQ',{timeZone:'Asia/Baghdad'})));$('transactions').append(row);}
 transactionCursor=d.nextToken||d.lastEvaluatedKey||null;$('transactions-more').hidden=!transactionCursor;$('transaction-message').textContent=$('transactions').childElementCount?'التوقيت المعروض بتوقيت بغداد.':'لا توجد حركات مسجلة لهذه المحفظة.';
 }catch(e){if(version===selection)$('transaction-message').textContent=e.name==='AbortError'?'تأخر الاتصال. أعد المحاولة.':e.message;}
}
async function wallets(append=false){
 const version=++generation;$('more').hidden=true;$('refresh').disabled=true;$('message').textContent='جارٍ تحميل المحافظ…';
 if(!append){selection++;$('detail').hidden=true;$('wallets').replaceChildren();}
 try{const [d]=await Promise.all([read('wallets',{cursor:append?walletCursor:null}),ensureDriverDirectory()]);if(version!==generation)return;
 for(const w of d.wallets||[]){const wid=ownerIdFromWallet(w.walletId),drv=w.ownerType==='DRIVER'&&wid?driverDirectory.get(wid):null,heading=drv?.name?`${types[w.ownerType]||'سائق'}: ${drv.name}`:(types[w.ownerType]||'محفظة');const row=node('article','');row.className='driver-card';row.append(node('h3',heading),...(drv?.phone?[node('p','الهاتف: '+drv.phone)]:[]),node('p','المتاح: '+money(w.availableBalance)),node('p','المحجوز: '+money(w.lockedBalance)));const ref=node('details','');ref.append(node('summary','مرجع المحفظة'),node('p',w.walletId));row.append(ref);
 if(/^WALLET#(DRIVER#[a-f0-9-]{36}|PLATFORM)$/.test(w.walletId)){const b=node('button','عرض الحركات');b.onclick=()=>{walletId=w.walletId;$('selected').textContent=heading;$('detail').hidden=false;transactions();$('detail').scrollIntoView({behavior:'smooth'});};row.append(b);}else row.append(node('p','تفاصيل حركات هذا النوع لم تُربط بعد.'));
 $('wallets').append(row);}
 walletCursor=d.nextCursor||null;$('more').hidden=!walletCursor;$('message').textContent=$('wallets').childElementCount?'الأرصدة حسب آخر قراءة؛ لا تمثل مطابقة مالية.':'لا توجد محافظ مسجلة بعد.';
 }catch(e){if(version===generation)$('message').textContent=e.name==='AbortError'?'تأخر الاتصال. أعد المحاولة.':e.message;}
 finally{if(version===generation)$('refresh').disabled=false;}
}
$('refresh').onclick=()=>wallets();$('more').onclick=()=>wallets(true);$('transactions-more').onclick=()=>transactions(true);$('close').onclick=()=>{selection++;$('detail').hidden=true;};
$('topup-refresh').onclick=()=>topups();$('topup-status').onchange=()=>topups();$('topup-more').onclick=()=>topups(true);

let fundingVersion=null,fundingBusy=false;
async function loadFunding(){
 if(fundingBusy)return;fundingBusy=true;$('funding-fields').disabled=true;$('funding-refresh').disabled=true;
 $('funding-message').textContent='جارٍ تحميل إعدادات الشحن…';
 try{const c=await read('../config');fundingVersion=c.version;
 $('funding-enabled').checked=c.manual?.enabled===true;$('funding-name').value=c.manual?.name||'';$('funding-phone').value=c.manual?.phone||'';
 $('funding-limits').textContent='حدود الشحن المعتمدة: '+money(c.manual?.minimum)+' إلى '+money(c.manual?.maximum);
 $('funding-fields').disabled=false;$('funding-message').textContent='';
 }catch(e){fundingVersion=null;$('funding-message').textContent='تعذر تحميل الإعدادات. أعد المحاولة.';}
 finally{fundingBusy=false;$('funding-refresh').disabled=false;}
}
$('funding-refresh').onclick=loadFunding;
$('funding-form').onsubmit=async event=>{
 event.preventDefault();if(fundingBusy||fundingVersion===null)return;
 const payload={version:fundingVersion,manual:{enabled:$('funding-enabled').checked,name:$('funding-name').value.trim(),phone:$('funding-phone').value.replace(/\s/g,'')}};
 fundingBusy=true;$('funding-fields').disabled=true;$('funding-refresh').disabled=true;
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
 try{await window.Auth.ensureSession();const response=await fetch(base+'config',{method:'PUT',headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken'),'Content-Type':'application/json'},body:JSON.stringify(payload),signal:controller.signal,cache:'no-store'});
 if(response.status===409){fundingVersion=null;throw new Error('تغيرت الإعدادات أو تعذر تأكيد الحفظ. احتفظنا بمدخلاتك؛ حمّل الإعدادات للتحقق قبل إعادة الحفظ.');}
 if(!response.ok)throw new Error('تعذر تأكيد حفظ الإعدادات. حمّل الإعدادات للتحقق قبل إعادة المحاولة.');
 const body=await response.json(),saved=body.data||body;fundingVersion=saved.version;
 $('funding-message').textContent='تم حفظ إعدادات الشحن بنجاح.';
 }catch(e){fundingVersion=null;$('funding-message').textContent=e.name==='AbortError'?'تأخر تأكيد الحفظ. حمّل الإعدادات للتحقق من النتيجة قبل إعادة المحاولة.':e.message;}
 finally{clearTimeout(timer);fundingBusy=false;$('funding-refresh').disabled=false;$('funding-fields').disabled=fundingVersion===null;}
};
const transferLimits = [
 ['minAmount', 'الحد الأدنى للتحويل'],
 ['maxAmount', 'الحد الأعلى للتحويل'],
 ['driverDaily', 'الحد اليومي للسائق'],
 ['customerDaily', 'الحد اليومي للزبون'],
 ['merchantDaily', 'الحد اليومي للمتجر'],
 ['platformDaily', 'الحد اليومي للمنصة']
];
const walletLimits = [
 ['manualMinimumIqd', 'الحد الأدنى للشحن اليدوي'],
 ['manualMaximumIqd', 'الحد الأعلى للشحن اليدوي'],
 ['manualApprovalDailyIqd', 'الحد اليومي لاعتماد الشحن'],
 ['driverPayoutMaximumIqd', 'الحد الأعلى لصرف السائق']
];

function settingsSummary(title, config, fields, caption = null) {
 const group = node('div', '');
 group.append(node('h3', title), node('p', caption ?? (config.version === 0 ? 'القيم الافتراضية' : 'الإعدادات المعتمدة')));
 const list = node('dl', '');
 list.className = 'wallet-limit-list';
 for (const [field, label, format = money] of fields) {
  const item = node('div', '');
  item.append(node('dt', label), node('dd', format(config[field])));
  list.append(item);
 }
 group.append(list);
 return group;
}

const seconds = n => Number.isFinite(n) ? new Intl.NumberFormat('ar-IQ').format(n) + ' ثانية' : 'غير متاح';
const transferAppFields = [
 ['customerEnabled', 'السماح للزبون بإرسال تحويل'],
 ['driverEnabled', 'السماح للسائق بإرسال تحويل'],
 ['merchantEnabled', 'السماح للمطعم بإرسال تحويل'],
];
const editableTransferFields = [
 ...transferLimits,
 ['requestTtlSeconds', 'مدة الطلب', seconds],
 ['reauthSeconds', 'مهلة إعادة التحقق', seconds]
];

function transferPolicyEditor(transfer) {
 const form = node('form', '');
 form.append(node('h3', 'مراجعة سياسة التحويل'));
 const buttons = [];
 async function submit(path, input) {
  buttons.forEach(button => button.disabled = true);
  const message = $('transfer-settings-message');
  message.textContent = 'جارٍ تأكيد النتيجة…';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
   await window.Auth.ensureSession();
   const response = await fetch(new URL(path, base), {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + window.Auth.getToken('accessToken'), 'Content-Type': 'application/json'},
    body: JSON.stringify(input), cache: 'no-store', signal: controller.signal
   });
   const result = await response.json();
   if (!response.ok) throw Error(result.error?.message || 'تعذر تنفيذ الإجراء.');
   await loadTransferSettings();
  } catch (error) {
   await loadTransferSettings();
   message.textContent = error.name === 'AbortError' ? 'تأخر التأكيد. راجع الحالة المعروضة قبل إعادة المحاولة.' : error.message;
  } finally {
   clearTimeout(timer);
   buttons.forEach(button => button.disabled = false);
  }
 }

 const pending = transfer.pending;
 if (pending?.status === 'PENDING' && pending.expiresAt > Date.now() / 1000) {
  form.append(
   node('p', transfer.launchAdminMayApprove ? 'الطلب بانتظار الاعتماد. يمكن لحساب إدارة الإطلاق اعتماده.' : 'طلب بانتظار اعتماد مسؤول مالي آخر.'),
   node('p', pending.proposed.enabled ? 'الطلب يقترح تفعيل التحويل.' : 'الطلب يقترح إبقاء التحويل متوقفًا.'),
   ...transferAppFields.map(([key, label]) => node('p', label + ' · ' + (pending.proposed[key] === false ? 'متوقف' : 'مسموح'))),
   settingsSummary('القيم المقترحة', pending.proposed, editableTransferFields, 'بانتظار الاعتماد')
  );
  for (const [action, label] of [['approve', 'اعتماد السياسة'], ['cancel', 'إلغاء الطلب']]) {
   const button = node('button', label);
   button.type = 'button';
   button.onclick = () => {
    if (confirm(label + '؟')) submit('transfer-settings/' + action, {changeId: pending.changeId});
   };
   buttons.push(button);
   form.append(button);
  }
  return form;
 }

 const enabled = document.createElement('input');
 enabled.type = 'checkbox';
 enabled.checked = transfer.config.enabled;
 const toggle = node('label', 'تفعيل التحويل في السياسة ');
 toggle.append(enabled);
 form.append(toggle);
 const appFields = transferAppFields.map(([key, label]) => {
  const row = node('label', label + ' ');
  const field = document.createElement('input');
  field.type = 'checkbox';
  field.checked = transfer.config[key] !== false;
  row.append(field);
  form.append(row);
  return [key, field];
 });
 const fields = [];
 for (const [key, label] of editableTransferFields) {
  const wrapper = node('label', label + (key.endsWith('Seconds') ? ' بالثواني ' : ' بالدينار '));
  const field = document.createElement('input');
  field.type = 'number';
  field.min = '1';
  field.step = '1';
  field.required = true;
  field.value = String(transfer.config[key]);
  wrapper.append(field);
  form.append(wrapper);
  fields.push([key, field]);
 }
 const proposal = node('button', 'إرسال للاعتماد');
 proposal.type = 'submit';
 buttons.push(proposal);
 form.append(proposal);
 form.onsubmit = event => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const values = Object.fromEntries(fields.map(([key, field]) => [key, field.valueAsNumber]));
  submit('transfer-settings', {...values, ...Object.fromEntries(appFields.map(([key, field]) => [key, field.checked])), version: transfer.config.version, enabled: enabled.checked});
 };
 return form;
}

async function loadTransferSettings() {
 const refresh = $('transfer-settings-refresh');
 const message = $('transfer-settings-message');
 const results = $('transfer-settings-results');
 refresh.disabled = true;
 message.textContent = 'جارٍ تحميل الإعدادات…';
 results.replaceChildren();
 try {
  const [transfer, limits] = await Promise.all([
   read('transfer-settings'),
   read('transfer-settings', {view: 'wallet-operating-limits'})
  ]);
  const transferStatus = node('p', transfer.config.enabled ? 'إعداد التحويل مفعّل' : 'إعداد التحويل غير مفعّل');
  results.append(
   transferStatus,
   settingsSummary('حدود التحويل بين المحافظ', transfer.config, transferLimits),
   settingsSummary('حدود الشحن والصرف', limits.config, walletLimits)
  );
  if (transfer.policyWrites === true) results.append(transferPolicyEditor(transfer));
  message.textContent = '';
 } catch (error) {
  message.textContent = error.name === 'AbortError' ? 'تأخر تحميل الإعدادات. أعد المحاولة.' : error.message;
 } finally {
  refresh.disabled = false;
 }
}

$('transfer-settings-refresh').onclick = loadTransferSettings;
loadFunding();
wallets();topups();
})();
