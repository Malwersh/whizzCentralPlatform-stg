"""Package the staging reconciliation reader with an isolated production read role."""
import json
import subprocess
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

import prepare_driver_cash_payout as payout
from prepare_order_financial_runtime import dynamodb

NAME = 'wizz-production-wallet-reconciliation'
ROUTE = 'wallet-reconciliation'


def build():
    template = payout.build()
    template['Description'] = 'Read-only production reconciliation for globally authorized finance staff.'
    del template['Parameters']['DriverCashPayoutEnabled']
    template['Parameters']['ArtifactKey']['AllowedPattern'] = r'wallet-reconciliation/[a-f0-9]{64}[.]zip'
    resources = template['Resources']
    resources['Log']['Properties']['LogGroupName'] = '/aws/lambda/' + NAME
    function = resources['Function']['Properties']
    function['FunctionName'] = NAME
    del function['Environment']['Variables']['DRIVER_CASH_PAYOUT_ENABLED']
    original = resources['Role']['Properties']['Policies'][0]['PolicyDocument']['Statement']
    logs = original[-1]
    logs['Resource']['Fn::Sub'] = logs['Resource']['Fn::Sub'].replace(payout.NAME, NAME)
    identity = original[-2]
    identity['Resource'] = identity['Resource'][-1:]
    resources['Role']['Properties']['Policies'] = [{
        'PolicyName': 'WalletReconciliationRead',
        'PolicyDocument': {'Version': '2012-10-17', 'Statement': [
            logs, identity, dynamodb('PlatformStaff', 'GetItem', ('EMPLOYEE#*',)),
            dynamodb('MerchantPlatform', 'GetItem', ('DRIVER_PAYOUT#*',)),
            *(dynamodb(table, 'Scan') for table in ('Wallets', 'Holds', 'LedgerEntries')),
        ]},
    }]
    return template


def attach_gateway(template):
    resources = template['Resources']
    previous = resources['Stage']['Properties']['DeploymentId']['Ref']
    resource, method, invoke, deployment = ('WalletReconciliation' + x for x in ('Resource','Method','Invoke','Deployment'))
    sub = payout.sub
    function = 'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:' + NAME
    additions = {
        resource: ('Resource', {'RestApiId':{'Ref':'Api'},'ParentId':{'Ref':'StaffResource'},'PathPart':ROUTE}),
        method: ('Method', {'RestApiId':{'Ref':'Api'},'ResourceId':{'Ref':resource},'HttpMethod':'GET',
            'AuthorizationType':'NONE','Integration':{'Type':'AWS_PROXY','IntegrationHttpMethod':'POST',
            'Uri':sub('arn:${AWS::Partition}:apigateway:${AWS::Region}:lambda:path/2015-03-31/functions/'+function+'/invocations')}}),
        invoke: ('Permission', {'FunctionName':sub(function),'Action':'lambda:InvokeFunction',
            'Principal':'apigateway.amazonaws.com','SourceAccount':{'Ref':'AWS::AccountId'},
            'SourceArn':sub('arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/production/GET/staff/'+ROUTE)}),
        deployment: ('Deployment', {'RestApiId':{'Ref':'Api'}}),
    }
    for name,(kind,props) in additions.items():
        if name in resources:
            raise ValueError('Resource already exists: '+name)
        domain = 'Lambda' if kind == 'Permission' else 'ApiGateway'
        resources[name] = {'Type':f'AWS::{domain}::{kind}','Condition':'IsProductionAccount','Properties':props}
    prior = resources[previous].get('DependsOn', [])
    resources[deployment]['DependsOn'] = [*([prior] if isinstance(prior,str) else prior),method,invoke]
    resources['Stage']['Properties']['DeploymentId'] = {'Ref':deployment}


if __name__ == '__main__':
    out = Path(sys.argv[1]).resolve()
    out.mkdir(parents=True, exist_ok=True)
    (out/'runtime.json').write_text(json.dumps(build(),separators=(',',':')))
    code = subprocess.check_output([
        str(payout.REPO/'backend/wallet-service/node_modules/.bin/esbuild'),
        str(payout.ROOT/'wallet-reconciliation.cjs'),'--bundle','--platform=node','--target=node22',
    ],cwd=payout.REPO)
    with ZipFile(out/'runtime.zip','w',ZIP_DEFLATED) as archive:
        archive.writestr('index.js',code)
