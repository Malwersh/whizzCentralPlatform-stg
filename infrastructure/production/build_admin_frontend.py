"""Allowlisted production admin bootstrap UI. Does not copy env.js or business pages."""
import argparse,hashlib,json,re,shutil
from pathlib import Path
from build_cash_review_portal import cash_review_assets, PAGE as CASH_WORKSPACE
from build_order_returns_portal import order_return_assets, PAGE as RETURN_WORKSPACE
from build_admin_pricing_portal import pricing_assets, PAGE as PRICING_WORKSPACE
ROOT=Path(__file__).resolve().parent
REPO=ROOT.parent.parent
PLATFORM_PAGES=(
 'pages/dashboard.html','pages/customers.html','pages/drivers.html','pages/regions.html','pages/legal-documents.html',
 'pages/account-security.html','pages/notification-sounds.html','pages/driver-delivery-settings.html','pages/merchant-onboarding.html','pages/wallets.html','pages/order-cancellation.html',
 'pages/order-monitoring.html', 'pages/pickup-issues.html', RETURN_WORKSPACE, CASH_WORKSPACE,
 'pages/customer-home.html','pages/customer-interfaces.html','pages/merchants.html','pages/merchant-settlements.html',
 'pages/cancellation-compensation.html','pages/order-complaints.html','pages/benefits.html','pages/platform-campaigns.html',
 'pages/shared-funding.html', PRICING_WORKSPACE,
)
NAVIGATION_GROUPS=(
 ('المتابعة والدعم', (('dashboard','الرئيسية'),)),
 ('تشغيل الطلبات', (('order-monitoring','متابعة الطلبات'),
                    ('pickup-issues','بلاغات قبل الاستلام'),
                    ('order-cancellation','طلبات الإلغاء'),
                    ('order-returns','المرتجعات بعد الاستلام'))),
 ('الزبائن وتطبيق الزبون', (('customers','حسابات الزبائن'),
                           ('customer-home','واجهات تطبيق الزبون'),
                           ('order-complaints','شكاوى الطلبات'),('benefits','مزايا الزبائن'))),
 ('السائقون وتطبيق السائق', (('drivers','السائقون'),
                            ('driver-delivery-settings','خريطة السائق والتوصيل'))),
 ('المطاعم وتطبيق المطعم', (('merchants','المطاعم والفروع'),
                            ('merchant-onboarding','الأنشطة واتفاقية الشراكة'),
                            ('merchant-settlements','مستحقات المطاعم والصرف'))),
 ('العروض والحملات', (('platform-campaigns','حملات الخصم'),
                     ('shared-funding','التمويل المشترك للعروض'))),
 ('مالية الشركة', (('wallets','المحافظ'),('customer-cash-review','مراجعة النقد ورد المبالغ'))),
 ('الإعدادات العامة', (('regions','مناطق الخدمة'),('delivery-pricing','التسعير والعمولات'),('legal-documents','سياسات التطبيقات'),
                       ('notification-sounds','أصوات الإشعارات واستقبال الطلبات'))),
)
NAVIGATION_ALIASES={
 'pages/customer-interfaces.html':'pages/customer-home.html',
 'pages/cancellation-compensation.html':'pages/order-cancellation.html',
}

SHELL_ASSETS=('portal.css','portal.js','platform-shell.js','dashboard.css')
BRAND_ASSET='assets/brand/wizz-wordmark-yellow.png'
SETTLEMENT_SCRIPTS=(
 'finance-period-label.js','finance-print-company.js','merchant-payout-print.js',
 'settlement-statement-details.js','merchant-collection-print.js','merchant-period-collection.js',
 'settlement-statements.js','merchant-cashboxes.js','merchant-corrections.js','merchant-payouts.js',
 'merchant-period-print.js','merchant-financial-account.js','merchant-off-cycle.js',
 'finance-workspace.js','settlement-schedules.js','settlement-orders.js',
)
PAGE_SCOPE=['identity','customer-directory','driver-directory-read-only','regions-administration','legal-administration',
 'merchant-onboarding-administration','wallets-read-only','customer-home-layout',
 'merchant-directory-and-review','order-monitoring','order-cancellation-review','merchant-settlements','cancellation-compensation','customer-order-complaints','order-returns','platform-benefits','platform-campaigns','shared-funding']
