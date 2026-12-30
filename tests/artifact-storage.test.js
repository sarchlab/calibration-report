// @vitest-environment node
import {expect, test} from 'vitest';
import {artifactStorage} from '../netlify/lib/artifact-storage.js';
import {digest} from '../netlify/lib/task-contract.js';

const env = {
  CR_S3_BUCKET: 'private-files', CR_S3_REGION: 'us-east-2',
  CR_S3_ACCESS_KEY_ID: 'test-id', CR_S3_SECRET_ACCESS_KEY: 'test-local-secret',
  CR_S3_ENDPOINT: 'https://storage.example',
};

test('signs conditional, length- and checksum-bound PUT and short-lived private GET without transmitting credentials', async () => {
  const storage = artifactStorage(env);
  const file = {id: 'generation', sha256: digest('sample'), bytes: 6};
  const {url, headers} = await storage.put(file);
  const put = new URL(url);
  expect(put.origin + put.pathname).toBe('https://storage.example/private-files/artifacts/v1/generation');
  expect(put.searchParams.get('X-Amz-Expires')).toBe('600');
  expect(put.searchParams.get('X-Amz-SignedHeaders').split(';').sort()).toEqual(['host', ...Object.keys(headers)].sort());
  expect(headers).toEqual({
    'content-length': '6', 'if-none-match': '*', 'x-amz-sdk-checksum-algorithm': 'SHA256',
    'x-amz-checksum-sha256': Buffer.from(file.sha256, 'hex').toString('base64'),
  });
  const get = new URL(await storage.get(file));
  expect(get.pathname).toBe(put.pathname);
  expect(get.searchParams.get('X-Amz-Expires')).toBe('300');
  expect(get.searchParams.get('response-content-encoding')).toBe('identity');
  expect(put.href + get.href).not.toContain(env.CR_S3_SECRET_ACCESS_KEY);
  expect(artifactStorage({})).toBeNull();
  expect(artifactStorage({...env, CR_S3_ENDPOINT: 'http://storage.example'})).toBeNull();
});
