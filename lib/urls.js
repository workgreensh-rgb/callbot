// Public URLs of this deployment (Mini App and worker hand-over).
export function baseUrl(env) {
  if (env.VERCEL_ENV === 'production' || (!env.VERCEL_BRANCH_URL && !env.VERCEL_URL))
    return `https://${env.PRODUCTION_HOST || 'callbot-hazel.vercel.app'}`;
  return `https://${env.VERCEL_BRANCH_URL || env.VERCEL_URL}`;
}
// Preview deployments sit behind Vercel Authentication. The admin-only Mini App button carries the
// automation bypass so Telegram's web view can open it; the API still requires signed initData.
export function appUrl(env, query = '') {
  const params = new URLSearchParams(query);
  if (env.VERCEL_ENV === 'preview' && env.VERCEL_AUTOMATION_BYPASS_SECRET) {
    params.set('x-vercel-protection-bypass', env.VERCEL_AUTOMATION_BYPASS_SECRET);
    params.set('x-vercel-set-bypass-cookie', 'samesitenone');
  }
  const q = params.toString();
  return `${baseUrl(env)}/app.html${q ? `?${q}` : ''}`;
}
export function workerRequest(env, jobId) {
  const headers = { 'x-callbot-worker': env.TG_SECRET || '' };
  if (env.VERCEL_ENV === 'preview' && env.VERCEL_AUTOMATION_BYPASS_SECRET)
    headers['x-vercel-protection-bypass'] = env.VERCEL_AUTOMATION_BYPASS_SECRET;
  return { url: `${baseUrl(env)}/api/app?op=work&job=${encodeURIComponent(jobId)}`, init: { method: 'POST', headers } };
}
