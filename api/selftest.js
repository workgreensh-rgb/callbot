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
async function uploadDocument(chatId, name, caption) {
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('caption', caption);
  form.set('document', new Blob(['Callbot isolated self-test file.'],
    { type: 'text/plain' }), name);
  const response = await fetch(`${endpoint}/sendDocument`, { method: 'POST', body: form });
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
    return res.status(200).send('<form method="post"><label>격리 테스트 키 <input type="password" name="key" autocomplete="off"></label><button name="mode" value="inspect" type="submit">웹훅 설정 확인</button><button name="mode" value="configure" type="submit">운영 웹훅 업데이트 허용</button><button name="mode" value="run" type="submit">본인 채팅 테스트 실행</button></form>');
  }
  if (req.method !== 'POST' || !authorized(req))
    return res.status(404).send('not found');

  if (req.body?.mode === 'inspect') {
    const info = await tg('getWebhookInfo', {});
    return res.status(200).json({
      ok: info.ok,
      allowed_updates: info.result?.allowed_updates || null,
      production_webhook: info.result?.url === 'https://callbot-hazel.vercel.app/api/webhook',
    });
  }
  if (req.body?.mode === 'configure') {
    const result = await tg('setWebhook', {
      url: 'https://callbot-hazel.vercel.app/api/webhook',
      secret_token: env.TG_SECRET,
      allowed_updates: ['message', 'edited_message', 'channel_post',
        'edited_channel_post', 'callback_query'],
    });
    return res.status(result.ok ? 200 : 502).json({ ok: result.ok,
      description: result.ok ? '업데이트 허용 범위 적용' : result.description });
  }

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

    const fileSource = await uploadDocument(admin, 'callbot-selftest-a.txt',
      '[콜봇 v2 격리 테스트] 파일 원본');
    if (!fileSource.ok || !fileSource.result?.document?.file_id)
      throw new Error('file-source');
    const fileId = fileSource.result.message_id;
    const fileMessage = { chat: { id: admin, type: 'private' },
      from: { id: admin }, message_id: fileId,
      document: { file_id: fileSource.result.document.file_id },
      caption: fileSource.result.caption };
    await invoke({ message: fileMessage });
    const fileDraft = await sql`SELECT id FROM callbot_drafts
      WHERE admin_chat_id = ${admin} AND source_message_id = ${fileId}`;
    if (fileDraft.length !== 1) throw new Error('file-confirmation');
    await invoke({ callback_query: { id: 'selftest-invalid-callback',
      from: { id: admin }, message: { chat: { id: admin } },
      data: `send:${fileDraft[0].id}` } });
    const fileCampaign = await sql`SELECT c.id, d.status, d.error
      FROM callbot_campaigns c JOIN callbot_deliveries d ON d.campaign_id = c.id
      WHERE c.source_chat_id = ${admin} AND c.source_message_id = ${fileId}`;
    if (fileCampaign.length !== 1 || fileCampaign[0].status !== 'sent' ||
        fileCampaign[0].error) throw new Error('file-delivery');
    await invoke({ edited_message: { ...fileMessage,
      caption: '[콜봇 v2 격리 테스트] 캡션 수정' } });
    const captionResult = await sql`SELECT error FROM callbot_deliveries
      WHERE campaign_id = ${fileCampaign[0].id} AND chat_id = ${admin}`;
    if (captionResult[0].error) throw new Error('caption-edit');
    const replacement = await uploadDocument(admin, 'callbot-selftest-b.txt',
      '[콜봇 v2 격리 테스트] 파일 교체');
    if (!replacement.ok || !replacement.result?.document?.file_id)
      throw new Error('replacement-source');
    await invoke({ message: { chat: { id: admin, type: 'private' },
      from: { id: admin }, message_id: replacement.result.message_id,
      document: { file_id: replacement.result.document.file_id },
      caption: replacement.result.caption, reply_to_message: fileMessage } });
    const replaceResult = await sql`SELECT error FROM callbot_deliveries
      WHERE campaign_id = ${fileCampaign[0].id} AND chat_id = ${admin}`;
    if (replaceResult[0].error) throw new Error('media-replace');
    await invoke({ message: { chat: { id: admin, type: 'private' },
      from: { id: admin }, message_id: replacement.result.message_id + 1,
      text: '/revoke', reply_to_message: fileMessage } });
    const fileRevoke = await sql`SELECT status FROM callbot_deliveries
      WHERE campaign_id = ${fileCampaign[0].id} AND chat_id = ${admin}`;
    if (fileRevoke[0].status !== 'revoked') throw new Error('file-revoke');
    await tg('sendMessage', { chat_id: admin,
      text: '콜봇 v2 격리 테스트 통과: 확인 → 본인 발송 → 중복 차단 → 본문/캡션 수정 → 파일 교체 → 회수' });
    return res.status(200).json({ ok: true, checks: ['confirmation', 'isolated-delivery',
      'duplicate-blocked', 'edit', 'revoke', 'file-delivery', 'caption-edit',
      'media-replace', 'file-revoke'] });
  } catch (error) {
    console.error('callbot selftest failed at', error.message);
    return res.status(500).json({ ok: false, step: error.message });
  }
}
