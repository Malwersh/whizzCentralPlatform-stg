"""Bind the tested branch-device transfer routes to the production account."""
import copy
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
ACCOUNT = '746727375268'
SOURCE = ROOT / 'backend/wallet-service/template.device-transfers.json'
SECRET = r'arn:aws:secretsmanager:us-east-1:746727375268:secret:wizz/production/(?:merchant/otp|finance/transfer-otp)-[A-Za-z0-9]{6}'

def build():
    reference = json.loads(SOURCE.read_text())['Resources']
    identity = json.loads((Path(__file__).parent / 'wallet-identity-bindings.json').read_text())['identities']
    ref = lambda name: {'Ref': name}
    sub = lambda value: {'Fn::Sub': value}
    attr = lambda name, key: {'Fn::GetAtt': [name, key]}
    template = {
        'AWSTemplateFormatVersion': '2010-09-09',
        'Description': 'Production branch-device wallet transfers using the staging route contract.',
        'Parameters': {
            'ArtifactKey': {'Type': 'String', 'AllowedPattern': r'merchant-device-transfers/[a-f0-9]{64}[.]zip'},
            'ArtifactVersion': {'Type': 'String', 'MinLength': 1},
            'TransferOtpSecretArn': {'Type': 'String', 'AllowedPattern': SECRET},
        },
        'Conditions': {'IsProductionAccount': {'Fn::And': [
            {'Fn::Equals': [ref('AWS::AccountId'), ACCOUNT]},
            {'Fn::Equals': [ref('AWS::Region'), 'us-east-1']},
        ]}},
        'Resources': {},
    }
    r = template['Resources']
    def add(key, kind, properties, **extra):
        r[key] = dict(Type=kind, Condition='IsProductionAccount', Properties=properties, **extra)

    function = 'MerchantDeviceFinanceFunction'
    name = 'production-merchant-device-transfers'
    role = copy.deepcopy(reference['MerchantDeviceTransferRole']['Properties'])
    role['RoleName'] = name + '-role'
    alias = {
        'staging-MerchantPlatform': 'wizz-production-MerchantPlatform',
        'staging-PlatformStaff': 'wizz-production-PlatformStaff',
        'staging-AccountDeletion': 'wizz-production-AccountDeletion',
        'WhizzMerchants_Businesses': 'wizz-production-Merchants',
        'WhizzDrivers_staging': 'wizz-production-Drivers',
        '${Environment}': 'production',
        'us-east-1_gtCR3ndzT': identity['merchant']['poolId'],
        'us-east-1_TpyyrVkEE': identity['customer']['poolId'],
    }
    for table in ('Wallets', 'Ledger', 'IdempotencyKeys', 'WalletNotifications', 'AuditLog'):
        alias['${'+table+'TableName}'] = 'wizz-production-' + ('LedgerEntries' if table == 'Ledger' else table)
    for policy in role['Policies']:
        statements = []
        for existing in policy['PolicyDocument']['Statement']:
            statement = copy.deepcopy(existing)
            resource = statement['Resource']
            if isinstance(resource, str):
                assert statement['Action'] == 'secretsmanager:GetSecretValue'
                statement['Resource'] = ref('TransferOtpSecretArn')
            else:
                value = resource['Fn::Sub']
                for old, new in alias.items():
                    value = value.replace(old, new)
                if ':table/' in value:
                    assert ':table/wizz-production-' in value, value
                statement['Resource'] = sub(value)
            actions = statement['Action'] if isinstance(statement['Action'], list) else [statement['Action']]
            writes = [a for a in actions if a in ('dynamodb:PutItem', 'dynamodb:UpdateItem')]
            other = [a for a in actions if a not in writes]
            if other:
                statements.append({**statement, 'Action': other})
            if writes:
                scoped = copy.deepcopy(statement)
                scoped['Action'] = writes
                scoped.setdefault('Condition', {}).setdefault('StringEquals', {})['dynamodb:EnclosingOperation'] = 'TransactWriteItems'
                statements.append(scoped)
        policy['PolicyDocument']['Statement'] = statements
    add('MerchantDeviceTransferRole', 'AWS::IAM::Role', role)
    add('TransferLogGroup', 'AWS::Logs::LogGroup',
        {'LogGroupName': '/aws/lambda/' + name, 'RetentionInDays': 90},
        DeletionPolicy='Retain', UpdateReplacePolicy='Retain')
    env = {key: 'wizz-production-' + table for key, table in {
        'WALLETS_TABLE':'Wallets', 'LEDGER_TABLE':'LedgerEntries', 'HOLDS_TABLE':'Holds',
        'TOPUP_REQUESTS_TABLE':'TopupRequests', 'AUDIT_LOG_TABLE':'AuditLog',
        'IDEMPOTENCY_KEYS_TABLE':'IdempotencyKeys', 'MERCHANTS_TABLE':'Merchants',
        'DRIVERS_TABLE':'Drivers', 'WALLET_NOTIFICATIONS_TABLE':'WalletNotifications',
    }.items()}
    env.update(ENVIRONMENT='production', PLATFORM_ENVIRONMENT='production',
        MERCHANT_STAFF_PERMISSION_MODE='CENTRAL', PRODUCTION_DEVICE_TRANSFERS_ENABLED='true',
        MERCHANT_USER_POOL_ID=identity['merchant']['poolId'], CUSTOMER_USER_POOL_ID=identity['customer']['poolId'],
        TRANSFER_OTP_SECRET_ARN=ref('TransferOtpSecretArn'))
    add(function, 'AWS::Lambda::Function', {
        'FunctionName':name, 'Code':{'S3Bucket':'wizz-production-artifacts-746727375268-us-east-1',
        'S3Key':ref('ArtifactKey'), 'S3ObjectVersion':ref('ArtifactVersion')},
        'Handler':'index.handler', 'Timeout':27, 'MemorySize':256, 'Runtime':'nodejs22.x',
        'Role':attr('MerchantDeviceTransferRole','Arn'), 'Environment':{'Variables':env},
    }, DependsOn='TransferLogGroup')
    add('Api','AWS::ApiGateway::RestApi',{'Name':name,'EndpointConfiguration':{'Types':['REGIONAL']}})
    add('Authorizer','AWS::ApiGateway::Authorizer',{
        'RestApiId':ref('Api'),'Name':'ProductionBranchDevice','Type':'TOKEN',
        'IdentitySource':'method.request.header.Authorization','AuthorizerResultTtlInSeconds':0,
        'AuthorizerUri':sub('arn:${AWS::Partition}:apigateway:${AWS::Region}:lambda:path/2015-03-31/functions/${MerchantDeviceFinanceFunction.Arn}/invocations'),
    })
    for logical, segment, parent in [('Wallet','wallet',attr('Api','RootResourceId')),('BranchDevice','branch-device',ref('Wallet'))]:
        add(logical,'AWS::ApiGateway::Resource',{'RestApiId':ref('Api'),'ParentId':parent,'PathPart':segment})
    for logical, resource in reference.items():
        if logical not in ('TransferRoot','TransferOtpRoot') and not logical.startswith('TransferRoute'):
            continue
        props = copy.deepcopy(resource['Properties'])
        props['RestApiId'] = ref('Api')
        if logical == 'TransferRoot':
            props['ParentId'] = ref('BranchDevice')
        if 'AuthorizerId' in props:
            props['AuthorizerId'] = ref('Authorizer')
        add(logical, resource['Type'], props)
    for key, suffix in [('AuthorizerInvoke','authorizers/${Authorizer}'),
                        ('ReadInvoke','production/GET/wallet/branch-device/transfers/*'),
                        ('WriteInvoke','production/POST/wallet/branch-device/transfers/*')]:
        add(key,'AWS::Lambda::Permission',{'Action':'lambda:InvokeFunction','FunctionName':ref(function),
            'Principal':'apigateway.amazonaws.com','SourceAccount':ref('AWS::AccountId'),
            'SourceArn':sub('arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/'+suffix)})
    add('Deployment','AWS::ApiGateway::Deployment',{'RestApiId':ref('Api')},
        DependsOn=[k for k,v in r.items() if v['Type'] in ('AWS::ApiGateway::Method','AWS::Lambda::Permission')])
    add('Stage','AWS::ApiGateway::Stage',{'RestApiId':ref('Api'),'StageName':'production','DeploymentId':ref('Deployment'),
        'MethodSettings':[{'ResourcePath':'/*','HttpMethod':'*','DataTraceEnabled':False,
                           'ThrottlingBurstLimit':10,'ThrottlingRateLimit':5}]})
    template['Outputs'] = {'BaseUrl':{'Condition':'IsProductionAccount',
        'Value':sub('https://${Api}.execute-api.${AWS::Region}.${AWS::URLSuffix}/production')}}
    return template

if __name__ == '__main__':
    Path(sys.argv[1]).write_text(json.dumps(build(), separators=(',', ':'))+'\n')
