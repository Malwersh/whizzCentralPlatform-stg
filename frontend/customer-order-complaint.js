(()=>{'use strict';const $=id=>document.getElementById(id),root=$('case'),pending=new Map();let item=null,busy=false,epoch=0,canOperate=false,canRelease=false;
const types={MISSING_ITEMS:'أصناف ناقصة',WRONG_ITEMS:'أصناف مختلفة',QUALITY:'جودة الطلب',NOT_DELIVERED:'إنكار استلام الطلب',SAFETY:'بلاغ سلامة',OTHER:'مشكلة أخرى'},states={OPEN:'جديدة',IN_REVIEW:'قيد المراجعة',WAITING_CUSTOMER:'بانتظار توضيح الزبون',REMEDY_PENDING:'بانتظار ربط التعويض',DECIDED:'صدر قرار',APPEAL_REVIEW:'اعتراض قيد المراجعة',CLOSED:'مغلقة'};
const errors={COMPLAINT_GOODS_RETURN_PROOF_REQUIRED:'طابق سند ردّ الزبون أولًا وتحقق من أن الصرف مكتمل.',COMPLAINT_GOODS_RETURN_DECISION_REQUIRED:'بقيت وحدات دون رد أو قرار موثق. راجع الكميات والأدلة.',INVALID_COMPLAINT:'راجع النتيجة والسبب الظاهر للزبون والأدلة والمبلغ المدخل قبل التسجيل.',COMPLAINT_CHANGED:'تغيرت القضية. حدّث الحالة وراجعها قبل إعادة المحاولة.',COMPLAINT_CLAIM_REQUIRED:'تولَّ متابعة القضية قبل تسجيل الإجراءات.',COMPLAINT_OWNED_BY_OTHER:'يتولى القضية مسؤول آخر.',COMPLAINT_INDEPENDENT_EVIDENCE_REQUIRED:'إثبات المسؤولية يتطلب مصدرين مستقلين على الأقل ونسبًا مجموعها ١٠٠٪.',COMPLAINT_REMEDY_REQUIRED:'اربط خصمًا موجهًا بالقيمة المعتمدة وتحقق من سريانه قبل الإغلاق.',COMPLAINT_REMEDY_ALREADY_RECORDED:'يوجد تعويض مرتبط؛ لا يمكن تغيير قيمته بقرار آخر.',COMPLAINT_DECISION_REQUIRED:'راجع القرار والاعتراضات قبل الإغلاق.',COMPLAINT_APPEAL_REVIEW_REQUIRED:'يجب تسجيل نتيجة مراجعة الاعتراض.',EXCEPTION_APPROVAL_LIMIT:'المبلغ يتجاوز حد اعتمادك.',PERMISSION_REQUIRED:'لا تملك صلاحية الإجراء.'};
const node=(tag,text)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;return n;},date=v=>v?new Date(v).toLocaleString('ar-IQ',{timeZone:'Asia/Baghdad'}):'—';
function notice(v,error=false){$('message').textContent=v;$('message').className=error?'error':'';}
async function api(path,method='GET',body){await window.Auth.ensureSession();const token=window.Auth.getToken('accessToken'),base=window.WIZZCENTRAL_CONFIG?.STAFF_API_BASE_URL;if(!token||!base)throw Error('UNAUTHORIZED');const response=await fetch(base+'/staff/order-exceptions'+path,{method,cache:'no-store',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});const data=await response.json();if(window.Auth.getToken('accessToken')!==token){root.replaceChildren();throw Error('UNAUTHORIZED');}if(!response.ok)throw Error(data.error??data.code??'UNAVAILABLE');return data;}
const orderId=new URLSearchParams(location.search).get('orderId');
async function load(){if(busy||!orderId)return;busy=true;const generation=++epoch;notice('جارٍ التحقق من القضية…');try{const data=await api('/detail?'+new URLSearchParams({orderId,caseKey:'CUSTOMER_POST_DELIVERY'}));if(generation!==epoch)return;item=data.item;if(item.type!=='CUSTOMER_POST_DELIVERY')throw Error('UNAVAILABLE');canOperate=data.complaintPermissions?.operate===true;canRelease=data.complaintPermissions?.canRelease===true;render();notice('');}catch(e){notice(errors[e.message]??'تعذر تحميل القضية. أعد المحاولة.',true);}finally{busy=false;}}
async function action(kind,values,bodyFields={}){if(busy||!item||!canOperate)return;if((values.reason??'').trim().length<5){notice('اكتب تعليلًا واضحًا من خمسة أحرف على الأقل.',true);return;}const key=JSON.stringify([item.caseId,item.version,kind,values,bodyFields]);if(!pending.has(key))pending.set(key,crypto.randomUUID());busy=true;root.querySelectorAll('button').forEach(b=>b.disabled=true);try{await api('/actions','POST',{orderId:item.orderId,caseKey:item.caseKey,caseId:item.caseId,action:kind,expectedVersion:item.version,...(kind==='APPROVE_GOODS_CASH_REFUND'?{idempotencyKey:pending.get(key)}:{requestId:pending.get(key)}),...bodyFields,...values});busy=false;await load();notice(kind==='APPROVE_GOODS_CASH_REFUND'?'حُفظ اعتماد ردّ النقد. تابع السند في مراجعة الدفع النقدي.':'سُجل الإجراء. لم ينفذ خصم أو صرف مالي.');}catch(e){notice(errors[e.message]??'تعذر تأكيد النتيجة. أعد المحاولة بالمحتوى نفسه دون تكرار الإجراء.',true);root.querySelectorAll('button').forEach(b=>b.disabled=b.dataset.operate==='true'&&!canOperate);}finally{busy=false;}}
function section(title){const s=node('section');s.append(node('h2',title));root.append(s);return s;}
function field(host,title,kind='textarea'){const label=node('label',title),input=node(kind);if(kind==='textarea'){input.rows=3;input.maxLength=2000;}label.append(input);host.append(label);return input;}
function button(host,title,fn){const b=node('button',title);b.type='button';b.dataset.operate="true";b.disabled=!canOperate;b.onclick=fn;host.append(b);return b;}
function render(){root.replaceChildren();const c=item.customerComplaint,d=c.decisions?.at(-1),closed=c.state==='CLOSED',head=section('الطلب '+(item.orderNumber??item.orderId)),facts=node('div');facts.className='grid';for(const [title,value]of [['الحالة',states[c.state]??c.state],['نوع المشكلة',types[c.type]??c.type],['المسؤول',c.ownerName??(c.ownerId?'مسؤول المراجعة':'لم يتولّها أحد')],['أول استجابة',date(c.activePhase?.responseDueAt)],['التصعيد',date(c.activePhase?.escalationDueAt)]]){const f=node('div');f.className='fact';f.append(node('small',title),node('p',value));facts.append(f);}head.append(facts,node('p',c.description));if(!closed){const note=field(head,'سبب تولي المتابعة');button(head,'أتولى متابعة الشكوى',()=>action('CLAIM',{reason:note.value.trim()}));if(canRelease)button(head,'إخلاء المتابعة لمسؤول آخر',()=>action('RELEASE',{reason:note.value.trim()}));}
 const support=section('المحادثة والأدلة'),link=node('a','فتح مركز الدعم');link.href='support.html?'+new URLSearchParams({sessionId:c.supportSessionId,orderId:item.orderId});link.target='_blank';link.rel='noopener';support.append(link,node('p','المحادثة مرتبطة بهذا الطلب. الشكوى أو الصورة وحدها لا تثبت مسؤولية طرف.'));
 const checks=[];for(const e of c.evidence??[]){const label=node('label');label.className='evidence';const input=node('input');input.type='checkbox';input.value=e.id;checks.push(input);label.append(input,node('strong',({CUSTOMER:'الزبون',MERCHANT:'المطعم',DRIVER:'السائق',SYSTEM:'سجل النظام',EXTERNAL:'جهة مستقلة'}[e.source]??'إفادة')+' — '+date(e.at)),node('p',e.text));if(e.reference)label.append(node('small',e.reference));if(e.attachmentId){const b=node('button','عرض الصورة');b.type='button';b.onclick=()=>image(e.sessionId??c.supportSessionId,e.attachmentId);label.append(b);}support.append(label);}
 if(!closed){const source=field(support,'صاحب الإفادة','select');for(const [v,t]of [['MERCHANT','المطعم'],['DRIVER','السائق'],['CUSTOMER','الزبون'],['SYSTEM','سجل النظام'],['EXTERNAL','جهة مستقلة']]){const o=node('option',t);o.value=v;source.append(o);}const ref=field(support,'مرجع التواصل أو المستند','input'),note=field(support,'نص الإفادة كما وردت');button(support,'تسجيل إفادة موثقة',()=>action('ADD_EVIDENCE',{reportedBy:source.value,reference:ref.value.trim(),reason:note.value.trim()}));const request=field(support,'نص السؤال الذي سيظهر للزبون');
 const internalReason=field(support,'تعليل طلب التوضيح للإدارة');
 button(support,'طلب توضيح من الزبون',()=>action('REQUEST_INFO',{
  reason:internalReason.value.trim(),publicRequest:request.value.trim(),
 }));}
 const history=section('القرارات والاعتراضات');for(const decision of c.decisions??[]){history.append(node('p',date(decision.at)+' — '+decision.publicReason+'\nالتعويض بخصم لاحق: '+decision.remedyAmountIqd+' د.ع'));}for(const appeal of c.appeals??[])history.append(node('p','اعتراض '+date(appeal.at)+' — '+appeal.reason+'\n'+(appeal.status==='OPEN'?'بانتظار المراجعة':'تمت المراجعة')));
 if(item.goodsReturn){
  const plan=item.goodsReturn,withoutGoods=plan.status==='NO_PHYSICAL_RETURN_REQUIRED';
  const s=section(withoutGoods?'مراجعة الأصناف دون إرجاع فعلي':'استلام المرتجع في الفرع');
  const status={AWAITING_RECEIPT:'بانتظار استلام الفرع',PARTIALLY_RECEIVED:'استلام جزئي',DISCREPANCY:'محضر دون استلام وحدات',RECEIVED:'استُلم، بانتظار المراجعة المالية',NO_PHYSICAL_RETURN_REQUIRED:'قرار موثّق بالمراجعة دون استلام فعلي'};
  s.append(node('p',status[plan.status]??'يلزم التحقق من المحضر'));
  for(const line of plan.lines??[])s.append(node('p',line.name+(withoutGoods?' — الكمية المعتمدة للمراجعة '+line.expectedQty:' — استُلم '+line.receivedQty+' من '+line.expectedQty)));
  if(!closed&&Number.isSafeInteger(plan.cashVersion)&&['RECEIVED','PARTIALLY_RECEIVED','NO_PHYSICAL_RETURN_REQUIRED'].includes(plan.status)){
   const refund=section('حجز وحدات واعتماد ردّ نقدي');
   const inputs=plan.lines.filter(line=>withoutGoods||line.verifiedQty>0).map(line=>{
    const quantity=field(refund,line.name,'input');
    Object.assign(quantity,{type:'number',min:'0',max:String(withoutGoods?line.expectedQty:line.verifiedQty),step:'1',value:'0'});
    return {line,quantity};
   });
   const cashbox=field(refund,'رمز صندوق النقد المسجل','input'),reason=field(refund,'تعليل أهلية الرد النقدي');
   let refundId=crypto.randomUUID();
   let submittedValues=null;
   const submit=button(refund,'اعتماد ردّ نقدي وحجز الوحدات',()=>{
    const goodsLines=inputs.map(({line,quantity})=>({lineId:line.lineId,quantity:Number(quantity.value)})).filter(line=>line.quantity!==0);
    if(!goodsLines.length||!cashbox.value.trim()||inputs.some(({quantity})=>!quantity.checkValidity())){
     notice('حدد الكميات والصندوق المسجل.',true);return;
    }
    const payload={goodsLines,cashboxCode:cashbox.value.trim(),reason:reason.value.trim(),returnVersion:plan.version};
    const intent=JSON.stringify(payload);
    if(submittedValues!==null&&submittedValues!==intent)refundId=crypto.randomUUID();
    submittedValues=intent;
    action('APPROVE_GOODS_CASH_REFUND',{...payload,refundId},
     {caseKey:'CUSTOMER_CASH_REVIEW',expectedVersion:plan.cashVersion});
   });
   submit.disabled||=!inputs.length;
  }
 }else if(item.returnableLines?.length){
  const s=section('طلب إعادة أصناف للفرع الأصلي');
  s.append(node('p','يُسلّم الزبون الأصناف إلى الفرع الأصلي. يسجل المشغّل الكميات الفعلية في وضع التشغيل.'));
  const inputs=item.returnableLines.map(line=>{
   const quantity=field(s,[line.name,...(line.options??[])].join(' · ')+' — الحد '+line.quantity,'input');
   Object.assign(quantity,{type:'number',min:'0',max:String(line.quantity),step:'1',value:'0'});
   return {line,quantity};
  });
  const method=field(s,'طريقة إثبات معالجة الأصناف','select');
  if(c.type!=='MISSING_ITEMS')method.append(new Option('استلام مباشر في الفرع الأصلي','CUSTOMER_DIRECT'));
  if(['MISSING_ITEMS','QUALITY','WRONG_ITEMS'].includes(c.type))method.append(new Option('مراجعة موثقة دون استلام فعلي','NO_PHYSICAL_RETURN'));
  const reason=field(s,'تعليل القرار');
  button(s,'حفظ قرار معالجة الأصناف',()=>{
   const lines=inputs.map(({line,quantity})=>({lineId:line.lineId,quantity:Number(quantity.value)})).filter(line=>line.quantity!==0);
   const evidenceIds=checks.filter(x=>x.checked).map(x=>x.value);
   if(!lines.length||!evidenceIds.length||inputs.some(({line,quantity})=>!quantity.checkValidity()||Number(quantity.value)>line.quantity)){
    notice('حدد الأصناف وكمياتها واختر دليلًا من سجل الأدلة.',true);return;
   }
   action('PLAN_GOODS_RETURN',{returnMethod:method.value,lines,evidenceIds,reason:reason.value.trim()});
  });
 }
 if(!closed&&!c.goodsReturn){const s=section(c.state==='APPEAL_REVIEW'?'نتيجة مراجعة الاعتراض':'قرار المراجعة'),outcome=field(s,'نتيجة الشكوى','select');for(const [v,t]of [['ACCEPTED','قبول الشكوى'],['REJECTED','رفض الشكوى'],['UNDETERMINED','تعذر الحسم']]){const o=node('option',t);o.value=v;outcome.append(o);}const publicReason=field(s,'السبب الذي سيظهر للزبون'),internalReason=field(s,'تعليل الإدارة'),amount=field(s,'قيمة خصم تعويضي على طلب لاحق — دينار','input');amount.type='number';amount.min='0';amount.step='1';amount.value=d?.remedyAmountIqd??'0';s.append(node('p','اترك نسب المسؤولية صفرًا إن لم تثبت. إثباتها يتطلب مصدرين مستقلين. القرار لا يخصم من أحد ولا يؤثر تلقائيًا على أداء السائق.'));const allocation=[];for(const [party,title]of [['CUSTOMER','الزبون'],['MERCHANT','المطعم'],['DRIVER','السائق'],['PLATFORM','المنصة']]){const input=field(s,'حصة '+title+' ٪','input');input.type='number';input.min='0';input.max='100';input.step='0.01';input.value='0';allocation.push({party,input});}button(s,c.state==='APPEAL_REVIEW'?'تسجيل نتيجة الاعتراض':'تسجيل القرار',()=>{const allocations=allocation.map(a=>({party:a.party,basisPoints:Math.round(Number(a.input.value)*100)})).filter(a=>a.basisPoints>0);if(publicReason.value.trim().length<5||!checks.some(x=>x.checked)||!Number.isSafeInteger(Number(amount.value))||Number(amount.value)<0){notice('اكتب سببًا واضحًا للزبون، واختر دليلًا واحدًا على الأقل وأدخل مبلغًا صحيحًا أو صفرًا.',true);return;}action(c.state==='APPEAL_REVIEW'?'RESOLVE_APPEAL':'DECIDE',{outcome:outcome.value,publicReason:publicReason.value.trim(),reason:internalReason.value.trim(),evidenceIds:checks.filter(x=>x.checked).map(x=>x.value),allocations,remedyAmountIqd:Number(amount.value)});});}
 const closure=c.goodsReturnClosure;
 if(closed&&closure){
  const customer=section('نتيجة ردّ الزبون');
  const paid=(closure.receipts??[]).reduce((sum,receipt)=>sum+receipt.amountIqd,0);
  customer.append(node('p',paid>0
   ?'اكتمل رد النقد وطوبق السند بقيمة '+new Intl.NumberFormat('ar-IQ').format(paid)+' د.ع'
   :(closure.nonCashReturns??[]).length?'أُغلقت الشكوى بعد توثيق استلام الوحدات المجانية.':'أُغلقت الشكوى بعد توثيق الوحدات غير المستحقة للرد.'));
  const settlement=section('متابعة تسوية المطعم');
  settlement.append(node('p','تُتابع حالة التصحيح في السجل المالي للفرع.'));
 }
 window.WizzCustomerBenefitCompensation?.render(item);
 if(!closed){
  if(c.goodsReturn){
   const followup=section('متابعة الشكوى');
   followup.append(node('p','أغلق الشكوى بعد مطابقة أي سند نقدي وتوثيق استلام الوحدات المجانية في تصحيحات التسوية وحسم بقية الوحدات.'));
   const choices=(item.goodsReturn?.lines??[]).map(line=>{
    const quantity=field(followup,line.name+' · وحدات حُسمت دون رد','input');
    Object.assign(quantity,{type:'number',min:'0',max:String(line.expectedQty),step:'1',value:'0'});
    const reason=field(followup,'سبب عدم الاستحقاق للصنف '+line.name,'input');
    const evidence=field(followup,'مرجع الدليل','select');
    evidence.append(new Option('اختر دليلًا',''));
    for(const item of c.evidence??[])evidence.append(new Option(item.reference||item.text.slice(0,90),item.id));
    return {line,quantity,reason,evidence};
   });
   const why=field(followup,'سبب الإغلاق');
   button(followup,'مطابقة الرد وإغلاق الشكوى',()=>{
    const deniedLines=choices.filter(input=>Number(input.quantity.value)!==0).map(input=>({
     lineId:input.line.lineId,quantity:Number(input.quantity.value),
     reason:input.reason.value.trim(),evidenceId:input.evidence.value,
    }));
    action('CLOSE_GOODS_RETURN',{reason:why.value.trim(),deniedLines});
   });
  }else{
   const close=section('إغلاق الشكوى');
   close.append(node('p','أكمل القرار والاعتراض والتعويض المعتمد قبل الإغلاق. إغلاق المحادثة وحده لا يغلق القضية.'));
   const why=field(close,'سبب الإغلاق');
   button(close,'التحقق وإغلاق الشكوى',()=>action('CLOSE',{reason:why.value.trim()}));
  }
 }
}
async function image(sessionId,attachmentId){try{await window.Auth.ensureSession();const token=window.Auth.getToken('accessToken'),r=await fetch('https://5ytyphpnkc.execute-api.us-east-1.amazonaws.com/staging/support/attachments?'+new URLSearchParams({sessionId,attachmentId}),{headers:{Authorization:'Bearer '+token,'X-Support-User-Type':'agent'},cache:'no-store'}),value=await r.json();if(token!==window.Auth.getToken('accessToken')||!r.ok||!['image/png','image/jpeg'].includes(value.contentType)||typeof value.dataBase64!=='string')throw Error();const dialog=node('dialog'),picture=node('img');picture.src='data:'+value.contentType+';base64,'+value.dataBase64;picture.style.cssText='max-width:80vw;max-height:75vh';const close=node('button','إغلاق');close.onclick=()=>dialog.close();dialog.append(picture,close);dialog.addEventListener('close',()=>dialog.remove());document.body.append(dialog);dialog.showModal();}catch{notice('الصورة غير متاحة حاليًا أو انتهت مدة إتاحتها في الدعم. اطلب نسخة جديدة عند الحاجة.',true);}}
$('reload').onclick=load;window.addEventListener('pageshow',()=>{if(!document.hidden&&!root.querySelector('textarea')?.value)load();});if(!orderId)notice('افتح الشكوى من قائمة قضايا الطلبات.',true);else load();})();
