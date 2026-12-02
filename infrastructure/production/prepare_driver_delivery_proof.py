"""Deploy the staging delivery-proof handler on production-only storage."""
import json
import subprocess
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

import prepare_driver_cash_payout as payout
import prepare_wallet_reconciliation as reconciliation
from prepare_order_financial_runtime import dynamodb

NAME = 'wizz-production-driver-delivery-proof'
BUCKET = 'wizz-production-driver-documents-746727375268-us-east-1'


def build():
    template = reconciliation.build()
    template['Description'] = 'Private authenticated production delivery proof'
    template['Parameters']['ArtifactKey']['AllowedPattern'] = r'driver-delivery-proof/[a-f0-9]{64}[.]zip'
    resources = template['Resources']
    resources['Log']['Properties']['LogGroupName'] = '/aws/lambda/' + NAME
    resources['Function']['Properties']['FunctionName'] = NAME
    policy = resources['Role']['Properties']['Policies'][0]
    logs = policy['PolicyDocument']['Statement'][0]
    logs['Resource']['Fn::Sub'] = logs['Resource']['Fn::Sub'].replace(reconciliation.NAME, NAME)
    env = resources['Function']['Properties']['Environment']['Variables']
    policy['PolicyName'] = 'ProductionDriverDeliveryProof'
    policy['PolicyDocument']['Statement'] = [
        logs,
        {'Effect':'Allow','Action':'cognito-idp:AdminGetUser','Resource':payout.sub(
            'arn:${AWS::Partition}:cognito-idp:${AWS::Region}:${AWS::AccountId}:userpool/'+env['DRIVER_USER_POOL_ID'])},
        dynamodb('Orders','GetItem',('ORDER#*',)),
        dynamodb('Orders','UpdateItem',('ORDER#*',)),
        dynamodb('AccountDeletion','GetItem',('ACCOUNT_LIFECYCLE#DRIVER#*',)),
        dynamodb('AccountDeletion','ConditionCheckItem',('ACCOUNT_LIFECYCLE#DRIVER#*',)),
        dynamodb('AccountDeletion','PutItem',('ACCOUNT_OPERATION#DRIVER#*',)),
        dynamodb('AccountDeletion','DeleteItem',('ACCOUNT_OPERATION#DRIVER#*',)),
        {'Effect':'Allow','Action':['s3:PutObject','s3:GetObject'],
         'Resource':payout.sub('arn:${AWS::Partition}:s3:::'+BUCKET+'/drivers/*/delivery-proof/*')},
    ]
    policy['PolicyDocument']['Statement'][-2]['Condition'].pop('StringEquals')
    return template


def attach_gateway(template):
    resources = template['Resources']
    stage = resources['Stage']['Properties']
    assert stage['StageName']=='production'

    def child(parent, part):
        names = [name for name,item in resources.items() if item['Type']=='AWS::ApiGateway::Resource'
                 and item['Properties'].get('PathPart')==part and item['Properties'].get('ParentId')==parent]
        assert len(names)==1,(part,names)
        return {'Ref':names[0]}

    def add(name, kind, props):
        assert name not in resources,name
        resources[name]={'Type':kind,'Condition':'IsProductionAccount','Properties':props}
        return {'Ref':name}

    api = {'Ref':'Api'}
    orders = child(child({'Fn::GetAtt':['Api','RootResourceId']},'driver'),'orders')
    order = child(orders,'{orderId}')
    root = add('DeliveryProofResource','AWS::ApiGateway::Resource',{'RestApiId':api,'ParentId':order,'PathPart':'delivery-proof'})
    detail = add('DeliveryProofDetailResource','AWS::ApiGateway::Resource',{'RestApiId':api,'ParentId':root,'PathPart':'{proofId}'})
    previous = resources[stage['DeploymentId']['Ref']].get('DependsOn',[])
    depends = [previous] if isinstance(previous,str) else list(previous)
    function = 'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:'+NAME
    sub = payout.sub
    for label,verb,resource,suffix in [('List','GET',root,''),('Upload','POST',root,''),('View','GET',detail,'/*')]:
        method='DeliveryProof'+label
        invoke=method+'Invoke'
        add(method,'AWS::ApiGateway::Method',{'RestApiId':api,'ResourceId':resource,'HttpMethod':verb,'AuthorizationType':'NONE',
            'Integration':{'Type':'AWS_PROXY','IntegrationHttpMethod':'POST','Uri':sub(
                'arn:${AWS::Partition}:apigateway:${AWS::Region}:lambda:path/2015-03-31/functions/'+function+'/invocations')}})
        add(invoke,'AWS::Lambda::Permission',{'FunctionName':sub(function),'Action':'lambda:InvokeFunction',
            'Principal':'apigateway.amazonaws.com','SourceAccount':{'Ref':'AWS::AccountId'},'SourceArn':sub(
                'arn:${AWS::Partition}:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/production/'+verb+'/driver/orders/*/delivery-proof'+suffix)})
        depends.extend([method,invoke])
    deployment='DriverDeliveryProofDeployment'
    stage['DeploymentId']=add(deployment,'AWS::ApiGateway::Deployment',{'RestApiId':api})
    resources[deployment]['DependsOn']=depends


if __name__=='__main__':
    out=Path(sys.argv[1]).resolve()
    out.mkdir(parents=True,exist_ok=True)
    (out/'runtime.json').write_text(json.dumps(build(),separators=(',',':')))
    code=subprocess.check_output([str(payout.REPO/'backend/wallet-service/node_modules/.bin/esbuild'),
        str(payout.ROOT/'driver-delivery-proof.cjs'),'--bundle','--platform=node','--target=node22',
        '--external:@aws-sdk/*'],cwd=payout.REPO)
    with ZipFile(out/'runtime.zip','w',ZIP_DEFLATED) as archive:
        archive.writestr('index.js',code)
