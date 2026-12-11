// v2.1 personal-forwarding mock test. No network, no real Telegram, no real DB.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./api/webhook.js', import.meta.url), 'utf8')
  .replace("import { neon } from '@neondatabase/serverless';", '')
  .replace('const db = neon(process.env.DATABASE_URL);', '')
  .replace("import { createPersonal } from '../lib/personal.js';", '')
  .replace(/const personal = process\.env\.PERSONAL_FWD[\s\S]*$/, '');
const { createHandler } = await import('data:text/javascript,' + encodeURIComponent(source));

function world({ isolated = false, ambiguous = false, failTarget = null } = {}) {
  const st = {
    drafts: [], campaigns: [], deliveries: [], ptargets: [], pdel: [], calls: [], pf: [],
    recipients: [{ chat_id: 10, name: '관리자' }, { chat_id: 20, name: '구독A' }, { chat_id: 21, name: '박매니저' }], opened: 0, closed: 0,
  };
  const norm = parts => parts.join('?').replace(/\s+/g, ' ').trim();
  async function sql(parts, ...v) {
    const q = norm(parts);
    if (q.startsWith('INSERT INTO callbot_drafts')) {
      if (st.drafts.some(x => x.source_message_id === v[1])) return [];
      const row = { id: st.drafts.length + 1, admin_chat_id: v[0], source_message_id: v[1], status: 'pending' };
      st.drafts.push(row); return [row];
    }
    if (q.startsWith('UPDATE callbot_drafts SET status =')) {
      const status = q.includes("'cancelled'") ? 'cancelled' : q.includes("'sending'") ? 'sending' : 'sent';
      const row = st.drafts.find(x => x.id === v[0] && (status === 'sent' || x.status === 'pending'));
      if (!row) return []; row.status = status; return [row];
    }
    if (q.startsWith('INSERT INTO callbot_campaigns')) {
      if (st.campaigns.some(x => x.source_chat_id === v[0] && x.source_message_id === v[1])) return [];
      const row = { id: st.campaigns.length + 1, source_chat_id: v[0], source_message_id: v[1], source_kind: v[2] };
      st.campaigns.push(row); return [row];
    }
    if (q.startsWith('SELECT * FROM callbot_campaigns') || q.startsWith('SELECT id FROM callbot_campaigns'))
      return st.campaigns.filter(x => x.source_chat_id === v[0] && x.source_message_id === v[1]);
    if (q.startsWith('INSERT INTO callbot_deliveries')) {
      if (st.deliveries.some(x => x.campaign_id === v[0] && x.chat_id === v[1])) return [];
      st.deliveries.push({ campaign_id: v[0], chat_id: v[1], status: 'sending' }); return [{ chat_id: v[1] }];
    }
    if (q.startsWith('UPDATE callbot_deliveries')) {
      const row = st.deliveries.find(x => x.campaign_id === v.at(-2) && x.chat_id === v.at(-1));
      if (row && q.includes("status = 'sent'")) { row.status = 'sent'; row.recipient_message_id = v[0]; }
      else if (row && q.includes("status = 'failed'")) row.status = 'failed';
      else if (row && q.includes('status = ?')) row.status = v[0];
      return [];
    }
    if (q.startsWith('SELECT chat_id, recipient_message_id FROM callbot_deliveries'))
      return st.deliveries.filter(x => x.campaign_id === v[0] && x.status === 'sent');
    if (q.startsWith('SELECT status FROM callbot_deliveries')) return st.deliveries.filter(x => x.campaign_id === v[0]);
    if (q.startsWith('DELETE FROM recipients')) {
      const had = st.recipients.filter(x => String(x.chat_id) === String(v[0]));
      st.recipients = st.recipients.filter(x => String(x.chat_id) !== String(v[0])); return had;
    }
    if (q.startsWith('INSERT INTO recipients')) {
      if (!st.recipients.some(x => String(x.chat_id) === String(v[0]))) st.recipients.push({ chat_id: v[0], name: v[1] });
      return [];
    }
    if (q.startsWith('SELECT chat_id FROM recipients WHERE')) return st.recipients.filter(x => String(x.chat_id) === String(v[0]));
    if (q.startsWith('SELECT chat_id FROM recipients')) return st.recipients;
    if (q.startsWith('SELECT chat_id, name, added_at FROM recipients')) return st.recipients;
    if (q.startsWith('SELECT user_id, access_hash, name FROM callbot_personal_targets')) return st.ptargets;
    if (q.startsWith('SELECT user_id FROM callbot_personal_targets')) return st.ptargets;
    if (q.startsWith('INSERT INTO callbot_personal_targets')) {
      const ex = st.ptargets.find(x => x.user_id === v[0]);
      if (ex) Object.assign(ex, { access_hash: v[3], name: v[4] });
      else st.ptargets.push({ user_id: v[0], access_hash: v[1], name: v[2] });
      return [];
    }
    if (q.startsWith('DELETE FROM callbot_personal_targets')) {
      const had = st.ptargets.filter(x => String(x.user_id) === String(v[0]));
      st.ptargets = st.ptargets.filter(x => String(x.user_id) !== String(v[0])); return had.map(x => ({ user_id: x.user_id }));
    }
    if (q.startsWith('INSERT INTO callbot_personal_deliveries')) {
      if (st.pdel.some(x => x.campaign_id === v[0] && x.target_user_id === v[1])) return [];
      st.pdel.push({ campaign_id: v[0], target_user_id: v[1], source_user_message_id: v[2], status: 'sending' });
      return [{ target_user_id: v[1] }];
    }
    if (q.startsWith('UPDATE callbot_personal_deliveries')) {
      const row = st.pdel.find(x => x.campaign_id === v.at(-2) && x.target_user_id === v.at(-1));
      if (q.includes("status = 'sent'")) { row.status = 'sent'; row.forwarded_message_id = v[0]; row.error = null; }
      else if (q.includes("status = 'failed'")) { row.status = 'failed'; row.error = v[0]; }
      else if (q.includes("status = 'revoked'")) row.status = 'revoked';
      else if (q.includes('SET forwarded_message_id')) row.forwarded_message_id = v[0];
      else if (q.includes('SET error')) row.error = v[0];
      return [];
    }
    if (q.startsWith('SELECT target_user_id, status FROM callbot_personal_deliveries')) return st.pdel.filter(x => x.campaign_id === v[0]);
    if (q.startsWith('SELECT d.target_user_id')) return st.pdel.filter(x => x.campaign_id === v[0] && x.status === 'sent')
      .map(x => ({ ...x, access_hash: st.ptargets.find(t => t.user_id === x.target_user_id)?.access_hash ?? null }));
    throw new Error('Unexpected SQL: ' + q);
  }
  async function tg(method, payload) {
    st.calls.push({ method, payload });
    if (method === 'getMe') return { ok: true, result: { username: 'sh_call_bot' } };
    if (method === 'getChat') return { ok: true, result: { type: 'private', first_name: '박매니저' } };
    return { ok: true, result: { message_id: 500 + st.calls.length } };
  }
  let fwdSeq = 9000;
  const factory = async () => {
    st.opened++;
    return {
      async findSource(bot, since) { st.pf.push(['find', bot, since]); return ambiguous ? null : 4242; },
      async forward(bot, t, src) {
        if (String(t.user_id) === String(failTarget)) throw new Error('PEER_ID_INVALID');
        st.pf.push(['fwd', bot, t.self ? 'self' : String(t.user_id), src]); return ++fwdSeq;
      },
      async remove(t, id) { st.pf.push(['del', t.self ? 'self' : String(t.user_id), Number(id)]); },
      async sendSelf(text) { st.pf.push(['log', text]); },
      async search(q) {
        const all = [{ user_id: '301', access_hash: 'h301', name: '김매니저 (@kim)' },
          { user_id: '21', access_hash: 'h21', name: '박매니저' }];
        return all.filter(x => x.user_id === q || x.name.includes(q));
      },
      async close() { st.closed++; },
    };
  };
  const env = { TG_SECRET: 's', ADMIN_CHAT_ID: '10', ...(isolated ? { ISOLATED_TEST_CHAT_ID: '10' } : {}) };
  const handler = createHandler(sql, tg, env, factory);
  async function post(update) {
    const res = { code: 0, body: '', status(c) { this.code = c; return this; }, send(b) { this.body = b; return this; } };
    await handler({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 's' }, body: update }, res);
    return res;
  }
  const lastText = () => st.calls.filter(c => c.method === 'sendMessage').at(-1)?.payload.text;
  return { st, post, lastText };
}
const admin = { id: 10 }, chat = { id: 10, type: 'private' };
const msg = (id, text) => ({ message: { message_id: id, chat, from: admin, text } });
const click = (data) => ({ callback_query: { id: 'c', from: admin, data, message: { chat } } });