LAYOUT_STYLE='<style>body.platform-layout{font-family:Wizz,Tahoma,sans-serif}.platform-layout main.platform-main{max-width:none;margin:0 248px 0 0;padding:32px}@media(max-width:800px){.platform-layout main.platform-main{margin:0;padding:20px 16px}}</style>'

def pickup_issues_assets():
 script=(REPO/'frontend/pickup-issues.js').read_bytes()
 revision=hashlib.sha256(script).hexdigest()[:12]
 page=(ROOT/'admin-web/pickup-issues.html').read_text()
 style=(ROOT/'admin-web/pickup-issues.css').read_bytes()
 style_revision=hashlib.sha256(style).hexdigest()[:12]
 page=page.replace('/pickup-issues.js','/pickup-issues.js?v='+revision)
 page=page.replace('/pickup-issues.css','/pickup-issues.css?v='+style_revision)
 return {'pages/pickup-issues.html':page.encode(),'pickup-issues.js':script,'pickup-issues.css':style}

def platform_shell_revision():
 sources=[ROOT/'admin-web'/name for name in SHELL_ASSETS]+[REPO/'frontend'/BRAND_ASSET]
 return hashlib.sha256(b''.join(path.read_bytes() for path in sources)).hexdigest()[:12]

def render_platform_navigation(name, *, support_enabled=False, staff_management=False,
                               audit_enabled=False, company_accounts=False, driver_cash_payout=False):
 groups={label:list(links) for label,links in NAVIGATION_GROUPS}
 if support_enabled:
  groups['المتابعة والدعم'].append(('support','محادثات الدعم'))
 if driver_cash_payout:
  groups['السائقون وتطبيق السائق'].append(('driver-cash-payouts','صرف رصيد السائقين'))
 if company_accounts:
  groups['مالية الشركة'].insert(0,('financial-management','حسابات الشركة والصناديق'))
 groups['إدارة المنصة']=[('account-security','حماية الحساب')]
 if staff_management:
  groups['إدارة المنصة'].insert(0,('staff','الموظفون والصلاحيات'))
 if audit_enabled:
  groups['إدارة المنصة'].insert(1,('audit-trail','سجل التدقيق'))
 active_page=NAVIGATION_ALIASES.get(name,name)
 nav=['<nav aria-label="أقسام الإدارة">']
 for label,links in groups.items():
  nav.append(f'<div class="platform-nav-group" role="group" aria-label="{label}">')
  nav.append(f'<span class="nav-group-label" aria-hidden="true">{label}</span>')
  for slug,title in links:
   page=f'pages/{slug}.html'
   active=' aria-current="page"' if page==active_page else ''
   nav.append(f'<a href="/{page}"{active}>{title}</a>')
  nav.append('</div>')
 nav.append('</nav>')
 return ''.join(nav)

def render_platform_page(content,name,revision,*,support_enabled=False,staff_management=False,audit_enabled=False,company_accounts=False,driver_cash_payout=False):
 nav=render_platform_navigation(name,support_enabled=support_enabled,staff_management=staff_management,
                                audit_enabled=audit_enabled,company_accounts=company_accounts,
                                driver_cash_payout=driver_cash_payout)
 sidebar=('<aside class="platform-sidebar" aria-label="القائمة الرئيسية">'
          '<a class="platform-brand" href="/pages/dashboard.html" aria-label="شركة الانطلاق الخاطف، منصة الإدارة، الصفحة الرئيسية">'
          f'<img src="/{BRAND_ASSET}?v={revision}" alt="" width="2413" height="1024">'
          '<span>شركة الانطلاق الخاطف</span>'
          '<span class="platform-brand-caption">منصة الإدارة</span></a>'+nav+
          '<div class="platform-sidebar-footer"><button class="platform-logout" type="button">تسجيل الخروج</button></div></aside>')
 content,wrapped=re.subn(r'<aside class="platform-sidebar"[^>]*>.*?</aside>',lambda _:sidebar,content,count=1,flags=re.S)
 if not wrapped:
  content=re.sub(r'<body[^>]*>',lambda _:'<body class="platform-layout">'+sidebar,content,count=1)
  main_class='platform-main exceptions-content' if name==RETURN_WORKSPACE else 'platform-main'
  content=re.sub(r'<main([^>]*)>',lambda m:f'<main class="{main_class}"'+re.sub(r' class="[^"]*"','',m.group(1))+'>',content,count=1)
 content=re.sub(r'href="/portal\.css(?:\?[^"]*)?"',f'href="/portal.css?v={revision}"',content)
 content=re.sub(r'src="/portal\.js(?:\?[^"]*)?"',f'src="/portal.js?v={revision}"',content)
 content=re.sub(r'href="/dashboard\.css(?:\?[^"]*)?"',f'href="/dashboard.css?v={revision}"',content)
 content=re.sub(r'<script src="/platform-shell\.js(?:\?[^"]*)?" defer></script>','',content)
 style='' if LAYOUT_STYLE in content else LAYOUT_STYLE
 return content.replace('</head>',f'<script src="/platform-shell.js?v={revision}" defer></script>'+style+'</head>',1)

