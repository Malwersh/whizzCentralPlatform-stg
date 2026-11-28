"""Prepare the limited production admin session service; does not deploy or invite users."""
import json,re
from pathlib import Path
from prepare_driver_review_api import build as review_build
ROOT=Path(__file__).resolve().parent
def build(include_staff_management=False, include_audit=False, include_company_accounts=False):
 if (include_audit or include_company_accounts) and not include_staff_management:raise ValueError("Audit routes require the staff identity runtime")
 t=review_build(include_performance=False);t['Description']='Production administrator identity and MFA enrollment only; initially disabled.'
 t['Parameters']['ArtifactKey']['AllowedPattern']='admin-session/[a-f0-9]{64}.zip'
 t['Parameters']['AdminSessionEnabled']={'Type':'String','Default':'false','AllowedValues':['false','true']}
 t['Parameters'].pop('DriverReviewReadEnabled',None)
 t['Parameters'].pop('DriverReviewWritesEnabled',None)
 r=t['Resources']
 r['Deployment']=r.pop('DirectoryDeployment')
 r['Stage']['Properties']['DeploymentId']={'Ref':'Deployment'}
 for k in list(r):
  if k not in ['LogGroup','Role','Function','Api','Deployment','Stage']:del r[k]
 log='/aws/lambda/wizz-production-admin-session'
 r['LogGroup']['Properties']['LogGroupName']=log
 role=r['Role']['Properties'];policy=role['Policies'][0];policy['PolicyName']='OwnAdministratorSessionAndEnrollment'
 sub=lambda s:{'Fn::Sub':s}
 table=sub('arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/wizz-production-PlatformStaff')
 policy['PolicyDocument']['Statement']=[
  {'Effect':'Allow','Action':['logs:CreateLogStream','logs:PutLogEvents'],'Resource':sub('arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:'+log+':*')},
  {'Effect':'Allow','Action':['dynamodb:GetItem','dynamodb:UpdateItem'],'Resource':table,'Condition':{'ForAllValues:StringLike':{'dynamodb:LeadingKeys':['EMPLOYEE#*']}}},
  {'Effect':'Allow','Action':['dynamodb:PutItem'],'Resource':table,'Condition':{'ForAllValues:StringEquals':{'dynamodb:LeadingKeys':['AUDIT']}}},
  {'Effect':'Allow','Action':['cognito-idp:AdminGetUser'],'Resource':sub('arn:${AWS::Partition}:cognito-idp:${AWS::Region}:${AWS::AccountId}:userpool/us-east-1_njh6vaNWj')}]
 f=r['Function']['Properties'];f['FunctionName']='wizz-production-admin-session';f['Environment']['Variables']={'ENVIRONMENT':'production','ADMIN_SESSION_ENABLED':{'Ref':'AdminSessionEnabled'}}
 r['Api']['Properties']['Name']='wizz-production-admin-session'
 def add(n,kind,p):r[n]={'Type':kind,'Condition':'IsProductionAccount','Properties':p}
 for n,path,parent in [('Staff','staff',None),('Me','me','Staff'),('Enrollment','enrollment','Staff'),('Finish','finish','Enrollment')]:
  add(n+'Resource','AWS::ApiGateway::Resource',{'RestApiId':{'Ref':'Api'},'ParentId':{'Ref':parent+'Resource'} if parent else {'Fn::GetAtt':['Api','RootResourceId']},'PathPart':path})
 methods=[]
 for n,verb,path in [('Me','GET','me'),('Finish','POST','enrollment/finish')]:
  add(n+'Method','AWS::ApiGateway::Method',{'RestApiId':{'Ref':'Api'},'ResourceId':{'Ref':n+'Resource'},'HttpMethod':verb,'AuthorizationType':'NONE','Integration':{'Type':'AWS_PROXY','IntegrationHttpMethod':'POST','Uri':sub('arn:${AWS::Partition}:apigateway:${AWS::Region}:lambda:path/2015-03-31/functions/${Function.Arn}/invocations')}})
  add(n+'Invoke','AWS::Lambda::Permission',{'Action':'lambda:InvokeFunction','FunctionName':{'Ref':'Function'},'Principal':'apigateway.amazonaws.com','SourceAccount':{'Ref':'AWS::AccountId'},'SourceArn':sub('arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/production/'+verb+'/staff/'+path)})
  methods.append(n+'Method')
 r['Deployment']['DependsOn']=list(methods)
 if include_staff_management:
  f['Environment']['Variables'].update(STAFF_MANAGEMENT_ENABLED='true',REGIONS_TABLE='wizz-production-Regions')
  scoped=lambda actions,keys:{'Effect':'Allow','Action':['dynamodb:'+x for x in actions],'Resource':table,'Condition':{'ForAllValues:StringLike':{'dynamodb:LeadingKeys':keys},'Null':{'dynamodb:LeadingKeys':'false'}}}
  role['Policies'].append({'PolicyName':'PlatformEmployeeManagement','PolicyDocument':{'Version':'2012-10-17','Statement':[
   scoped(['GetItem','ConditionCheckItem','PutItem','UpdateItem'],['EMPLOYEE#*','CHANGE#*','EMAIL#*']),
   scoped(['PutItem','DeleteItem'],['REVOCATIONS']),
   {'Effect':'Allow','Action':['dynamodb:Scan'],'Resource':table},
   {'Effect':'Allow','Action':['dynamodb:Scan','dynamodb:GetItem'],'Resource':sub('arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/wizz-production-Regions')},
   {'Effect':'Allow','Action':['cognito-idp:AdminCreateUser','cognito-idp:AdminUserGlobalSignOut'],'Resource':sub('arn:${AWS::Partition}:cognito-idp:${AWS::Region}:${AWS::AccountId}:userpool/us-east-1_njh6vaNWj')},
  ]}})
  paths={'Catalog':('catalog','Staff','GET'),'Employees':('employees','Staff','GET'),'Regions':('regions','Staff','GET'),
   'Changes':('changes','Staff','GET POST'),'Approve':('approve','Changes','POST'),'Reject':('reject','Changes','POST'),
   'Invitations':('invitations','Staff','POST'),'SendInvitation':('send','Invitations','POST')}
  if include_audit:
   f['Environment']['Variables']['FINANCIAL_AUDIT_TABLE']='wizz-production-AuditLog'
   role['Policies'].append({'PolicyName':'ReadPlatformAndWalletAudit','PolicyDocument':{'Version':'2012-10-17','Statement':[
    scoped(['Query'],['AUDIT']),
    {'Effect':'Allow','Action':['dynamodb:Query'],'Resource':sub('arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/wizz-production-AuditLog'),
     'Condition':{'ForAllValues:StringLike':{'dynamodb:LeadingKeys':['date#????????']},'Null':{'dynamodb:LeadingKeys':'false'}}},
   ]}})
   paths['Audit']=('audit','Staff','GET')
  if include_company_accounts:
   f['Environment']['Variables']['COMPANY_ACCOUNTS_ENABLED']='true'
   accounts_source=ROOT.parent.parent/'backend/staff-service/company-accounts.js'
   projection=re.search(r"const fields=\[(.*?)\];",accounts_source.read_text())[1]
   fields=re.findall(r"'([A-Za-z][A-Za-z0-9]*)'",projection)
   assert len(fields)==len(set(fields)) and 'walletId' in fields and 'pk' in fields
   source=lambda name:sub('arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/wizz-production-'+name)
   role['Policies'].append({'PolicyName':'CompanyAccounting','PolicyDocument':{'Version':'2012-10-17','Statement':[
    scoped(['GetItem','Query','PutItem','ConditionCheckItem'],['COMPANY_ACCOUNTS','COMPANY_DOCUMENT#*','COMPANY_STATEMENT#*','COMPANY_STATEMENTS','COMPANY_BOOK_BALANCES','COMPANY_OPENING#*','COMPANY_DOCUMENT_PROOF#*','COMPANY_REVERSAL#*']),
    {'Effect':'Allow','Action':['dynamodb:Scan'],'Resource':[source(n) for n in ['MerchantPlatform','Holds','Wallets']],
     'Condition':{'ForAllValues:StringEquals':{'dynamodb:Attributes':fields},'StringEquals':{'dynamodb:Select':'SPECIFIC_ATTRIBUTES'},'Null':{'dynamodb:Attributes':'false'}}},
    {'Effect':'Allow','Action':['dynamodb:BatchGetItem'],'Resource':source('Orders'),'Condition':{
     'ForAllValues:StringEquals':{'dynamodb:Attributes':['PK','SK','orderId','orderNumber','storeName','restaurantName','businessName']},
     'ForAllValues:StringLike':{'dynamodb:LeadingKeys':['ORDER#*']},'Null':{'dynamodb:LeadingKeys':'false','dynamodb:Attributes':'false'}}},
   ]}})
   paths['CompanyAccounts']=('company-accounts','Staff','GET POST')
  full_paths={'Staff':'/staff'}
  for n,(part,parent,verbs) in paths.items():
   full_paths[n]=full_paths[parent]+'/'+part
   add(n+'Resource','AWS::ApiGateway::Resource',{'RestApiId':{'Ref':'Api'},'ParentId':{'Ref':parent+'Resource'},'PathPart':part})
   for verb in verbs.split():
    method=n+verb.title()
    props=dict(r['MeMethod']['Properties'],ResourceId={'Ref':n+'Resource'},HttpMethod=verb)
    add(method,'AWS::ApiGateway::Method',props)
    add(method+'Invoke','AWS::Lambda::Permission',dict(r['MeInvoke']['Properties'],SourceArn=sub('arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/production/'+verb+full_paths[n])))
    methods.extend([method,method+'Invoke'])
  add('StaffManagementDeployment','AWS::ApiGateway::Deployment',{'RestApiId':{'Ref':'Api'}})
  r['StaffManagementDeployment']['DependsOn']=[m for m in methods if not m.startswith(('Audit','CompanyAccounts'))]
  deployment='StaffManagementDeployment'
  if include_audit:
   deployment='StaffAuditDeployment'
   add(deployment,'AWS::ApiGateway::Deployment',{'RestApiId':{'Ref':'Api'}})
   r[deployment]['DependsOn']=[m for m in methods if not m.startswith('CompanyAccounts')]
  if include_company_accounts:
   deployment='CompanyAccountsDeployment'
   add(deployment,'AWS::ApiGateway::Deployment',{'RestApiId':{'Ref':'Api'}})
   r[deployment]['DependsOn']=list(methods)
  r['Stage']['Properties']['DeploymentId']={'Ref':deployment}
 return t
if __name__=='__main__':(ROOT/'admin-session-api.template.json').write_text(json.dumps(build(),indent=2)+'\n')
