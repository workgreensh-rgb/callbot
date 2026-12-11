import { neon } from '@neondatabase/serverless';
import { waitUntil } from '@vercel/functions';
import { createPersonal } from '../lib/personal.js';
import { createAppApi } from '../lib/app-api.js';
import { telegram, kick } from '../lib/runtime.js';

const db = neon(process.env.DATABASE_URL);
export default createAppApi(db, telegram, process.env, () => createPersonal(process.env), { waitUntil, kick });
