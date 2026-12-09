"""Package the staging Live Activity handlers with production-only resources."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[2]
ACCOUNT = '746727375268'
REGION = 'us-east-1'
BUCKET = f'wizz-production-artifacts-{ACCOUNT}-{REGION}'
NAME = 'wizz-production-live-activity'

def template():
    def ref(key):
        return {'Ref': key}

    def attr(key, name):
        return {'Fn::GetAtt': [key, name]}

    def allow(actions, resources):
        return {'Effect': 'Allow', 'Action': actions, 'Resource': resources}

    resources = {}

    def add(key, kind, **properties):
        resources[key] = {'Type': kind, 'Properties': properties}

    add('Tokens', 'AWS::DynamoDB::Table', TableName=NAME, BillingMode='PAY_PER_REQUEST',
        AttributeDefinitions=[{'AttributeName': k, 'AttributeType': 'S'} for k in ('pk', 'sk')],
        KeySchema=[{'AttributeName': 'pk', 'KeyType': 'HASH'}, {'AttributeName': 'sk', 'KeyType': 'RANGE'}],
        TimeToLiveSpecification={'AttributeName': 'ttl', 'Enabled': True},
        SSESpecification={'SSEEnabled': True}, DeletionProtectionEnabled=True)
    resources['Tokens'].update(DeletionPolicy='Retain', UpdateReplacePolicy='Retain')
    add('Api', 'AWS::ApiGatewayV2::Api', Name=NAME, ProtocolType='HTTP')
    add('Stage', 'AWS::ApiGatewayV2::Stage', ApiId=ref('Api'), StageName='production', AutoDeploy=True,
        DefaultRouteSettings={'ThrottlingBurstLimit': 60, 'ThrottlingRateLimit': 30})
    customer = json.loads((ROOT/'infrastructure/production/wallet-identity-bindings.json').read_text())['identities']['customer']
    prefix = f'arn:aws:dynamodb:{REGION}:{ACCOUNT}:table/wizz-production-'
    for logical in ('Register', 'Update', 'End', 'Worker'):
        name = NAME + '-' + logical.lower()
        log = '/aws/lambda/' + name
        add(logical+'Logs', 'AWS::Logs::LogGroup', LogGroupName=log, RetentionInDays=30)
        permissions = [
            allow(['logs:CreateLogStream', 'logs:PutLogEvents'], f'arn:aws:logs:{REGION}:{ACCOUNT}:log-group:{log}:*'),
            allow('dynamodb:GetItem', [prefix + key for key in ('Orders', 'Customers', 'AccountDeletion')]),
        ]
        env = {'ENVIRONMENT':'production', 'LIVE_ACTIVITIES_TABLE':ref('Tokens'),
               'USERS_USER_POOL_ID':customer['poolId'], 'USERS_CLIENT_ID':customer['clientId']}
        if logical == 'Register':
            permissions.extend([
                allow('dynamodb:PutItem', attr('Tokens','Arn')),
                allow('dynamodb:ConditionCheckItem', [prefix + key for key in ('Orders', 'Customers', 'AccountDeletion')]),
            ])
        else:
            permissions.extend([
                allow(['dynamodb:Query', 'dynamodb:DeleteItem'], attr('Tokens','Arn')),
                allow('secretsmanager:GetSecretValue', ref('ApnsSecretArn')),
            ])
            env.update(APNS_AUTH_KEY_SECRET_ID=ref('ApnsSecretArn'), APNS_PRODUCTION_TEAM_ID=ref('ApnsTeamId'),
                       LIVE_ACTIVITY_BUNDLE_ID='com.wiz.wizuserapp')
        add(logical+'Role', 'AWS::IAM::Role',
            AssumeRolePolicyDocument={'Version':'2012-10-17','Statement':[
                {'Effect':'Allow','Principal':{'Service':'lambda.amazonaws.com'},'Action':'sts:AssumeRole'}]},
            Policies=[{'PolicyName':'LiveActivity','PolicyDocument':{'Version':'2012-10-17','Statement':permissions}}])
        add(logical, 'AWS::Lambda::Function', FunctionName=name, Runtime='nodejs22.x',
            Handler='index.'+logical.lower(), Role=attr(logical+'Role','Arn'), Timeout=20, MemorySize=256,
            Code={'S3Bucket':BUCKET,'S3Key':ref('ArtifactKey'),'S3ObjectVersion':ref('ArtifactVersion')},
            Environment={'Variables':env}, LoggingConfig={'LogGroup':ref(logical+'Logs')})
        if logical == 'Worker':
            continue
        path = '/live-activity/register' if logical == 'Register' else '/live-activity/push/'+logical.lower()
        add(logical+'Integration', 'AWS::ApiGatewayV2::Integration', ApiId=ref('Api'),
            IntegrationType='AWS_PROXY', IntegrationUri=attr(logical,'Arn'), PayloadFormatVersion='1.0')
        add(logical+'Route', 'AWS::ApiGatewayV2::Route', ApiId=ref('Api'), RouteKey='POST '+path,
            Target={'Fn::Join':['',['integrations/', ref(logical+'Integration')]]})
        add(logical+'Invoke', 'AWS::Lambda::Permission', FunctionName=ref(logical),
            Action='lambda:InvokeFunction', Principal='apigateway.amazonaws.com', SourceAccount=ACCOUNT,
            SourceArn={'Fn::Sub':f'arn:aws:execute-api:{REGION}:{ACCOUNT}:${{Api}}/production/POST{path}'})
    return {'AWSTemplateFormatVersion':'2010-09-09',
            'Parameters':{k:{'Type':'String'} for k in ('ArtifactKey','ArtifactVersion','ApnsSecretArn','ApnsTeamId')},
            'Resources':resources,
            'Outputs':{'ApiUrl':{'Value':{'Fn::Sub':'https://${Api}.execute-api.us-east-1.amazonaws.com/production'}}}}

if __name__ == '__main__':
    out = Path(sys.argv[1]).resolve()
    out.mkdir(parents=True, exist_ok=True)
    entry = b"""exports.register = require('./backend/src/handlers/live-activity-register').register;
const push = require('./backend/src/handlers/live-activity-push');
exports.update = push.sendUpdate;
exports.end = push.sendEnd;
exports.worker = push.productionOrderEvent;
"""
    code = subprocess.check_output([str(ROOT/'backend/wallet-service/node_modules/.bin/esbuild'),
        '--sourcefile=live-activity.cjs', '--loader=js', '--bundle', '--platform=node',
        '--target=node22', '--external:@aws-sdk/*'], cwd=ROOT, input=entry)
    artifact = out/'live-activity.zip'
    with ZipFile(artifact,'w') as archive:
        archive.writestr(ZipInfo('index.js',(2026,1,1,0,0,0)), code, compress_type=ZIP_DEFLATED)
    (out/'template.json').write_text(json.dumps(template(),indent=2)+'\n')
    print(hashlib.sha256(artifact.read_bytes()).hexdigest())
