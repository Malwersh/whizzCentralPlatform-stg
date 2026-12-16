"""Package the production customer order status worker."""
import json
import os
from pathlib import Path
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

REPO = Path(__file__).resolve().parents[2]
NAME = 'wizz-production-customer-order-notices'
ACCOUNT = '746727375268'
REGION = 'us-east-1'
BUCKET = f'wizz-production-artifacts-{ACCOUNT}-{REGION}'


def template():
    def allow(actions, resources):
        return dict(Effect='Allow', Action=actions, Resource=resources)

    def table(name):
        return f'arn:aws:dynamodb:{REGION}:{ACCOUNT}:table/wizz-production-{name}'

    def ref(k):
        return {'Ref': k}

    log = '/aws/lambda/' + NAME
    role = {
        'AssumeRolePolicyDocument': {'Version':'2012-10-17','Statement':[
            {'Effect':'Allow','Action':'sts:AssumeRole','Principal':{'Service':'lambda.amazonaws.com'}}]},
        'Policies': [{'PolicyName':'OrderNotices','PolicyDocument':{'Version':'2012-10-17','Statement':[
            allow(['logs:CreateLogStream','logs:PutLogEvents'],f'arn:aws:logs:{REGION}:{ACCOUNT}:log-group:{log}:*'),
            allow('dynamodb:GetItem',[table(n) for n in ('Orders','Customers','AccountDeletion','PushDeviceTokens')]),
            allow('dynamodb:Query',table('PushDeviceTokens/index/SubjectIdIndex')),
            {**allow('dynamodb:PutItem',table('WalletNotifications')),
             'Condition':{'ForAllValues:StringLike':{'dynamodb:LeadingKeys':['CN:*']}}},
            allow('secretsmanager:GetSecretValue',ref('FirebaseSecretArn')),
        ]}}],
    }
    return {
        'AWSTemplateFormatVersion':'2010-09-09',
        'Parameters':{k:{'Type':'String'} for k in ('ArtifactKey','ArtifactVersion','FirebaseSecretArn','FirebaseServiceAccount')},
        'Resources': {
            'Logs':{'Type':'AWS::Logs::LogGroup','Properties':{'LogGroupName':log,'RetentionInDays':30}},
            'Role':{'Type':'AWS::IAM::Role','Properties':role},
            'Worker':{'Type':'AWS::Lambda::Function','Properties':{
                'FunctionName':NAME,'Runtime':'nodejs22.x','Handler':'index.handler','Timeout':40,'MemorySize':512,
                'Role':{'Fn::GetAtt':['Role','Arn']},'LoggingConfig':{'LogGroup':ref('Logs')},
                'Code':{'S3Bucket':BUCKET,'S3Key':ref('ArtifactKey'),'S3ObjectVersion':ref('ArtifactVersion')},
                'Environment':{'Variables':{'ENVIRONMENT':'production','FIREBASE_ADMIN_SA_SECRET_ID':ref('FirebaseSecretArn'),
                    'FIREBASE_PRODUCTION_PROJECT_ID':'wizz-business-app','FIREBASE_PRODUCTION_SERVICE_ACCOUNT_EMAIL':ref('FirebaseServiceAccount')}},
            }},
        },
    }


if __name__ == '__main__':
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    modules=REPO/'backend/wallet-service/node_modules'
    code=subprocess.check_output([str(modules/'.bin/esbuild'),'infrastructure/production/customer-order-notices.cjs',
        '--bundle','--platform=node','--target=node22','--format=cjs','--log-level=error','--external:@aws-sdk/*'],
        cwd=REPO,env={**os.environ,'NODE_PATH':str(modules)})
    with ZipFile(out/'order-notices.zip','w') as archive:
        archive.writestr(ZipInfo('index.js',(2026,1,1,0,0,0)),code,compress_type=ZIP_DEFLATED)
    (out/'template.json').write_text(json.dumps(template(),indent=2)+'\n')
