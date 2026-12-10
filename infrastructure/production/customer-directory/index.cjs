'use strict';

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
  TransactWriteCommand,
} = require('@aws-sdk/lib-dynamodb');
const {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminUserGlobalSignOutCommand,
} = require('@aws-sdk/client-cognito-identity-provider');
const { CognitoJwtVerifier } = require('aws-jwt-verify');
const { createCustomersApi } = require('./customers-api.cjs');

const region = process.env.AWS_REGION || 'us-east-1';
const adminPoolId = process.env.ADMIN_USER_POOL_ID || 'us-east-1_njh6vaNWj';
const adminClientId = process.env.ADMIN_USER_POOL_CLIENT_ID || '7924qedsr5m1j1bvc3c7va8egk';
const customerPoolId = process.env.CUSTOMER_USER_POOL_ID || '';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const cognito = new CognitoIdentityProviderClient({ region });
const verifier = CognitoJwtVerifier.create({
  userPoolId: adminPoolId,
  tokenUse: 'access',
  clientId: adminClientId,
});

exports.handler = createCustomersApi({
  db,
  GetCommand,
  ScanCommand,
  TransactWriteCommand,
  verifyAccessToken: (token) => verifier.verify(token),
  liveIdentity: (claims) =>
    cognito.send(new AdminGetUserCommand({ UserPoolId: adminPoolId, Username: claims.username })),
  setCustomerCognitoEnabled: customerPoolId
    ? async (username, enabled) => {
        if (enabled) {
          await cognito.send(new AdminEnableUserCommand({ UserPoolId: customerPoolId, Username: username }));
        } else {
          await cognito.send(new AdminDisableUserCommand({ UserPoolId: customerPoolId, Username: username }));
          await cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: customerPoolId, Username: username }));
        }
      }
    : null,
  tables: {
    staff: process.env.STAFF_TABLE || 'wizz-production-PlatformStaff',
    customers: process.env.CUSTOMERS_TABLE || 'wizz-production-Customers',
    lifecycle: process.env.LIFECYCLE_TABLE || 'wizz-production-AccountDeletion',
  },
  auth: {
    poolId: adminPoolId,
    clientId: adminClientId,
  },
});
