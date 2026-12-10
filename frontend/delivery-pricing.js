'use strict';
(()=>{
 const el=id=>document.getElementById('pricing-'+id);let state=null,working=null,busy=false,editing=null,cursor=null,generation=0,dirty=false,regionPicker=null;let removedRules=[];
 const message=(s,error=false)=>{const node=el('message');node.textContent=s;node.dataset.state=error?'error':'info';node.style.color=error?'#b3261e':'';node.style.backgroundColor=error?'#fce8e6':'';node.style.padding=error?'12px':'';node.setAttribute('aria-live',error?'assertive':'polite');if(error)node.scrollIntoView({block:'nearest'});};
 const errors={PERMISSION_REQUIRED:'تحتاج صلاحية التسعير المستقلة وبنطاق جميع المناطق.',REAUTH_REQUIRED:'لم يُنفذ الحفظ. سجّل الخروج ثم ادخل مجددًا واحفظ مباشرة بعد الدخول.',ENROLLMENT_REQUIRED:'أكمل تفعيل حساب الموظف أولًا.',SELF_APPROVAL_FORBIDDEN:'لا يمكنك اعتماد مسودتك؛ يحتاج النشر موظفًا آخر.',REQUESTER_PERMISSION_REVOKED:'لم تعد صلاحية مُعد المسودة فعالة.',VERSION_OR_STATE_CONFLICT:'تغير الإصدار؛ راجع تعديلاتك ثم أعد تحميل البيانات.',AMBIGUOUS_PRICING_RULE:'توجد قواعد متعارضة بالنطاق والأولوية والفترة.',NO_PRICING_RULE:'لا توجد قاعدة سارية تطابق بيانات المحاكاة.',OUTSIDE_DELIVERY_RANGE:'الرحلة خارج نطاق التوصيل.',ROUTE_UNAVAILABLE:'المسار غير صالح لهذه المحاكاة.',INVALID_PRICING:'راجع قيم القاعدة والشرائح والتواريخ والحدود.',PRECISION_LOSS:'قيمة المكوّن تحتاج تقريبًا؛ اختر سياسة التقريب المناسبة.',RULE_VERSION_CONFLICT:'تغيرت قاعدة منشورة دون زيادة إصدارها؛ زد إصدار القاعدة المعدلة.',REASON_REQUIRED:'اكتب سببًا من خمسة أحرف على الأقل.'};
 async function api(suffix='',body){await window.Auth.ensureSession();const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);let r;try{r=await fetch(window.WIZZCENTRAL_CONFIG.STAFF_API_BASE_URL+'/staff/pricing'+suffix,{method:body?'POST':'GET',signal:controller.signal,headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken'),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});}finally{clearTimeout(timer);}const d=await r.json();if(r.status===401){state=null;working=null;el('content').hidden=true;await window.Auth.logout();throw Error('انتهت الجلسة.');}if(!r.ok)throw Error(errors[d.error]||'تعذر تنفيذ العملية؛ راجع البيانات وأعد المحاولة.');return d;}
 async function run(fn){if(busy)return;busy=true;document.querySelectorAll('main button').forEach(b=>b.disabled=true);try{await fn();}catch(e){message(e.message,true);}finally{busy=false;document.querySelectorAll('main button').forEach(b=>b.disabled=false);}}
 function money(value){if(!/^(0|[1-9]\d*)(\.\d{1,3})?$/.test(value))throw Error('المبلغ بالدينار، حتى ثلاث منازل عشرية، ومن دون فواصل.');const [whole,fraction='']=value.split('.'),minor=BigInt(whole)*1000n+BigInt(fraction.padEnd(3,'0'));if(minor>BigInt(Number.MAX_SAFE_INTEGER))throw Error('المبلغ أكبر من الحد المدعوم.');return {currency:'IQD',scale:1000,moneySchemaVersion:1,minorAmount:Number(minor)};}
 function display(m){if(!m)return '';const n=BigInt(m.minorAmount),a=n<0n?-n:n,f=String(a%1000n).padStart(3,'0').replace(/0+$/,'');return (n<0n?'-':'')+String(a/1000n)+(f?'.'+f:'');}
 function field(parent,id,label,value='',options=null){const l=document.createElement('label');l.textContent=label;const node=document.createElement(options?'select':'input');node.id=id;if(options){for(const [v,t]of options){const opt=document.createElement('option');opt.value=v;opt.textContent=t;node.append(opt);}}if(!options&&label.includes('UTC')){node.type='datetime-local';node.step='0.001';node.value=(value||'').replace(/Z$/,'');}else node.value=value??'';l.append(node);parent.append(l);return node;}
 const readField=node=>node.type==='datetime-local'&&node.value?new Date(node.value+'Z').toISOString():node.value.trim();
 const v=id=>readField(document.getElementById(id));
 const int=id=>{const s=v(id);if(!/^\d+$/.test(s)||!Number.isSafeInteger(Number(s)))throw Error('المسافة والوقت والأولوية والإصدار أعداد صحيحة غير سالبة.');return Number(s);};
 const M=id=>money(v(id));
 let branches=[],branchStatus='IDLE',selectedBranch='';
 const branchLabel=id=>branches.find(b=>b.id===id)?.label||id;
 async function loadBranches(force=false){
  branchStatus='LOADING';el('branch-status').textContent='جارٍ تحميل الفروع…';el('branch').disabled=true;
  try{
   let rows;
   if(window.loadProductionPricingOptions){
    ({branches:rows}=await window.loadProductionPricingOptions(force));
   }else{
    await window.Auth.ensureSession();
    const client=await window.AWSUtils.getDynamoDBClient();rows=[];let cursor;
    do{const page=await client.scan({TableName:'WhizzMerchants_Businesses',ProjectionExpression:'#id,#name,#branch,#city,#regions,#deleted,#deletedAt,#request',ExpressionAttributeNames:{'#id':'businessId','#name':'businessName','#branch':'branchName','#city':'city','#regions':'regionNames','#deleted':'isDeleted','#deletedAt':'deletedAt','#request':'deletionRequestId'},...(cursor?{ExclusiveStartKey:cursor}:{})}).promise();rows.push(...(page.Items||[]));cursor=page.LastEvaluatedKey;}while(cursor);
   }
   const seen=new Set();
   branches=rows.filter(b=>!b.isDeleted&&!b.deletedAt&&!b.deletionRequestId).map(b=>({id:b.businessId||b.id,label:[b.businessName||b.business_name||b.name||b.title,b.branchName||b.regionNames?.district||b.city].filter(Boolean).join(' — ')})).filter(b=>b.id&&b.label&&!seen.has(b.id)&&seen.add(b.id));
   branchStatus='READY';if(selectedBranch&&!branches.some(b=>b.id===selectedBranch))selectedBranch='';branchOptions();if(working)render();
   el('branch-status').textContent=branches.length?'اترك الاختيار على القواعد العامة لتعديل الأساس للجميع، أو اختر فرعًا لإنشاء استثناء له.':'لا توجد فروع متاحة.';
  }
  catch{branches=[];branchStatus='ERROR';selectedBranch='';branchOptions();el('branch-status').textContent='تعذر تحميل الفروع. أعد المحاولة؛ لا يمكن اختيار فرع حتى نجاح التحميل.';}
 }
 function branchOptions(){const select=el('branch');select.replaceChildren();for(const b of [{id:'',label:'القواعد العامة لجميع الفروع'},...branches.filter(b=>b.id===selectedBranch||b.label.includes(el('branch-search').value.trim()))]){const option=document.createElement('option');option.value=b.id;option.textContent=b.label;select.append(option);}select.value=selectedBranch;select.disabled=branchStatus!=='READY';}
 el('branch-search').oninput=branchOptions;
 el('branch').onchange=()=>{if(busy){el('branch').value=selectedBranch;return;}selectedBranch=el('branch').value;el('rule-editor').hidden=true;editing=null;render();};
 el('branch-retry').onclick=()=>run(()=>loadBranches(true));
 const scopes=[['GLOBAL','عام معتمد'],['GOVERNORATE','محافظة'],['CITY','مدينة'],['ZONE','منطقة'],['MERCHANT','تاجر'],['BRANCH','فرع']];
 const crossRegionModes=[
  ['','السياسة الحالية قبل تفعيل الجوار'],
  ['SAME_REGION','داخل منطقة التوصيل نفسها'],
  ['SAME_DISTRICT','المناطق المتجاورة داخل القضاء نفسه'],
  ['SAME_GOVERNORATE','المناطق المتجاورة داخل المحافظة نفسها'],
  ['ADJACENT_REGIONS','المناطق المتجاورة حتى عبر المحافظات'],
 ];
 const crossRegionLabel=mode=>crossRegionModes.find(option=>option[0]===(mode??''))?.[1];
 function summary(r,kind){
  let text=r.id+' — '+r.scope.type+' / '+(r.scope.type==='BRANCH'?branchLabel(r.scope.id):r.scope.id)+' — إصدار '+r.version+' — أولوية '+r.priority+'\nمن '+r.effectiveFrom+' إلى '+(r.effectiveTo||'دون نهاية')+'\nالأساس: '+display(r.base)+' IQD — الأدنى: '+display(r.minimum)+' — الأعلى: '+display(r.maximum)+' — التقريب: '+r.rounding;
  text+='\nتقريب المبلغ النهائي: '+(r.finalRounding?('كل '+r.finalRounding.incrementIqd+' IQD / '+r.finalRounding.mode):'غير محدد في هذا الإصدار')+'\nالمسافة الطويلة: بعد '+r.longDistance.afterMeters+' متر؛ ثابت '+display(r.longDistance.flat)+' + '+display(r.longDistance.perKm)+' IQD/كم';
  if(kind==='delivery')text+='\nالكيلومتر: '+display(r.perKm)+' IQD — التوصيل: '+(r.coverage.enabled?'متاح':'متوقف')+' — أقصى طريق '+r.coverage.maxRoadMeters+' متر / '+r.coverage.maxDurationSeconds+' ثانية — المناطق: '+r.coverage.supportedZoneIds.join(', ')+'\nنطاق التوصيل بين المناطق: '+crossRegionLabel(r.coverage.crossRegionMode)+'\nالشرائح: '+(r.tiers.map(t=>(t.upToMeters??'بلا حد')+' متر: '+display(t.fee)+' IQD').join('؛ ')||'لا توجد');
  else text+='\nالمركبة: '+(r.vehicleType||'جميع المركبات')+' — الاستلام: '+display(r.pickupPerKm)+' IQD/كم بعد '+r.pickupIncludedMeters+' متر — التوصيل: '+display(r.deliveryPerKm)+' IQD/كم — الدقيقة: '+display(r.perMinute)+' IQD';
  return text+'\nالبديل المصرح: '+(r.fallbackPolicyId||'لا يوجد')+'\nالذروة: '+(r.peaks.map(p=>p.id+': '+p.from+' → '+p.to+' / '+display(p.amount)+' IQD').join('؛ ')||'لا توجد');
 }
 const roundLabel=value=>({HALF_AWAY_FROM_ZERO:'إلى الأقرب؛ النصف للأعلى',TOWARD_ZERO:'حذف الكسر',EXACT:'دون تقريب'}[value]||'غير محدد');
 const number=value=>new Intl.NumberFormat('ar-IQ',{maximumFractionDigits:3}).format(Number(value));
 const amount=value=>value?number(display(value))+' د.ع':'غير محدد';
 const distance=value=>Number(value)>=1000?number(Number(value)/1000)+' كم':number(value)+' متر';
 function node(tag,text,className){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(className)n.className=className;return n;}
 function dateLabel(value){if(!value)return 'دون تاريخ نهاية';const d=new Date(value);return Number.isNaN(d.getTime())?'تاريخ غير صالح':new Intl.DateTimeFormat('ar-IQ',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Baghdad'}).format(d);}
 function ruleCard(r,kind,index,list){
  const card=node('article',undefined,'pricing-rule-card');
  const header=node('div',undefined,'pricing-rule-header'),identity=node('div');
  identity.append(node('span',r.scope.type==='GLOBAL'?'قاعدة عامة':(scopes.find(s=>s[0]===r.scope.type)?.[1]||'قاعدة خاصة'),'pricing-rule-badge'));
  identity.append(node('h3',r.scope.type==='GLOBAL'?(kind==='driver'?'أجرة السائق العامة':'رسوم التوصيل العامة'):r.scope.type==='BRANCH'?branchLabel(r.scope.id):'قاعدة '+(scopes.find(s=>s[0]===r.scope.type)?.[1]||'خاصة')));
  identity.append(node('p',r.scope.type==='GLOBAL'?'تُستخدم عند عدم وجود قاعدة خاصة مطابقة، ضمن التغطية المعتمدة.':'تتقدم القاعدة الخاصة المطابقة على القاعدة العامة.','pricing-rule-muted'));
  header.append(identity);card.append(header);
  const metrics=node('dl',undefined,'pricing-rule-metrics');
  function metric(label,value,hint){const block=node('div');block.append(node('dt',label),node('dd',value));if(hint)block.append(node('small',hint));metrics.append(block);}
  metric('أساس الأجرة',amount(r.base),'مبلغ ثابت قبل مكونات المسافة والوقت');
  if(kind==='driver'){
   metric('الوصول إلى المطعم',amount(r.pickupPerKm)+' / كم',Number(r.pickupPerKm?.minorAmount)===0?'التعويض معطّل':'يبدأ بعد أول '+distance(r.pickupIncludedMeters));
   metric('من المطعم إلى الزبون',amount(r.deliveryPerKm)+' / كم','حسب مسافة طريق التوصيل');
   metric('تعويض الوقت',Number(r.perMinute?.minorAmount)===0?'معطّل':amount(r.perMinute)+' / دقيقة');
  }else{metric('كيلومتر التوصيل',amount(r.perKm)+' / كم');metric('التغطية',r.coverage.enabled?'التوصيل متاح':'التوصيل متوقف','أقصى طريق '+distance(r.coverage.maxRoadMeters)+' · '+number(r.coverage.maxDurationSeconds/60)+' دقيقة قيادة');metric('نطاق التوصيل بين المناطق',crossRegionLabel(r.coverage.crossRegionMode));metric('شرائح المسافة',r.tiers.length?number(r.tiers.length)+' شرائح':'دون شرائح');}
  card.append(metrics);
  const limits=node('div',undefined,'pricing-rule-limits');
  limits.append(node('span','الحد الأدنى: '+amount(r.minimum)),node('span','الحد الأعلى: '+amount(r.maximum)),node('span',r.finalRounding?'التقريب النهائي: كل '+number(r.finalRounding.incrementIqd)+' د.ع — '+roundLabel(r.finalRounding.mode):'التقريب النهائي غير محدد'));
  card.append(limits);
  const details=node('details',undefined,'pricing-rule-details');details.append(node('summary','السريان والتفاصيل الإضافية'));
  const detailsList=node('dl',undefined,'pricing-rule-detail-grid');
  const longEnabled=Number(r.longDistance.flat?.minorAmount)!==0||Number(r.longDistance.perKm?.minorAmount)!==0;
  for(const [label,value]of [['السريان بتوقيت بغداد',dateLabel(r.effectiveFrom)+' — '+dateLabel(r.effectiveTo)],['المركبات',r.vehicleType||'جميع المركبات'],['زيادة المسافة الطويلة',longEnabled?'بعد '+distance(r.longDistance.afterMeters)+'؛ '+amount(r.longDistance.flat)+' ثابت + '+amount(r.longDistance.perKm)+' / كم':'معطّلة'],['فترات الذروة',r.peaks.length?r.peaks.map(p=>dateLabel(p.from)+' — '+dateLabel(p.to)+'؛ '+amount(p.amount)).join('، '):'لا توجد زيادة ذروة'],['تقريب مكونات الحساب',roundLabel(r.rounding)]]){detailsList.append(node('dt',label),node('dd',value));}
  details.append(detailsList);
  const technical=node('details',undefined,'pricing-rule-technical');technical.append(node('summary','المعرّفات والإصدار والأولوية'));
  const tech=node('dl',undefined,'pricing-rule-detail-grid');
  for(const [label,value]of [['معرّف القاعدة',r.id],['النطاق',r.scope.type+' / '+r.scope.id],['إصدار القاعدة',r.version],['الأولوية داخل النطاق',r.priority],['سياسة المسار البديل',r.fallbackPolicyId||'لا توجد']]){tech.append(node('dt',label),node('dd',String(value),'pricing-rule-code'));}technical.append(tech);details.append(technical);card.append(details);
  if(state.can.request){const actions=node('div',undefined,'pricing-rule-actions');const editButton=node('button','تعديل القاعدة');editButton.type='button';editButton.onclick=()=>edit(kind,index);const remove=node('button','إزالة القاعدة','pricing-rule-remove');remove.type='button';remove.onclick=()=>{if(busy)return;const currentIndex=list.findIndex(rule=>rule.id===r.id&&rule.version===r.version);if(currentIndex<0)return;const [rule]=list.splice(currentIndex,1);removedRules.push({kind,rule,index:currentIndex});dirty=true;invalidate();render();message('أُزيلت القاعدة من التعديلات الحالية فقط. اكتب السبب واضغط «'+el('save').textContent+'» لتثبيت الإزالة. يمكنك التراجع أدناه.');el('edit-actions').scrollIntoView({behavior:'smooth',block:'center'});};actions.append(editButton,remove);card.append(actions);}
  return card;
 }
 function renderRemovedRules(){
  let host=el('removed-rules');if(!host){host=node('div',undefined,'pricing-removed-rules');host.id='pricing-removed-rules';el('edit-actions').insertBefore(host,el('reason').parentElement);}
  host.replaceChildren();host.hidden=!removedRules.length;
  if(!removedRules.length)return;host.append(node('strong','إزالة بانتظار الحفظ — لم تتغير السياسة الفعّالة بعد'));
  for(const entry of removedRules){const row=node('div',undefined,'pricing-removal-row');const name=entry.rule.scope.type==='BRANCH'?branchLabel(entry.rule.scope.id):entry.rule.scope.type==='GLOBAL'?'القاعدة العامة لجميع الفروع':'قاعدة '+entry.rule.scope.type;
   row.append(node('span',(entry.kind==='driver'?'أجرة السائق':'رسوم الزبون')+' — '+name));const undo=node('button','تراجع عن الإزالة');undo.type='button';undo.onclick=()=>{if(busy)return;const list=working[entry.kind+'Rules'];if(!list.some(r=>r.id===entry.rule.id&&r.version===entry.rule.version))list.splice(Math.min(entry.index,list.length),0,entry.rule);removedRules=removedRules.filter(r=>r!==entry);dirty=true;invalidate();render();message('أُلغي استبعاد القاعدة من التعديلات الحالية.');};row.append(undo);host.append(row);}
 }
 function render(){renderRemovedRules();for(const [kind,list]of [['delivery',working.deliveryRules],['driver',working.driverRules]]){
  const host=el(kind+'-list');host.replaceChildren();
  const rows=list.map((r,index)=>({r,index})),general=rows.filter(({r})=>r.scope.type==='GLOBAL');
  const specific=rows.filter(({r})=>r.scope.type==='BRANCH'&&r.scope.id===selectedBranch);
  const heading=node('div',undefined,'pricing-context-heading');
  heading.append(node('h3',selectedBranch?'سياسة '+branchLabel(selectedBranch):'القاعدة العامة لجميع الفروع'));
  heading.append(node('p',selectedBranch?(specific.length?'توجد قواعد خاصة لهذا الفرع. تتقدم القاعدة الخاصة عند مطابقة فترة السريان والمركبة.':'لا توجد قاعدة خاصة بهذا الفرع. القاعدة العامة أدناه متاحة كمرجع؛ قد تتقدم عليها قاعدة تاجر أو منطقة مطابقة.'):'هذه هي القاعدة الأساسية للفروع الحالية والجديدة ضمن التغطية. تتقدم عليها الاستثناءات الخاصة المطابقة.','pricing-rule-muted'));host.append(heading);
  if(selectedBranch&&specific.length){for(const {r,index}of specific)host.append(ruleCard(r,kind,index,list));}
  const generalHost=selectedBranch&&specific.length?node('details',undefined,'pricing-inherited-details'):node('div');
  if(selectedBranch&&specific.length)generalHost.append(node('summary','عرض القاعدة العامة المرجعية'));
  if(selectedBranch&&!specific.length)generalHost.append(node('span','مرجع عام — ليس استثناءً خاصًا بالفرع','pricing-rule-badge'));
  if(!general.length)generalHost.append(node('p','لم تُضف قاعدة عامة لهذا النوع بعد.','pricing-rule-empty'));
  for(const {r,index}of general){const card=ruleCard(r,kind,index,list);if(selectedBranch){const editButton=card.querySelector('.pricing-rule-actions button');if(editButton)editButton.textContent='تعديل العامة لجميع الفروع';}generalHost.append(card);}host.append(generalHost);
  if(!selectedBranch){const others=rows.filter(({r})=>r.scope.type!=='GLOBAL');const details=node('details',undefined,'pricing-inherited-details');details.append(node('summary','الاستثناءات الخاصة بالفروع والمناطق ('+number(others.length)+')'));if(!others.length)details.append(node('p','لا توجد استثناءات؛ تُستخدم القواعد العامة عند مطابقتها.'));for(const {r,index}of others)details.append(ruleCard(r,kind,index,list));host.append(details);}
  el('add-'+kind).textContent=selectedBranch?(specific.length?'إضافة فترة أو قاعدة أخرى لهذا الفرع':'تخصيص قاعدة لهذا الفرع'):(general.length?'إضافة فترة أو قاعدة عامة أخرى':'إنشاء القاعدة العامة');
 }}
 function invalidate(){generation++;el('sim-result').textContent='';}
 async function load(){invalidate();el('content').hidden=true;el('rule-editor').hidden=true;state=null;working=null;const data=await api();state=data;el('save').textContent=data.can.direct?'حفظ الأسعار':'حفظ المسودة';working=structuredClone((!data.draft?.publishedVersion&&data.draft?.baseVersion===(data.current?.version||0)?data.draft?.values:null)||data.current?.values||{deliveryRules:[],driverRules:[]});for(const list of [working.deliveryRules,working.driverRules])for(const r of list)r.status='DRAFT';dirty=false;removedRules=[];cursor=null;el('history').replaceChildren();el('history-load').hidden=false;el('edit-actions').hidden=!data.can.request;el('approve-actions').hidden=!!data.can.direct||!data.can.approve||!data.draft||!!data.draft.publishedVersion;el('add-delivery').hidden=!data.can.request;el('add-driver').hidden=!data.can.request;el('sim-form').hidden=!data.can.simulate;el('version').textContent='الإصدار الفعّال: '+(data.current?.version??'لا يوجد')+(data.can.direct?'':' — المسودة المحفوظة: '+(data.draft?.version??'لا توجد'));el('sim-source').value=data.can.direct?'CURRENT':'DRAFT';render();el('content').hidden=false;message('تم تحميل القواعد.');}
 function tierRow(t={upToMeters:'',fee:null}){const host=el('tier-rows'),row=document.createElement('div');row.className='fields';field(row,'','حتى مسافة بالمتر (آخر حد فارغ = بلا حد)',t.upToMeters??'');field(row,'','رسم الشريحة IQD',display(t.fee));const b=document.createElement('button');b.type='button';b.textContent='إزالة';b.onclick=()=>{if(!busy)row.remove();};row.append(b);host.append(row);}
 function peakRow(p={}){const row=document.createElement('div');row.className='fields';for(const [label,value]of [['مرجع الفترة',p.id],['بداية الذروة UTC',p.from],['إلى UTC',p.to],['الزيادة IQD',display(p.amount)]])field(row,'',label,value);const b=document.createElement('button');b.type='button';b.textContent='إزالة';b.onclick=()=>{if(!busy)row.remove();};row.append(b);el('peak-rows').append(row);}
 function edit(kind,index=null){if(busy||!state?.can.request)return;editing={kind,index};const existing=working[kind+'Rules'][index];const template=selectedBranch&&!existing?working[kind+'Rules'].find(r=>r.scope.type==='GLOBAL'):null;
  const r=existing||(template?{...structuredClone(template),id:'BRANCH_'+kind.toUpperCase()+'_'+crypto.randomUUID(),version:1,scope:{type:'BRANCH',id:selectedBranch},priority:0,effectiveFrom:new Date().toISOString(),effectiveTo:null}:{id:(selectedBranch?'BRANCH_':'GLOBAL_')+kind.toUpperCase()+'_'+crypto.randomUUID(),version:1,effectiveFrom:new Date().toISOString(),effectiveTo:null,priority:0,longDistance:{afterMeters:0,flat:{minorAmount:0},perKm:{minorAmount:0}},scope:selectedBranch?{type:'BRANCH',id:selectedBranch}:{type:'GLOBAL',id:'GLOBAL'}});el('rule-title').textContent=(kind==='delivery'?'رسوم توصيل الزبون':'أجرة السائق')+' — '+(r.scope?.type==='BRANCH'?branchLabel(r.scope.id):r.scope?.type==='GLOBAL'?'القاعدة العامة لجميع الفروع':'قاعدة خاصة');const host=el('rule-fields');for(const group of [...host.querySelectorAll('.pricing-editor-advanced > fieldset')]){if(group.id==='pricing-tiers'||group.querySelector('#pricing-peak-rows'))el('rule-form').insertBefore(group,el('rule-form').querySelector('button[type=submit]'));}host.replaceChildren();
  for(const [id,label,value,options]of [ ['id','معرف القاعدة الثابت',r.id],['version','إصدار القاعدة',r.version??1],['scope','نطاق القاعدة',r.scope?.type??'GLOBAL',scopes],['scopeId','معرف النطاق (GLOBAL للنطاق العام)',r.scope?.id??'GLOBAL'],['priority','الأولوية داخل النطاق',r.priority??0],['from','بداية السريان UTC',r.effectiveFrom],['to','نهاية السريان UTC (اختياري)',r.effectiveTo],['rounding','التقريب',r.rounding??'HALF_AWAY_FROM_ZERO',[['HALF_AWAY_FROM_ZERO','الأقرب؛ النصف للأعلى'],['TOWARD_ZERO','حذف الكسر'],['EXACT','دقة تامة دون تقريب']]],['base','المبلغ الأساسي IQD',display(r.base)],['minimum','الحد الأدنى IQD',display(r.minimum)],['maximum','الحد الأعلى IQD',display(r.maximum)],['longAfter','عتبة المسافة الطويلة بالمتر',r.longDistance?.afterMeters],['longFlat','زيادة المسافة الطويلة الثابتة IQD',display(r.longDistance?.flat)],['longKm','سعر الكيلومتر الزائد IQD',display(r.longDistance?.perKm)],['fallback','معرف سياسة التقدير البديل (اختياري)',r.fallbackPolicyId]])field(host,'rule-'+id,label,value,options);
  const scopeNode=document.getElementById('rule-scope'),scopeId=document.getElementById('rule-scopeId');
  const branchPicker=field(host,'rule-branch','الفرع بالاسم',r.scope?.id||selectedBranch,[['','اختر الفرع'],...branches.map(b=>[b.id,b.label])]);
  function scopeControls(){const isGlobal=scopeNode.value==='GLOBAL';if(isGlobal)scopeId.value='GLOBAL';scopeId.readOnly=isGlobal;const isBranch=scopeNode.value==='BRANCH';branchPicker.parentElement.hidden=!isBranch;scopeId.parentElement.hidden=isBranch;branchPicker.disabled=branchStatus!=='READY';if(isBranch)scopeId.value=branchPicker.value;}
  branchPicker.onchange=()=>{scopeId.value=branchPicker.value;};scopeNode.onchange=scopeControls;scopeControls();
  field(host,'rule-finalIncrement','تقريب المبلغ النهائي: عدد دنانير صحيح (اختياري للإصدارات السابقة)',r.finalRounding?.incrementIqd??'');
  field(host,'rule-finalMode','طريقة تقريب المبلغ النهائي',r.finalRounding?.mode??'HALF_AWAY_FROM_ZERO',[['HALF_AWAY_FROM_ZERO','الأقرب؛ النصف للأعلى'],['TOWARD_ZERO','حذف الكسر'],['EXACT','يجب أن يطابق الوحدة تمامًا']]);
  if(kind==='delivery'){
   field(host,'rule-perKm','سعر كيلومتر التوصيل IQD',display(r.perKm));
   field(host,'rule-enabled','التوصيل متاح',String(r.coverage?.enabled??true),[['true','نعم'],['false','لا']]);
   field(host,'rule-maxMeters','أقصى مسافة طريق بالمتر',r.coverage?.maxRoadMeters);
   field(host,'rule-maxSeconds','أقصى مدة قيادة بالثواني',r.coverage?.maxDurationSeconds);
   field(host,'rule-crossRegionMode','نطاق التوصيل بين المناطق',r.coverage?.crossRegionMode??'',crossRegionModes);
   const zones=field(host,'rule-zones','مناطق التوصيل',r.coverage?.supportedZoneIds?.join(',')||'');
   regionPicker=new window.PricingRegionPicker(zones,r.coverage?.supportedZoneIds||[]);
  }
  else for(const [id,label,value]of [['vehicle','نوع المركبة (فارغ = جميعها)',r.vehicleType],['pickupPerKm','تعويض كيلومتر الاستلام IQD',display(r.pickupPerKm)],['pickupIncludedMeters','مسافة الاستلام المشمولة بالمتر',r.pickupIncludedMeters],['deliveryPerKm','تعويض كيلومتر التوصيل IQD',display(r.deliveryPerKm)],['perMinute','تعويض الدقيقة IQD',display(r.perMinute)]])field(host,'rule-'+id,label,value);
  el('tiers').hidden=kind!=='delivery';el('tier-rows').replaceChildren();for(const t of r.tiers||[])tierRow(t);el('peak-rows').replaceChildren();for(const p of r.peaks||[])peakRow(p);el('rule-editor').hidden=false;
  const groups=[['نطاق القاعدة وسريانها',['scope','scopeId','branch','from','to','vehicle']],['مكونات الأجرة',['base','pickupPerKm','pickupIncludedMeters','deliveryPerKm','perMinute','perKm']],['الحدود والتقريب',['minimum','maximum','rounding','finalIncrement','finalMode']],['التغطية',['enabled','maxMeters','maxSeconds','zones','crossRegionMode']],['زيادة المسافة الطويلة',['longAfter','longFlat','longKm']],['إعدادات متقدمة',['id','version','priority','fallback']]];
  for(const [title,ids]of groups){const labels=ids.map(id=>document.getElementById('rule-'+id)?.parentElement).filter(Boolean);if(!labels.length)continue;const group=node('fieldset',undefined,'pricing-editor-group');group.append(node('legend',title));if(title==='مكونات الأجرة'&&kind==='driver')group.append(node('p','الوصول إلى المطعم هو مسار السائق إلى الفرع. ضع تعويض الكيلومتر صفرًا لتعطيله؛ الإكرامية مستقلة ولا تدخل في هذه القاعدة.','pricing-rule-muted'));const grid=node('div',undefined,'fields');labels.forEach(label=>grid.append(label));group.append(grid);host.append(group);}
  const advanced=node('details',undefined,'pricing-editor-advanced');advanced.append(node('summary','إعدادات إضافية: السريان والنطاق والزيادات والمعرّفات'));
  for(const group of [...host.querySelectorAll(':scope > fieldset')]){if(!['مكونات الأجرة','الحدود والتقريب','التغطية'].includes(group.querySelector('legend').textContent))advanced.append(group);}
  const form=el('rule-form');for(const group of [...form.querySelectorAll(':scope > fieldset')])advanced.append(group);host.append(advanced);
  const note=node('p','المبالغ بالدينار العراقي. عدّل المكونات المطلوبة فقط؛ التفاصيل الإضافية تحتفظ بقيمها المحفوظة.','pricing-rule-muted');host.prepend(note);
  window.attachPricingFieldHelp(host,kind);
  window.dispatchEvent(new CustomEvent('pricing-editor-open',{detail:{kind}}));
  el('rule-editor').scrollIntoView({behavior:'smooth',block:'start'});
 }
 el('rule-form').onsubmit=e=>{e.preventDefault();if(busy||!editing||!state?.can.request)return;try{
  const g=id=>v('rule-'+id),n=id=>int('rule-'+id),m=id=>M('rule-'+id),kind=editing.kind;if(kind==='delivery')regionPicker.validate();
  if(g('scope')==='BRANCH'&&(branchStatus!=='READY'||!branches.some(b=>b.id===g('scopeId'))))throw Error('اختر فرعًا متاحًا من القائمة.');
  const rule={id:g('id'),version:n('version'),scope:{type:g('scope'),id:g('scopeId')},priority:n('priority'),status:'DRAFT',effectiveFrom:g('from'),effectiveTo:g('to')||null,rounding:g('rounding'),vehicleType:kind==='delivery'?null:g('vehicle')||null,base:m('base'),minimum:m('minimum'),maximum:m('maximum'),longDistance:{afterMeters:n('longAfter'),flat:m('longFlat'),perKm:m('longKm')},fallbackPolicyId:g('fallback')||null,
   peaks:[...el('peak-rows').children].map(row=>{const a=[...row.querySelectorAll('input')].map(readField);return {id:a[0],from:a[1],to:a[2],amount:money(a[3])};})};
  if(g('finalIncrement')){const incrementIqd=n('finalIncrement');if(incrementIqd<1)throw Error('وحدة تقريب المبلغ النهائي عدد صحيح موجب بالدينار.');rule.finalRounding={incrementIqd,mode:g('finalMode')};}
  if(kind==='delivery'){Object.assign(rule,{perKm:m('perKm'),tiers:[...el('tier-rows').children].map(row=>{const a=[...row.querySelectorAll('input')].map(readField);if(a[0]&&!/^\d+$/.test(a[0]))throw Error('حد الشريحة بالمتر عدد صحيح.');return {upToMeters:a[0]?Number(a[0]):null,fee:money(a[1])};}),coverage:{enabled:g('enabled')==='true',maxRoadMeters:n('maxMeters'),maxDurationSeconds:n('maxSeconds'),supportedZoneIds:g('zones').split(',').map(s=>s.trim()).filter(Boolean)}});}
  else Object.assign(rule,{pickupPerKm:m('pickupPerKm'),pickupIncludedMeters:n('pickupIncludedMeters'),deliveryPerKm:m('deliveryPerKm'),perMinute:m('perMinute')});
  if(kind==='delivery'&&g('crossRegionMode'))rule.coverage.crossRegionMode=g('crossRegionMode');
  const list=working[kind+'Rules'];if(editing.index===null)list.push(rule);else list[editing.index]=rule;dirty=true;invalidate();render();el('rule-editor').hidden=true;message('التعديل جاهز للمراجعة. اكتب السبب ثم اضغط «'+el('save').textContent+'» أسفل القواعد لتطبيقه.');el('edit-actions').scrollIntoView({behavior:'smooth',block:'center'});
 }catch(error){message(error.message,true);}};
 el('add-delivery').onclick=()=>edit('delivery');el('add-driver').onclick=()=>edit('driver');el('add-tier').onclick=()=>{if(!busy)tierRow();};el('add-peak').onclick=()=>{if(!busy)peakRow();};el('cancel-edit').onclick=()=>el('rule-editor').hidden=true;
 el('save').onclick=()=>run(async()=>{if(!state?.can.request)return;const r=await api('/draft',{baseVersion:state.current?.version||0,draftVersion:state.draft?.version||0,values:working,reason:el('reason').value.trim()});await load();message(r.status==='PUBLISHED'?'تم حفظ الأسعار بالإصدار '+r.policy.version:'حُفظت المسودة بإصدار '+r.policy.version+'؛ لم تُنشر الأسعار.');});
 el('publish').onclick=()=>run(async()=>{if(!state?.can.approve||!state.draft)return;if(dirty)throw Error('توجد تعديلات محلية؛ احفظها وراجعها قبل النشر.');if(!confirm('اعتماد ونشر المسودة المحفوظة؟'))return;await api('/publish',{baseVersion:state.current?.version||0,draftVersion:state.draft.version,reason:el('approval-reason').value.trim()});await load();message('نُشرت الأسعار؛ تستخدمها المعاينات والطلبات الجديدة. تحتفظ الطلبات السابقة بأسعارها المعتمدة.');});
 const simFields=[['branchId','معرف الفرع'],['merchantId','معرف التاجر'],['zoneId','معرف المنطقة'],['cityId','معرف المدينة'],['governorateId','معرف المحافظة'],['vehicleType','نوع المركبة'],['at','وقت المحاكاة UTC'],['pickupMeters','مسافة السائق إلى الفرع بالمتر'],['pickupSeconds','وقت السائق إلى الفرع بالثواني'],['deliveryMeters','مسافة الفرع إلى الزبون بالمتر'],['deliverySeconds','وقت الفرع إلى الزبون بالثواني']];for(const [id,label]of simFields)field(el('sim-fields'),'sim-'+id,label);
 el('sim-form').onsubmit=e=>{e.preventDefault();invalidate();const started=generation;run(async()=>{if(dirty)throw Error('احفظ تعديلاتك أولًا؛ المحاكاة تستخدم النسخة المحفوظة.');const source=el('sim-source').value,record=source==='DRAFT'?state?.draft:state?.current;if(!record)throw Error('مصدر القواعد المختار غير محفوظ.');const at=v('sim-at'),ms=Date.parse(at);if(!Number.isFinite(ms))throw Error('وقت المحاكاة غير صالح.');const leg=kind=>({id:'simulation-'+kind,source:'ADMIN_SIMULATION',quality:'ROAD',fallbackPolicyId:null,distanceMeters:int('sim-'+kind+'Meters'),durationSeconds:int('sim-'+kind+'Seconds'),measuredAt:at,expiresAt:new Date(ms+600000).toISOString()});const context=Object.fromEntries(simFields.slice(0,6).map(([k])=>[k,v('sim-'+k)]));const result=await api('/simulate',{source,version:record.version,at,context,pickupRoute:leg('pickup'),deliveryRoute:leg('delivery')});if(started!==generation)return;
 const d=result.delivery,p=result.driver;const gap=BigInt(p.driverEarning.minorAmount)-BigInt(d.customerDeliveryFee.minorAmount);const gapText=gap>0n?'فرق أساسي تتحمله المنصة: '+amount({...p.driverEarning,minorAmount:String(gap)}):gap<0n?'فائض التوصيل قبل الاتفاقيات والعروض: '+amount({...p.driverEarning,minorAmount:String(-gap)}):'رسوم التوصيل مساوية لأجرة السائق؛ لا يوجد فرق أساسي.';el('sim-result').textContent='محاكاة — '+source+' / '+result.version+'\nرسوم الزبون: '+display(d.customerDeliveryFee)+' IQD\nقاعدة التوصيل: '+d.rule.id+' / '+d.rule.version+'\nأجرة السائق: '+display(p.driverEarning)+' IQD\nقاعدة الأجرة: '+p.rule.id+' / '+p.rule.version+'\nأجرة الأساس: '+display(p.components.base)+'\nتعويض الاستلام: '+display(p.components.pickup)+'\nتعويض التوصيل: '+display(p.components.delivery)+'\nتعويض الوقت: '+display(p.components.time)+'\nالمسافة الطويلة: '+display(p.components.longDistance)+'\nالذروة: '+display(p.components.peak)+'\nتعديل حدود الأجرة: '+display(p.components.limitAdjustment)+'\n'+gapText+'\nهذا الفرق قبل الاتفاقيات والعروض والإكرامية، وليس صافي ربح الطلب.'+'\nالمسافات المدخلة تجريبية؛ لم تُجلب من مزود خرائط.';
 });};
 el('sim-form').addEventListener('input',invalidate);el('sim-source').addEventListener('change',invalidate);
 el('history-load').onclick=()=>run(async()=>{const r=await api('/history'+(cursor?'?cursor='+encodeURIComponent(cursor):''));for(const item of r.items){const p=document.createElement('p');p.textContent='الإصدار '+item.version+' — '+item.updatedAt+' — '+item.reason;const details=document.createElement('details'),title=document.createElement('summary');title.textContent='عرض قواعد الإصدار';details.append(title);for(const kind of ['delivery','driver'])for(const r of item.values?.[kind+'Rules']||[]){const row=document.createElement('p');row.style.whiteSpace='pre-line';row.textContent=summary(r,kind);details.append(row);}el('history').append(p,details);}cursor=r.nextCursor;el('history-load').hidden=!cursor;});
 el('reload').onclick=()=>{if(dirty&&!confirm('إعادة التحميل تتجاهل التعديلات المحلية. المتابعة؟'))return;run(load);};run(async()=>{await load();await loadBranches();});
})();