// 1. target management: /padd search -> button -> add, duplicate warning, /list, /premove
{
  const w = world();
  await w.post(msg(1, '/padd 매니저'));
  const kb = w.st.calls.at(-1).payload.reply_markup.inline_keyboard;
  assert.equal(kb.length, 2);
  await w.post(click('padd:301'));
  assert.match(w.lastText(), /개인 채팅으로 전환: 김매니저.*\n.*봇 구독자가 아닌 분/);
  await w.post(msg(4, '/padd 3'));                            // /list #3 = 박매니저 (subscriber 21)
  assert.match(w.lastText(), /3\. 박매니저 → 개인 채팅으로 전환/);
  await w.post(msg(5, '/padd 1'));
  assert.match(w.lastText(), /본인 계정은/);
  await w.post(msg(2, '/list'));
  const list = w.lastText();
  assert.match(list, /수신자 4명 \(봇 DM 2 · 개인 채팅 2\)/);
  assert.match(list, /1\. 관리자 — 봇 DM/); assert.match(list, /3\. 박매니저 — 개인 채팅 — 21/);
  assert.match(list, /4\. 김매니저 \(@kim\) — 개인 채팅 \(봇 미구독\)/);
  await w.post(msg(3, '/premove 3'));
  assert.match(w.lastText(), /3\. 박매니저 → 봇 DM으로 되돌렸습니다/);
  await w.post(msg(6, '/premove 2'));
  assert.match(w.lastText(), /사용법/, 'cannot premove a bot-DM row');
  assert.equal(w.st.ptargets.length, 1);
  assert.equal(w.st.opened, w.st.closed, 'MTProto client closed after each request');
}