def staff_management_assets():
 front=REPO/'frontend'
 html=(front/'pages/staff.html').read_text()
 content=re.search(r'<main[^>]*>(.*?)</main>',html,re.S)[1]
 content=re.sub(r'<button class="menu-toggle".*?</button>','',content,count=1)
 content=content.replace('href="settings.html"','href="/pages/dashboard.html"').replace('الإعدادات التشغيلية','الرئيسية').replace('href="finance.html"','href="/pages/wallets.html"')
 style='<style>.table-wrap{overflow-x:auto}#change-form{display:grid;gap:12px}#change-form label{display:block}fieldset label{display:inline-block!important;margin:8px}#change-form textarea{width:100%}</style>'
 scripts=['config.js','vendor/aws-sdk.min.js','vendor/amazon-cognito-identity.min.js','assets/js/auth-utils.js','assets/js/staff-invitation-ui.js','staff.js']
 tags=''.join(f'<script src="/{name}" defer></script>' for name in scripts)
 page='<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>الموظفون والصلاحيات</title><link rel="stylesheet" href="/portal.css"><link rel="stylesheet" href="/styles/staff-roles.css?v=1">'+style+tags+'</head><body><main>'+content+'</main></body></html>'
 return {'pages/staff.html':page,'staff.js':(front/'staff.js').read_bytes(),'styles/staff-roles.css':(front/'styles/staff-roles.css').read_bytes(),'assets/js/staff-invitation-ui.js':(front/'assets/js/staff-invitation-ui.js').read_bytes()}

def financial_audit_assets():
 front=REPO/'frontend'
 script=(front/'audit-trail.js').read_bytes()
 version=hashlib.sha256(script).hexdigest()[:12]
 page=re.sub(r'<script src="[^"]+"></script>','',(front/'pages/audit-trail.html').read_text())
 names=['config.js','vendor/aws-sdk.min.js','vendor/amazon-cognito-identity.min.js','assets/js/auth-utils.js','audit-trail.js?v='+version]
 scripts=''.join(f'<script src="/{name}" defer></script>' for name in names)
 page=page.replace('</head>','<link rel="stylesheet" href="/portal.css">'+scripts+'</head>',1)
 return {'pages/audit-trail.html':page,'audit-trail.js':script}

def company_accounts_assets():
 front=REPO/'frontend'
 script=(front/'company-accounts.js').read_bytes()
 style=(front/'styles/company-accounts.css').read_bytes()
 revision=hashlib.sha256(script+style).hexdigest()[:12]
 original=(front/'pages/financial-management.html').read_text()
 main=re.search(r'<main[^>]*>(.*?)</main>',original,re.S)[1].replace('href="finance.html"','href="/pages/merchant-settlements.html"')
 adapter=(ROOT/'admin-web/company-cashboxes-page.js').read_bytes()
 adapter_version=hashlib.sha256(adapter).hexdigest()[:12]
 main=main.replace('</header>', '</header><p><a class="subtle-link" href="#company-cashboxes">صناديق الشركة</a></p>'
                   '<section class="finance-content" id="company-cashboxes" aria-label="صناديق الشركة"></section>',1)
 names=['config.js','vendor/aws-sdk.min.js','vendor/amazon-cognito-identity.min.js','assets/js/auth-utils.js',
        'company-accounts.js?v='+revision,'finance-print-company.js','merchant-cashboxes.js',
        'company-cashboxes-page.js?v='+adapter_version]
 scripts=''.join(f'<script src="/{name}" defer></script>' for name in names)
 page=('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">'
       '<meta name="viewport" content="width=device-width,initial-scale=1"><title>حسابات الشركة</title>'
       '<link rel="stylesheet" href="/portal.css">'
       f'<link rel="stylesheet" href="/styles/company-accounts.css?v={revision}">'
       '<link rel="stylesheet" href="/styles/finance-workflow.css"><link rel="stylesheet" href="/merchant-settlements.css?v=3">'
       +scripts+'</head><body><main>'+main+'</main></body></html>')
 return {'pages/financial-management.html':page,'company-accounts.js':script,'styles/company-accounts.css':style,'company-cashboxes-page.js':adapter}

