// Preview-only endpoint. Do not merge this file into production.
import { timingSafeEqual } from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { createHandler } from './webhook.js';

const sql = neon(process.env.DATABASE_URL);
const endpoint = `https://api.telegram.org/bot${process.env.TG_TOKEN}`;
async function tg(method, payload) {
  const response = await fetch(`${endpoint}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return response.json();
}
function authorized(req) {
  const actual = req.headers['x-callbot-selftest'] || req.body?.key;
  const expected = process.env.SELFTEST_KEY;
  if (typeof actual !== 'string' || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
export default async function selftest(req, res) {
  const env = process.env;
  if (env.VERCEL_ENV !== 'preview' ||
      env.VERCEL_GIT_COMMIT_REF !== 'callbot-v2-preview' ||
      !env.ADMIN_CHAT_ID || env.ISOLATED_TEST_CHAT_ID !== env.ADMIN_CHAT_ID ||
      !env.SELFTEST_KEY) return res.status(404).send('not found');
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send('<form method="post"><label>격리 테스트 키 <input type="password" name="key" autocomplete="off"></label><button type="submit">본인 채팅 테스트 실행</button></form>');
  }
  if (req.method !== 'POST' || !authorized(req))
    return res.status(404).send('not found');

  const admin = env.ADMIN_CHAT_ID;
  const call = createHandler(sql, tg, env);
  const response = { status() { return this; }, send() { return this; } };
  const invoke = body => call({ method: 'POST',
    headers: { 'x-telegram-bot-api-secret-token': env.TG_SECRET }, body }, response);
  try {
    const source = await tg('sendMessage', { chat_id: admin,
      text: '[콜봇 v2 격리 테스트] 본인 계정으로만 발송됩니다.' });
    if (!source.ok) throw new Error('source-send');
    const sourceId = source.result.message_id;
    const message = { chat: { id: admin, type: 'private' }, from: { id: admin },
      message_id: sourceId, text: source.result.text };
    await invoke({ message });
    const drafts = await sql`SELECT id FROM callbot_drafts
      WHERE admin_chat_id = ${admin} AND source_message_id = ${sourceId}`;
    if (drafts.length !== 1) throw new Error('confirmation');
    const callback = { id: 'selftest-invalid-callback', from: { id: admin },
      message: { chat: { id: admin } }, data: `send:${drafts[0].id}` };
    await invoke({ callback_query: callback });
    await invoke({ callback_query: callback });
    const sent = await sql`SELECT d.chat_id, d.recipient_message_id, d.status
      FROM callbot_deliveries d JOIN callbot_campaigns c ON c.id = d.campaign_id
      WHERE c.source_chat_id = ${admin} AND c.source_message_id = ${sourceId}`;
    if (sent.length !== 1 || String(sent[0].chat_id) !== String(admin) ||
        sent[0].status !== 'sent' || !sent[0].recipient_message_id)
      throw new Error('isolated-delivery');
    await invoke({ edited_message: { ...message,
      text: '[콜봇 v2 격리 테스트] 수정 확인' } });
    const afterEdit = await sql`SELECT d.status, d.error
      FROM callbot_deliveries d JOIN callbot_campaigns c ON c.id = d.campaign_id
      WHERE c.source_chat_id = ${admin} AND c.source_message_id = ${sourceId}`;
    if (afterEdit[0].status !== 'sent' || afterEdit[0].error)
      throw new Error('edit');
    await invoke({ message: { chat: { id: admin, type: 'private' },
      from: { id: admin }, message_id: sourceId + 1, text: '/revoke',
      reply_to_message: message } });
    const afterRevoke = await sql`SELECT d.status FROM callbot_deliveries d
      JOIN callbot_campaigns c ON c.id = d.campaign_id
      WHERE c.source_chat_id = ${admin} AND c.source_message_id = ${sourceId}`;
    if (afterRevoke[0].status !== 'revoked') throw new Error('revoke');
    await tg('sendMessage', { chat_id: admin,
      text: '콜봇 v2 격리 테스트 통과: 확인 → 본인 발송 1건 → 중복 차단 → 수정 → 회수' });
    return res.status(200).json({ ok: true, checks: ['confirmation', 'isolated-delivery',
      'duplicate-blocked', 'edit', 'revoke'] });
  } catch (error) {
    console.error('callbot selftest failed at', error.message);
    return res.status(500).json({ ok: false, step: error.message });
  }
}
