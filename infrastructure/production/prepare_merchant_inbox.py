"""Package the merchant inbox separately for each AWS account."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from prepare_customer_storefront import REPO, allow, attr, ref, sub

BINDINGS = {
    'staging': ('699561669180', 'wizz-regions-artifacts-staging-699561669180',
                'us-east-1_gtCR3ndzT', '4qabvh11nmghmf9fmc6e6ludd2',
                'WhizzMerchants_Businesses', 'staging'),
    'production': ('746727375268', 'wizz-production-artifacts-746727375268-us-east-1',
                   'us-east-1_2sKZ4fGbZ', '5l8ng11uudg146crop63926svq',
                   'wizz-production-Merchants', 'wizz-production'),
}


def build(stage):
    account, bucket, pool, client, branches, prefix = BINDINGS[stage]
    name = f'wizz-{stage}-merchant-inbox'
    log = f'/aws/lambda/{name}'
    route = 'merchant-notifications'
    resources = {}

    def add(name, kind, **props):
        resources[name] = {'Type': kind, 'Condition': 'CorrectAccount', 'Properties': props}

    def table(name):
        return sub('arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/' + name)

    def scoped_read(name, *keys):
        statement = allow('dynamodb:GetItem', table(name))
        statement['Condition'] = {
            'ForAllValues:StringLike': {'dynamodb:LeadingKeys': list(keys)},
            'Null': {'dynamodb:LeadingKeys': 'false'},
        }
        return statement

    add('Inbox', 'AWS::DynamoDB::Table', TableName=f'{prefix}-MerchantInbox',
        BillingMode='PAY_PER_REQUEST',
        AttributeDefinitions=[{'AttributeName': key, 'AttributeType': 'S'} for key in ('pk', 'sk')],
        KeySchema=[{'AttributeName': 'pk', 'KeyType': 'HASH'}, {'AttributeName': 'sk', 'KeyType': 'RANGE'}],
        TimeToLiveSpecification={'AttributeName': 'expiresAt', 'Enabled': True})
    resources['Inbox'].update(DeletionPolicy='Retain', UpdateReplacePolicy='Retain')
    add('Log', 'AWS::Logs::LogGroup', LogGroupName=log, RetentionInDays=30)
    add('Role', 'AWS::IAM::Role',
        AssumeRolePolicyDocument={'Version': '2012-10-17', 'Statement': [
            {'Effect': 'Allow', 'Principal': {'Service': 'lambda.amazonaws.com'}, 'Action': 'sts:AssumeRole'}
        ]},
        Policies=[{'PolicyName': 'MerchantInbox', 'PolicyDocument': {
            'Version': '2012-10-17', 'Statement': [
                allow(['logs:CreateLogStream', 'logs:PutLogEvents'],
                      sub('arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:' + log + ':*')),
                allow('cognito-idp:AdminGetUser',
                      sub('arn:${AWS::Partition}:cognito-idp:${AWS::Region}:${AWS::AccountId}:userpool/' + pool)),
                allow('dynamodb:GetItem', table(branches)),
                scoped_read(f'{prefix}-AccountDeletion', 'ACCOUNT_LIFECYCLE#MERCHANT#*', 'BUSINESS_LIFECYCLE#MERCHANT#*'),
                scoped_read(f'{prefix}-MerchantPlatform', 'BRANCH#*'),
                scoped_read(f'{prefix}-PlatformStaff', 'OPERATIONAL_SETTINGS#MERCHANT_STAFF*'),
                allow(['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:BatchGetItem', 'dynamodb:UpdateItem'], attr('Inbox', 'Arn')),
            ]}}])
    add('Api', 'AWS::ApiGateway::RestApi', Name=name, EndpointConfiguration={'Types': ['REGIONAL']})
    add('Function', 'AWS::Lambda::Function', FunctionName=name, Runtime='nodejs22.x',
        Handler='index.handler', MemorySize=256, Timeout=15, Role=attr('Role', 'Arn'),
        Code={'S3Bucket': bucket, 'S3Key': ref('ArtifactKey')},
        LoggingConfig={'LogGroup': ref('Log')},
        Environment={'Variables': {'STAGE': stage, 'ENVIRONMENT': stage,
                                   'MERCHANT_STAFF_PERMISSION_MODE': ref('StaffPermissionMode'),
                                   'MERCHANT_INBOX_TABLE': ref('Inbox'), 'MERCHANT_INBOX_API_ID': ref('Api'),
                                   'MERCHANT_POOL': pool, 'MERCHANT_CLIENT': client}})
    add('Notifications', 'AWS::ApiGateway::Resource', RestApiId=ref('Api'),
        ParentId=attr('Api', 'RootResourceId'), PathPart=route)
    deps = []
    for method in ('GET', 'POST'):
        add(method + 'Method', 'AWS::ApiGateway::Method',
            RestApiId=ref('Api'), ResourceId=ref('Notifications'), HttpMethod=method,
            AuthorizationType='NONE', Integration={'Type': 'AWS_PROXY', 'IntegrationHttpMethod': 'POST',
                'Uri': sub('arn:${AWS::Partition}:apigateway:${AWS::Region}:lambda:path/2015-03-31/functions/${Function.Arn}/invocations')})
        add(method + 'Invoke', 'AWS::Lambda::Permission', Action='lambda:InvokeFunction',
            FunctionName=ref('Function'), Principal='apigateway.amazonaws.com', SourceAccount=ref('AWS::AccountId'),
            SourceArn=sub(f'arn:${{AWS::Partition}}:execute-api:${{AWS::Region}}:${{AWS::AccountId}}:${{Api}}/{stage}/{method}/{route}'))
        deps.extend((method + 'Method', method + 'Invoke'))
    add('Deployment', 'AWS::ApiGateway::Deployment', RestApiId=ref('Api'))
    resources['Deployment']['DependsOn'] = deps
    add('Stage', 'AWS::ApiGateway::Stage', RestApiId=ref('Api'), DeploymentId=ref('Deployment'),
        StageName=stage, MethodSettings=[{'ResourcePath': '/*', 'HttpMethod': '*',
            'ThrottlingBurstLimit': 40, 'ThrottlingRateLimit': 20, 'DataTraceEnabled': False}])
    return {
        'AWSTemplateFormatVersion': '2010-09-09',
        'Description': 'Merchant branch notification inbox with per-person read state.',
        'Parameters': {'ArtifactKey': {'Type': 'String', 'AllowedPattern': r'merchant-inbox/[a-f0-9]{64}[.]zip'},
                       'StaffPermissionMode': {'Type': 'String', 'AllowedValues': ['CENTRAL', 'LEGACY'],
                                               'Default': 'CENTRAL' if stage == 'production' else 'LEGACY'}},
        'Conditions': {'CorrectAccount': {'Fn::And': [
            {'Fn::Equals': [ref('AWS::AccountId'), account]},
            {'Fn::Equals': [ref('AWS::Region'), 'us-east-1']},
        ]}},
        'Resources': resources,
        'Outputs': {'ApiUrl': {'Condition': 'CorrectAccount',
                               'Value': sub('https://${Api}.execute-api.${AWS::Region}.amazonaws.com/' + stage + '/' + route)}},
    }


if __name__ == '__main__':
    stage, target = sys.argv[1:]
    out = Path(target).resolve()
    out.mkdir(parents=True, exist_ok=True)
    bundle = subprocess.check_output([
        str(REPO / 'backend/wallet-service/node_modules/.bin/esbuild'),
        'infrastructure/production/merchant-inbox.cjs', '--bundle', '--platform=node',
        '--target=node22', '--format=cjs', '--keep-names', '--log-level=error', '--external:@aws-sdk/*',
    ], cwd=REPO, env={**os.environ, 'NODE_PATH': os.pathsep.join(map(str, [
        REPO / 'infrastructure/production/driver-review/node_modules', REPO / 'backend/wallet-service/node_modules',
    ]))})
    artifact = out / 'merchant-inbox.zip'
    with ZipFile(artifact, 'w') as archive:
        archive.writestr(ZipInfo('index.js', (2026, 1, 1, 0, 0, 0)), bundle, compress_type=ZIP_DEFLATED)
    (out / 'merchant-inbox.template.json').write_text(json.dumps(build(stage), indent=2) + '\n')
    print(hashlib.sha256(artifact.read_bytes()).hexdigest())
