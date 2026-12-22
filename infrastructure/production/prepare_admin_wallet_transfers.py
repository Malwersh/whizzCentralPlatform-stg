"""Package the staging administrative transfer operations with production bindings."""
import json
import subprocess
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

import prepare_driver_cash_payout as payout
import prepare_wallet_reconciliation as reconciliation
from prepare_order_financial_runtime import dynamodb

NAME = 'wizz-production-admin-wallet-transfers'


def build():
    template = reconciliation.build()
    template['Description'] = 'Administrative transfer API with a production-only execution switch.'
    params = template['Parameters']
    params['ArtifactKey']['AllowedPattern'] = r'admin-wallet-transfers/[a-f0-9]{64}[.]zip'
    params['ExecutionEnabled'] = {'Type':'String','Default':'false','AllowedValues':['true','false']}
    resources = template['Resources']
    resources['Log']['Properties']['LogGroupName'] = '/aws/lambda/' + NAME
    function = resources['Function']['Properties']
    function['FunctionName'] = NAME
    function['Environment']['Variables']['ADMIN_WALLET_TRANSFERS_ENABLED'] = {'Ref':'ExecutionEnabled'}
    identities = ('WALLET#PLATFORM','WALLET#DRIVER#*','WALLET#CUSTOMER#*','WALLET#MERCHANT#*')
    previous = resources['Role']['Properties']['Policies'][0]
    logs, cognito, staff, *_ = previous['PolicyDocument']['Statement']
    logs['Resource']['Fn::Sub'] = logs['Resource']['Fn::Sub'].replace(reconciliation.NAME,NAME)
    previous['PolicyName'] = 'AdminWalletTransferRecords'
    previous['PolicyDocument']['Statement'] = [
        logs, cognito, staff, dynamodb('IdempotencyKeys','Scan'),
        dynamodb('IdempotencyKeys','GetItem',('CONFIG#TRANSFERS','TRANSFER#*')),
    ]
    template['Conditions']['ExecutionEnabled'] = {'Fn::Equals':[{'Ref':'ExecutionEnabled'},'true']}
    resources['ExecutionPolicy'] = {
        'Type':'AWS::IAM::Policy','Condition':'ExecutionEnabled','Properties':{
            'PolicyName':'AdminWalletTransferExecution','Roles':[{'Ref':'Role'}],
            'PolicyDocument':{'Version':'2012-10-17','Statement':[
                dynamodb('IdempotencyKeys','ConditionCheckItem',('CONFIG#TRANSFERS',)),
                dynamodb('IdempotencyKeys','PutItem',('TRANSFER#*',)),
                dynamodb('IdempotencyKeys','UpdateItem',('TRANSFER#*','TRANSFER_DAILY#WALLET#PLATFORM#*')),
                dynamodb('Wallets','GetItem',identities),dynamodb('Wallets','UpdateItem',identities),
                dynamodb('LedgerEntries','PutItem',identities),
                dynamodb('PlatformStaff','ConditionCheckItem',('EMPLOYEE#*',)),
                dynamodb('Merchants','GetItem'),dynamodb('AuditLog','PutItem',('date#????????',)),
                dynamodb('WalletNotifications','PutItem',('TRANSFER#*#received',)),
            ]},
        },
    }
    return template


def attach_gateway(template):
    resources = template['Resources']
    stage = resources['Stage']['Properties']
    assert stage['StageName'] == 'production' and resources['StaffResource']['Properties']['PathPart'] == 'staff'
    prior = resources[stage['DeploymentId']['Ref']].get('DependsOn', [])
    depends = [prior] if isinstance(prior,str) else list(prior)
    sub = payout.sub
    function = 'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:' + NAME

    def add(name, kind, properties):
        if name in resources:
            raise ValueError('Resource already exists: ' + name)
        resources[name] = {'Type':kind,'Condition':'IsProductionAccount','Properties':properties}
        return {'Ref':name}

    api = {'Ref':'Api'}
    root = add('AdminWalletTransfersResource','AWS::ApiGateway::Resource',
               {'RestApiId':api,'ParentId':{'Ref':'StaffResource'},'PathPart':'wallet-transfers'})
    approve = add('AdminWalletTransferApprovalResource','AWS::ApiGateway::Resource',
                  {'RestApiId':api,'ParentId':root,'PathPart':'approve'})
    for action, verb, resource, path in [
        ('List','GET',root,'/staff/wallet-transfers'),
        ('Request','POST',root,'/staff/wallet-transfers'),
        ('Approve','POST',approve,'/staff/wallet-transfers/approve'),
    ]:
        method = 'AdminWalletTransfer'+action
        invoke = method+'Invoke'
        add(method,'AWS::ApiGateway::Method',{'RestApiId':api,'ResourceId':resource,'HttpMethod':verb,
            'AuthorizationType':'NONE','Integration':{
                'Type':'AWS_PROXY','IntegrationHttpMethod':'POST',
                'Uri':sub('arn:${AWS::Partition}:apigateway:${AWS::Region}:lambda:path/2015-03-31/functions/'+function+'/invocations'),
            }})
        add(invoke,'AWS::Lambda::Permission',{'FunctionName':sub(function),'Action':'lambda:InvokeFunction',
            'Principal':'apigateway.amazonaws.com','SourceAccount':{'Ref':'AWS::AccountId'},
            'SourceArn':sub('arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/production/'+verb+path)})
        depends.extend([method,invoke])
    name = 'AdminWalletTransferDeployment'
    stage['DeploymentId'] = add(name,'AWS::ApiGateway::Deployment',{'RestApiId':api})
    resources[name]['DependsOn'] = depends


if __name__ == '__main__':
    out = Path(sys.argv[1]).resolve()
    out.mkdir(parents=True, exist_ok=True)
    (out/'runtime.json').write_text(json.dumps(build(),separators=(',',':')))
    code = subprocess.check_output([
        str(payout.REPO/'backend/wallet-service/node_modules/.bin/esbuild'),
        str(payout.ROOT/'admin-wallet-transfers.cjs'),'--bundle','--platform=node','--target=node22',
    ],cwd=payout.REPO)
    with ZipFile(out/'runtime.zip','w',ZIP_DEFLATED) as archive:
        archive.writestr('index.js',code)
