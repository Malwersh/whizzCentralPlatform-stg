'use strict';
window.renderMerchantCorrections=({host,branchId})=>{
 const el=(t,s)=>{const n=document.createElement(t);if(s!==undefined)n.textContent=s;return n;};
 const box=el('section'),title=el('h3','تصحيحات التسويات'),summary=el('p'),status=el('p'),list=el('div'),refresh=el('button','عرض التصحيحات والأرصدة'),more=el('button','تحميل تصحيحات إضافية'),form=el('form');
 box.className='sr-statements';status.setAttribute('role','status');for(const b of [refresh,more])b.type='button';more.hidden=true;let busy=false,cursor=null;const rows=new Map(),attempts=new Map();
 box.append(title,el('p','تُحفظ التصحيحات كقيود مرتبطة بالطلب وتُطبق وفق سياسة التسوية.'),refresh,summary,status,list,more);host.append(box);
 function field(label,type='text'){const l=el('label',label),i=el('input');i.type=type;i.required=true;l.append(i);form.append(l);return i;}
 const order=field('رقم الطلب الأصلي'),direction=el('select'),dl=el('label','نوع التصحيح');direction.append(new Option('مبلغ إضافي مستحق للمطعم','CREDIT'),new Option('مديونية على المطعم','DEBIT'));dl.append(direction);form.append(dl);
 const amount=field('المبلغ بالدينار','number'),reference=field('مرجع القضية أو مستند التصحيح'),reason=field('سبب التصحيح');amount.min='1';amount.step='1';reference.minLength=3;reference.maxLength=200;reason.minLength=5;reason.maxLength=1000;order.maxLength=150;const submit=el('button','إرسال طلب تصحيح للمراجعة');submit.type='submit';form.append(submit);form.style.cssText='display:grid;gap:12px;margin-top:16px';box.append(form);
 const errors={
  GOODS_UNIT_REFUND_DISABLED:'تصحيح رد الأصناف غير مفعّل.',
  GOODS_UNIT_REFUND_REVIEW_REQUIRED:'تعذر مطابقة الأصناف مع تخصيص الطلب وسند رد النقد. تحقّق من استحقاق الطلب ومن اكتمال رد النقد ومطابقته.',
  GOODS_UNIT_REFUND_SETTLEMENT_CLAIMED:'دخل الطلب في كشف تسوية. تابع التصحيح بعد صرف الكشف.',
  GOODS_UNIT_REFUND_ALREADY_CORRECTED:'سبق تسجيل تصحيح لهذا السند.',
  GOODS_UNIT_REFUND_PENDING:'يوجد تصحيح رد أصناف بانتظار القرار لهذا الطلب.',
  GOODS_UNIT_REFUND_RECONCILIATION_REQUIRED:'رُد مبلغ سابق لهذا الطلب وما زال بانتظار التسوية. راجع التصحيح باستخدام السند والأصناف نفسيهما.',
  CORRECTION_CASE_WORK_REMAINS:'لا تزال تصحيحات مرتبطة بانتظار الاعتماد أو الصرف أو التحصيل الكامل.',CORRECTION_CASE_CHANGED:'تغير إصدار القضية؛ افتحها مجددًا وانقل إصدارها الحالي.',CORRECTION_CASE_REVIEW_CHANGED:'تغير قرار المسؤولية أو الحقوق أثناء المراجعة؛ يلزم تدقيقها قبل الإكمال.',CORRECTION_CASE_SOURCE_INVALID:'تعذر التحقق من ارتباط التصحيح وإثبات تسويته بالقضية.',CORRECTION_CASE_APPEAL_INVALID:'يجب أن يكون الاعتراض ماليًا ومحالًا للمراجعة.',CORRECTION_CASE_LIMIT:'سجل القضية كبير ويحتاج مراجعة مجزأة من الإدارة.',CORRECTION_PAID_SOURCE_REQUIRED:'لا يوجد مستحق مدفوع موثّق لهذا الطلب في المطعم المختار.',CORRECTION_EXCEEDS_ORIGINAL_PAID:'إجمالي التصحيح من هذا النوع يتجاوز المبلغ المدفوع للطلب.',CORRECTION_APPROVAL_LIMIT:'لا تملك صلاحية اعتماد هذا المبلغ.',CORRECTION_STATE_CHANGED:'تغير الطلب أو الرصيد؛ حدّث البيانات قبل المحاولة.',CORRECTION_PAID_PROOF_CHANGED:'تغير إثبات الصرف الأصلي؛ يلزم إعادة المراجعة.',CORRECTION_PERMISSION_REQUIRED:'هذا الإجراء غير متاح لصلاحياتك.',CORRECTION_REQUEST_CONFLICT:'هذه المحاولة مرتبطة ببيانات مختلفة. حدّث القائمة.',CORRECTION_INVALID_REQUEST:'راجع رقم الطلب والمبلغ الصحيح والمرجع والسبب.',CORRECTION_PROOF_INVALID:'تحتاج قيود التصحيح إلى مراجعة إثباتها. لا تعتمد الرصيد المعروض.'};
 async function api(body,q){await window.Auth.ensureSession();let r;try{r=await fetch(window.WIZZCENTRAL_CONFIG.STAFF_API_BASE_URL+'/staff/settlement-schedules'+(q?'?'+new URLSearchParams(q):''),{method:body?'POST':'GET',headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken'),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});}catch(_){throw Error('تعذر الاتصال. أعد المحاولة نفسها دون تغيير البيانات.');}const d=await r.json();if(!r.ok)throw Error(errors[d.error||d.code]||'تعذر إكمال التصحيح. راجع الجلسة والصلاحيات ثم حدّث البيانات.');return d;}
 function setBusy(v){busy=v;for(const b of box.querySelectorAll('button'))b.disabled=v;}
 async function mutate(body){if(busy)return;setBusy(true);const sig=JSON.stringify(body);if(!attempts.has(sig))attempts.set(sig,crypto.randomUUID());try{const d=await api({...body,branchId,requestId:attempts.get(sig)});attempts.delete(sig);if(body.action==='REQUEST_SETTLEMENT_CORRECTION')form.reset();if(['REQUEST_GOODS_REFUND_CORRECTION','REQUEST_FREE_GOODS_RETURN_CORRECTION'].includes(body.action)){goodsForm.reset();clearGoodsLines();}if(d.caseReview){status.textContent=d.caseReview.status==='COMPLETED'?'اكتملت مراجعة التصحيح. راجع حالة القضية لإكمال أي بنود أخرى.':'رُبط التصحيح بالقضية وبقيت المراجعة مفتوحة.';return;}rows.set(d.correction.correctionId,d.correction);summary.textContent='حدّث القائمة لعرض رصيد التصحيحات بعد هذا الإجراء.';render();status.textContent=d.correction.status==='POSTED'?'تم تسجيل قيد التصحيح المستقل. لم يُنفّذ صرف أو تحصيل.':d.correction.status==='REJECTED'?'تم رفض التصحيح مع حفظ السبب.':['REQUEST_GOODS_REFUND_CORRECTION','REQUEST_FREE_GOODS_RETURN_CORRECTION'].includes(body.action)?'حُسب مبلغ التصحيح. راجع تفاصيله ثم اختر «اعتماد القيد».':'أُرسل طلب التصحيح للمراجعة دون تغيير الرصيد.';}catch(e){status.textContent=e.message;}finally{setBusy(false);}}
 function render(){list.replaceChildren();for(const r of rows.values()){const c=el('article');c.append(el('h4',(r.direction==='CREDIT'?'مستحق إضافي':'مديونية')+' · '+new Intl.NumberFormat('ar-IQ').format(r.amountIqd)+' د.ع'),el('p',r.settlementProgress==='SETTLED'?'سُوّي بالكامل':r.settlementProgress==='PARTIALLY_SETTLED'?'سُوّي جزئيًا':({PENDING_APPROVAL:'بانتظار الاعتماد',POSTED:'قيد معتمد — لم يُصرف أو يُحصّل',REJECTED:'مرفوض'})[r.status]||'تحتاج مراجعة'),el('p','الطلب: '+r.orderId),el('p','مرجع التصحيح: '+r.reference),el('p','السبب: '+r.reason));if(r.status==='POSTED')c.append(el('p','تمت تسويته: '+(r.settledIqd||0)+' د.ع · المتبقي: '+(r.remainingIqd??r.amountIqd)+' د.ع · المحجوز في تسوية جارية: '+(r.reservedIqd||0)+' د.ع'));if(r.decisionReason)c.append(el('p','قرار الإدارة: '+r.decisionReason));if(r.caseLink)c.append(el('p','مرتبط بالقضية: '+r.caseLink.caseId));
 if(r.goodsRefund){
  const g=r.goodsRefund,format=new Intl.NumberFormat('ar-IQ');
  c.append(el('p',(g.channel==='NON_CASH'?'استلام دون صرف':'رد أصناف موثّق')+' · '+g.units.reduce((sum,u)=>sum+u.quantity,0)+' وحدة'),
   el('p','المبلغ المردود للزبون '+format.format(g.customerRefundIqd)+' د.ع'),
   el('p','الحصص المعكوسة · المطعم '+format.format(g.merchantFundingReversedIqd)+' د.ع · وزز '+format.format(g.platformFundingReversedIqd)+' د.ع'));
  if(r.status==='REJECTED')c.append(el('p',g.channel==='NON_CASH'?'رُفض تصحيح الوحدات المجانية. يمكن إعادة مراجعة الوحدات نفسها.':'رُفض قيد التصحيح بعد رد المبلغ للزبون. راجع أحدث تصحيح مرتبط بالسند نفسه.'));
 }
 if(['PENDING_APPROVAL','POSTED'].includes(r.status)&&!r.caseLink&&!r.goodsRefund)c.append(el('p','لربط هذا التصحيح، افتح القضية في قضايا الطلبات واختر «ربط تصحيح مالي».'));if(r.status==='PENDING_APPROVAL'){const l=el('label','تعليل قرار المراجعة'),why=el('input');why.maxLength=1000;l.append(why);c.append(l);for(const [label,action]of [['اعتماد القيد','APPROVE_SETTLEMENT_CORRECTION'],['رفض الطلب','REJECT_SETTLEMENT_CORRECTION']]){const b=el('button',label);b.type='button';b.onclick=()=>{if(why.value.trim().length<5){status.textContent='اكتب تعليلًا من خمسة أحرف على الأقل.';return;}mutate({action,correctionId:r.correctionId,version:r.version,reason:why.value.trim()});};c.append(b);}}list.append(c);}}
 async function load(next=false){if(busy)return;setBusy(true);status.textContent='جارٍ تحميل التصحيحات…';try{const d=await api(null,{view:'settlement-corrections',branchId,...(next&&cursor?{cursor}:{})});goodsPanel.hidden=d.goodsRefundCorrectionsEnabled!==true;if(!next)rows.clear();for(const r of d.items)rows.set(r.correctionId,r);cursor=d.nextCursor;more.hidden=!cursor;summary.textContent='مستحقات تصحيح غير مصروفة: '+d.position.creditIqd+' د.ع · مديونية لم تُحصّل: '+d.position.debtIqd+' د.ع';render();status.textContent=rows.size?'':'لا توجد تصحيحات مسجلة.';}catch(e){status.textContent=e.message;summary.textContent='';}finally{setBusy(false);}}

 const goodsPanel=el('details'),goodsForm=el('form'),goodsLines=el('fieldset');
 goodsPanel.hidden=true;
 goodsPanel.append(el('summary','تصحيح تسوية بعد رد أصناف'),el('p','اختر الوحدات التي حُسمت في المرتجع. تُطابق الوحدات المدفوعة بسند ردّ النقد وتُراجع الوحدات المجانية من إثبات استلام الفرع.'),goodsForm);
 goodsForm.style.cssText=form.style.cssText;
 function goodsField(label,max,host=goodsForm){
  const wrapper=el('label',label),input=el('input');
  input.required=true;input.maxLength=max;wrapper.append(input);host.append(wrapper);return input;
 }
 const goodsOrder=goodsField('معرّف الطلب الأصلي',150),loadGoods=el('button','تحميل الأصناف'),goodsRefundId=goodsField('معرّف رد النقد المطابق',36);
 loadGoods.type='button';
 goodsOrder.parentElement.after(loadGoods);
 const refundMode=el('select'),refundModeLabel=el('label','نوع المرتجع');
 refundMode.append(new Option('ردّ نقدي','cash'),new Option('وحدات مجانية · دون صرف','free'));
 refundMode.options[1].disabled=true;
 refundModeLabel.append(refundMode);goodsForm.insertBefore(refundModeLabel,goodsRefundId.parentElement);
 refundMode.onchange=()=>{
  goodsRefundId.required=refundMode.value==='cash';
  goodsRefundId.parentElement.hidden=!goodsRefundId.required;
 };
 goodsLines.disabled=true;
 goodsForm.append(goodsLines);
 const goodsReference=goodsField('مرجع إثبات قبول الأصناف المرتجعة',200),goodsReason=goodsField('سبب التصحيح',1000);
 goodsReference.minLength=3;goodsReason.minLength=5;
 const submitGoods=el('button','احتساب تصحيح رد الأصناف');
 submitGoods.type='submit';goodsForm.append(submitGoods);box.append(goodsPanel);
 let goodsOrderId=null,freeCaseId=null,freeReviewId=null,lineInputs=[];
 const freeReferences=new Map();
 function clearGoodsLines(){
  goodsLines.replaceChildren(el('legend','الأصناف المقبولة للرد'));
  goodsLines.disabled=true;
  goodsOrderId=null;freeCaseId=null;freeReviewId=null;
  refundMode.value='cash';refundMode.options[1].disabled=true;refundMode.onchange();
  lineInputs=[];
 }
 clearGoodsLines();
 goodsOrder.oninput=clearGoodsLines;
 loadGoods.onclick=async()=>{
  if(busy||!goodsOrder.reportValidity())return;
  const orderId=goodsOrder.value.trim();
  if(!orderId)return;
  clearGoodsLines();setBusy(true);
  try{
   const d=await api(null,{view:'goods-refund-source',branchId,orderId});
   if(goodsOrder.value.trim()!==d.orderId)return;
   if(!d.lines.length){status.textContent='لا توجد وحدات متبقية لهذا الطلب.';return;}
   goodsOrderId=d.orderId;freeCaseId=d.freeReturnCaseId;freeReviewId=d.freeReturnReviewId;
   refundMode.options[1].disabled=!freeCaseId;
   for(const line of d.lines){
    const quantity=goodsField(line.name,8,goodsLines);quantity.type='number';
    quantity.min='0';quantity.max=String(line.quantity);quantity.step='1';quantity.value='0';
    const available=el('small','المتبقي '+new Intl.NumberFormat('ar-IQ').format(line.quantity));
    quantity.after(available);lineInputs.push({lineId:line.lineId,quantity});
   }
   goodsLines.disabled=false;status.textContent='';
  }catch(e){status.textContent=e.message;}finally{setBusy(false);}
 };
 goodsForm.onsubmit=e=>{
  e.preventDefault();
  if(goodsOrder.value.trim()!==goodsOrderId){status.textContent='حمّل أصناف الطلب أولًا.';return;}
  const acceptedLines=lineInputs.map(line=>({lineId:line.lineId,quantity:Number(line.quantity.value)})).filter(line=>line.quantity>0);
  if(!acceptedLines.length){status.textContent='اختر كمية صنف واحد على الأقل.';return;}
  const free=refundMode.value==='free';
  if(free&&!freeCaseId)return;
  const signature=JSON.stringify([freeCaseId,acceptedLines]);
  if(free&&!freeReferences.has(signature))freeReferences.set(signature,crypto.randomUUID());
  mutate({action:free?'REQUEST_FREE_GOODS_RETURN_CORRECTION':'REQUEST_GOODS_REFUND_CORRECTION',
   ...(free?{caseId:freeCaseId}:{}),orderId:goodsOrderId,
   refundId:free?(freeReviewId??freeReferences.get(signature)):goodsRefundId.value.trim(),
   reference:goodsReference.value.trim(),reason:goodsReason.value.trim(),acceptedLines});
 };
 const settings=el('details'),settingsTitle=el('summary','سياسة تصحيحات التسوية'),policyNote=el('p','تطبق السياسة على طلبات التسوية الجديدة؛ الحجوزات السابقة تبقى مرتبطة بطلباتها.'),loadPolicy=el('button','عرض السياسة'),mode=el('select'),modeLabel=el('label','استرداد مديونية المطعم'),policyReason=el('input'),reasonLabel=el('label','سبب تعديل السياسة'),savePolicy=el('button','حفظ السياسة');let loadedPolicy=null;
 for(const b of [loadPolicy,savePolicy])b.type='button';mode.append(new Option('الخصم من التسويات القادمة وترحيل المتبقي','OFFSET_NEXT_SETTLEMENT'),new Option('إيقاف الخصم التلقائي — تبقى المديونية قائمة','MANUAL_COLLECTION'));modeLabel.append(mode);reasonLabel.append(policyReason);policyReason.maxLength=1000;settings.append(settingsTitle,policyNote,loadPolicy,modeLabel,reasonLabel,savePolicy);box.insertBefore(settings,refresh);
 loadPolicy.onclick=async()=>{if(busy)return;setBusy(true);try{const d=await api(null,{view:'correction-policy',branchId});loadedPolicy=d.policy;mode.value=d.policy.recoveryMode;policyNote.textContent='المستحقات الإضافية تُضاف إلى التسوية القادمة أو يطلب المالك صرفها مستقلًا. '+(d.policy.persisted?'السياسة محفوظة.':'تُحفظ السياسة الافتراضية مع أول اعتماد أو عند حفظها هنا.')+' الحجوزات السابقة لا تتغير.';}catch(e){status.textContent=e.message;}finally{setBusy(false);}};
 savePolicy.onclick=async()=>{if(busy)return;if(!loadedPolicy||policyReason.value.trim().length<5){status.textContent='حمّل السياسة واكتب سببًا من خمسة أحرف على الأقل.';return;}const body={action:'SET_CORRECTION_POLICY',branchId,baseVersion:loadedPolicy.version,recoveryMode:mode.value,reason:policyReason.value.trim()},sig=JSON.stringify(body);if(!attempts.has(sig))attempts.set(sig,crypto.randomUUID());setBusy(true);try{const d=await api({...body,requestId:attempts.get(sig)});attempts.delete(sig);loadedPolicy=d.policy;status.textContent='حُفظت السياسة للطلبات القادمة.';}catch(e){status.textContent=e.message;}finally{setBusy(false);}};

 refresh.onclick=()=>load();more.onclick=()=>load(true);form.onsubmit=e=>{e.preventDefault();const n=Number(amount.value);if(!Number.isSafeInteger(n)||n<=0){status.textContent='أدخل مبلغًا صحيحًا موجبًا.';return;}mutate({action:'REQUEST_SETTLEMENT_CORRECTION',orderId:order.value.trim(),direction:direction.value,amountIqd:n,reference:reference.value.trim(),reason:reason.value.trim()});};
};
