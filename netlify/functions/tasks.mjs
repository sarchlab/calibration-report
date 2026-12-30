import {artifactStorage} from '../lib/artifact-storage.js';
import {getDatabase} from '@netlify/database';
import {handleTasks} from '../lib/tasks.js';

let database;
const storage = artifactStorage(process.env);
export default (request) => {
  if (!database) {
    database = getDatabase();
    database.pool.on('error', () => console.error('Task database connection closed.'));
  }
  return handleTasks(request, {pool: database.pool, storage});
};

export const config = {path: '/api/tasks/*'};
