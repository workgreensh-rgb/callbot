import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./api/webhook.js', import.meta.url), 'utf8')
  .replace("import { neon } from '@neondatabase/serverless';", '')
  .replace('const db = neon(process.env.DATABASE_URL);', '')
  .replace("import { createPersonal } from '../lib/personal.js';", '')
  .replace(/const personal = process\.env\.PERSONAL_FWD[\s\S]*$/, '');
const { createHandler } = await import('data:text/javascript,' + encodeURIComponent(source));

const state = { drafts: [], campaigns: [], deliveries: [], recipients: [{ chat_id: 20 }, { chat_id: 21 }], calls: [] };
async function sql(parts, ...values) {
  const q = parts.join('?').replace(/\s+/g, ' ').trim();
  if (q.startsWith('INSERT INTO callbot_drafts')) {
    if (state.drafts.some(x => x.admin_chat_id === values[0] && x.source_message_id === values[1])) return [];
    const row = { id: 1, admin_chat_id: values[0], source_message_id: values[1], status: 'pending' };
    state.drafts.push(row); return [row];
  }
  if (q.startsWith('UPDATE callbot_drafts SET status =')) {
    const status = q.includes("'cancelled'") ? 'cancelled' : q.includes("'sending'") ? 'sending' : 'sent';
    const row = state.drafts.find(x => x.id === values[0] && (status === 'sent' || x.status === 'pending'));
    if (!row) return [];
    row.status = status; return [row];
  }
  if (q.startsWith('INSERT INTO callbot_campaigns')) {
    if (state.campaigns.some(x => x.source_chat_id === values[0] && x.source_message_id === values[1])) return [];
    const row = { id: 1, source_chat_id: values[0], source_message_id: values[1], source_kind: values[2] };
    state.campaigns.push(row); return [row];
  }
  if (q.startsWith('INSERT INTO callbot_deliveries')) {
    if (state.deliveries.some(x => x.campaign_id === values[0] && x.chat_id === values[1])) return [];
    state.deliveries.push({ campaign_id: values[0], chat_id: values[1], status: 'sending', recipient_message_id: null });
    return [{ chat_id: values[1] }];
  }
  if (q.startsWith('UPDATE callbot_deliveries')) {
    const row = state.deliveries.find(x => x.campaign_id === values.at(-2) && x.chat_id === values.at(-1));
    if (q.includes("status = 'sent'")) { row.status = 'sent'; row.recipient_message_id = values[0]; }
    else if (q.includes("status = 'failed'")) row.status = 'failed';
    else if (q.includes('status = ?')) row.status = values[0];
    return [];
  }
  if (q.startsWith('SELECT * FROM callbot_campaigns')) return state.campaigns.filter(x => x.source_chat_id === values[0] && x.source_message_id === values[1]);
  if (q.startsWith('SELECT chat_id, recipient_message_id FROM callbot_deliveries')) return state.deliveries.filter(x => x.status === 'sent');
  if (q.startsWith('SELECT status FROM callbot_deliveries')) return state.deliveries;
  if (q.startsWith('SELECT chat_id FROM recipients')) return state.recipients;
  if (q.startsWith('SELECT chat_id, name, added_at FROM recipients')) return state.recipients;
  if (q.startsWith('INSERT INTO recipients')) {
    if (!state.recipients.some(x => x.chat_id === values[0]))
      state.recipients.push({ chat_id: values[0], name: values[1] });
    return [];
  }
  if (q.startsWith('DELETE FROM recipients')) {
    const index = state.recipients.findIndex(x => String(x.chat_id) === String(values[0]));
    return index < 0 ? [] : state.recipients.splice(index, 1);
  }
  throw new Error('Unexpected SQL: ' + q);
}
async function tg(method, payload) {
  state.calls.push({ method, payload });
  if (method === 'copyMessage' && payload.chat_id === 21) return { ok: false, description: 'mock failure' };
  return { ok: true, result: { message_id: 77 } };
}
const handler = createHandler(sql, tg, { ADMIN_CHAT_ID: '10', TG_SECRET: 'test-secret' });
async function run(body, secret = 'test-secret') {
  let status;
  const res = { status(n) { status = n; return this; }, send() { return this; } };
  await handler({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': secret }, body }, res);
  return status;
}
const original = { chat: { id: 10, type: 'private' }, from: { id: 10 }, message_id: 5, text: '모의 테스트' };
assert.equal(await run({ message: original }, 'wrong'), 401);
assert.equal(state.calls.length, 0);
await run({ channel_post: { chat: { id: 30 }, message_id: 1, text: '채널 테스트' } });
assert.equal(state.campaigns.length, 1); // 기존 동작: CHANNEL_ID 미설정 시 채널 발송
assert.equal(state.calls.filter(x => x.method === 'copyMessage').length, 2);
state.campaigns.length = 0;
state.deliveries.length = 0;
state.calls.length = 0;
assert.equal(await run({ message: { ...original, chat: { id: 11, type: 'private' }, from: { id: 11 } } }), 200);
assert.equal(state.campaigns.length, 0);
assert.equal(await run({ message: original }), 200);
assert.equal(state.calls.filter(x => x.method === 'copyMessage').length, 0);
assert.equal(state.calls.at(-1).payload.reply_markup.inline_keyboard[0][0].text, '전체 발송');
await run({ message: original });
assert.equal(state.drafts.length, 1);
const cb = { id: 'cb', from: { id: 10 }, message: { chat: { id: 10 } }, data: 'send:1' };
await run({ callback_query: { ...cb, from: { id: 11 } } });
assert.equal(state.calls.filter(x => x.method === 'copyMessage').length, 0);
await run({ callback_query: cb });
await run({ callback_query: cb });
assert.equal(state.calls.filter(x => x.method === 'copyMessage').length, 2);
assert.equal(state.deliveries[0].recipient_message_id, 77);
assert.equal(state.deliveries[1].status, 'failed');
assert.match(state.calls.filter(x => x.method === 'sendMessage').at(-1).payload.text, /성공 1명 · 실패 1명/);
await run({ callback_query: { ...cb, data: 'cancel:1' } });
assert.equal(state.drafts[0].status, 'sent'); // 발송 뒤 취소 불가
await run({ edited_message: { ...original, text: '모의 테스트 수정' } });
assert.equal(state.calls.filter(x => x.method === 'editMessageText').length, 1);
await run({ edited_message: { ...original, text: undefined,
  photo: [{ file_id: 'mock-original-file' }], caption: '캡션 수정' } });
assert.equal(state.calls.filter(x => x.method === 'editMessageCaption').length, 1);
await run({ message: { ...original, message_id: 8, text: undefined,
  photo: [{ file_id: 'mock-file' }], caption: '교체',
  reply_to_message: original } });
assert.equal(state.calls.filter(x => x.method === 'editMessageMedia').length, 1);
await run({ message: { ...original, message_id: 6, text: '/revoke', reply_to_message: original } });
assert.equal(state.calls.filter(x => x.method === 'deleteMessage').length, 1);
assert.equal(state.deliveries[0].status, 'revoked');
await run({ message: { chat: { id: 22, type: 'private' }, from: { id: 22 }, message_id: 9, text: '/start' } });
assert.equal(state.recipients.length, 3);
await run({ message: { ...original, message_id: 10, text: '/list' } });
assert.match(state.calls.at(-1).payload.text, /수신자 3명/);
await run({ message: { ...original, message_id: 11, text: '/remove 22' } });
assert.equal(state.recipients.length, 2);
state.drafts.length = 0;
state.campaigns.length = 0;
state.deliveries.length = 0;
state.calls.length = 0;
const isolatedHandler = createHandler(sql, tg, {
  ADMIN_CHAT_ID: '10', TG_SECRET: 'test-secret', ISOLATED_TEST_CHAT_ID: '10',
});
const isolatedResponse = { status() { return this; }, send() { return this; } };
await isolatedHandler({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'test-secret' },
  body: { message: { ...original, message_id: 50 } } }, isolatedResponse);
assert.match(state.calls.at(-1).payload.text, /격리 테스트: 본인 계정/);
await isolatedHandler({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'test-secret' },
  body: { callback_query: cb } }, isolatedResponse);
assert.deepEqual(state.calls.filter(x => x.method === 'copyMessage').map(x => String(x.payload.chat_id)), ['10']);
assert.deepEqual(state.recipients.map(x => x.chat_id), [20, 21]);
console.log('PASS: 인증, 관리자 확인, 중복 방지, ID 저장, 성공/실패 표시, 본문/캡션 수정, 첨부 교체, 회수, /start, /list, /remove (모의 Telegram/DB)');
