import {getDatabase} from '@netlify/database';
import {handleAdmin} from '../lib/admin.js';

let database;
export default (request) => {
  if (!database) {
    database = getDatabase();
    database.pool.on('error', () => console.error('Administration database connection closed.'));
  }
  return handleAdmin(request, {pool: database.pool, env: process.env});
};

export const config = {path: '/api/admin/*'};
