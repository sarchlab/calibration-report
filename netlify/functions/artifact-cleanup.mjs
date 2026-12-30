import {getDatabase} from '@netlify/database';
import {cleanupArtifacts} from '../lib/artifacts.js';
import {artifactStorage} from '../lib/artifact-storage.js';

export default async () => {
  const storage = artifactStorage(process.env);
  if (!storage) return;
  const {pool} = getDatabase();
  await cleanupArtifacts(pool, storage);
};

export const config = {schedule: '*/10 * * * *'};
