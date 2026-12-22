'use strict';

const SECRET_NAME = '/whizz/staging/merchant-device-activation-key';
const STAGING_FUNCTION = 'order-receiver-regional-staging-unified-auth-v4-sam';
const CACHE_MS = 60_000;

function createPairingSecretReader({ env = process.env, now = Date.now, read = readSecret } = {}) {
  let cached;
  let expiresAt = 0;
  let pending;

  return async function pairingSecret(envOverride = env) {
    const configured = envOverride.MERCHANT_DEVICE_ACTIVATION_KEY;
    if (configured?.length >= 32) return configured;
    if (envOverride.AWS_LAMBDA_FUNCTION_NAME !== STAGING_FUNCTION ||
        envOverride.AWS_REGION !== 'us-east-1') return undefined;
    if (cached && now() < expiresAt) return cached;
    if (!pending) {
      pending = Promise.resolve().then(() => read(SECRET_NAME)).then(secret => {
        if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret) ||
            Buffer.from(secret, 'base64url').toString('base64url') !== secret) {
          throw new Error('Invalid merchant pairing secret');
        }
        cached = secret;
        expiresAt = now() + CACHE_MS;
        return cached;
      }).catch(() => {
        throw Object.assign(new Error('DEVICE_ACTIVATION_UNAVAILABLE'), { status: 503 });
      }).finally(() => { pending = undefined; });
    }
    return pending;
  };
}

async function readSecret(name) {
  const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient({ region: 'us-east-1', maxAttempts: 2 });
  const result = await client.send(
    new GetSecretValueCommand({ SecretId: name, VersionStage: 'AWSCURRENT' }),
    { abortSignal: AbortSignal.timeout(2000) }
  );
  return result.SecretString;
}

module.exports = { createPairingSecretReader, readPairingSecret: createPairingSecretReader() };