// 2. send: prompt count, bot delivery + admin copy, personal forward, idempotent click
{
  const w = world();
  w.st.ptargets.push({ user_id: '21', access_hash: 'h21', name: '김' }, { user_id: '302', access_hash: 'h302', name: '이' });
  await w.post(msg(5, '삼성E&A 비중확대 [TEST]'));
  assert.match(w.lastText(), /수신자 4명 \(봇 DM 2 · 개인 채팅 2\)에게 전체 발송/);
  await w.post(click('send:1'));
  const copies = w.st.calls.filter(c => c.method === 'copyMessage').map(c => c.payload.chat_id);
  assert.deepEqual(copies.sort(), [10, 20].sort(), 'subscriber 21 skipped in bot DM (gets personal chat); admin copy kept');
  assert.deepEqual(w.st.pf.filter(x => x[0] === 'fwd').map(x => x[2]), ['21', '302', 'self'], 'two people + Saved Messages log copy');
  const log = w.st.pf.find(x => x[0] === 'log')[1];
  assert.match(log, /📤 발송 기록 .* KST\n봇 구독: 성공 2명.*\n개인 채팅: 성공 2명 · 실패 0명 · 확인 필요 0명 \(김, 이\)/);
  assert.ok(w.st.pf.every(x => x[0] !== 'fwd' || x[3] === 4242));
  assert.match(w.lastText(), /전체 발송 결과: 성공 2명.*\n개인 채팅: 성공 2명 · 실패 0명/);
  const before = w.st.pf.length;
  await w.post(click('send:1'));                                  // double click
  assert.equal(w.st.pf.length, before, 'no duplicate forward');

  // 3. edit original -> bot edit + personal delete & re-forward
  await w.post({ edited_message: { message_id: 5, chat, from: admin, text: '삼성E&A 비중확대 [TEST 수정]' } });
  const tail = w.st.pf.slice(before);
  assert.deepEqual(tail.map(x => x[0]), ['del', 'fwd', 'del', 'fwd', 'del', 'fwd', 'log']);
  assert.match(w.lastText(), /수정: 성공 2명.*\n개인 채팅 회수 후 재전달: 성공 2명/);
  assert.ok(w.st.pdel.every(x => x.forwarded_message_id >= 9003), 'new forward ids stored');

  // 4. revoke -> delete only
  const b2 = w.st.pf.length;
  await w.post({ message: { message_id: 6, chat, from: admin, text: '/revoke', reply_to_message: { message_id: 5, chat } } });
  assert.deepEqual(w.st.pf.slice(b2).map(x => x[0]), ['del', 'del', 'del', 'log']);
  assert.ok(w.st.pdel.every(x => x.status === 'revoked'));
  assert.match(w.lastText(), /개인 채팅 회수: 성공 2명/);
  assert.equal(w.st.opened, w.st.closed);
}

