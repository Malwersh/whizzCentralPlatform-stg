(function(){
'use strict';
const el=id=>document.getElementById(id);
const production=window.WIZZCENTRAL_CONFIG?.STAGE==='production';
let me,catalog=[],selected,newEmployee=false,employees=[],regions=[];
const errors={SUSPEND_BEFORE_DELETION:'أوقف الموظف واعتمد الإيقاف أولًا، ثم اطلب حذف حسابه.',TARGET_CHANGED_OR_HELD:'تغيّرت حالة الموظف أو يوجد مانع احتفاظ. حدّث البيانات.',DOCUMENTED_RETENTION_HOLD:'يوجد مانع احتفاظ موثق يمنع حذف الحساب.',REQUEST_NOT_PENDING:'انتهت صلاحية طلب الحذف أو تمت معالجته. حدّث الصفحة.',REAUTH_REQUIRED:'سجّل الخروج ثم الدخول مجددًا لاعتماد العمليات الحساسة.',SELF_APPROVAL_FORBIDDEN:'لا يمكنك اعتماد طلبك أو تعديل صلاحياتك بنفسك.',PERMISSION_REQUIRED:'لا تملك الصلاحية المطلوبة.',REQUESTER_PERMISSION_REVOKED:'تغيّرت صلاحيات منشئ الطلب. يلزم إنشاء طلب جديد.',VERSION_OR_STATE_CONFLICT:'تغيّرت البيانات أثناء العملية. حدّث الصفحة.',ACCOUNT_ALREADY_EXISTS:'يوجد حساب بهذا البريد. لا يمكن إنشاء حساب آخر.',ENROLLMENT_REQUIRED:'أكمل إعداد تطبيق التحقق لحسابك أولًا.',INVITATION_DELIVERY_UNCERTAIN:'حالة تسليم الدعوة غير مؤكدة. حدّث الصفحة وراجع البريد مع الموظف قبل إعادة الإرسال.',INVITATION_NOT_READY:'الدعوة تحتاج اعتماد الأدوار أولًا أو أن إرسالها جارٍ بالفعل.',BOOTSTRAP_ACCOUNT_PROTECTED:'حساب الإدارة المؤسس محمي أثناء الانتقال.',EMPLOYEE_INACTIVE:'حساب الموظف موقوف أو غير مفعّل.',UNKNOWN_REGION:'إحدى المناطق لم تعد متاحة. حدّث القائمة.',GLOBAL_ROLE_REQUIRES_GLOBAL_SCOPE:'الأدوار المالية وإدارة الموظفين تحتاج نطاق جميع المناطق.',REGION_SCOPE_REQUIRED:'حدد نطاق المناطق للموظف.'};
const message=(t,attention=false)=>{el('message').textContent=t;if(attention)el('message').scrollIntoView({behavior:'smooth',block:'nearest'});};
async function api(path,method='GET',body){
 const base=window.WIZZCENTRAL_CONFIG?.STAFF_API_BASE_URL;
 if(!base)throw Error('خدمة الموظفين لم تُربط بهذه النسخة بعد.');
 try{await window.Auth.ensureSession();}catch(e){if(e.code==='SessionExpired')await window.Auth.logout();throw e;}
 const token=window.Auth.getToken('accessToken');
 if(!token)throw Error('يرجى تسجيل الدخول.');
 let response;const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),20000);try{response=await fetch(base+path,{method,signal:controller.signal,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});}catch(_){throw Object.assign(Error('تعذر الاتصال بالخدمة. حدّث حالة الدعوة قبل إعادة المحاولة.'),{code:'NETWORK_UNCERTAIN'});}finally{clearTimeout(timer);}
 const data=await response.json();if(response.status===401||data.error==='EMPLOYEE_INACTIVE'){await window.Auth.logout();throw Error('انتهت صلاحية الحساب.');}if(!response.ok)throw Object.assign(Error(errors[data.error]||'تعذر تنفيذ الطلب. حدّث الصفحة أو سجّل الدخول مجددًا.'),{code:data.error,status:response.status});return data;
}
async function all(path){let items=[],cursor;do{const page=await api(path+(cursor?'?cursor='+encodeURIComponent(cursor):''));items.push(...page.items);cursor=page.nextCursor;if(items.length>10000)throw Error('القائمة كبيرة. يلزم استخدام البحث.');}while(cursor);return items;}
function cell(row,value){const td=document.createElement('td');td.textContent=value;row.append(td);return td;}
function action(parent,label,callback){const button=document.createElement('button');button.textContent=label;button.onclick=async()=>{button.disabled=true;try{await callback();}catch(e){message(e.message,true);}finally{button.disabled=false;}};parent.append(button);}
const roleNames=roles=>roles.map(role=>catalog.find(r=>r.id===role)?.label||(role==='bootstrap_admin'?'مدير التأسيس الحالي':role)).join('، ');
const name=id=>{const p=employees.find(x=>x.employeeId===id);return p?.name||p?.email||id;};
function edit(employee){newEmployee=false;el('status').disabled=false;el('new-fields').hidden=true;selected=employee;el('editor').hidden=false;el('selected').textContent=name(employee.employeeId);for(const input of el('roles').querySelectorAll('input'))input.checked=employee.roles.includes(input.value);el('status').value=employee.status;el('all-regions').checked=employee.scope.allRegions;for(const option of el('regions').options)option.selected=employee.scope.regionIds.includes(option.value);el('approval-limit').value=employee.approvalLimit;el('reason').value='';el('editor').scrollIntoView({behavior:'smooth'});}
const roleGroups=[
 ['المالية',['finance_viewer','finance_operator','finance_approver','finance_settings','finance_settings_approver','auditor']],
 ['الاتفاقيات والتسعير',['commercial_viewer','commercial_editor','commercial_approver','pricing_viewer','pricing_editor','pricing_approver']],
 ['الموظفون والإدارة',['staff_manager','staff_approver','merchant_staff_policy_manager','platform_manager']],
 ['الطلبات والدعم',['operations','customer_service','support_supervisor']],
 ['السائقون والمتاجر',['driver_manager','driver_reviewer','merchant_manager','merchant_reviewer']],
 ['الإعدادات والمناطق',['settings_viewer','settings_manager','settings_approver','region_manager']],
 ['العروض',['promotions_manager','promotions_approver']],
];
const roleDescriptions={
 finance_viewer:'الاطلاع على البيانات المالية.',
 finance_operator:'إعداد العمليات المالية ومراجعة طلبات الشحن.',
 finance_approver:'اعتماد العمليات ضمن سقف الحساب.',
 finance_settings:'إعداد مقترحات تغيير السياسات المالية.',
 finance_settings_approver:'اعتماد تغييرات السياسات المالية.',
 staff_manager:'دعوة الموظفين واقتراح تعديل أدوارهم.',
 staff_approver:'مراجعة واعتماد طلبات تعديل الأدوار.',
 platform_manager:'متابعة التقارير والبيانات التشغيلية.',
};
function renderRoles(){
 const holder=el('roles'),legend=document.createElement('legend');
 legend.textContent='الأدوار';holder.classList.add('staff-role-picker');holder.replaceChildren(legend);
 const remaining=new Map(catalog.map(role=>[role.id,role]));
 function appendGroup(title,roles){
  if(!roles.length)return;
  const section=document.createElement('section'),heading=document.createElement('h3'),grid=document.createElement('div');
  section.className='staff-role-group';heading.textContent=title;grid.className='staff-role-grid';
  for(const role of roles){
   const card=document.createElement('label'),input=document.createElement('input'),text=document.createElement('span'),name=document.createElement('strong');
   card.className='staff-role-card';input.type='checkbox';input.value=role.id;name.textContent=role.label;text.append(name);
   if(roleDescriptions[role.id]){const detail=document.createElement('small');detail.textContent=roleDescriptions[role.id];text.append(detail);}
   card.append(input,text);grid.append(card);remaining.delete(role.id);
  }
  section.append(heading,grid);holder.append(section);
 }
 for(const [title,ids] of roleGroups)appendGroup(title,ids.map(id=>remaining.get(id)).filter(Boolean));
 appendGroup('أدوار أخرى',[...remaining.values()]);
}
async function reload(){
 el('content').hidden=true;message('جاري تحميل الموظفين والصلاحيات…');
 const profile=await api('/staff/me');me={...profile,directWrite:profile.directWrite===true};if(profile.activationRequired){window.location.href='account-security.html';return;}
 if(!me.permissions.includes('staff.read'))throw Error('لا تملك صلاحية عرض الموظفين.');
 catalog=(await api('/staff/catalog')).roles;regions=(await api('/staff/regions')).items;el('regions').replaceChildren();const byId=new Map(regions.map(r=>[r.regionId,r]));for(const region of regions.filter(r=>Number(r.level)===3)){const option=document.createElement('option');option.value=region.regionId;const parent=byId.get(region.parent_id);option.textContent=[parent?.name_ar||parent?.name,region.name_ar||region.name].filter(Boolean).join(' — ');el('regions').append(option);}employees=await all('/staff/employees');const changes=me.directWrite?[]:await all('/staff/changes');const deletionJobs=production||me.directWrite?[]:(await api('/staff/deletions')).items;
 renderRoles();
 el('finance-link').hidden=!me.permissions.includes('finance.read');el('new-employee').hidden=!me.permissions.includes('staff.invite');el('audit-section').hidden=!me.permissions.includes('audit.read')||me.employee?.scope?.allRegions!==true;el('audit').replaceChildren();el('employees').replaceChildren();el('changes').closest('section').hidden=!!me.directWrite;el('change-form').querySelector('[type=submit]').textContent=me.directWrite?'حفظ':'إرسال للاعتماد';for(const employee of employees){const row=document.createElement('tr');cell(row,name(employee.employeeId));cell(row,({ACTIVE:'نشط',SUSPENDED:'موقوف',PENDING:'بانتظار اعتماد الأدوار',INVITED:'بانتظار التفعيل',DELETING:'جاري حذف الحساب',DELETED:'حُذف الحساب'})[employee.status]||employee.status);cell(row,roleNames(employee.roles));cell(row,employee.scope.allRegions?'جميع المناطق':employee.scope.regionIds.map(id=>regions.find(r=>r.regionId===id)?.name_ar||regions.find(r=>r.regionId===id)?.name||id).join('، '));const buttons=cell(row,'');if(employee.status==='INVITED')window.StaffInvitationUI.mount(buttons,employee,{canSend:me.permissions.includes('staff.invite'),confirm:text=>window.confirm(text),send:id=>api('/staff/invitations/send','POST',{employeeId:id}),refresh:()=>reload().catch(e=>message(e.message,true)),reauthenticate:()=>{window.Auth.clearTokens();const target=window.location.pathname;sessionStorage.setItem('returnUrl',target);localStorage.setItem('returnUrl',target);window.location.href=(target.startsWith('/frontend/')?'/frontend':'')+'/index.html';}});if(me.permissions.includes('staff.change.request')&&employee.employeeId!==me.employee.employeeId&&!employee.roles.includes('bootstrap_admin')&&!['DELETING','DELETED'].includes(employee.status))action(buttons,me.directWrite?'تعديل':'اقتراح تعديل',()=>edit(employee));if(!production&&me.permissions.includes('staff.change.request')&&['SUSPENDED','PENDING','INVITED'].includes(employee.status)&&employee.employeeId!==me.employee.employeeId&&!employee.roles.includes('bootstrap_admin'))action(buttons,'طلب حذف الحساب',async()=>{if(!window.confirm(me.directWrite?'هل تريد بدء حذف حساب الموظف بعد التحقق من موانع الحذف؟':'سيحتاج حذف بيانات الموظف إلى اعتماد موظف مستقل. هل تريد تسجيل الطلب؟'))return;await api('/staff/deletions/request','POST',{employeeId:employee.employeeId,version:employee.version});await reload();});el('employees').append(row);}
 el('changes').replaceChildren();for(const job of deletionJobs){const row=document.createElement('tr');cell(row,name(job.employeeId));cell(row,name(job.requestedBy));cell(row,'حذف الحساب الشخصي');cell(row,'إنهاء الحساب بعد الإيقاف');cell(row,({PENDING_APPROVAL:'بانتظار اعتماد مستقل',READY:'بانتظار التنفيذ',COMPLETED:'اكتمل الحذف'})[job.status]||job.status);const actions=cell(row,'');if(job.status==='PENDING_APPROVAL'&&me.permissions.includes('staff.change.approve')&&![job.requestedBy,job.employeeId].includes(me.employee.employeeId))action(actions,'اعتماد الحذف',async()=>{if(!window.confirm('سيُحذف حساب الموظف وبياناته الشخصية نهائيًا، وتبقى مراجع التدقيق اللازمة. هل تعتمد؟'))return;await api('/staff/deletions/approve','POST',{requestId:job.requestId});await reload();});el('changes').append(row);}for(const change of changes){const row=document.createElement('tr');cell(row,name(change.employeeId));cell(row,name(change.requestedBy));cell(row,roleNames(change.assignment.roles)+' / '+(change.assignment.status==='ACTIVE'?'نشط':'موقوف')+' / '+(change.assignment.scope.allRegions?'جميع المناطق':change.assignment.scope.regionIds.map(id=>regions.find(r=>r.regionId===id)?.name_ar||id).join('، '))+' / سقف الاعتماد '+change.assignment.approvalLimit+' د.ع');cell(row,change.reason);cell(row,change.status==='PENDING'?(change.expiresAt*1000>Date.now()?'بانتظار الاعتماد':'انتهت الصلاحية'):(change.status==='REJECTED'?'مرفوض':'معتمد'));const buttons=cell(row,'');if(change.status==='PENDING'&&change.expiresAt*1000>Date.now()&&me.permissions.includes('staff.change.approve')&&change.requestedBy!==me.employee.employeeId&&change.employeeId!==me.employee.employeeId)action(buttons,'اعتماد',async()=>{await api('/staff/changes/approve','POST',{changeId:change.changeId});await reload();});if(change.status==='PENDING'&&me.permissions.includes('staff.change.approve')&&change.requestedBy!==me.employee.employeeId&&change.employeeId!==me.employee.employeeId)action(buttons,'رفض',async()=>{const reason=prompt('سبب رفض تعديل الصلاحيات');if(!reason?.trim())return;await api('/staff/changes/reject','POST',{changeId:change.changeId,reason});await reload();});el('changes').append(row);}
 el('editor').hidden=true;selected=null;el('content').hidden=false;message('تم تحميل الصلاحيات الحالية.');
}
el('audit-load').onclick=()=>{window.location.href='audit-trail.html';};
el('reload').onclick=()=>reload().catch(e=>message(e.message,true));
el('new-employee').onclick=()=>{newEmployee=true;selected=null;el('status').disabled=true;el('editor').hidden=false;el('new-fields').hidden=false;el('selected').textContent=me.directWrite?'أدخل بيانات الموظف وصلاحياته.':'لن تُرسل الدعوة حتى اعتماد الأدوار من موظف مستقل.';for(const input of el('roles').querySelectorAll('input'))input.checked=false;el('status').value='ACTIVE';el('all-regions').checked=true;for(const option of el('regions').options)option.selected=false;el('approval-limit').value=0;el('reason').value='';};
el('change-form').onsubmit=async event=>{event.preventDefault();if(!selected&&!newEmployee)return;const button=event.submitter;button.disabled=true;try{const roles=[...el('roles').querySelectorAll('input:checked')].map(x=>x.value);await api(newEmployee?'/staff/invitations':'/staff/changes','POST',{...(newEmployee?{name:el('employee-name').value,email:el('employee-email').value}:{employeeId:selected.employeeId,version:selected.version}),roles,status:el('status').value,scope:{allRegions:el('all-regions').checked,regionIds:[...el('regions').selectedOptions].map(x=>x.value)},approvalLimit:Number(el('approval-limit').value),reason:el('reason').value});await reload();message(me.directWrite?'تم الحفظ.':'أُرسل الطلب. لم تتغير صلاحيات الموظف حتى الاعتماد.');}catch(e){message(e.message,true);}finally{button.disabled=false;}};
document.addEventListener('visibilitychange',()=>{if(!document.hidden)api('/staff/me').catch(e=>message(e.message));});
reload().catch(e=>message(e.message,true));
})();
