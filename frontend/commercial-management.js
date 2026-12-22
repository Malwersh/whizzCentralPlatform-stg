'use strict';
// Existing Merchants/Promotions sections. Server authorization is authoritative.
(()=>{
 const root=document.querySelector('[data-commercial-kind]');if(!root)return;
 const picker=window.CommercialFundingPicker;
 let campaignChoices=[],readShare=null,focusedSharing=null,refreshing=false;
 root.dir='rtl';const kind=root.dataset.commercialKind;let state=null,selected=null,busy=false,generation=0,pending=null;
 const node=(tag,text)=>{const n=document.createElement(tag);if(text)n.textContent=text;return n;};
 if(root.tagName==='DETAILS'&&!root.querySelector(':scope > summary'))
  root.prepend(node('summary',kind==='FUNDING'?'مشاركة تمويل الخصومات':'الاتفاقيات التجارية'));
 const styles=node('style');styles.textContent=`
 [data-commercial-kind] .commercial-card{background:#fff;border:1px solid #dce4ef;border-radius:18px;padding:24px;margin:20px 0;color:#182b49;line-height:1.7;overflow-wrap:anywhere}
 [data-commercial-kind] .commercial-card>summary{cursor:pointer;list-style:none;margin-bottom:0}
 [data-commercial-kind] .commercial-card>summary::-webkit-details-marker{display:none}
 [data-commercial-kind] .commercial-card>summary::after{content:'';width:9px;height:9px;border-right:2px solid #526782;border-bottom:2px solid #526782;transform:rotate(45deg);align-self:center;flex-shrink:0;margin:6px}
 [data-commercial-kind] .commercial-card[open]>summary{margin-bottom:18px}
 [data-commercial-kind] .commercial-card[open]>summary::after{transform:rotate(225deg)}
 [data-commercial-kind] .commercial-card h4{font-size:21px;margin:0;font-weight:700}
 [data-commercial-kind] .commercial-card-header{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:18px}
 [data-commercial-kind] .commercial-badge{display:inline-block;background:#fff3d2;color:#775313;border-radius:24px;padding:6px 14px;font-size:14px;font-weight:600}
 [data-commercial-kind] .commercial-badge.approved{background:#e6f5ee;color:#17613d}
 [data-commercial-kind] .commercial-muted{color:#607086;font-size:14px;margin:5px 0}
 [data-commercial-kind] .commercial-shares,[data-commercial-kind] .commercial-dates{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin:18px 0}
 [data-commercial-kind] .commercial-share{padding:18px;background:#f3f6fb;border-radius:12px;display:flex;flex-direction:column;gap:4px}
 [data-commercial-kind] .commercial-share strong{font-size:30px;line-height:1.3;color:#143d75}
 [data-commercial-kind] .commercial-example{background:#f5f8fc;border-radius:10px;padding:12px 16px;font-size:15px}
 [data-commercial-kind] .commercial-date{border:1px solid #e2e8f0;border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:5px}
 [data-commercial-kind] .commercial-date strong{direction:ltr;text-align:right;font-size:16px}
 [data-commercial-kind] .commercial-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}
 [data-commercial-kind] button{border:1px solid #cbd5e1;border-radius:10px;padding:10px 18px;background:#fff;color:#233e64;font:inherit;cursor:pointer}
 [data-commercial-kind] button:disabled{opacity:.55;cursor:default}
 [data-commercial-kind] .commercial-actions button:first-child{background:#213f6b;color:white;border-color:#213f6b}
 [data-commercial-kind] .commercial-notice{border-right:3px solid #e5af35;padding:8px 12px;background:#fff9ec;margin:14px 0;font-size:14px}
 @media(max-width:560px){[data-commercial-kind] .commercial-card{padding:16px}[data-commercial-kind] .commercial-dates{grid-template-columns:1fr}[data-commercial-kind] .commercial-share{padding:12px}[data-commercial-kind] .commercial-share strong{font-size:26px}}
 `;root.append(styles);
 const controls=node('div'),message=node('p'),list=node('div'),form=node('form');message.setAttribute('role','status');root.append(controls,message,list,form);
 function field(host,name,label,value='',choices){const wrap=node('label',label+' '),input=node(choices?'select':'input');input.name=name;input.id='commercial-'+name;if(choices)for(const [v,t]of choices){const opt=node('option',t);opt.value=v;input.append(opt);}input.value=value;input.required=true;input.style.cssText='padding:10px;border:1px solid #cbd5e1;border-radius:8px;font:inherit;max-width:100%;box-sizing:border-box';wrap.style.cssText='display:flex;flex-direction:column;gap:8px;margin:12px 0';wrap.append(input);host.append(wrap,node('br'));return input;}
 const search=field(controls,'search','ابحث باسم المتجر أو المنطقة');search.type='search';search.required=false;search.placeholder='اسم المطعم أو المتجر أو المنطقة';
 const branch=field(controls,'businessId','المتجر / الفرع', '', [['','اختر المتجر أو الفرع']]);
 const sourceMessage=node('p');sourceMessage.setAttribute('role','status');controls.append(sourceMessage);
 const retrySource=node('button','إعادة تحميل قائمة المتاجر');retrySource.type='button';controls.append(retrySource);
 let sourceStatus='LOADING',choices=[],requestedBranch=null;
 const text=v=>typeof v==='string'&&v.trim()&&!['N/A','Unknown Business','Address not available'].includes(v)?v.trim():'';
 function normalize(rows){const seen=new Set();return rows.filter(r=>r&&!r.isDeleted&&!r.deletedAt&&!r.deletionRequestId).flatMap(r=>{const id=text(r.businessId||r.id),name=text(r.businessName||r.name||r.title);if(!id||!name||seen.has(id))return [];seen.add(id);const a=r.address&&typeof r.address==='object'?r.address:{},regions=Array.isArray(r.regionNames)?r.regionNames:r.regionNames&&typeof r.regionNames==='object'?Object.values(r.regionNames):[];const location=[...new Set([...regions,text(r.district||a.district),text(r.city||a.city),text(a.fullAddress|| (typeof r.address==='string'?r.address:''))].map(text).filter(Boolean))].join('، ');return [{id,name,label:name+(text(r.branchName)?' — '+text(r.branchName):'')+(location?' — '+location:''),ownerId:r.ownerId||r.cognitoUserId,organizationId:r.organizationId}];}).sort((a,b)=>a.label.localeCompare(b.label,'ar'));}
 function syncControls(){branch.disabled=busy||sourceStatus!=='READY'||!choices.length;search.disabled=busy||sourceStatus!=='READY';reload.disabled=busy||!choices.some(c=>c.id===branch.value);retrySource.disabled=busy||sourceStatus==='LOADING';}
 function options(){const previous=branch.value,query=search.value.trim().toLocaleLowerCase('ar');branch.replaceChildren();const placeholder=node('option',choices.length?'اختر المتجر أو الفرع':'لا توجد متاجر متاحة');placeholder.value='';branch.append(placeholder);for(const c of choices.filter(c=>!query||c.label.toLocaleLowerCase('ar').includes(query)||c.id===previous)){const option=node('option',c.label);option.value=c.id;branch.append(option);}branch.value=choices.some(c=>c.id===previous)?previous:'';syncControls();}
 function useSource(){const data=window.commercialMerchantSource;if(!data)return;const previous=branch.value;sourceStatus=data.status;choices=sourceStatus==='READY'?normalize(data.items||[]):[];if(sourceStatus!=='READY'||!choices.some(c=>c.id===previous)){clear();branch.value='';}options();sourceMessage.textContent=sourceStatus==='LOADING'?'جارٍ تحميل قائمة المتاجر…':sourceStatus==='ERROR'?'تعذر تحميل المتاجر. أعد المحاولة.':choices.length?'اختر المتجر باسمه ومنطقته.':'لا توجد متاجر أو فروع متاحة.';if(requestedBranch&&sourceStatus==='READY'){const id=requestedBranch;requestedBranch=null;openBranch(id);}syncControls();}
 async function reloadSource(){if(window.reloadCommercialMerchants){await window.reloadCommercialMerchants();return;}window.commercialMerchantSource={status:'LOADING',items:[]};useSource();try{await window.AWSUtils.initialize();const rows=await window.AWSUtils.scanAll('WhizzMerchants_Businesses');window.commercialMerchantSource={status:'READY',items:rows};}catch{window.commercialMerchantSource={status:'ERROR',items:[]};}useSource();}
 retrySource.onclick=()=>reloadSource().catch(()=>{window.commercialMerchantSource={status:'ERROR',items:[]};useSource();});
 search.oninput=options;
 window.addEventListener('commercial-merchants-updated',useSource);

 const reload=node('button','تحميل الاتفاقيات والتمويل');reload.type='button';reload.className='btn btn-primary';retrySource.className='btn btn-secondary';controls.style.maxWidth='720px';for(const input of [branch,search]){input.style.cssText='display:block;width:100%;max-width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:10px;margin-top:8px;box-sizing:border-box;background:white;color:inherit;font:inherit';}reload.style.marginTop='12px';controls.append(reload);
 const errors={INVALID_FUNDING_PROPOSAL:'راجع بيانات الطلب وسقف مساهمة الفرع.',FUNDING_PROPOSAL_CAP_EXCEEDED:'حصة الفرع تتجاوز السقف الذي حدده المالك.',COMMERCIAL_PERIOD_EXPIRED:'انتهت مدة هذا العرض.',INVALID_COMMERCIAL_PERIOD:'مدة العرض غير مكتملة أو غير صالحة.',FUNDING_GOODS_CAMPAIGN_REQUIRED:'تمويل البضائع متاح لخصم نسبة أو مبلغ ثابت. تُدار عروض التوصيل من مسارها المخصص.',FUNDING_TOTAL_USAGE_LIMIT_REQUIRED:'حدد إجمالي استخدامات العرض لجميع الزبائن في تطبيق المطعم قبل إعداد المشاركة. هذا يختلف عن الحد لكل زبون.',FUNDING_CUSTOMER_USAGE_LIMIT_INVALID:'عدد استخدامات الخصم لكل زبون يجب أن يكون عددًا صحيحًا أكبر من صفر.',FUNDING_DISCOUNT_CAP_REQUIRED:'حدد أقصى قيمة خصم للطلب قبل اعتماد تمويل المنصة، خصوصًا عند استخدام نسبة مئوية.',SHARED_DISCOUNT_TERMS_LOCKED:'شروط المشاركة المعتمدة مقفلة. أوقف الخصم وأنشئ بديلًا بموافقة جديدة.',REASON_REQUIRED:'اكتب سببًا من خمسة أحرف على الأقل.',COMMERCIAL_MANAGEMENT_DISABLED:'الإدارة التجارية لم تُفتح بعد على هذه البيئة.',PERMISSION_REQUIRED:'تحتاج صلاحية الاتفاقيات والتمويل ونطاق جميع المناطق.',REAUTH_REQUIRED:'لم يكتمل الإجراء. سجّل الخروج ثم ادخل مجددًا، وراجع الحالة ثم أعد الحفظ.',ENROLLMENT_REQUIRED:'أكمل تفعيل حساب الموظف.',SELF_APPROVAL_FORBIDDEN:'يحتاج اعتماد المسودة موظفًا آخر.',OWNER_ACCEPTANCE_REQUIRED:'لم يوافق المالك على هذه النسخة بعد.',FUNDING_TERMS_CHANGED:'تغيرت شروط التمويل. احفظ مسودة جديدة ليوافق عليها المالك.',CAMPAIGN_VERSION_REQUIRED:'الحملة لا تحمل إصدارًا ماليًا مطابقًا؛ يلزم استكمال ربطها أولًا.',VERSION_OR_STATE_CONFLICT:'تغير الإصدار أو حالة الفرع. أعد التحميل.',INVALID_COMMERCIAL_ID:'تعذر تحديد المتجر أو الجهة المالكة. أعد اختيار المتجر؛ السجلات القديمة تحتاج استكمال ربط النشاط.',ORGANIZATION_UNAVAILABLE:'يلزم استكمال ربط هذا المتجر بالجهة المالكة المعتمدة قبل إدارة الاتفاقيات والتمويل. لم يتم تغيير أي اتفاقية.',REQUESTER_PERMISSION_REVOKED:'سُحبت صلاحية مُعد المسودة.',BUSINESS_UNAVAILABLE:'الفرع غير متاح.',CAMPAIGN_PERIOD_CHANGED:'تغيرت مدة الخصم. أعد تحميله ومراجعة المشاركة.',NEW_SHARING_REQUIRED:'أنشئ مشاركة جديدة لاختيار خصم آخر.',SHARING_POLICY_EXISTS:'توجد مشاركة لهذا الخصم والفرع؛ عدّل النسخة الموجودة.',FUNDING_SEPARATE_FROM_AGREEMENT:'تدار المشاركة بصورة مستقلة عن الاتفاقية.',FUNDING_POLICY_UNAVAILABLE:'سياسة التمويل غير متاحة لهذا النطاق.'};
 Object.assign(errors,{
  INVALID_GOODS_CAMPAIGN_BUDGET:'حدد مخصصًا لكل طرف ضمن حصة الطلب الواحد وأقصى التزام للحملة.',
  GOODS_CAMPAIGN_BUDGET_UNAVAILABLE:'المخصص الفعلي غير متاح لهذا العرض.',
  FUNDING_ORDER_CAP_REQUIRED:'نمط الخصم الحالي يحدد سقف القطعة. تتطلب المشاركة الجديدة حدًا مثبتًا للطلب كاملًا.',
  FUNDING_WHOLE_IQD_ROUNDING_REQUIRED:'تتطلب هذه المشاركة احتساب الحصص بالدينار الصحيح.',
  FUNDING_EXPOSURE_OUT_OF_RANGE:'المبلغ الأقصى خارج نطاق الحساب. راجع حد الاستخدام والخصم.',
 });
 async function api(body,businessId){await window.Auth.ensureSession();const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);let r;try{r=await fetch(window.WIZZCENTRAL_CONFIG.STAFF_API_BASE_URL+'/staff/commercial'+(body?'':'?businessId='+encodeURIComponent(businessId)),{method:body?'POST':'GET',signal:controller.signal,cache:'no-store',headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken'),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});}finally{clearTimeout(timer);}const d=await r.json();if(!r.ok)throw Error(errors[d.error]||'تعذر تنفيذ العملية. راجع القيم والصلاحيات وأعد المحاولة.');return d;}
 function clear(){generation++;state=null;selected=null;list.replaceChildren();form.replaceChildren();form.hidden=true;}
 branch.onchange=()=>{clear();message.textContent=branch.value?'تم اختيار '+choices.find(c=>c.id===branch.value)?.label+'؛ اضغط تحميل الاتفاقيات والتمويل.':'اختر المتجر أو الفرع.';syncControls();};
 async function run(fn){if(busy)return;busy=true;root.querySelectorAll('button,input,select').forEach(n=>n.disabled=true);try{message.style.color='';message.style.backgroundColor='';message.style.padding='';message.dataset.state='info';await fn();}catch(e){message.textContent=e.message;message.dataset.state='error';message.style.color='#b3261e';message.style.backgroundColor='#fce8e6';message.style.padding='12px';message.setAttribute('aria-live','assertive');message.scrollIntoView({block:'nearest'});}finally{busy=false;root.querySelectorAll('button,input,select').forEach(n=>n.disabled=n.dataset.locked==='true');syncControls();}}
 async function load(){const id=branch.value.trim();clear();const epoch=generation;const chosen=choices.find(c=>c.id===id);if(!chosen)throw Error('اختر متجرًا أو فرعًا من القائمة.');message.textContent='جارٍ تحميل بيانات الفرع…';if(!chosen.organizationId)throw Error('هذا المتجر لا يحمل ربطًا بالجهة المالكة؛ يلزم استكمال ربط النشاط قبل إدارة الاتفاقيات والتمويل. لم يتم تغيير أي اتفاقية.');const [data,campaigns]=await Promise.all([api(null,id),kind==='FUNDING'?picker.load(id):Promise.resolve([])]);if(epoch!==generation||id!==branch.value.trim())return;state=data;campaignChoices=campaigns;render();message.textContent='تم تحميل بيانات الفرع. راجع الشروط المحفوظة قبل تعديلها.';}
 const displayCharge=c=>c.kind==='PERCENT'?(c.rate.numerator/c.rate.denominator*100)+'% من '+({GOODS_GROSS:'قيمة السلع',AFTER_MERCHANT_DISCOUNT:'السلع بعد خصم التاجر',CUSTOMER_GOODS_PAYMENT:'ما يدفعه العميل للسلع'})[c.basis]:c.kind==='NONE'?'صفر صريح':(c.fixed.minorAmount/1000)+' دينار';
 const campaignName=(source,id)=>campaignChoices.find(c=>c.source===source&&c.id===id)?.label||'عرض سابق — الاسم غير متاح';
 const readableDate=value=>{const date=new Date(value);return Number.isFinite(date.getTime())?new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',dateStyle:'short',timeStyle:'short',hourCycle:'h23'}).format(date):'غير محدد';};
 function summary(d){const v=d.values;return d.kind==='AGREEMENT'?'العمولة: '+displayCharge(v.commission)+'؛ رسم الخدمة: '+displayCharge(v.serviceFee)+'\nالنطاق: '+(v.scope==='BRANCH'?'فرع':'تاجر — فروع محددة')+' / '+d.businessIds.map(id=>choices.find(c=>c.id===id)?.label||'فرع غير متاح في القائمة').join('، '): 'العرض: '+campaignName(v.source,v.campaignId)+' / الإصدار '+v.campaignVersion+'\nحصة المتجر: '+window.CommercialFundingPicker.percent(v.merchantNumerator,v.denominator)+'%؛ الباقي للمنصة. الحجز من المتاح لكل طلب؛ لا تمثل هذه السياسة سقف إنفاق إجمالي للحملة.';}
 function button(host,text,fn){const b=node('button',text);b.type='button';b.onclick=()=>run(fn);b.className='btn btn-secondary';host.append(b);return b;}
 function renderFundingProposals(){
  const proposals=state.fundingProposals??[];
  if(!proposals.length)return;
  list.append(node('h3','طلبات مساهمة المتاجر'));
  const labels={SUBMITTED:'بانتظار رد وزز',COUNTER_OFFERED:'أُرسلت الشروط للمالك',
   APPROVED:'تم اعتماد المشاركة',DECLINED:'اعتذرت وزز عن المساهمة',WITHDRAWN:'سحب المتجر الطلب'};
  for(const proposal of proposals){
   const card=node('section');card.className='commercial-card';
   const maximum=new Intl.NumberFormat('ar-IQ').format(proposal.maximumMerchantIqd);
   const branchLabel=choices.find(c=>c.id===branch.value)?.label;
   card.append(node('h4',proposal.campaignLabel),node('p',labels[proposal.status]||proposal.status),
    node('p',[branchLabel,'نسخة العرض '+proposal.campaignVersion,'سقف مساهمة المطعم '+maximum+' د.ع'].filter(Boolean).join(' · ')),
    node('p',proposal.purpose));
   if(proposal.campaignGroupId) {
    const platformAmount=new Intl.NumberFormat('ar-IQ').format(proposal.plannedPlatformIqd);
    card.append(node('p','حملة متعددة الفروع · مساهمة وزز المطلوبة '+platformAmount+' د.ع'));
   }
   if(proposal.responseReason)card.append(node('p',proposal.responseReason));
   const actions=node('div');actions.className='commercial-actions';
   if(proposal.status==='SUBMITTED'&&state.can.fundingRequest)
    button(actions,'إعداد شروط المشاركة',()=>edit(null,'MERCHANT:'+proposal.campaignId));
   if(proposal.status==='SUBMITTED'&&state.canDeclineFundingProposal)
    button(actions,'الاعتذار عن المساهمة',async()=>{
     const reason=prompt('سبب الاعتذار عن المساهمة')?.trim();
     if(!reason)return;
     if(reason.length<5||reason.length>300)throw Error('اكتب سببًا من ٥ إلى ٣٠٠ حرف.');
     await submit({action:'DECLINE_GOODS_FUNDING_PROPOSAL',campaignId:proposal.campaignId,
      expectedVersion:proposal.version,reason});
    });
   card.append(actions);list.append(card);
  }
  if(state.fundingProposalsMore)list.append(node('p','عُرضت أول ١٠٠ نتيجة لهذا الفرع.'));
 }
 function render(preserveForm=false){const openIds=new Set([...list.querySelectorAll('details[open]')].map(n=>n.dataset.commercialId));list.replaceChildren();if(!preserveForm){form.replaceChildren();form.hidden=true;}const items=state.items.filter(i=>i.draft.kind===kind);if(kind==='FUNDING')renderFundingProposals();if(!items.length)list.append(node('p','لا توجد اتفاقيات محفوظة لهذا الفرع.'));
 for(const item of items){const d=item.draft,card=node(kind==='FUNDING'?'details':'article');card.className='commercial-card';card.dataset.commercialId=d.id;if(kind==='FUNDING')card.open=openIds.has(d.id)||focusedSharing===d.id;
 const actions=node('div');actions.className='commercial-actions';
 if(kind==='FUNDING'){
  const v=d.values,campaign=campaignChoices.find(c=>c.id===v.campaignId&&c.source===v.source),published=!!d.publishedVersion,header=node('summary');header.className='commercial-card-header';
  const heading=node('div');heading.append(node('h4',item.campaignLabel||campaignName(v.source,v.campaignId)));const source=node('p',v.source==='MERCHANT'?'خصم أنشأه المتجر':'عرض أنشأته المنصة');source.className='commercial-muted';heading.append(source);
  const contextLabel=[choices.find(c=>c.id===branch.value)?.label,'نسخة العرض '+v.campaignVersion,'نسخة الشروط '+d.version].filter(Boolean).join(' · ');
  const contextLine=node('p',contextLabel);contextLine.className='commercial-muted';heading.append(contextLine);
  const matches=!!campaign&&campaign.version===v.campaignVersion&&Date.parse(campaign.from)===Date.parse(v.effectiveFrom)&&Date.parse(campaign.to)===Date.parse(v.effectiveTo),ended=Date.parse(v.effectiveTo)<=Date.now(),stopped=!!campaign&&!['active','scheduled'].includes(campaign.status),future=Date.parse(v.effectiveFrom)>Date.now(),incomplete=!!campaign?.fundingError,active=published&&matches&&!ended&&!stopped&&!future&&!incomplete;
  const badge=node('span',published?(!matches?'المشاركة غير سارية — تغيرت شروط الخصم':ended?'مشاركة منتهية':stopped?'الخصم متوقف':incomplete?'المشاركة غير جاهزة — راجع حدود الاستخدام':future?'مشاركة معتمدة — لم تبدأ بعد':'مشاركة سارية — الشروط مقفلة'):item.ownerAccepted?'سُجلت موافقة المطعم':'بانتظار موافقة المطعم');badge.className='commercial-badge'+(active?' approved':'');header.append(heading,badge);card.append(header);
  const shares=node('div');shares.className='commercial-shares';for(const [title,numerator]of [['يتحمل المتجر',v.merchantNumerator],['تتحمل المنصة',v.denominator-v.merchantNumerator]]){const box=node('div');box.className='commercial-share';box.append(node('span',title),node('strong',window.CommercialFundingPicker.percent(numerator,v.denominator)+'%'),node('span','من مبلغ الخصم'));shares.append(box);}card.append(shares);
  const example=node('p',picker.example(matches?campaign:null,v.merchantNumerator,v.denominator));example.className='commercial-example';card.append(example);
  if(d.fundingBounds){
   const f=d.fundingBounds,format=new Intl.NumberFormat('ar-IQ');
   const money=amount=>format.format(amount)+' د.ع';
   const bounds=node('p','أقصى خصم للطلب '+money(f.orderDiscountIqd)+' · حتى '+format.format(f.totalUseLimit)+' استخدام. '+
    'حصتا المطعم ووزز عند بلوغ هذا الحد '+money(f.merchantMaximumIqd)+' و'+money(f.platformMaximumIqd)+' على الترتيب.');
   bounds.className='commercial-muted';card.append(bounds);
  }
  const dates=node('div');dates.className='commercial-dates';for(const [label,value]of [['بداية الخصم والمشاركة',v.effectiveFrom],['نهاية الخصم والمشاركة',v.effectiveTo]]){const date=node('div');date.className='commercial-date';const parsed=value?new Date(value):null,formatted=parsed&&Number.isFinite(parsed.getTime())?new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Baghdad',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(parsed):'غير محدد';date.append(node('span',label),node('strong',formatted));dates.append(date);}card.append(dates);
  const time=node('p','التواريخ بتوقيت بغداد، وهي مدة الخصم الأصلية.');time.className='commercial-muted';card.append(time);
  let notice=!published?(item.current?'نسخة جديدة بانتظار موافقة المطعم. تبقى المشاركة السابقة المعتمدة سارية ما دامت مطابقة للخصم.':'لا تسري هذه النسخة حتى موافقة المطعم واستكمال تفعيلها. يتحمل صاحب الخصم تكلفته كاملة قبل ذلك.'):'';
  if(!matches)notice='المشاركة لا تطابق الخصم الحالي، فلا تُطبّق. أوقف الخصم القديم وأنشئ بديلًا بمشاركة وموافقة جديدتين؛ لا يُحمّل المطعم كامل الخصم تلقائيًا.';
  else if(Date.parse(v.effectiveTo)<=Date.now())notice='انتهت مدة الخصم والمشاركة.';
  else if(incomplete)notice=errors[campaign.fundingError]||'راجع حدود استخدام الخصم قبل تطبيق المشاركة.';
  else if(stopped)notice='الخصم متوقف حاليًا؛ اعتماد المشاركة لا يعيد تفعيل الخصم.';
  if(notice){const note=node('p',notice);note.className='commercial-notice';card.append(note);}
 }else{card.style.whiteSpace='pre-line';card.append(node('h4',(item.supportReference||'اتفاقية تجارية')+' — النسخة '+d.version),node('p',summary(d)),node('p','مدة الاتفاقية: '+readableDate(d.values.effectiveFrom)+' إلى '+(d.values.effectiveTo?readableDate(d.values.effectiveTo):'دون نهاية محددة')+' (UTC)'),node('p',d.publishedVersion?'اتفاقية معتمدة':item.ownerAccepted?'سُجلت موافقة المالك.':'بانتظار موافقة المالك.'));}
 if(state.can[kind==='AGREEMENT'?'request':'fundingRequest']&&!(kind==='FUNDING'&&item.current))button(actions,kind==='FUNDING'?'تعديل المشاركة':'تحرير نسخة جديدة',()=>edit(item));
 const independentFunding=kind==='FUNDING'&&item.requiresPlatformReview===true;
 if(kind==='FUNDING'&&d.budgetAllocation){
  const money=value=>new Intl.NumberFormat('ar-IQ').format(value)+' د.ع';
  for(const [side,label] of [['merchant','الفرع'],['platform','وزز']]){
   const a=item.campaignBudget?.[side];
   card.append(node('p',d.publishedVersion
    ? a?label+' · المخصص المعتمد '+money(a.allocatedIqd)+' · المحجوز '+money(a.reservedIqd)+
      ' · المستهلك '+money(a.consumedIqd)+' · المعكوس '+money(a.reversedIqd)+' · المتبقي '+money(a.availableIqd)
     :label+' · الرصيد الفعلي غير متاح'
    :label+' · المخصص في الشروط المقترحة '+money(d.budgetAllocation[side+'Iqd'])));
  }
 }
 if(item.requiresIndependentPlatformReview&&item.ownerAccepted&&!d.publishedVersion)card.append(node('p','تشترط هذه النسخة اعتماد موظف منصة غير مُعدّ الشروط.'));
 const canApprove=independentFunding
  ? item.canApproveFunding===true
  : !state.can.direct&&!d.publishedVersion&&state.can[kind==='AGREEMENT'?'approve':'fundingApprove'];
 if(canApprove)button(actions,'اعتماد هذه النسخة',async()=>{if(!confirm('اعتماد النسخة المعروضة بعد التحقق من موافقة المالك؟'))return;const reason=prompt('سبب الاعتماد (خمسة أحرف على الأقل)');if(!reason||reason.trim().length<5)throw Error('اكتب سبب الاعتماد.');await submit({action:'APPROVE_'+kind,id:d.id,draftVersion:d.version,baseVersion:item.current?.version||0,hash:d.hash,reason});});card.append(actions);list.append(card);}
 if(state.can[kind==='AGREEMENT'?'request':'fundingRequest'])button(list,kind==='FUNDING'?'إضافة مشاركة جديدة':state.can.direct?'إضافة':'إعداد مسودة جديدة',()=>edit(null));
 if(kind==='AGREEMENT'&&state.can.request)button(list,'تجهيز اتفاقية عينة فروج المدينة المعتمدة',async()=>{
  const epoch=generation,businessId=state.businessId,sample=await window.loadApprovedFinanceSample();
  if(epoch!==generation||businessId!==state.businessId)return;
  if(sample.businessId!==businessId)throw Error('اختر فرع '+sample.businessName+' لتجهيز اتفاقية العينة.');
  if(state.items.some(i=>i.draft.id===sample.agreement.id))throw Error('مسودة العينة موجودة؛ راجع بطاقتها دون إنشاء نسخة مكررة.');
  await edit(null);const values=sample.agreement.values,set=(n,v)=>{const input=document.getElementById('commercial-'+n);input.value=input.type==='datetime-local'?String(v).replace(/Z$/,''):v;};
  set('id',sample.agreement.id);set('scope',values.scope);document.getElementById('commercial-scope').onchange();
  set('commission',String(values.commission.rate.numerator/values.commission.rate.denominator*100));set('service',String(values.serviceFee.fixed.minorAmount/1000));
  set('basis',values.commission.basis);set('policies','');set('from',values.effectiveFrom);set('to',values.effectiveTo||'');set('reason',sample.reason);
  message.textContent='جُهزت العمولة 10% والخدمة 500 دينار لفروج المدينة. راجع الشروط ثم احفظ المسودة؛ تسري الاتفاقية بعد موافقة المالك. أول طلب للعينة دون خصم.';
 });
 }
 async function edit(item,initialCampaign){const epoch=generation,businessId=state.businessId;let campaigns=[];if(kind==='FUNDING'){message.textContent='جارٍ تحميل العروض الحالية…';try{campaigns=await picker.load(businessId);}catch{if(epoch!==generation||businessId!==state?.businessId)return;throw Error('تعذر تحميل العروض الحالية. أعد المحاولة قبل فتح المحرر.');}}if(epoch!==generation||businessId!==state?.businessId)return;campaignChoices=campaigns;selected=item;readShare=null;form.replaceChildren();form.hidden=false;const d=item?.draft,v=d?.values||{},f=(n,l,val,choices)=>field(form,n,l,val??'',choices);
 const recordId=f('id','المرجع الداخلي',d?.id||((kind==='AGREEMENT'?'AGR-':'FND-')+crypto.randomUUID()));recordId.parentElement.hidden=true;recordId.parentElement.style.display='none';recordId.type='hidden';recordId.readOnly=true;form.style.cssText='background:#f7f9fc;padding:20px;border-radius:14px;margin-top:16px';
 const chosen=choices.find(c=>c.id===state.businessId),included=d?.businessIds||[state.businessId];
 const branchChoices=field(form,'branches','الفروع المشمولة','',[]);branchChoices.multiple=kind==='AGREEMENT';branchChoices.size=4;
 for(const c of choices.filter(c=>c.id===state.businessId||(kind==='AGREEMENT'&&chosen?.ownerId&&chosen?.organizationId&&c.ownerId===chosen.ownerId&&c.organizationId===chosen.organizationId))){const option=node('option',c.label);option.value=c.id;option.selected=included.includes(c.id);branchChoices.append(option);}
 if(included.some(id=>!choices.some(c=>c.id===id)))form.append(node('p','بعض الفروع السابقة غير متاحة. أعد مراجعة النطاق قبل الحفظ.'));

 if(kind==='AGREEMENT'){const scope=f('scope','النطاق',v.scope||'BRANCH',[['BRANCH','فرع محدد'],['MERCHANT','تاجر — الفروع المحددة فقط']]);f('commission','نسبة العمولة %',v.commission?String(v.commission.rate?.numerator/v.commission.rate?.denominator*100):'');f('basis','أساس العمولة',v.commission?.basis||'AFTER_MERCHANT_DISCOUNT',[['AFTER_MERCHANT_DISCOUNT','السلع بعد خصم التاجر'],['GOODS_GROSS','قيمة السلع'],['CUSTOMER_GOODS_PAYMENT','ما يدفعه العميل للسلع']]);f('service','رسم الخدمة للطلب بالدينار',v.serviceFee?.fixed?String(v.serviceFee.fixed.minorAmount/1000):'');const policies=f('policies','', '');policies.type='hidden';policies.required=false;policies.parentElement.hidden=true;scope.onchange=()=>{branchChoices.multiple=scope.value==='MERCHANT';branchChoices.size=branchChoices.multiple?4:1;for(const option of branchChoices.options){option.disabled=!branchChoices.multiple&&option.value!==state.businessId;option.hidden=option.disabled;}if(!branchChoices.multiple)branchChoices.value=state.businessId;};scope.onchange();
 }else{
  const campaign=f('campaign','الخصم أو الحملة','',[['','اختر عرض بضائع'],...campaignChoices.map(c=>{
   const error=picker.eligibility(c);
   return [c.key,picker.label(c)+(error?' — '+(errors[error]||'غير مؤهل للمشاركة'):'')];
  })]);
  for(const option of Array.from(campaign.options).slice(1)){
   const c=campaignChoices.find(candidate=>candidate.key===option.value);
   if(picker.eligibility(c)){option.disabled=true;option.dataset.locked='true';}
  }
  const source=f('source','مصدر الحملة',v.source||''),version=f('campaignVersion','إصدار الحملة المالي',v.campaignVersion||'');for(const input of [source,version]){input.parentElement.hidden=true;input.parentElement.style.display='none';input.type='hidden';input.readOnly=true;}
  const info=node('p');info.setAttribute('role','note');form.append(info);
  campaign.value=v.campaignId?(v.source+':'+v.campaignId):(initialCampaign??'');
  if(v.campaignId&&!campaignChoices.some(c=>c.key===campaign.value)){const unavailable=node('option','الحملة السابقة غير متاحة؛ اختر حملة حالية.');unavailable.value=v.source+':'+v.campaignId;campaign.append(unavailable);campaign.value=unavailable.value;}
  campaign.onchange=()=>{if(d&&v.campaignId)campaign.value=v.source+':'+v.campaignId;const c=campaignChoices.find(c=>c.key===campaign.value);source.value=c?.source||'';version.value=c?.version||'';info.textContent=c?'مصدر العرض: '+(c.source==='MERCHANT'?'المتجر':'المنصة')+' — الإصدار '+(c.version||'غير مهيأ')+' — إجمالي الاستخدامات: '+(c.usageLimit||'غير محدد؛ مطلوب للمشاركة')+' — لكل زبون: '+(c.perCustomerLimit||'بلا حد')+' — الحالة '+(c.status==='active'?'مفعّل':c.status==='inactive'?'متوقف':c.status||'غير محددة'):'اختر عرضًا من القائمة. لا يتم إنشاء خصم جديد من هذه الشاشة.';};campaign.onchange();
  const share=picker.share(form,f,v,()=>campaignChoices.find(c=>c.key===campaign.value));
  readShare=share.read;
  const updateCampaign=campaign.onchange;
  campaign.onchange=()=>{updateCampaign();share.update();};
  const fundingNote=node('p');form.append(fundingNote);
  const proposals=new Map((state.fundingProposals??[]).map(row=>['MERCHANT:'+row.campaignId,row]));
  const budgets=state.can.goodsCampaignBudget
   ? [['merchant','مخصص الفرع — د.ع'],['platform','مخصص وزز — د.ع']].map(([side,label])=>{
    const input=f(side+'Budget',label,'');
    input.type='number';input.min='1';input.step='1';
    return [side,input];
   }):[];
  const updateShare=campaign.onchange;
  campaign.onchange=()=>{
   updateShare();
   const proposal=proposals.get(campaign.value);
   const planned=proposal?.campaignGroupId
    ? {merchantIqd:proposal.maximumMerchantIqd,platformIqd:proposal.plannedPlatformIqd}:null;
   for(const [side,input] of budgets){
    const available=!!(proposal||d?.budgetAllocation);
    const key=side+'Iqd';
    input.disabled=!available;
    input.dataset.locked=String(!available);
    input.parentElement.hidden=!available;
    input.parentElement.style.display=available?'':'none';
    input.readOnly=!!planned;
    input.required=!!planned;
    input.value=planned?.[key]??d?.budgetAllocation?.[key]??'';
   }
   fundingNote.textContent=planned
    ? 'يبقى هذا الفرع بانتظار اعتماد مساهمة وزز قبل نشر العرض فيه. تسري المشاركة خلال مدة العرض.'
    : 'المشاركة تسري بعد موافقة المطعم ولمدة الخصم نفسها. دون مشاركة مفعلة يتحمل صاحب الخصم تكلفته بالكامل.';
  };
  campaign.onchange();
 }
 const from=f('from','بداية السريان (UTC)',(v.effectiveFrom||'').replace(/Z$/,''));from.type='datetime-local';from.step='0.001';const to=f('to','نهاية السريان (UTC)',(v.effectiveTo||'').replace(/Z$/,''));to.type='datetime-local';to.step='0.001';to.required=kind==='FUNDING';if(kind==='FUNDING'){from.readOnly=true;to.readOnly=true;from.parentElement.hidden=true;to.parentElement.hidden=true;const period=node('p');period.setAttribute('role','note');form.append(period);const campaign=document.getElementById('commercial-campaign'),change=campaign.onchange;campaign.onchange=()=>{change();const c=campaignChoices.find(c=>c.key===campaign.value);from.value=(c?.from||'').replace(/Z$/,'');to.value=(c?.to||'').replace(/Z$/,'');period.textContent=c?'المدة بتوقيت بغداد: '+picker.date(c.from)+' إلى '+picker.date(c.to):'اختر الخصم لعرض مدته.';};campaign.onchange();}f('reason','سبب إعداد المسودة');const save=node('button',state.can.direct?'حفظ':'حفظ المسودة للمراجعة');save.type='submit';form.append(save);
 }
 const int=s=>{if(!/^\d+$/.test(s)||!Number.isSafeInteger(Number(s)))throw Error('أدخل أعدادًا صحيحة غير سالبة.');return Number(s);};
 const ids=s=>s.split(',').map(v=>v.trim()).filter(Boolean);
 async function submit(body){const epoch=generation,businessId=state.businessId,content={businessId,...body},signature=JSON.stringify(content);if(pending?.signature!==signature)pending={signature,requestId:crypto.randomUUID()};await api({...content,requestId:pending.requestId});if(epoch!==generation||businessId!==branch.value.trim())return;pending=null;await load();if(state?.businessId===businessId&&branch.value.trim()===businessId)message.textContent=body.action==='SAVE_AGREEMENT'?'تم حفظ الاتفاقية بنجاح. بانتظار موافقة مالك النشاط على هذه النسخة.':body.action==='SAVE_FUNDING'&&state.can.direct?'تم حفظ شروط المشاركة. بانتظار موافقة مالك المتجر على هذه النسخة.':'تم حفظ الإجراء بنجاح.';}
 form.onsubmit=e=>{e.preventDefault();const data=new FormData(form);run(async()=>{const v=n=>String(data.get(n)||'').trim(),date=n=>v(n)?new Date(v(n)+'Z').toISOString():null;let values;
 if(kind==='AGREEMENT'){if(!/^\d{1,3}(\.\d{1,2})?$/.test(v('commission')))throw Error('أدخل نسبة واضحة من صفر إلى مئة، حتى منزلتين.');const rate=Math.round(Number(v('commission'))*100);if(rate>10000)throw Error('النسبة أكبر من 100%.');const finalRounding={incrementIqd:1,mode:'HALF_AWAY_FROM_ZERO'};values={scope:v('scope'),effectiveFrom:date('from'),effectiveTo:date('to'),commission:{kind:'PERCENT',basis:v('basis'),fixed:null,rate:{numerator:rate,denominator:10000},rounding:'HALF_AWAY_FROM_ZERO',finalRounding},serviceFee:{kind:'FIXED',basis:null,rate:null,fixed:{currency:'IQD',scale:1000,moneySchemaVersion:1,minorAmount:int(v('service'))*1000},rounding:'EXACT',finalRounding},allowedFundingPolicyIds:[]};
 }else{const campaign=campaignChoices.find(c=>c.key===v('campaign'));const error=picker.eligibility(campaign);if(error)throw Error(errors[error]||'راجع شروط العرض قبل المشاركة.');values={campaignId:campaign.id,campaignVersion:campaign.version,source:campaign.source,effectiveFrom:date('from'),effectiveTo:date('to'),...readShare(),merchantShareFinalRounding:{incrementIqd:1,mode:'TOWARD_ZERO'}};}
 const budgetAllocation=kind==='FUNDING'&&(v('merchantBudget')||v('platformBudget'))?
  {merchantIqd:int(v('merchantBudget')),platformIqd:int(v('platformBudget'))}:null;
 if(selected&&v('id')!==selected.draft.id)throw Error('أنشئ مسودة جديدة لتغيير المعرف.');await submit({action:'SAVE_'+kind,id:v('id'),draftVersion:selected?.draft.version||0,baseVersion:selected?.current?.version||0,businessIds:data.getAll('branches').map(String),values,reason:v('reason'),...(budgetAllocation?{budgetAllocation}:{})});});};
 reload.onclick=()=>run(load);
 function openBranch(id){clear();search.value='';options();root.open=true;root.scrollIntoView();if(sourceStatus==='LOADING'){requestedBranch=id;message.textContent='بانتظار تحميل قائمة المتاجر.';return;}if(!choices.some(c=>c.id===id)){message.textContent='هذا المتجر غير متاح في القائمة الحالية. أعد تحميل المتاجر.';syncControls();return;}branch.value=id;syncControls();run(load);}
 window.commercialForBranch=openBranch;
 window.addEventListener('commercial-approval-open',e=>{if(e.detail.kind!==kind)return;focusedSharing=e.detail.sharingId;openBranch(e.detail.businessId);});
 async function refreshSnapshot(){
  if(!state||busy||refreshing||document.hidden)return;
  const id=state.businessId,epoch=generation;refreshing=true;
  try{const [next,campaigns]=await Promise.all([api(null,id),kind==='FUNDING'?window.CommercialFundingPicker.load(id):Promise.resolve([])]);if(epoch!==generation||branch.value!==id)return;state=next;campaignChoices=campaigns;render(true);if(message.textContent.startsWith('تعذر تحديث الحالة؛'))message.textContent='تم تحديث الحالة.';}
  catch{if(epoch!==generation||branch.value!==id)return;message.textContent='تعذر تحديث الحالة؛ لا تعتمد على الحالة السابقة حتى ينجح التحديث.';list.querySelectorAll('.commercial-badge').forEach(b=>{b.classList.remove('approved');b.textContent='الحالة بحاجة إلى تحديث';});}
  finally{refreshing=false;}
 }
 window.addEventListener('commercial-approval-events',refreshSnapshot);
 window.addEventListener('focus',refreshSnapshot);
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshSnapshot();});
 setInterval(refreshSnapshot,30000);


 form.hidden=true;
 const query=new URLSearchParams(location.search);focusedSharing=query.get('commercialSharingId');
 if(window.commercialMerchantSource)useSource();else if(kind==='FUNDING')reloadSource();else{sourceMessage.textContent='جارٍ تحميل قائمة المتاجر…';syncControls();}
 if(query.get('commercialBusinessId'))openBranch(query.get('commercialBusinessId'));

})();
