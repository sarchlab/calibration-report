import {getDatabase} from '@netlify/database';
import {handleTasks} from '../lib/tasks.js';

let database;
export default (request) => {
  if (!database) {
    database = getDatabase();
    database.pool.on('error', () => console.error('Task database connection closed.'));
  }
  return handleTasks(request, {pool: database.pool});
};

export const config = {path: '/api/tasks/*'};
