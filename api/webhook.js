import { neon } from '@neondatabase/serverless';
import { waitUntil } from '@vercel/functions';
import { createPersonal } from '../lib/personal.js';
import { createHandler } from '../lib/handler.js';
import { telegram, kick } from '../lib/runtime.js';

const db = neon(process.env.DATABASE_URL);
const personal = process.env.PERSONAL_FWD === 'on' ? () => createPersonal(process.env) : null;
export default createHandler(db, telegram, process.env, personal, { waitUntil, kick });