// 5. ambiguous source -> forward nothing (fail safe)
{
  const w = world({ ambiguous: true });
  w.st.ptargets.push({ user_id: '301', access_hash: 'h301', name: '김' });
  await w.post(msg(5, 'x'));
  await w.post(click('send:1'));
  assert.equal(w.st.pf.filter(x => x[0] === 'fwd').length, 0);
  assert.match(w.lastText(), /원본 확인 실패로 전달하지 않음/);
}

// 6. one target fails -> others continue, no retry
{
  const w = world({ failTarget: '302' });
  w.st.ptargets.push({ user_id: '301', access_hash: 'h', name: 'a' }, { user_id: '302', access_hash: 'h', name: 'b' });
  await w.post(msg(5, 'x'));
  await w.post(click('send:1'));
  assert.match(w.lastText(), /개인 채팅: 성공 1명 · 실패 1명/);
  assert.match(w.st.pf.find(x => x[0] === 'log')[1], /\(a\)$/, 'summary lists only delivered names');
  assert.equal(w.st.pdel.find(x => x.target_user_id === '302').error, 'PEER_ID_INVALID');
}

// 7. isolated test -> only admin's Saved Messages, DB targets ignored, subscribers untouched
{
  const w = world({ isolated: true });
  w.st.ptargets.push({ user_id: '301', access_hash: 'h', name: '실제 매니저' });
  await w.post(msg(5, 'x'));
  assert.match(w.lastText(), /격리 테스트: 본인 계정 \+ 개인 채팅 1명/);
  await w.post(click('send:1'));
  assert.deepEqual(w.st.calls.filter(c => c.method === 'copyMessage').map(c => c.payload.chat_id), ['10']);
  assert.deepEqual(w.st.pf.filter(x => x[0] === 'fwd').map(x => x[2]), ['self']);
  assert.ok(!w.st.pf.some(x => x[0] === 'log'), 'no extra log in pure isolated mode');
}

