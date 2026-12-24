'use strict';

const { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const s3 = new S3Client({});

function coverAssets(bucket) {
  if (!bucket) return undefined;
  const object = key => ({ Bucket: bucket, Key: key });
  return {
    url: key => getSignedUrl(s3, new GetObjectCommand(object(key)), { expiresIn: 3600 }),
    head: async key => {
      try {
        return await s3.send(new HeadObjectCommand(object(key)));
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 404) return undefined;
        throw error;
      }
    },
    put: (key, body) => s3.send(new PutObjectCommand({
      ...object(key), Body: body, ContentType: 'image/jpeg', IfNoneMatch: '*',
    })),
  };
}

module.exports = { coverAssets };
