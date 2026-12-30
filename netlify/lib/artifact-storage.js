// The bucket is private. The service signs one operation on one immutable
// generation. No storage credentials or object keys go into task manifests.
import {DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';

export function artifactStorage(env) {
  const {CR_S3_BUCKET: Bucket, CR_S3_REGION: region, CR_S3_ENDPOINT: endpoint,
    CR_S3_ACCESS_KEY_ID: accessKeyId, CR_S3_SECRET_ACCESS_KEY: secretAccessKey} = env;
  if (!Bucket || !region || !accessKeyId || !secretAccessKey) return null;
  if (endpoint && (!URL.canParse(endpoint) || new URL(endpoint).protocol !== 'https:')) return null;
  const client = new S3Client({
    region, credentials: {accessKeyId, secretAccessKey}, maxAttempts: 2,
    ...(endpoint && {endpoint, forcePathStyle: true}),
  });
  const object = ({id}) => ({Bucket, Key: 'artifacts/v1/' + id});
  const send = command => client.send(command, {abortSignal: AbortSignal.timeout(5000)});
  return {
    async put(row) {
      const checksum = Buffer.from(row.sha256, 'hex').toString('base64');
      const command = new PutObjectCommand({
        ...object(row), ContentLength: Number(row.bytes), ChecksumAlgorithm: 'SHA256', ChecksumSHA256: checksum, IfNoneMatch: '*',
      });
      const url = await getSignedUrl(client, command, {
        expiresIn: 600, unhoistableHeaders: new Set(['x-amz-checksum-sha256','x-amz-sdk-checksum-algorithm']),
      });
      return {url, headers: {'content-length': String(row.bytes), 'if-none-match': '*', 'x-amz-checksum-sha256': checksum,
        'x-amz-sdk-checksum-algorithm': 'SHA256'}};
    },
    async head(row) {
      try {
        const meta = await send(new HeadObjectCommand({...object(row), ChecksumMode: 'ENABLED'}));
        return {bytes: meta.ContentLength, sha256: meta.ChecksumSHA256 && Buffer.from(meta.ChecksumSHA256, 'base64').toString('hex')};
      } catch (error) {
        if (error.name === 'NotFound') return null;
        throw error;
      }
    },
    get: row => getSignedUrl(client, new GetObjectCommand({...object(row), ResponseContentEncoding: 'identity'}),
      {expiresIn: 300}),
    remove: row => send(new DeleteObjectCommand(object(row))),
  };
}