// 8. preview-only webhook admin: fixed targets, blocked outside preview or without flag
{
  const mk = (env) => {
    const calls = [];
    const h = createHandler(async () => [], async (m, p) => { calls.push([m, p]); return m === 'getWebhookInfo' ? { ok: true, result: { url: 'https://x.vercel.app/api/webhook', pending_update_count: 0 } } : { ok: true }; },
      { TG_SECRET: 's', ADMIN_CHAT_ID: '10', ...env }, env.noflag ? null : async () => ({ close() {} }));
    return { h, calls };
  };
  const run = async (w, url) => { const res = { j: null, t: null, c: 0, status(c) { this.c = c; return this; }, json(j) { this.j = j; return this; }, send(t) { this.t = t; return this; } };
    await w.h({ method: 'GET', url, headers: {} }, res); return res; };
  let w = mk({ VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'b.vercel.app', VERCEL_AUTOMATION_BYPASS_SECRET: 'k' });
  let r = await run(w, '/api/webhook?admin=webhook&action=preview');
  const sw = w.calls.find(c => c[0] === 'setWebhook')[1];
  assert.equal(sw.url, 'https://b.vercel.app/api/webhook?x-vercel-protection-bypass=k'); assert.equal(sw.secret_token, 's');
  assert.equal(r.j.ok, true); assert.equal(r.j.webhook.host, 'x.vercel.app');
  r = await run(w, '/api/webhook?admin=webhook&action=production');
  assert.equal(w.calls.filter(c => c[0] === 'setWebhook').at(-1)[1].url, 'https://callbot-hazel.vercel.app/api/webhook');
  w = mk({ VERCEL_ENV: 'production' });
  r = await run(w, '/api/webhook?admin=webhook&action=preview');
  assert.equal(r.t, 'ok'); assert.equal(w.calls.length, 0, 'disabled in production');
  w = mk({ VERCEL_ENV: 'preview', noflag: true });
  r = await run(w, '/api/webhook?admin=webhook&action=preview');
  assert.equal(r.t, 'ok'); assert.equal(w.calls.length, 0, 'disabled without PERSONAL_FWD');
}

// 9. isolated + PERSONAL_REAL_TARGETS on preview: bot copy only to admin, personal to DB targets
{
  const st = { campaigns: [], deliveries: [], pdel: [], drafts: [], pf: [], copies: [] };
  const sql = async (parts, ...v) => {
    const q = parts.join('?').replace(/\s+/g, ' ').trim();
    if (q.startsWith('INSERT INTO callbot_drafts')) { st.drafts.push({ id: 1, status: 'pending' }); return [{ id: 1 }]; }
    if (q.startsWith('UPDATE callbot_drafts')) { const r = st.drafts[0]; if (q.includes("'sending'") && r.status !== 'pending') return []; r.status = 'x'; return [r]; }
    if (q.startsWith('INSERT INTO callbot_campaigns')) { const r = { id: 1, source_kind: v[2] }; st.campaigns.push(r); return [r]; }
    if (q.startsWith('INSERT INTO callbot_deliveries')) return [{ chat_id: v[1] }];
    if (q.startsWith('UPDATE callbot_deliveries')) return [];
    if (q.startsWith('SELECT status FROM callbot_deliveries')) return [{ status: 'sent' }];
    if (q.startsWith('SELECT user_id, access_hash, name FROM callbot_personal_targets')) return [{ user_id: '8007', access_hash: 'h', name: 't' }];
    if (q.startsWith('INSERT INTO callbot_personal_deliveries')) { st.pdel.push({ t: v[1] }); return [{ target_user_id: v[1] }]; }
    if (q.startsWith('UPDATE callbot_personal_deliveries')) return [];
    if (q.startsWith('SELECT target_user_id, status FROM callbot_personal_deliveries')) return st.pdel.map(x => ({ target_user_id: x.t, status: 'sent' }));
    if (q.startsWith('SELECT chat_id FROM recipients')) throw new Error('recipients must not be read in isolated mode');
    throw new Error('Unexpected SQL: ' + q);
  };
  const tg = async (m, p) => { if (m === 'copyMessage') st.copies.push(p.chat_id); return { ok: true, result: { message_id: 1, username: 'sh_call_bot' } }; };
  const factory = async () => ({ findSource: async () => 42, forward: async (b, t) => { st.pf.push(t.self ? 'self' : String(t.user_id)); return 9; }, sendSelf: async () => st.pf.push('log'), close() {} });
  const h = createHandler(sql, tg, { TG_SECRET: 's', ADMIN_CHAT_ID: '10', ISOLATED_TEST_CHAT_ID: '10', PERSONAL_REAL_TARGETS: 'on', VERCEL_ENV: 'preview' }, factory);
  const res = () => ({ status() { return this; }, send() { return this; } });
  const hdr = { 'x-telegram-bot-api-secret-token': 's' };
  await h({ method: 'POST', headers: hdr, body: { message: { message_id: 5, chat: { id: 10, type: 'private' }, from: { id: 10 }, text: 'x' } } }, res());
  await h({ method: 'POST', headers: hdr, body: { callback_query: { id: 'c', from: { id: 10 }, data: 'send:1', message: { chat: { id: 10 } } } } }, res());
  assert.deepEqual(st.copies, ['10'], 'bot copy only to admin');
  assert.deepEqual(st.pf, ['8007', 'self', 'log'], 'real target + Saved Messages log copy + summary');
}

