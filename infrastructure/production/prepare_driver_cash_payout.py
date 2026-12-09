"""Package the shared cash payout runtime with production-only resource permissions."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from prepare_order_financial_runtime import dynamodb
from prepare_customer_storefront import sub

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent.parent
NAME = 'wizz-production-driver-cash-payout'


def build():
    reference = json.loads((ROOT / 'storage-auth.template.json').read_text())
    runtime = json.loads((ROOT / 'wallet-receipt-runtime.json').read_text())
    template = {key: reference[key] for key in ('AWSTemplateFormatVersion', 'Rules', 'Conditions')}
    template['Description'] = 'Production driver cash payout runtime with bounded wallet, ledger and company cashbox access.'
    template['Parameters'] = {
        'ExpectedAccountId': reference['Parameters']['ExpectedAccountId'],
        'ArtifactKey': {'Type': 'String', 'AllowedPattern': 'driver-cash-payout/[a-f0-9]{64}[.]zip'},
        'ArtifactVersion': {'Type': 'String', 'MinLength': 1},
        'DriverCashPayoutEnabled': {'Type': 'String', 'Default': 'false', 'AllowedValues': ['true', 'false']},
    }
    keys = {
        'Drivers': (('GetItem', 'ConditionCheckItem'), ('????????-????-????-????-????????????',)),
        'AccountDeletion': (('ConditionCheckItem',), ('ACCOUNT_LIFECYCLE#DRIVER#*',)),
        'PlatformStaff': (('GetItem', 'ConditionCheckItem'), ('EMPLOYEE#*',)),
        'Wallets': (('GetItem', 'UpdateItem'), ('WALLET#DRIVER#*',)),
        'LedgerEntries': (('GetItem', 'Query', 'PutItem'), ('WALLET#DRIVER#*',)),
        'AuditLog': (('PutItem',), ('date#????????',)),
        'WalletNotifications': (('PutItem',), ('DRIVER_PAYOUT#*',)),
    }
    operations = [dynamodb(table, action, leading)
                  for table, (actions, leading) in keys.items() for action in actions]
    for table, leading in [('TopupRequests', ('TOPUP_*',)), ('Holds', ()),
                           ('IdempotencyKeys', ('ZC#PAYMENT#*',))]:
        operations.append(dynamodb(table, 'BatchGetItem', leading))
    for action in ('GetItem', 'ConditionCheckItem'):
        operations.append(dynamodb('IdempotencyKeys', action, ('CONFIG#WALLET_OPERATING_LIMITS',)))
    cashbox_read = ('MERCHANT_CASHBOXES#GLOBAL','MERCHANT_CASHBOX#*')
    cashbox_write = ('MERCHANT_CASHBOX#*',)
    request_keys = ('DRIVER_PAYOUT#*','DRIVER_PAYOUT_PAID#*','DRIVER_PAYOUT_RETURN_REFERENCE#*','DRIVER_PAYOUT_DIRECTORY#GLOBAL')
    operations.extend([
        dynamodb('MerchantPlatform', 'GetItem', cashbox_read + request_keys),
        dynamodb('MerchantPlatform', 'Query', ('DRIVER_PAYOUT#*','DRIVER_PAYOUT_DIRECTORY#GLOBAL')),
        dynamodb('MerchantPlatform', 'ConditionCheckItem', cashbox_read + request_keys),
        dynamodb('MerchantPlatform', 'PutItem', cashbox_write + request_keys),
        {
            'Effect': 'Allow', 'Action': 'cognito-idp:AdminGetUser',
            'Resource': [sub('arn:${AWS::Partition}:cognito-idp:${AWS::Region}:${AWS::AccountId}:userpool/'+runtime['environment'][name])
                         for name in ('DRIVER_USER_POOL_ID','ADMIN_USER_POOL_ID')],
        },
        {
            'Effect':'Allow','Action':['logs:CreateLogStream','logs:PutLogEvents'],
            'Resource':sub('arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/aws/lambda/'+NAME+':*'),
        },
    ])
    role = {
        'AssumeRolePolicyDocument': {'Version':'2012-10-17','Statement':[{
            'Effect':'Allow','Principal':{'Service':'lambda.amazonaws.com'},'Action':'sts:AssumeRole'}]},
        'Policies': [{'PolicyName':'DriverCashPayout','PolicyDocument':{'Version':'2012-10-17','Statement':operations}}],
    }
    environment = {**runtime['environment'], 'OFFER_JOURNEY_TABLE':'wizz-production-OfferJourney',
                   'DRIVER_CASH_PAYOUT_ENABLED': {'Ref':'DriverCashPayoutEnabled'}}
    template['Resources'] = {
        'Log': {'Type':'AWS::Logs::LogGroup','DeletionPolicy':'Retain','UpdateReplacePolicy':'Retain',
                'Properties':{'LogGroupName':'/aws/lambda/'+NAME,'RetentionInDays':90}},
        'Role': {'Type':'AWS::IAM::Role','Properties':role},
        'Function': {'Type':'AWS::Lambda::Function','Properties':{
            'FunctionName':NAME,'Role':{'Fn::GetAtt':['Role','Arn']},'Runtime':'nodejs22.x',
            'Handler':'index.handler','MemorySize':512,'Timeout':27,
            'LoggingConfig':{'LogGroup':{'Ref':'Log'}},
            'Environment':{'Variables':environment},
            'Code':{'S3Bucket':'wizz-production-artifacts-746727375268-us-east-1',
                    'S3Key':{'Ref':'ArtifactKey'},'S3ObjectVersion':{'Ref':'ArtifactVersion'}},
        }},
    }
    for resource in template['Resources'].values():
        resource['Condition'] = 'IsProductionAccount'
    return template


def package(output):
    entry = ROOT/'driver-cash-payout/index.cjs'
    bundler = REPO/'backend/wallet-service/node_modules/.bin/esbuild'
    code = subprocess.check_output([str(bundler), str(entry), '--bundle','--platform=node',
                                    '--target=node22','--keep-names'], cwd=REPO)
    artifact = output/'driver-cash-payout.zip'
    with ZipFile(artifact, 'w') as archive:
        archive.writestr(ZipInfo('index.js', (2026, 1, 1, 0, 0, 0)), code, compress_type=ZIP_DEFLATED)
    return hashlib.sha256(artifact.read_bytes()).hexdigest()


if __name__ == '__main__':
    output = Path(sys.argv[1]).resolve()
    output.mkdir(parents=True, exist_ok=True)
    (output/'driver-cash-payout.template.json').write_text(json.dumps(build(), indent=2)+'\n')
    print(package(output))


def attach_gateway(template, actor):
    """Add one exact payout route to an existing production gateway."""
    if actor not in ('driver', 'staff'):
        raise ValueError('Invalid payout actor')
    resources = template['Resources']
    stage = resources['Stage']['Properties']
    assert stage['StageName'] == 'production' and stage['RestApiId'] == {'Ref':'Api'}
    previous = stage['DeploymentId']['Ref']
    parent = 'DriverResource' if actor == 'driver' else 'StaffResource'
    assert resources[parent]['Properties']['PathPart'] == actor
    part = 'cash-payouts' if actor == 'driver' else 'driver-cash-payouts'
    function = sub('arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:'+NAME)
    def add(name, kind, properties, **extra):
        if name in resources:
            raise ValueError('Payout resource already exists: '+name)
        resources[name] = {'Type':kind,'Condition':'IsProductionAccount','Properties':properties,**extra}
    add('DriverCashPayoutResource','AWS::ApiGateway::Resource',
        {'RestApiId':{'Ref':'Api'},'ParentId':{'Ref':parent},'PathPart':part})
    add('DriverCashPayoutMethod','AWS::ApiGateway::Method',
        {'RestApiId':{'Ref':'Api'},'ResourceId':{'Ref':'DriverCashPayoutResource'},'HttpMethod':'POST',
         'AuthorizationType':'NONE','Integration':{'Type':'AWS_PROXY','IntegrationHttpMethod':'POST',
          'Uri':sub('arn:${AWS::Partition}:apigateway:${AWS::Region}:lambda:path/2015-03-31/functions/'
                    +function['Fn::Sub']+'/invocations')}})
    add('DriverCashPayoutInvoke','AWS::Lambda::Permission',
        {'FunctionName':function,'Action':'lambda:InvokeFunction','Principal':'apigateway.amazonaws.com',
         'SourceAccount':{'Ref':'AWS::AccountId'},
         'SourceArn':sub('arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/production/POST/'+actor+'/'+part)})
    prior = resources[previous].get('DependsOn', [])
    prior = [prior] if isinstance(prior,str) else prior
    deploy = 'DriverCashPayoutDeployment'
    add(deploy,'AWS::ApiGateway::Deployment',{'RestApiId':{'Ref':'Api'}},
        DependsOn=list(dict.fromkeys([*prior,'DriverCashPayoutMethod','DriverCashPayoutInvoke'])))
    stage['DeploymentId'] = {'Ref': deploy}
    return template
