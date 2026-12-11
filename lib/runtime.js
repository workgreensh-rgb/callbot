// Vercel runtime glue shared by api/webhook.js and api/app.js.
import { workerRequest } from './urls.js';

export async function telegram(method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${process.env.TG_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return response.json();
}
// Hand a job over to a fresh invocation (the callee answers at once and keeps working via waitUntil).
export async function kick(jobId) {
  const { url, init } = workerRequest(process.env, jobId);
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
  if (r.status !== 202) throw new Error(`worker hand-over failed: HTTP ${r.status}`);
}