// 10. /restore (preview only, admin only)
{
  const calls = [];
  const tg = async (m, p) => { calls.push([m, p]); return { ok: true, result: {} }; };
  const mk = env => createHandler(async () => [], tg, { TG_SECRET: 's', ADMIN_CHAT_ID: '10', ...env }, async () => ({ close() {} }));
  const res = () => ({ status() { return this; }, send() { return this; } });
  const post = (h, from) => h({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 's' }, body: { message: { message_id: 1, chat: { id: from, type: 'private' }, from: { id: from }, text: '/restore' } } }, res());
  await post(mk({ VERCEL_ENV: 'preview' }), 10);
  assert.equal(calls.find(c => c[0] === 'setWebhook')[1].url, 'https://callbot-hazel.vercel.app/api/webhook');
  calls.length = 0; await post(mk({ VERCEL_ENV: 'preview' }), 99);
  assert.ok(!calls.some(c => c[0] === 'setWebhook'), 'non-admin cannot restore');
  calls.length = 0; await post(mk({ VERCEL_ENV: 'production' }), 10);
  assert.ok(!calls.some(c => c[0] === 'setWebhook'), 'not active in production');
}

// 11. /remove by list number clears both routes; /add puts a past subscriber back
{
  const w = world();
  w.st.ptargets.push({ user_id: '21', access_hash: 'h', name: '박' });
  await w.post(msg(7, '/remove 3'));
  assert.match(w.lastText(), /삭제 완료: 박매니저 \(21\) \(개인 채팅 등록도 해제\)\n다시 넣기: \/add 21/);
  assert.ok(!w.st.recipients.some(r => r.chat_id == 21) && !w.st.ptargets.length);
  await w.post(msg(8, '/remove 1'));
  assert.match(w.lastText(), /본인 계정은 삭제할 수 없습니다/);
  await w.post(msg(9, '/add 98765432'));
  assert.match(w.lastText(), /봇 DM 명단에 추가: 박매니저 — 98765432/);
  assert.ok(w.st.recipients.some(r => String(r.chat_id) === '98765432'));
  await w.post(msg(10, '/add 12'));
  assert.match(w.lastText(), /사용법: \/add/);
}

console.log('PASS v2.1: /remove 번호(양쪽 해제)·/add, 목록 통합(/list 경로 표시·/padd 번호·/premove 번호·개인 채팅 대상은 봇 DM 생략), 저장한 메시지 발송 기록(원본+요약, 정정·회수 반영), /restore(미리보기·관리자 전용), 1인 실전 시험 모드(봇=본인만, 개인=등록 대상), 웹훅 관리(미리보기 전용·고정 대상), 대상 추가/중복 경고/삭제, 발송 확인 인원, 관리자 원본 사본, 개인 포워딩, 중복 클릭 차단, 수정→회수 후 재전달, 회수, 원본 불명확 시 미발송, 부분 실패, 격리 모드(본인 저장함만), 연결 종료');
