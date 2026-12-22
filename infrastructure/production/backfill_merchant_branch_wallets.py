"""Provision missing zero-balance wallets for eligible approved branches."""
import argparse
import json
from datetime import datetime, timezone

import boto3

ENVIRONMENTS = {
    'production': ('Wizz_prod_UserApp', '746727375268', 'wizz-production-', 'wizz-production-Merchants'),
    'staging': ('Wizz_stg_UserApp', '699561669180', 'staging-', 'WhizzMerchants_Businesses'),
}


def run(environment, apply):
    profile, account, prefix, merchants = ENVIRONMENTS[environment]
    session = boto3.Session(profile_name=profile, region_name='us-east-1')
    if session.client('sts').get_caller_identity()['Account'] != account:
        raise RuntimeError('Unexpected AWS account')
    db = session.client('dynamodb')
    counts = dict(existing=0, eligible=0, created=0, blocked=0)
    projection = 'businessId,ownerId,cognitoUserId,#s,lifecycleStatus,deletionRequestId,isDeleted'
    for page in db.get_paginator('scan').paginate(
        TableName=merchants, ProjectionExpression=projection, FilterExpression='#s=:approved',
        ExpressionAttributeNames={'#s':'status'}, ExpressionAttributeValues={':approved':{'S':'approved'}},
        ConsistentRead=True,
    ):
        for branch in page['Items']:
            branch_id = branch['businessId']['S']
            wallet_id = 'WALLET#MERCHANT#' + branch_id
            key = {'walletId':{'S':wallet_id},'sk':{'S':'META'}}
            if db.get_item(TableName=prefix+'Wallets', Key=key, ConsistentRead=True).get('Item'):
                counts['existing'] += 1
                continue
            owner = branch.get('ownerId',{})
            if (not owner.get('S') or owner != branch.get('cognitoUserId') or
                branch.get('lifecycleStatus',{}).get('S') in ('CLOSING','CLOSED') or
                branch.get('deletionRequestId',{}) not in ({},{'NULL':True}) or
                branch.get('isDeleted',{}).get('BOOL') is True):
                counts['blocked'] += 1
                continue
            lifecycle = [{'pk':{'S':p},'sk':{'S':'META'}} for p in
                         ('ACCOUNT_LIFECYCLE#MERCHANT#'+owner['S'],'BUSINESS_LIFECYCLE#MERCHANT#'+branch_id)]
            history = db.query(TableName=prefix+'LedgerEntries',KeyConditionExpression='walletId=:id',
                               ExpressionAttributeValues={':id':key['walletId']},Limit=1,
                               Select='COUNT',ConsistentRead=True)['Count']
            if history or any(db.get_item(TableName=prefix+'AccountDeletion',Key=k,ConsistentRead=True).get('Item')
                              for k in lifecycle):
                counts['blocked'] += 1
                continue
            counts['eligible'] += 1
            if not apply:
                continue
            now = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
            wallet = {**key, 'ownerId':{'S':branch_id},'ownerType':{'S':'MERCHANT'},'currency':{'S':'IQD'},
                      'status':{'S':'ACTIVE'},'availableBalance':{'N':'0'},'lockedBalance':{'N':'0'},
                      'minRequiredBalance':{'N':'0'},'version':{'N':'1'},'createdAt':{'S':now},'updatedAt':{'S':now}}
            try:
                db.transact_write_items(TransactItems=[
                    {'ConditionCheck':{'TableName':merchants,'Key':{'businessId':branch['businessId']},
                        'ConditionExpression':'#s=:approved AND ownerId=:owner AND cognitoUserId=:owner AND '
                        '(attribute_not_exists(lifecycleStatus) OR NOT lifecycleStatus IN (:closing,:closed)) AND '
                        '(attribute_not_exists(deletionRequestId) OR attribute_type(deletionRequestId,:null)) AND '
                        '(attribute_not_exists(isDeleted) OR isDeleted<>:yes)',
                        'ExpressionAttributeNames':{'#s':'status'},'ExpressionAttributeValues':{
                            ':approved':{'S':'approved'},':owner':owner,':closing':{'S':'CLOSING'},
                            ':closed':{'S':'CLOSED'},':null':{'S':'NULL'},':yes':{'BOOL':True}}}},
                    *({'ConditionCheck':{'TableName':prefix+'AccountDeletion','Key':k,
                                         'ConditionExpression':'attribute_not_exists(pk)'}} for k in lifecycle),
                    {'Put':{'TableName':prefix+'Wallets','Item':wallet,'ConditionExpression':'attribute_not_exists(walletId)'}},
                ])
            except db.exceptions.TransactionCanceledException as error:
                if not any(reason.get('Code')=='ConditionalCheckFailed' for reason in error.response.get('CancellationReasons',[])):
                    raise
                counts['blocked'] += 1
            else:
                counts['created'] += 1
    print(json.dumps({'environment':environment, 'applied':apply, **counts}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('environment', choices=ENVIRONMENTS)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    run(args.environment, args.apply)