def driver_cash_payout_assets():
 front=REPO/'frontend'
 script=(front/'driver-cash-payouts.js').read_bytes()
 version=hashlib.sha256(script).hexdigest()[:12]
 names=['config.js','vendor/aws-sdk.min.js','vendor/amazon-cognito-identity.min.js',
        'assets/js/auth-utils.js','finance-print-company.js','driver-cash-payouts.js?v='+version]
 tags=''.join(f'<script src="/{name}" defer></script>' for name in names)
 page=('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">'
       '<meta name="viewport" content="width=device-width,initial-scale=1">'
       '<title>صرف رصيد السائقين</title><link rel="stylesheet" href="/portal.css">'+tags+
       '</head><body><main><h1>صرف رصيد السائقين</h1>'
       '<section id="driver-cash-payout-queue" class="card" aria-label="طلبات صرف السائقين"></section>'
       '</main></body></html>')
 return {'pages/driver-cash-payouts.html':page,'driver-cash-payouts.js':script}

def build(output,vendors,*,support_socket_url=None,staff_management=False,audit_enabled=False,company_accounts=False,driver_cash_payout=False):
 if audit_enabled and not staff_management:raise ValueError('Audit navigation requires the staff identity workspace')
 output=Path(output);vendors=Path(vendors)
 if output.exists() and any(output.iterdir()):raise ValueError('Output must be empty; never overwrite an existing deployment')
 evidence=json.loads((ROOT/'admin-web/vendor-sources.json').read_text())
 expected={'amazon-cognito-identity.min.js':'https://cdn.jsdelivr.net/npm/amazon-cognito-identity-js@6.3.12/dist/amazon-cognito-identity.min.js','aws-sdk.min.js':'https://sdk.amazonaws.com/js/aws-sdk-2.1544.0.min.js'}
 if {x['file']:x['url'] for x in evidence}!=expected:raise ValueError('Unexpected vendor sources')
 for x in evidence:
  if hashlib.sha256((vendors/x['file']).read_bytes()).hexdigest()!=x['sha256']:raise ValueError('Vendor hash mismatch')
 def write(name,data):
  p=output/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(data if isinstance(data,bytes) else data.encode())
 front=REPO/'frontend'
 for name in ['assets/js/wizz-locale.js','styles/arabic-font.css','styles/arabic-ui.css','assets/fonts/NotoSansArabic.ttf','assets/fonts/OFL-NotoSansArabic.txt','account-security.js']:
  write(name,(front/name).read_bytes())
 write(BRAND_ASSET,(front/BRAND_ASSET).read_bytes())
 for x in evidence:write('vendor/'+x['file'],(vendors/x['file']).read_bytes())
 auth=(front/'assets/js/auth-utils.js').read_text().split('// Auth Debug Overlay (optional)')[0]
 write('assets/js/auth-utils.js',auth)
 index=(front/'index.html').read_text().replace('<script src="./env.js"></script>','')
 index=index.replace('https://sdk.amazonaws.com/js/aws-sdk-2.1471.0.min.js','/vendor/aws-sdk.min.js').replace(expected['amazon-cognito-identity.min.js'],'/vendor/amazon-cognito-identity.min.js')
 index=index.replace('<script src="./config.js"></script>','<script src="./config.js"></script><script src="./assets/js/auth-utils.js"></script>')
 index=index.replace('8 أحرف على الأقل','14 حرفًا على الأقل')
 write('index.html',index)
 login=(front/'assets/js/login.js').read_text()
 start=login.index('    if(profile.employee.roles.includes(');end=login.index('\n  }\n  try {',start)
 login=login[:start]+"    return getPostLoginUrl();"+login[end:]
 login=login.replace("const returnUrl = readStorageItem('returnUrl');","const candidate = readStorageItem('returnUrl');\n              const returnUrl = ['/pages/dashboard.html','/pages/account-security.html'].includes(candidate) ? candidate : null;")
 login=login.replace('log(`Starting authentication for: ${email}`, \'info\');',"log('Starting production authentication', 'info');")
 login=login.replace('.{8,}$/;','.{14,}$/;')
 write('assets/js/login.js',login)
 config={'STAGE':'production','APP_NAME':'إدارة ويز','COGNITO_REGION':'us-east-1','COGNITO_USER_POOL_ID':'us-east-1_njh6vaNWj','COGNITO_CLIENT_ID':'7924qedsr5m1j1bvc3c7va8egk','STAFF_API_BASE_URL':'','DEFAULT_POST_LOGIN_PAGE':'/pages/dashboard.html'}
 # The session API is routed on the same origin by the dedicated hosting stack.
 write('config.js',"'use strict';\nwindow.WIZZCENTRAL_CONFIG=Object.freeze("+json.dumps(config,ensure_ascii=False)+");\n")
 # Existing clients concatenate the configured base and /staff/*.
 write('config.js',(output/'config.js').read_text().replace('"STAFF_API_BASE_URL": ""','"STAFF_API_BASE_URL": window.location.origin'))
 for name in ('first_nitification_sound.wav','driver_original.wav','merchant_bell.wav','driver_offer.wav','online_chime.wav','soft_chime.wav'):
  path='assets/sounds/'+name
  write(path,(REPO/'frontend'/path).read_bytes())
 for source,target in [('dashboard.html','pages/dashboard.html'),('dashboard.css','dashboard.css'),('account-security.html','pages/account-security.html'),('notification-sounds.html','pages/notification-sounds.html'),('notification-sounds.js','notification-sounds.js'),('driver-delivery-settings.html','pages/driver-delivery-settings.html'),('settings-driver-map-329.js','settings-driver-map-329.js'),('settings-delivery-operations.js','settings-delivery-operations.js'),('portal.css','portal.css'),('portal.js','portal.js'),('wallets.html','pages/wallets.html'),('wallets.js','wallets.js'),('customers.html','pages/customers.html'),('customers.js','customers.js'),('drivers.html','pages/drivers.html'),('drivers.js','drivers.js'),('driver-review.js','driver-review.js'),('regions.html','pages/regions.html'),('merchant-onboarding.html','pages/merchant-onboarding.html'),('merchant-onboarding.js','merchant-onboarding.js'),('customer-home.html','pages/customer-home.html'),('customer-interfaces.html','pages/customer-interfaces.html'),('customer-interfaces.js','customer-interfaces.js'),('customer-home.js','customer-home.js'),('customer-home-slides.js','customer-home-slides.js'),('customer-home.css','customer-home.css'),('merchants.html','pages/merchants.html'),('merchants.js','merchants.js'),('merchants.css','merchants.css'),('merchant-commercial.js','merchant-commercial.js')]:write(target,(ROOT/'admin-web'/source).read_bytes())
 wallet_page=output/'pages/wallets.html'
 reconciliation_script=(ROOT/'admin-web/wallet-reconciliation.js').read_bytes()
 reconciliation_version=hashlib.sha256(reconciliation_script).hexdigest()[:12]
 reconciliation_panel=(ROOT/'admin-web/wallet-reconciliation.html').read_text()
 wallet_html=wallet_page.read_text().replace('</main>',reconciliation_panel+'</main>',1)
 wallet_html=wallet_html.replace('</head>',f'<script src="/wallet-reconciliation.js?v={reconciliation_version}" defer></script></head>',1)
 write('pages/wallets.html',wallet_html)
 write('wallet-reconciliation.js',reconciliation_script)
 transfer_history=(ROOT/'admin-web/admin-wallet-transfer-history.js').read_bytes()
 transfer_revision=hashlib.sha256(transfer_history).hexdigest()[:12]
 transfer_panel=(ROOT/'admin-web/admin-wallet-transfer-history.html').read_text()
 wallet_html=wallet_html.replace('</main>',transfer_panel+'</main>',1)
 wallet_html=wallet_html.replace('</head>',f'<script src="/admin-wallet-transfer-history.js?v={transfer_revision}" defer></script></head>',1)
 write('pages/wallets.html',wallet_html)
 write('admin-wallet-transfer-history.js',transfer_history)
 driver_page=(output/'pages/drivers.html').read_text()
 for name in ('driver-quality-review.js','driver-performance-review.js','drivers.js'):
  content=(ROOT/'admin-web'/name).read_bytes()
  write(name,content)
  revision=hashlib.sha256(content).hexdigest()[:12]
  driver_page=driver_page.replace(f'/{name}"',f'/{name}?v={revision}"')
 write('pages/drivers.html',driver_page)
 customer_page=(output/'pages/customers.html').read_text()
 customer_script=(ROOT/'admin-web/customers.js').read_bytes()
 write('customers.js',customer_script)
 customer_rev=hashlib.sha256(customer_script).hexdigest()[:12]
 customer_page=customer_page.replace('/customers.js"',f'/customers.js?v={customer_rev}"')
 write('pages/customers.html',customer_page)
 write('home-topic-editor.css',(REPO/'frontend/home-topic-editor.css').read_bytes())
 write('home-topic-editor.js',(REPO/'frontend/home-topic-editor.js').read_bytes())
 write('public-menu-categories.js',(REPO/'frontend/public-menu-categories.js').read_bytes())
 write('merchant-staff-policy.js',(ROOT/'admin-web/merchant-staff-policy.js').read_bytes())
 merchants=(output/'pages/merchants.html').read_text()
 for name in ('merchants.css','merchants.js','merchant-staff-policy.js','merchant-commercial.js'):
  version=hashlib.sha256((output/name).read_bytes()).hexdigest()[:12]
  merchants=merchants.replace('/'+name+'"','/'+name+'?v='+version+'"')
 write('pages/merchants.html',merchants)
 write('pages/order-cancellation.html',(ROOT/'admin-web/order-cancellation.html').read_bytes())
 monitor=(ROOT/'admin-web/order-monitoring.html').read_text()
 for name in ('order-monitoring.css','order-monitoring.js'):
  asset=(ROOT/'admin-web'/name).read_bytes()
  monitor=monitor.replace(f'/{name}"',f'/{name}?v={hashlib.sha256(asset).hexdigest()[:12]}"')
  write(name,asset)
 write('pages/order-monitoring.html',monitor)
 for name,source in pickup_issues_assets().items():
  write(name,source)
 complaints=(ROOT/'admin-web/order-complaints.html').read_text()
 for name in ('order-complaints.js','order-complaints.css'):
  source=(ROOT/'admin-web'/name).read_bytes()
  version=hashlib.sha256(source).hexdigest()[:12]
  complaints=complaints.replace(f'/{name}"',f'/{name}?v={version}"')
  write(name,source)
 write('pages/order-complaints.html',complaints)
 benefits=(ROOT/'admin-web/benefits.html').read_text()
 benefits_script=(front/'platform-benefits-admin.js').read_bytes()
 version=hashlib.sha256(benefits_script).hexdigest()[:12]
 write('pages/benefits.html',benefits.replace('/platform-benefits-admin.js"',f'/platform-benefits-admin.js?v={version}"'))
 write('platform-benefits-admin.js',benefits_script)
 campaigns=(ROOT/'admin-web/platform-campaigns.html').read_text()
 for name in ('platform-campaigns.js','platform-campaigns.css'):
  asset=(ROOT/'admin-web'/name).read_bytes()
  version=hashlib.sha256(asset).hexdigest()[:12]
  campaigns=campaigns.replace(f'/{name}"',f'/{name}?v={version}"')
  write(name,asset)
 write('pages/platform-campaigns.html',campaigns)
 funding=(ROOT/'admin-web/shared-funding.html').read_text()
 for name in ('shared-funding.js','shared-funding.css','platform-campaigns.css'):
  asset=(ROOT/'admin-web'/name).read_bytes()
  version=hashlib.sha256(asset).hexdigest()[:12]
  funding=funding.replace(f'/{name}"',f'/{name}?v={version}"')
  if name.startswith('shared-funding'):write(name,asset)
 write('pages/shared-funding.html',funding)
 for name in ('order-cancellation.js','order-cancellation.css'):
  write(name,(ROOT/'admin-web'/name).read_bytes())
 compensation=(front/'pages/cancellation-compensation.html').read_text()
 compensation=re.sub(r'<script src="[^"]+"></script>','',compensation)
 compensation=compensation.replace('../styles/material-3-design-system.css','/portal.css')
 compensation=compensation.replace('href="order-exceptions.html"','href="order-cancellation.html"')
 compensation=compensation.replace('href="financial-management.html"','href="merchant-settlements.html"')
 script=(front/'cancellation-compensation.js').read_bytes()
 version=hashlib.sha256(script).hexdigest()[:12]
 scripts='<script src="/config.js" defer></script><script src="/assets/js/auth-utils.js" defer></script>'
 scripts+=f'<script src="/cancellation-compensation.js?v={version}" defer></script>'
 write('pages/cancellation-compensation.html',compensation.replace('</head>',scripts+'</head>',1))
 write('cancellation-compensation.js',script)
 tags=[]
 for name in SETTLEMENT_SCRIPTS:
  content=(front/name).read_text()
  if name=='finance-print-company.js':
   content=content.replace("location.origin==='null'?'https://staging.d2vmebm1e1n95m.amplifyapp.com':location.origin","location.origin")
  write(name,content)
  version=hashlib.sha256(content.encode()).hexdigest()[:12]
  tags.append(f'<script src="/{name}?v={version}" defer></script>')
 settlement=(ROOT/'admin-web/merchant-settlements.html').read_text()
 write('pages/merchant-settlements.html',settlement.replace('<!-- settlement-scripts -->','\n  '.join(tags)))
 write('merchant-settlements-page.js',(ROOT/'admin-web/merchant-settlements-page.js').read_bytes())
 write('merchant-settlements.css',(ROOT/'admin-web/merchant-settlements.css').read_bytes())
 write('styles/finance-workflow.css',(front/'styles/finance-workflow.css').read_bytes())
 for name in ['region-management-312.js','region-management-312.css','region-geometry-worker-312.js','region-geometry-runtime-312.js']:
  content=(front/name).read_bytes()
  if name=='region-management-312.js':
   content=content.decode().replace('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png','https://tile.openstreetmap.org/{z}/{x}/{y}.png').replace("{attribution:'© OpenStreetMap contributors',maxZoom:19}","{attribution:'© <a href=\"https://www.openstreetmap.org/copyright\">OpenStreetMap</a> contributors',maxZoom:19,referrerPolicy:'strict-origin-when-cross-origin'}")
   version=hashlib.sha256(content.encode()).hexdigest()[:12]
   page=(output/'pages/regions.html').read_text()
   write('pages/regions.html',page.replace('src="/region-management-312.js"','src="/region-management-312.js?v='+version+'"'))
  write(name,content)
 # Reuse the tested policy editor with production-only authentication/assets.
 legal=(front/'pages/legal-documents.html').read_text()
 legal=re.sub(r'<script src="[^"]+"></script>','',legal)
 legal=legal.replace('../styles/material-3-design-system.css','/portal.css').replace('href="settings.html"','href="/pages/dashboard.html"').replace('← الإعدادات','الرئيسية')
 legal=legal.replace('<head>','<head><script src="/config.js"></script><script src="/vendor/aws-sdk.min.js"></script><script src="/vendor/amazon-cognito-identity.min.js"></script><script src="/assets/js/auth-utils.js"></script>')
 legal=legal.replace('</body>','<script src="/customer-legal-settings-344.js"></script></body>')
 write('pages/legal-documents.html',legal)
 editor=(front/'customer-legal-settings-344.js').read_text().replace('schemaVersion:1,brand:state.current.brand','schemaVersion:1,audience,brand:state.current.brand')
 editor=re.sub(r"RECENT_AUTH_REQUIRED:'[^']*'", "RECENT_AUTH_REQUIRED:'يلزم تحقق أمني حديث للنشر فقط. مسودتك المحفوظة باقية؛ أعد تسجيل الدخول ثم انشرها دون إعادة الحفظ.'", editor)
 write('customer-legal-settings-344.js',editor)
 for name in ['wizz-primary.png','wizz-wordmark-blue.png']:write('assets/brand/'+name,(front/'assets/brand'/name).read_bytes())
 for name,data in {**order_return_assets(),**cash_review_assets(),**pricing_assets()}.items():write(name,data)
 write('platform-shell.js',(ROOT/'admin-web/platform-shell.js').read_bytes())
 pages=PLATFORM_PAGES
 if staff_management:
  for name,data in staff_management_assets().items():write(name,data)
  pages=(*pages,'pages/staff.html')
 if audit_enabled:
  for name,data in financial_audit_assets().items():write(name,data)
  pages=(*pages,'pages/audit-trail.html')
 if company_accounts:
  for name,data in company_accounts_assets().items():write(name,data)
  pages=(*pages,'pages/financial-management.html')
 if driver_cash_payout:
  for name,data in driver_cash_payout_assets().items():write(name,data)
  pages=(*pages,'pages/driver-cash-payouts.html')
 if support_socket_url:
  if not re.fullmatch(r'wss://[a-z0-9]{10}[.]execute-api[.]us-east-1[.]amazonaws[.]com/production',support_socket_url):
   raise ValueError('Expected the deployed production support WebSocket URL')
  support=(ROOT/'admin-web/support.html').read_text()
  preview=(front/'js/support/SupportAttachments.js').read_text()
  preview=preview.replace("new URL(global.WIZZCENTRAL_CONFIG?.SUPPORT_ATTACHMENTS_API_URL || '')",
                          "new URL('/support-api/attachments', global.location.origin)")
  preview=preview.replace("global.Auth.getToken('idToken')", "global.Auth.getToken('accessToken')")
  preview=preview.replace(
   "const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));\n                const url = URL.createObjectURL(new Blob([bytes], {type: payload.contentType}));",
   "const url = 'data:' + payload.contentType + ';base64,' + payload.dataBase64;")
  preview=preview.replace("                img.onload = () => URL.revokeObjectURL(url);\n", "")
  preview=preview.replace("URL.revokeObjectURL(url); img.remove();", "img.remove();")
  for name,content in (
   ('support.css',(ROOT/'admin-web/support.css').read_text()),
   ('support.js',(ROOT/'admin-web/support.js').read_text()),
   ('support-attachments.js',preview),
   ('support-config.js','window.WIZZ_SUPPORT_CONFIG=Object.freeze('+json.dumps({'socketUrl':support_socket_url})+');'),
  ):
   write(name,content)
   version=hashlib.sha256(content.encode()).hexdigest()[:12]
   support=support.replace(f'/{name}"',f'/{name}?v={version}"')
  write('pages/support.html',support)
  pages=(*pages,'pages/support.html')
 revision=platform_shell_revision()
 for name in pages:
  content=(output/name).read_text().replace('target="_blank"','')
  write(name,render_platform_page(content,name,revision,support_enabled=bool(support_socket_url),staff_management=staff_management,audit_enabled=audit_enabled,company_accounts=company_accounts,driver_cash_payout=driver_cash_payout))
 region_vendors=json.loads((ROOT/'admin-web/region-vendor-sources.json').read_text())
 for item in region_vendors:
  data=(vendors/item['file']).read_bytes()
  if hashlib.sha256(data).hexdigest()!=item['sha256']:raise ValueError('Region vendor hash mismatch')
  write('vendor/'+item['file'],data)
 forbidden=['699561669180','031857856164','146152253137','7oum9md7v6','us-east-1_Cp9YnOQWi','5hun8p61grnakisu5gammcjelv']
 for p in output.rglob('*'):
  if p.suffix in ['.js','.html','.css']:
   text=p.read_text()
   if any(x in text for x in forbidden):raise ValueError('Non-production reference in '+str(p))
 files={str(p.relative_to(output)):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(output.rglob('*')) if p.is_file()}
 return {'accountId':'746727375268','status':'ADMIN_IDENTITY_AND_DRIVER_READ_ONLY','vendorSources':evidence,'files':files,'businessPagesIncluded':True,'pageScope':PAGE_SCOPE+(['support-chat'] if support_socket_url else []),'sessionsCopied':False}
if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('--output',type=Path,required=True);p.add_argument('--vendors',type=Path,required=True);p.add_argument('--report',type=Path,required=True);p.add_argument('--support-socket-url');args=p.parse_args();report=build(args.output,args.vendors,support_socket_url=args.support_socket_url);args.report.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n');print('Production bootstrap UI built with '+str(len(report['files']))+' allowlisted files.')
