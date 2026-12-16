(()=>{'use strict';
const fields=['quoteMaxPerCustomerPerMinute','driverOfferTtlSeconds','driverPositionMaxAgeSeconds','reassignmentWindowSeconds','maximumWaves'];
const el=id=>document.getElementById('delivery-ops-'+id),path='/staff/settings/delivery-operations',engines={LEGACY:'الطلبات الحالية',FINANCIAL:'الطلبات المالية الجديدة'};
let current,profile,busy=false,draft,recoveryEdited=false;
// A cached Settings HTML page can receive this new script before its markup refreshes.
if(!el('dispatch')){const host=document.createElement('div');host.id='delivery-ops-dispatch';host.hidden=true;el('form').insertBefore(host,el('reason').closest('label'));}
// Replace the old wide table even if this script arrives before refreshed HTML.
if(el('changes').tagName==='TBODY'){
 const cards=document.createElement('div');cards.id='delivery-ops-changes';
 el('changes').closest('.table-wrap').replaceWith(cards);
}
const errors={DRIVER_PERFORMANCE_NOT_READY:'المصدر الموحّد لمؤشرات السائق غير جاهز للتفعيل بعد. أكمل المطابقة والتحقق من التحديث أولًا.',PERMISSION_REQUIRED:'لا تملك صلاحية إعدادات التشغيل العامة.',REAUTH_REQUIRED:'سجّل الدخول من جديد، ثم ارجع إلى الطلب المعلّق وأعد المحاولة.',ENROLLMENT_REQUIRED:'أكمل تفعيل حساب الموظف والتحقق الثنائي.',VERSION_OR_STATE_CONFLICT:'تغيرت الإعدادات. حدّث الصفحة وراجع القيم.',SELF_APPROVAL_FORBIDDEN:'لا يمكن مراجعة طلبك من حسابك. يحتاج إلى موظف آخر لديه صلاحية اعتماد إعدادات التشغيل.',POSITION_WINDOW_TOO_SHORT:'عمر الموقع يجب ألا يقل عن صلاحية عرض السائق.',INVALID_DISPATCH_SETTINGS:'أدخل أعدادًا صحيحة ضمن الحدود الظاهرة.',INVALID_DISPATCH_POLICY:'راجع قيم الموجات ومددها وإعدادات المكافأة.',DISPATCH_LIMITS_CONFLICT:'عدد الموجات ومدد العرض والموقع والبحث البديل يجب أن تطابق إعدادات الطلبات المالية.',SETTINGS_NOT_INITIALIZED:'إعدادات التشغيل لم تُهيأ بعد.',REASON_REQUIRED:'اكتب سببًا واضحًا من خمسة أحرف على الأقل.',DISPATCH_POLICY_ROLLOUT_REQUIRED:'تعديل إعدادات الموجات الموسعة غير متاح حاليًا.',DISPATCH_POLICY_REQUIRED:'حدّث الصفحة لتحرير سياسة الموجات كاملة؛ لا يمكن حذفها بنموذج قديم.',CHANGE_NOT_PENDING:'التعديل غير معلق أو انتهت صلاحيته.'};
const message=text=>el('message').textContent=text,copy=v=>JSON.parse(JSON.stringify(v));
function actionMessage(text){message(text);el('message').scrollIntoView({block:'nearest'});}
function validateWindows(values){
 if(values.driverPositionMaxAgeSeconds<values.driverOfferTtlSeconds)throw Error(errors.POSITION_WINDOW_TOO_SHORT);
 for(const [engine,p] of Object.entries(values.dispatch?.profiles??{})){
  if(p.waveDurationSeconds<p.offerTtlSeconds)throw Error(engines[engine]+': اضبط مدة الموجة العادية على '+p.offerTtlSeconds+' ثانية على الأقل لتغطي صلاحية العرض.');
 }
}
async function api(suffix='',method='GET',body){await window.Auth.ensureSession();const base=window.WIZZCENTRAL_CONFIG?.STAFF_API_BASE_URL,token=window.Auth.getToken('accessToken');if(!base||!token)throw Error('تعذر تهيئة جلسة الإعدادات.');const r=await fetch(base+path+suffix,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();if(!r.ok)throw Error(errors[data.error]||'تعذر تنفيذ الطلب. حدّث الحالة قبل إعادة الإرسال.');return data;}
function lock(value){busy=value;for(const control of el('form').querySelectorAll('input,textarea,select,button'))control.disabled=value||!profile?.canRequest;el('reload').disabled=value;for(const button of el('changes').querySelectorAll('button'))button.disabled=value;}
function text(tag,value,parent){const n=document.createElement(tag);n.textContent=value;parent.append(n);return n;}
function number(parent,title,value,min,max,onchange,nullable=false,step=1){const label=text('label',title,parent),input=document.createElement('input');input.type='number';input.step=step;input.min=min;input.max=max;input.value=value??'';input.required=!nullable;input.setAttribute('aria-label',title);input.oninput=()=>onchange(input.value===''?null:Number(input.value));label.append(input);return input;}
function select(parent,title,value,options,onchange){const label=text('label',title,parent),input=document.createElement('select');for(const [v,name]of options){const o=document.createElement('option');o.value=v;o.textContent=name;input.append(o);}input.value=String(value);input.onchange=()=>onchange(input.value);label.append(input);return input;}
const recoveryFields=['radiusMeters','boostBasisPoints','maximumPickupEtaSeconds','durationSeconds','budgetMinor'];
function hasRecovery(recovery){return recovery.enabled||recoveryFields.some(field=>recovery[field]!=null);}
function renderRecovery(parent,p){
 const recovery=p.recovery;
 const box=document.createElement('fieldset');box.dataset.recoveryWave='';parent.append(box);
 text('legend','موجة بمكافأة',box);
 if(!hasRecovery(recovery)){
  const add=text('button','إضافة موجة بمكافأة',box);add.type='button';
  add.onclick=()=>{
   recoveryEdited=true;
   const reference=recovery.legacyReference??draft.profiles.LEGACY.recovery.legacyReference;
   recovery.radiusMeters=reference?.radiusMeters??p.normalWaves.at(-1).radiusMeters;
   recovery.boostBasisPoints=reference?.boostBasisPoints||null;
   recovery.durationSeconds=p.waveDurationSeconds;
   renderDispatch();lock(false);el('dispatch').querySelector('[data-recovery-wave] input')?.focus();
  };
  return;
 }
 text('p','الموجة '+(p.normalWaves.length+1)+' تُرسل بعد انتهاء الموجات العادية. تتحمّل المنصة المكافأة.',box);
 if(p.normalWaves.length===4){
  const label=document.createElement('label'),toggle=document.createElement('input');
  toggle.type='checkbox';toggle.checked=recovery.enabled;
  label.append(toggle,document.createTextNode(' تشغيل موجة المكافأة'));box.append(label);
  toggle.onchange=()=>{
   recovery.enabled=toggle.checked;
   if(toggle.checked)for(const input of box.querySelectorAll('input[type=number]'))input.required=true;
   recoveryEdited=recoveryEdited||toggle.checked;
   renderDispatch();lock(false);
   el('dispatch').querySelector('[data-recovery-wave] input[type=checkbox]')?.focus();
  };
 }else text('p','اضبط عدد الموجات العادية على أربع لتشغيل هذه الموجة.',box);
 const inputs=document.createElement('div');inputs.className='fields';box.append(inputs);
 const edit=field=>value=>{
  recovery[field]=value;
  recoveryEdited=true;
  for(const input of inputs.querySelectorAll('input'))input.required=true;
 };
 const optional=!recoveryEdited;
 number(inputs,'نطاق موجة المكافأة (متر)',recovery.radiusMeters,1,50000,edit('radiusMeters'),optional);
 const updateBoost=edit('boostBasisPoints');
 number(inputs,'زيادة أجرة السائق (%)',recovery.boostBasisPoints==null?null:recovery.boostBasisPoints/100,0.01,100,v=>updateBoost(v==null?null:Math.round(v*100)),optional,0.01);
 number(inputs,'أقصى وقت للوصول إلى المطعم (ثانية)',recovery.maximumPickupEtaSeconds,1,7200,edit('maximumPickupEtaSeconds'),optional);
 number(inputs,'مدة موجة المكافأة (ثانية)',recovery.durationSeconds,1,1800,edit('durationSeconds'),optional);
 const updateBudget=edit('budgetMinor');
 number(inputs,'سقف المكافأة لكل طلب (د.ع)',recovery.budgetMinor==null?null:recovery.budgetMinor/1000,1,Math.floor(Number.MAX_SAFE_INTEGER/1000),v=>updateBudget(v==null?null:v*1000),optional);
 const remove=text('button','إزالة موجة المكافأة',box);remove.type='button';
 remove.onclick=()=>{
  recovery.enabled=false;
  recoveryEdited=false;
  for(const field of recoveryFields)recovery[field]=null;
  renderDispatch();lock(false);
 };
}
function renderDispatch(){
 const host=el('dispatch');host.replaceChildren();host.hidden=!draft;if(!draft)return;
 text('p','تستخدم الموجات مؤشرات السائق الموحّدة المحفوظة. يمكنك تعديل حدود القبول والإكمال والرفض المتتالي أدناه لكل موجة. تُثبت الحدود لكل دورة بحث جديدة؛ تعديلها لا يغير حدود دورة قائمة.',host);
 // Preserve the stored compatibility label; runtime cutover now enforces the unified source.
 for(const [engine,name]of Object.entries(engines)){
  const p=draft.profiles[engine],box=document.createElement('fieldset');box.dataset.engine=engine;host.append(box);text('legend',name,box);
  if(engine==='LEGACY'){
   number(box,'صلاحية العرض — ثانية',p.offerTtlSeconds,1,900,v=>p.offerTtlSeconds=v);
   number(box,'نافذة البحث البديل — ثانية',p.reassignmentWindowSeconds,30,900,v=>p.reassignmentWindowSeconds=v);
   number(box,'أقصى عمر للموقع — ثانية؛ فارغ يحافظ على توافق المسار الحالي',p.positionMaxAgeSeconds,1,900,v=>p.positionMaxAgeSeconds=v,true);
  }else text('p','صلاحية العرض وعمر الموقع ونافذة البحث البديل تؤخذ من الحقول المالية أعلى النموذج.',box);
  number(box,'مدة الموجة العادية — ثانية',p.waveDurationSeconds,1,900,v=>p.waveDurationSeconds=v);
  number(box,'مدة البحث الأولي — ثانية',p.totalDispatchSeconds,30,3600,v=>p.totalDispatchSeconds=v);
  number(box,'إعفاء السائق الجديد حتى عدد رحلات مكتملة',p.newDriverExemption.belowCompletedTrips,0,100,v=>p.newDriverExemption.belowCompletedTrips=v);
  select(box,'عند غياب سجل الرحلات',p.newDriverExemption.missingHistory,[['LEGACY_COMPAT','التوافق مع المعالجة الحالية'],['NOT_EXEMPT','دون إعفاء']],v=>p.newDriverExemption.missingHistory=v);
  number(box,'إعادة العرض بدءًا من الموجة؛ فارغ يمنع الإعادة',p.repeatOffers.reofferFromWave,1,p.normalWaves.length,v=>p.repeatOffers.reofferFromWave=v,true);
  text('p','يُستبعد دائمًا من ترك الطلب بعد القبول.',box);
  const wrap=document.createElement('div');wrap.className='table-wrap';box.append(wrap);const table=document.createElement('table');wrap.append(table);const head=document.createElement('thead');table.append(head);const tr=document.createElement('tr');head.append(tr);for(const title of ['الموجة','النطاق — متر','عدد السائقين','أدنى قبول %','أدنى إكمال %','أقصى رفضات متتالية','الإجراء'])text('th',title,tr);
  const body=document.createElement('tbody');table.append(body);
  for(const [i,w]of p.normalWaves.entries()){
   const row=document.createElement('tr');body.append(row);text('td',String(w.number),row);
   const cell=()=>{const td=document.createElement('td');row.append(td);return td;};
   number(cell(),'نطاق الموجة '+w.number,w.radiusMeters,1,50000,v=>w.radiusMeters=v);
   const recipientCell=cell();if(engine==='LEGACY')select(recipientCell,'المستلمون للموجة '+w.number,w.recipients,[['ALL','جميع المؤهلين'],...Array.from({length:25},(_,n)=>[String(n+1),String(n+1)])],v=>w.recipients=v==='ALL'?'ALL':Number(v));else number(recipientCell,'المستلمون للموجة '+w.number,w.recipients,1,25,v=>w.recipients=v);
   number(cell(),'أدنى قبول للموجة '+w.number,w.minimumAcceptancePercent,0,100,v=>w.minimumAcceptancePercent=v);
   number(cell(),'أدنى إكمال للموجة '+w.number,w.minimumCompletionPercent,0,100,v=>w.minimumCompletionPercent=v);
   number(cell(),'أقصى رفضات للموجة '+w.number,w.maximumConsecutiveDeclines,0,999,v=>w.maximumConsecutiveDeclines=v);
   const action=cell();if(i===p.normalWaves.length-1&&i>0&&!p.recovery.enabled){const b=text('button','إزالة آخر موجة',action);b.type='button';b.onclick=()=>{p.normalWaves.pop();if(p.repeatOffers.reofferFromWave>p.normalWaves.length)p.repeatOffers.reofferFromWave=null;if(engine==='FINANCIAL')el('maximumWaves').value=p.normalWaves.length;renderDispatch();lock(false);};}
  }
  if(p.normalWaves.length<10&&!p.recovery.enabled){const b=text('button','إضافة موجة',box);b.type='button';b.onclick=()=>{p.normalWaves.push({...copy(p.normalWaves.at(-1)),number:p.normalWaves.length+1});if(engine==='FINANCIAL')el('maximumWaves').value=p.normalWaves.length;renderDispatch();lock(false);};}
  if(engine==='FINANCIAL')renderRecovery(box,p);
 }
}
const reviewNumber=new Intl.NumberFormat('ar-IQ',{maximumFractionDigits:3});
const reviewDate=new Intl.DateTimeFormat('ar-IQ',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Baghdad'});
const statuses={PENDING:'بانتظار الاعتماد',APPROVED:'معتمد',REJECTED:'مرفوض',EXPIRED:'انتهت المهلة'};
const numeric=(value,unit='')=>value==null?'—':reviewNumber.format(value)+(unit?' '+unit:'');
const distance=value=>value!=null&&value>=1000?numeric(value/1000,'كم'):numeric(value,'م');
const disabledValue=value=>value?'مفعّلة':'موقوفة';
const policyRow=(id,label,value,format=numeric)=>({id,label,value,format});
function reviewGroups(values){
 const financial=values.dispatch?.profiles.FINANCIAL;
 const core=[
  policyRow('quotes','حسابات السعر في الدقيقة',values.quoteMaxPerCustomerPerMinute),
  policyRow('offer','صلاحية عرض السائق',values.driverOfferTtlSeconds,v=>numeric(v,'ثانية')),
  policyRow('wave','مدة الموجة العادية',financial?.waveDurationSeconds,v=>numeric(v,'ثانية')),
  policyRow('position','أقصى عمر للموقع',values.driverPositionMaxAgeSeconds,v=>numeric(v,'ثانية')),
  policyRow('retry','نافذة البحث البديل',values.reassignmentWindowSeconds,v=>numeric(v,'ثانية')),
  policyRow('count','عدد الموجات العادية',values.maximumWaves),
 ];
 const groups=[{id:'main',title:'إعدادات الطلبات الجديدة',rows:core}];
 if(!financial)return groups;
 const reward=financial.recovery;
 groups.push({id:'reward',title:'موجة المكافأة',rows:[
  policyRow('active','حالة الموجة',reward.enabled,disabledValue),
  policyRow('radius','نطاق موجة المكافأة',reward.radiusMeters,distance),
  policyRow('bonus','زيادة أجرة السائق',reward.boostBasisPoints,v=>v==null?'—':numeric(v/100)+'٪'),
  policyRow('duration','مدة موجة المكافأة',reward.durationSeconds,v=>numeric(v,'ثانية')),
  policyRow('budget','سقف المكافأة لكل طلب',reward.budgetMinor,v=>v==null?'—':numeric(v/1000,'د.ع')),
  policyRow('pickup','أقصى وقت للوصول إلى المطعم',reward.maximumPickupEtaSeconds,v=>numeric(v,'ثانية')),
 ]});
 for(const [engine,title] of Object.entries(engines)){
  const p=values.dispatch.profiles[engine];
  const rows=[
   policyRow('search','مدة البحث الأولي',p.totalDispatchSeconds,v=>numeric(v,'ثانية')),
   policyRow('newDriver','إعفاء السائق الجديد حتى',p.newDriverExemption.belowCompletedTrips,v=>numeric(v,'رحلات')),
   policyRow('missingHistory','عند غياب سجل الرحلات',p.newDriverExemption.missingHistory,v=>v==='NOT_EXEMPT'?'دون إعفاء':'توافق حالي'),
   policyRow('repeat','إعادة العرض بدءًا من الموجة',p.repeatOffers.reofferFromWave,v=>v==null?'لا توجد':numeric(v)),
  ];
  if(engine==='LEGACY')rows.unshift(
   policyRow('offer','صلاحية العرض',p.offerTtlSeconds,v=>numeric(v,'ثانية')),
   policyRow('wave','مدة الموجة العادية',p.waveDurationSeconds,v=>numeric(v,'ثانية')),
   policyRow('position','أقصى عمر للموقع',p.positionMaxAgeSeconds,v=>v==null?'توافق حالي':numeric(v,'ثانية')),
   policyRow('retry','نافذة البحث البديل',p.reassignmentWindowSeconds,v=>numeric(v,'ثانية')),
  );
  groups.push({id:engine,title,rows});
  for(const w of p.normalWaves)groups.push({id:engine+w.number,title:title+' · الموجة '+numeric(w.number),rows:[
   policyRow('radius','النطاق',w.radiusMeters,distance),
   policyRow('recipients','عدد السائقين',w.recipients,v=>v==='ALL'?'جميع المؤهلين':numeric(v)),
   policyRow('accept','أدنى قبول',w.minimumAcceptancePercent,v=>numeric(v)+'٪'),
   policyRow('complete','أدنى إكمال',w.minimumCompletionPercent,v=>numeric(v)+'٪'),
   policyRow('decline','أقصى رفضات متتالية',w.maximumConsecutiveDeclines),
  ]});
 }
 return groups;
}
function compareGroups(before,after){
 const previous=new Map(before.map(group=>[group.id,group]));
 const proposed=new Map(after.map(group=>[group.id,group]));
 const rows=[];
 for(const id of new Set([...proposed.keys(),...previous.keys()])){
  const old=previous.get(id),next=proposed.get(id);
  const title=(next??old).title;
  if(!old||!next){
   rows.push([title,old?'موجودة':'—',next?'مضافة':'محذوفة']);
   continue;
  }
  const oldRows=new Map(old.rows.map(row=>[row.id,row]));
  for(const row of next.rows){
   const prior=oldRows.get(row.id);
   if(prior&&prior.value!==row.value)rows.push([
    id==='main'||id==='reward'?row.label:title+' · '+row.label,
    prior.format(prior.value),row.format(row.value),
   ]);
  }
 }
 return rows;
}
function renderComparison(card,before,after){
 const rows=compareGroups(before,after);
 if(!rows.length){text('p','لا توجد فروق عن القيم الحالية.',card);return;}
 const table=document.createElement('table');
 table.className='delivery-review-comparison';
 const head=table.createTHead().insertRow();
 for(const title of ['الإعداد','الحالي','المقترح'])text('th',title,head).scope='col';
 const body=table.createTBody();
 for(const [label,old,next] of rows){
  const row=body.insertRow();
  text('th',label,row).scope='row';
  text('td',old,row);
  text('td',next,row);
 }
 card.append(table);
}
function renderChange(change,canApprove){
 const card=document.createElement('article');
 card.className='delivery-review-card';
 const heading=document.createElement('div');heading.className='delivery-review-heading';card.append(heading);
 text('h3',change.reason||'تعديل إعدادات التوصيل',heading);
 const badge=text('span',statuses[change.status]||'الحالة غير معروفة',heading);
 badge.className='delivery-review-status';badge.dataset.status=change.status;
 const created=Date.parse(change.createdAt);
 if(Number.isFinite(created))text('time',reviewDate.format(created),card).dateTime=change.createdAt;
 const groups=reviewGroups(change.values);
 if(change.status==='PENDING'){
  if(change.baseVersion===current.version)renderComparison(card,reviewGroups(current.values),groups);
  else text('p','أُرسل هذا الطلب لإصدار أقدم. افتح القيم المقترحة لمراجعتها.',card);
 }
 const details=document.createElement('details');card.append(details);
 text('summary','كل القيم المقترحة',details);
 details.addEventListener('toggle',()=>{
  const grid=document.createElement('div');grid.className='delivery-review-details';details.append(grid);
  for(const {title,rows} of groups){
   const group=document.createElement('div');grid.append(group);
   text('h4',title,group);
   const list=document.createElement('dl');group.append(list);
   for(const row of rows){
    text('dt',row.label,list);
    text('dd',row.format(row.value),list);
   }
  }
 },{once:true});
 if(change.status==='PENDING'&&canApprove){
  const actions=document.createElement('div');actions.className='delivery-review-actions';
  card.append(actions);renderReviewActions(actions,change);
 }
 return card;
}
function renderReviewActions(actions,change){
 const feedback=document.createElement('p');
 feedback.setAttribute('role','status');
 for(const [action,label] of [['approve','اعتماد'],['reject','رفض']]){
  const button=text('button',label,actions);
  button.type='button';
  if(action==='reject')button.className='delivery-review-reject';
  button.onclick=async()=>{
   if(busy)return;
   let reason;
   if(action==='reject'){reason=window.prompt('سبب الرفض');if(!reason)return;}
   lock(true);
   feedback.textContent=action==='approve'?'جارٍ اعتماد التعديل…':'جارٍ رفض التعديل…';
   try{
    await api('/'+action,'POST',{changeId:change.changeId,...(reason?{reason}:{})});
   }catch(error){
    feedback.textContent=error.message;
    lock(false);
    return;
   }
   const confirmation=action==='approve'?'اعتمد التعديل. تستخدم الدورات الجديدة السياسة المعتمدة.':'رُفض التعديل.';
   try{
    await reload();
    actionMessage(confirmation);
   }catch(_){
    actionMessage(confirmation+' تعذّر تحديث عرض الصفحة. اضغط تحديث إعدادات التشغيل.');
   }finally{lock(false);}
  };
 }
 actions.append(feedback);
}
async function reload(){
 el('form').hidden=true;current=null;draft=null;recoveryEdited=false;el('dispatch').replaceChildren();el('changes').replaceChildren();const data=await api();el('changes').hidden=!!data.directWrite;el('submit').textContent=data.directWrite?'حفظ':'إرسال للاعتماد';profile={...data,canRequest:data.canRequest&&(!data.requiresDispatchEditor||data.dispatchSchemaVersion===2)};current=data.current;el('version').textContent='الإصدار '+current.version;
 for(const f of fields){el(f).value=current.values[f];el(f).min=data.limits[f][0];el(f).max=data.limits[f][1];}draft=current.values.dispatch?copy(current.values.dispatch):null;renderDispatch();el('submit').hidden=!profile.canRequest;el('form').hidden=false;
 if(data.requiresDispatchEditor&&data.dispatchSchemaVersion!==2)message('حدّث المنصة قبل تعديل هذه السياسة.');
 const changes=(await api('/changes')).items;
 const isPending=row=>row.status==='PENDING';
 changes.sort((a,b)=>Number(isPending(b))-Number(isPending(a))||b.createdAt.localeCompare(a.createdAt));
 for(const change of changes)el('changes').append(renderChange(change,data.canApprove));
 lock(false);
}
el('form').onsubmit=async event=>{event.preventDefault();if(busy||!current||!profile?.canRequest)return;lock(true);try{const values=Object.fromEntries(fields.map(f=>[f,Number(el(f).value)]));if(draft){values.dispatch=copy(draft);Object.assign(values.dispatch.profiles.FINANCIAL,{offerTtlSeconds:values.driverOfferTtlSeconds,positionMaxAgeSeconds:values.driverPositionMaxAgeSeconds,reassignmentWindowSeconds:values.reassignmentWindowSeconds});if(values.maximumWaves!==values.dispatch.profiles.FINANCIAL.normalWaves.length)throw Error('غيّر عدد الموجات بإضافة الصفوف أو إزالة آخر موجة في جدول الطلبات المالية.');}validateWindows(values);const result=await api('/request','POST',{baseVersion:current.version,values,reason:el('reason').value.trim()});await reload();el('reason').value='';actionMessage(result.status==='SAVED'?'تم حفظ الإعدادات. الدورات الجديدة تستخدم القيم المحفوظة.':'أُرسل التعديل للاعتماد. القيم الحالية لم تتغير بعد.');}catch(e){actionMessage(e.message);}finally{lock(false);}};
el('reload').onclick=()=>{if(busy)return;lock(true);reload().then(()=>message('تم تحديث إعدادات التشغيل.')).catch(e=>{el('form').hidden=true;current=null;message(e.message);}).finally(()=>lock(false));};
reload().catch(e=>{el('form').hidden=true;current=null;message(e.message);});
})();
