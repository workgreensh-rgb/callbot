// v2.2 integration test: real PostgreSQL (local), mock Telegram Bot API and mock personal (MTProto) client.
// Needs a local Postgres: PGHOST/PGPORT/PGUSER (default /tmp:5433 postgres). No network, no real Telegram.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import pg from 'pg';
import { createHandler } from './lib/handler.js';
import { createAppApi, verifyInitData } from './lib/app-api.js';
import { classifyPersonal } from './lib/engine.js';
import { ensureSchema, SCHEMA_V22 } from './lib/schema.js';

const base = { host: process.env.PGHOST || '/tmp', port: Number(process.env.PGPORT || 5433), user: process.env.PGUSER || 'postgres' };
const admin0 = new pg.Client({ ...base, database: 'postgres' });
await admin0.connect();
await admin0.query('DROP DATABASE IF EXISTS callbot_v22_test');
await admin0.query('CREATE DATABASE callbot_v22_test');
await admin0.end();
const pool = new pg.Pool({ ...base, database: 'callbot_v22_test' });
await pool.query(`CREATE TABLE recipients (chat_id BIGINT PRIMARY KEY, name TEXT, added_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
for (const f of ['schema.sql', 'schema-v21.sql']) await pool.query(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8'));
assert.equal(SCHEMA_V22, readFileSync(new URL('./schema-v22.sql', import.meta.url), 'utf8'), 'inlined schema matches schema-v22.sql');
const rawSql = async (parts, ...vals) => { let t = parts[0]; vals.forEach((_, i) => t += `$${i + 1}` + parts[i + 1]); return (await pool.query(t, vals)).rows; };
assert.equal(await ensureSchema(rawSql), 'created', 'runtime migration creates the v2.2 tables');
// schema files are idempotent
for (const f of ['schema.sql', 'schema-v21.sql', 'schema-v22.sql']) await pool.query(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8'));
const queries = { n: 0 };
async function sql(parts, ...vals) {
  let text = parts[0];
  for (let i = 0; i < vals.length; i++) text += `$${i + 1}` + parts[i + 1];
  queries.n++;
  return (await pool.query(text, vals)).rows;
}
const TABLES = ['callbot_job_items', 'callbot_jobs', 'callbot_draft_scopes', 'callbot_personal_deliveries', 'callbot_deliveries',
  'callbot_campaigns', 'callbot_drafts', 'callbot_group_members', 'callbot_groups', 'callbot_settings', 'callbot_personal_targets', 'recipients'];

const TOKEN = 'TESTTOKEN';
function initData(userId, authDate = Math.floor(Date.now() / 1000), token = TOKEN) {
  const p = new URLSearchParams({ auth_date: String(authDate), query_id: 'q', user: JSON.stringify({ id: userId, first_name: 'X' }) });
  const check = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}

async function world({ env: extraEnv = {}, budgetMs = 45000, dialogs = null } = {}) {
  for (const t of TABLES) await pool.query(`TRUNCATE ${t} RESTART IDENTITY CASCADE`);
  await pool.query(`INSERT INTO recipients (chat_id, name, added_at) VALUES
    (10, '이상호(본인)', now() - interval '5 day'), (20, 'KIM JOHN', now() - interval '4 day'),
    (21, 'ㄷㄷㄷ', now() - interval '3 day'), (22, '박매니저', now() - interval '2 day')`);
  const w = { calls: [], pf: [], userSide: [], kicks: 0, clock: 1_000_000_000_000, fail: {}, opened: 0, closed: 0 };
  const now = () => w.clock;
  const sleep = async ms => { w.clock += ms; };
  let msgSeq = 500;
  const botMsgs = new Map();           // `${chat}:${id}` -> {kind,text}
  w.source = new Map();                // admin original message id -> {kind,text,file}
  async function tg(method, p) {
    w.calls.push({ method, p });
    w.clock += 50;
    if (w.fail.network?.has(`${method}:${p.chat_id}`)) throw new Error('fetch failed: ETIMEDOUT');
    if (w.fail.bot429 && method === 'copyMessage' && String(p.chat_id) === String(w.fail.bot429)) return { ok: false, error_code: 429, description: 'Too Many Requests: retry after 30' };
    if (w.fail.botBlocked?.has(String(p.chat_id)) && method === 'copyMessage') return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' };
    if (method === 'getMe') return { ok: true, result: { username: 'sh_call_bot' } };
    if (method === 'copyMessage') {
      const id = ++msgSeq, src = w.source.get(Number(p.message_id)) || { kind: 'text', text: '?' };
      botMsgs.set(`${p.chat_id}:${id}`, { ...src });
      if (String(p.chat_id) === '10') w.userSide.push({ id: 7000 + id, date: Math.floor(w.clock / 1000), ...src });
      return { ok: true, result: { message_id: id } };
    }
    if (method === 'editMessageMedia') {
      const m = botMsgs.get(`${p.chat_id}:${p.message_id}`);
      if (!m) return { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' };
      if (m.kind === 'text') return { ok: false, error_code: 400, description: 'Bad Request: there is no media in the message to edit' };
      return { ok: true, result: { message_id: p.message_id } };
    }
    if (method === 'sendMessage') return { ok: true, result: { message_id: ++msgSeq } };
    return { ok: true, result: true };
  }
  let fwd = 9000;
  const factory = async () => {
    w.opened++;
    return {
      async findSource(bot, since, match) {
        w.pf.push(['find', match?.kind, match?.text]);
        if (w.fail.ambiguous) return null;
        const hits = w.userSide.filter(m => m.date >= since && m.kind === (match?.kind || 'text') && m.text === (match?.text ?? ''));
        return hits.length === 1 ? hits[0].id : null;
      },
      async forward(bot, t, src) {
        const who = t.self ? 'self' : String(t.user_id);
        if (w.fail.flood?.has(who)) { const e = new Error('A wait of 30 seconds is required'); e.errorMessage = 'FLOOD'; e.seconds = 30; throw e; }
        if (w.fail.peer?.has(who)) { const e = new Error('PEER_ID_INVALID'); e.errorMessage = 'PEER_ID_INVALID'; e.code = 400; throw e; }
        if (w.fail.timeout?.has(who)) throw new Error('Request timed out');
        w.clock += 300;
        w.pf.push(['fwd', who, Number(src)]); return ++fwd;
      },
      async remove(t, id) {
        const who = t.self ? 'self' : String(t.user_id);
        if (w.fail.removeFail?.has(who)) { const e = new Error('MESSAGE_DELETE_FORBIDDEN'); e.errorMessage = 'MESSAGE_DELETE_FORBIDDEN'; throw e; }
        w.pf.push(['del', who, Number(id)]);
      },
      async sendSelf(text) { w.pf.push(['log', text]); },
      async search(q) {
        const all = dialogs || [
          { user_id: '21', access_hash: 'h21', name: 'ㄷㄷㄷ' }, { user_id: '301', access_hash: 'h301', name: '김건설 (@kimc)' },
          { user_id: '302', access_hash: 'h302', name: '이유틸' }, { user_id: '303', access_hash: 'h303', name: '최기타' },
          { user_id: '20', access_hash: 'h20', name: 'KIM JOHN' }, { user_id: '10', access_hash: 'h10', name: '본인' }];
        const s = String(q || '').toLowerCase();
        return all.filter(x => !s || x.user_id === s || x.name.toLowerCase().includes(s));
      },
      async close() { w.closed++; },
    };
  };
  const env = { TG_SECRET: 's', TG_TOKEN: TOKEN, ADMIN_CHAT_ID: '10', ...extraEnv };
  const deps = { sleep, now, budgetMs,
    kick: async jobId => { w.kicks++; await w.work(jobId); } };
  const handler = createHandler(sql, tg, env, factory, deps);
  const app = createAppApi(sql, tg, env, factory, deps);
  const mkRes = () => ({ code: 0, body: null, status(c) { this.code = c; return this; }, send(b) { this.body = b; return this; }, json(b) { this.body = b; return this; } });
  w.post = async update => { const res = mkRes(); await handler({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 's' }, body: update }, res); return res; };
  w.api = async (op, body = {}, who = 10, auth) => { const res = mkRes();
    await app({ method: 'POST', url: `/api/app?op=${op}`, headers: { 'x-tg-init-data': auth ?? initData(who) }, body }, res); return res; };
  w.work = async jobId => { const res = mkRes();
    await app({ method: 'POST', url: `/api/app?op=work&job=${jobId}`, headers: { 'x-callbot-worker': 's' }, body: {} }, res);
    assert.equal(res.code, 202); };
  w.sends = () => w.calls.filter(c => c.method === 'sendMessage').map(c => c.p.text);
  w.last = () => w.calls.filter(c => c.method === 'sendMessage' || c.method === 'editMessageText').at(-1)?.p;
  w.lastSend = () => w.calls.filter(c => c.method === 'sendMessage').at(-1)?.p;
  w.copies = () => w.calls.filter(c => c.method === 'copyMessage').map(c => String(c.p.chat_id));
  w.fwds = () => w.pf.filter(x => x[0] === 'fwd').map(x => x[1]);
  w.q = async (text, ...v) => (await pool.query(text, v)).rows;
  let mid = 100;
  w.adminMsg = async (text, extra = {}) => {
    const id = ++mid;
    const m = { message_id: id, chat: { id: 10, type: 'private' }, from: { id: 10 }, text, ...extra };
    const kind = extra.document ? 'document' : extra.photo ? 'photo' : 'text';
    w.source.set(id, { kind, text: extra.caption ?? text ?? '', file: extra.document?.file_name });
    if (extra.document || extra.photo) delete m.text;
    await w.post({ message: m });
    return id;
  };
  w.click = async data => w.post({ callback_query: { id: 'c', from: { id: 10 }, data, message: { message_id: 1, chat: { id: 10, type: 'private' } } } });
  w.buttons = p => (p?.reply_markup?.inline_keyboard || []).flat();
  return w;
}
const btn = (w, re) => w.buttons(w.last()).find(b => re.test(b.text));

// ---------- 0. initData verification ----------
{
  assert.ok(verifyInitData(initData(10), TOKEN));
  assert.equal(verifyInitData(initData(10, undefined, 'OTHER'), TOKEN), null, 'wrong bot token');
  assert.equal(verifyInitData(initData(10, Math.floor(Date.now() / 1000) - 90000), TOKEN), null, 'expired');
  assert.equal(verifyInitData(initData(10).replace('query_id=q', 'query_id=z'), TOKEN), null, 'tampered');
  const e1 = new Error('x'); e1.errorMessage = 'FLOOD'; e1.seconds = 3;
  const e2 = new Error('x'); e2.errorMessage = 'PEER_FLOOD';
  const e3 = new Error('x'); e3.errorMessage = 'USER_IS_BLOCKED'; e3.code = 400;
  assert.deepEqual([classifyPersonal(e1), classifyPersonal(e2), classifyPersonal(e3), classifyPersonal(new Error('timeout'))],
    ['halt', 'halt', 'failed', 'unknown']);
}

// ---------- 1. registration (item 1), unified list (item 2), groups (item 3) ----------
let W;
{
  const w = W = await world();
  assert.equal((await w.api('state', {}, 99)).code, 401, 'non-admin blocked');
  assert.equal((await w.api('state', {}, 10, 'bad')).code, 401, 'unsigned blocked');
  const d = (await w.api('dialogs')).body.dialogs;
  assert.ok(!d.some(x => x.id === '10'), 'admin not listed');
  assert.ok(d.every(x => !('access_hash' in x)), 'access_hash never leaves the server');
  assert.equal(d.find(x => x.id === '20').sub, true);
  const r = (await w.api('register', { ids: ['21', '301', '302', '999'] })).body;
  assert.deepEqual(r, { added: 3, missing: 1 });
  let st = (await w.api('state')).body;
  assert.deepEqual(st.people.map(p => `${p.id}:${p.route}:${p.sub}`), ['20:bot:true', '21:personal:true', '22:bot:true', '301:personal:false', '302:personal:false']);
  // per person one route; switching
  assert.match((await w.api('route', { id: '301', route: 'bot' })).body.error, /구독하지 않은/);
  assert.equal((await w.api('route', { id: '20', route: 'personal' })).body.ok, true);
  assert.equal((await w.api('route', { id: '20', route: 'bot' })).body.ok, true);
  assert.match((await w.api('route', { id: '10', route: 'personal' })).body.error, /본인/);
  // groups (duplicate members across groups)
  const g1 = (await w.api('group_save', { name: '건설', members: ['21', '301', '10'] })).body.id;
  const g2 = (await w.api('group_save', { name: '원전·유틸리티', members: ['301', '302', '20'] })).body.id;
  assert.match((await w.api('group_save', { name: '건설' })).body.error, /같은 이름/);
  st = (await w.api('state')).body;
  assert.deepEqual(st.groups.find(g => g.id === g1).members.sort(), ['21', '301'], 'admin never a group member');
  W.g1 = g1; W.g2 = g2;
  // /list still unified
  await w.adminMsg('/list');
  assert.match(w.lastSend().text, /수신자 6명 \(봇 DM 3 · 개인 채팅 3\)/);
}

// ---------- 2. send prompt: all default, group pick, approval snapshot, delivery, log (items 3,4,5) ----------
{
  const w = W;
  const src = await w.adminMsg('삼성E&A 비중확대 [TEST]');
  let p = w.lastSend();
  assert.match(p.text, /범위: 전체\n대상 5명 \(개인 채팅 3 · 봇 DM 2\)/);
  assert.equal(p.reply_to_message_id, src, 'prompt replies to the original (preview)');
  assert.ok(w.buttons(p).some(b => b.text === '✅ 발송 승인 (5명)' && b.callback_data === 'send:1'));
  assert.ok(w.buttons(p).some(b => b.web_app?.url.includes('draft=1')), 'individual pick opens the Mini App');
  assert.equal(w.copies().length, 0, 'nothing sent before approval');
  await w.click('grp:1');
  assert.ok(w.buttons(w.last()).some(b => b.text === '건설 (2)'));
  await w.click(`gt:1:${W.g1}`);
  await w.click(`gt:1:${W.g2}`);
  p = w.last();
  assert.match(p.text, /범위: 그룹: 건설, 원전·유틸리티\n대상 4명 \(개인 채팅 3 · 봇 DM 1\)/, 'union, duplicates once');
  // change membership AFTER approval must not affect the snapshot
  await w.click('send:1');
  await w.api('group_save', { id: W.g1, name: '건설', members: ['21', '301', '22'] });
  assert.deepEqual(w.copies().sort(), ['10', '20'], 'admin copy (forward source) + bot DM 20 only');
  assert.deepEqual(w.fwds(), ['21', '301', '302', 'self'], 'personal chats in order, then Saved Messages log');
  const srcId = w.pf.find(x => x[0] === 'fwd')[2];
  assert.ok(w.pf.filter(x => x[0] === 'fwd').every(x => x[2] === srcId), 'every forward uses the located bot copy');
  const log = w.pf.find(x => x[0] === 'log')[1];
  assert.match(log, /📤 발송 기록 .* KST\n범위: 그룹: 건설, 원전·유틸리티\n대상 4명 \(개인 채팅 3 · 봇 DM 1\)\n성공 4 · 실패 0 · 확인 필요 0 · 제외 0 · 대기 0/);
  const fin = w.calls.filter(c => c.method === 'editMessageText').at(-1).p;
  assert.match(fin.text, /✅ 발송 완료/);
  assert.ok(fin.reply_markup.inline_keyboard[0][0].web_app.url.includes('job=1'), 'detail history button');
  // idempotent: double click / webhook retry
  const n = w.pf.length, c = w.calls.length;
  await w.click('send:1');
  assert.equal(w.pf.length, n); assert.equal(w.calls.filter(x => x.method === 'copyMessage').length, 2);
  assert.ok(w.calls.length - c <= 1);
  // history API
  const jobs = (await w.api('jobs')).body.jobs;
  assert.equal(jobs[0].preview, '삼성E&A 비중확대 [TEST]'); assert.equal(jobs[0].sent, 4);
  const det = (await w.api('job', { id: '1' })).body.job;
  assert.deepEqual(det.items.map(i => `${i.route}:${i.id}:${i.status}`), ['bot:20:sent', 'personal:21:sent', 'personal:301:sent', 'personal:302:sent', 'log:-1:sent']);
  assert.equal(w.opened, w.closed, 'every MTProto connection closed');
  W.src = src;
}

// ---------- 3. correction needs confirmation; opted-out not resent (item 6) ----------
{
  const w = W;
  await w.post({ message: { message_id: 150, chat: { id: 20, type: 'private' }, from: { id: 20 }, text: '/stop' } });
  const before = w.pf.length, edits = w.calls.length;
  await w.post({ edited_message: { message_id: W.src, chat: { id: 10, type: 'private' }, from: { id: 10 }, text: '삼성E&A 비중확대 [TEST 수정]' } });
  const p = w.lastSend();
  assert.match(p.text, /✏️ 원본이 수정되었습니다. 받은 4명에게 정정할까요\?\n· 봇 DM 1명.*\n· 개인 채팅 3명: 이전 메시지 회수 후 재전송 \(알림이 다시 갑니다\)/);
  assert.equal(w.pf.length, before, 'nothing changed before confirmation');
  assert.ok(!w.calls.slice(edits).some(c => c.method === 'editMessageText' && c.p.chat_id === 20));
  const ok = w.buttons(p).find(b => b.text === '정정 반영').callback_data;
  await w.click(ok);
  const tail = w.pf.slice(before);
  assert.deepEqual(tail.filter(x => x[0] !== 'log').map(x => `${x[0]}:${x[1]}`),
    ['del:21', 'fwd:21', 'del:301', 'fwd:301', 'del:302', 'fwd:302', 'del:self', 'fwd:self']);
  assert.ok(!w.calls.some(c => c.method === 'editMessageText' && String(c.p.chat_id) === '20'), 'opted-out (/stop) person not edited');
  assert.ok(w.calls.some(c => c.method === 'editMessageText' && String(c.p.chat_id) === '10' && c.p.text === '삼성E&A 비중확대 [TEST 수정]'), 'admin copy (forward source) edited first');
  const det = (await w.api('job', { id: '2' })).body.job;
  assert.equal(det.kind, 'edit'); assert.equal(det.items.find(i => i.id === '20').status, 'skipped');
  await w.click(ok);
  assert.equal(w.pf.length, before + 9, 'confirm is single-use');
  // ignore button cancels without touching anything
  await w.post({ edited_message: { message_id: W.src, chat: { id: 10, type: 'private' }, from: { id: 10 }, text: '또 수정' } });
  const no = w.buttons(w.lastSend()).find(b => b.text === '무시').callback_data;
  const n2 = w.pf.length; await w.click(no); assert.equal(w.pf.length, n2);
  await w.post({ message: { message_id: 151, chat: { id: 20, type: 'private' }, from: { id: 20 }, text: '/start' } });
}

// ---------- 4. attachment replacement text -> PDF: bot fallback + new forward source (item 6) ----------
{
  const w = W;
  const before = w.pf.length;
  const rid = await w.adminMsg(null, { caption: '수정본 PDF', document: { file_id: 'F1', file_name: 'call.pdf' }, reply_to_message: { message_id: W.src, chat: { id: 10 } } });
  const p = w.lastSend();
  assert.match(p.text, /📎 첨부를 교체할까요\? \(받은 4명\)/);
  assert.equal(w.pf.length, before);
  await w.click(w.buttons(p).find(b => b.text === '교체 반영').callback_data);
  const media = w.calls.filter(c => c.method === 'editMessageMedia');
  assert.ok(media.length >= 2, 'tried in-place first');
  assert.ok(w.calls.some(c => c.method === 'copyMessage' && Number(c.p.message_id) === rid && String(c.p.chat_id) === '10'), 'admin copy recreated with the PDF');
  assert.ok(w.calls.some(c => c.method === 'copyMessage' && Number(c.p.message_id) === rid && String(c.p.chat_id) === '20'), 'bot DM 20 got the PDF anew');
  const newSrc = w.userSide.at(-2).id;   // admin copy as seen from the user side
  const fw = w.pf.slice(before).filter(x => x[0] === 'fwd');
  assert.equal(fw.length, 4);
  assert.ok(fw.every(x => x[2] === w.userSide.find(m => m.kind === 'document').id), 'personal chats re-forwarded from the new PDF copy');
  assert.ok(newSrc);
}

// ---------- 5. recall by replying to the bot copy, with confirmation ----------
{
  const w = W;
  const botCopyId = (await w.q(`SELECT recipient_message_id FROM callbot_deliveries WHERE campaign_id = 1 AND chat_id = 10`))[0].recipient_message_id;
  const before = w.pf.length;
  await w.adminMsg('/revoke', { reply_to_message: { message_id: Number(botCopyId), chat: { id: 10 } } });
  const p = w.lastSend();
  assert.match(p.text, /🗑 회수할까요\? 받은 4명의 메시지를 삭제합니다/);
  await w.click(w.buttons(p).find(b => b.text === '회수 실행').callback_data);
  assert.deepEqual(w.pf.slice(before).filter(x => x[0] !== 'log').map(x => `${x[0]}:${x[1]}`), ['del:21', 'del:301', 'del:302', 'del:self']);
  const rows = await w.q(`SELECT status FROM callbot_personal_deliveries WHERE campaign_id = 1`);
  assert.ok(rows.every(r => r.status === 'revoked'));
  const b = await w.q(`SELECT chat_id, status FROM callbot_deliveries WHERE campaign_id = 1 ORDER BY chat_id`);
  assert.deepEqual(b.map(r => `${r.chat_id}:${r.status}`), ['10:revoked', '20:revoked']);
}

// ---------- 6. Mini App individual pick -> prompt updated -> approval ----------
{
  const w = W;
  await w.adminMsg('개별 테스트');
  const draftId = (await w.q(`SELECT max(id) AS id FROM callbot_drafts`))[0].id;
  const g = (await w.api('draft_get', { draft: draftId })).body;
  assert.equal(g.status, 'pending'); assert.equal(g.preview, '개별 테스트');
  const r = (await w.api('draft_scope', { draft: draftId, scope: 'people', person_ids: ['22', '302'] })).body;
  assert.deepEqual([r.total, r.personal, r.bot], [2, 1, 1]);
  const edited = w.calls.filter(c => c.method === 'editMessageText').at(-1).p;
  assert.match(edited.text, /범위: 개별 선택\n대상 2명 \(개인 채팅 1 · 봇 DM 1\)/);
  const before = w.pf.length, cp = w.copies().length;
  await w.click(`send:${draftId}`);
  assert.deepEqual(w.copies().slice(cp), ['10', '22']);
  assert.deepEqual(w.fwds().slice(w.fwds().length - 2), ['302', 'self']);
  assert.ok(w.pf.length > before);
  assert.match((await w.api('draft_scope', { draft: draftId, scope: 'all' })).body.error, /이미 발송/);
  // zero targets -> no approve button
  await w.adminMsg('빈 그룹');
  const d2 = (await w.q(`SELECT max(id) AS id FROM callbot_drafts`))[0].id;
  await w.api('draft_scope', { draft: d2, scope: 'groups', group_ids: [] });
  assert.ok(!w.buttons(w.calls.filter(c => c.method === 'editMessageText').at(-1).p).some(b => /발송 승인/.test(b.text)));
  await w.click(`send:${d2}`);
  assert.match(w.lastSend().text, /0명이라 발송하지 않았습니다/);
}

// ---------- 7. FloodWait halts; failed/unknown never resent; resume only waiting (item 5) ----------
{
  const ppl = Array.from({ length: 8 }, (_, i) => ({ user_id: String(401 + i), access_hash: `h${401 + i}`, name: `매니저${i + 1}` }));
  const w = await world({ dialogs: ppl });
  await w.api('register', { ids: ppl.map(p => p.user_id) });
  await w.api('settings_set', { interval_ms: 2000 });
  w.fail.peer = new Set(['402']); w.fail.timeout = new Set(['403']); w.fail.flood = new Set(['405']);
  await w.adminMsg('flood test');
  await w.click('send:1');
  assert.deepEqual(w.fwds(), ['401', '404'], '402 failed, 403 unknown, halted at 405');
  let det = (await w.api('job', { id: '1' })).body.job;
  assert.equal(det.status, 'halted');
  const st = Object.fromEntries(det.items.map(i => [i.id, i.status]));
  assert.deepEqual([st['402'], st['403'], st['405'], st['406'], st['408'], st['-1']], ['failed', 'unknown', 'failed', 'queued', 'queued', 'queued']);
  const halt = w.sends().find(t => t.startsWith('남은 '));
  assert.match(halt, /남은 3명을 이어서/);
  assert.ok(!w.pf.some(x => x[0] === 'log'), 'no completion log while halted');
  // waiting people are not resent automatically, even via stall recovery
  await w.api('state');
  assert.deepEqual(w.fwds(), ['401', '404']);
  w.fail.flood = new Set();
  await w.click('resume:1');
  assert.deepEqual(w.fwds(), ['401', '404', '406', '407', '408', 'self'], 'only waiting targets; 402/403/405 not retried');
  det = (await w.api('job', { id: '1' })).body.job;
  assert.equal(det.status, 'done');
  assert.deepEqual([det.sent, det.failed, det.unknown, det.queued], [8, 2, 1, 0]);
  assert.match(w.pf.find(x => x[0] === 'log')[1], /실패: 매니저2.*PEER_ID_INVALID[\s\S]*확인 필요: 매니저3/);
  // Bot API 429 also halts
  const w2 = await world();
  w2.fail.bot429 = '20';
  await w2.adminMsg('bot flood');
  await w2.click('send:1');
  const j2 = (await w2.api('job', { id: '1' })).body.job;
  assert.equal(j2.status, 'halted'); assert.match(j2.halt_reason, /Too Many Requests/);
  assert.deepEqual(w2.copies(), ['10', '20'], '22 waits');
}

// ---------- 8. 50 people: interval + hand-over across invocations, each exactly once (item 5) ----------
{
  const ppl = Array.from({ length: 50 }, (_, i) => ({ user_id: String(1001 + i), access_hash: `h${i}`, name: `M${i + 1}` }));
  const w = await world({ dialogs: ppl });
  await w.api('register', { ids: ppl.map(p => p.user_id) });
  await w.api('settings_set', { interval_ms: 1500 });
  await w.adminMsg('50명 시험');
  const t0 = w.clock;
  await w.click('send:1');
  const f = w.fwds();
  assert.equal(f.length, 51); assert.equal(new Set(f).size, 51, 'no duplicates');
  assert.ok(w.kicks >= 1, `handed over ${w.kicks} times`);
  const gaps = w.clock - t0;
  assert.ok(gaps >= 50 * 1500, 'interval respected');
  const det = (await w.api('job', { id: '1' })).body.job;
  assert.deepEqual([det.status, det.sent, det.total], ['done', 53, 53]);
  const prog = w.calls.filter(c => c.method === 'editMessageText' && /진행 중/.test(c.p.text));
  assert.ok(prog.length >= 3, 'progress updated while sending');
  console.log(`  50명: hand-over ${w.kicks}회, 모의 소요 ${(gaps / 60000).toFixed(1)}분, DB 쿼리 ${queries.n}`);
}

// ---------- 9. preview safety: only allow-listed people actually receive ----------
{
  const w = await world({ env: { VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'x.vercel.app', VERCEL_AUTOMATION_BYPASS_SECRET: 'bp' } });
  await w.api('register', { ids: ['21', '301'] });
  await w.adminMsg('미리보기 시험');
  const p = w.lastSend();
  assert.match(p.text, /🧪 시험 모드: 허용 대상 외 4명은 실제로 보내지 않습니다/);
  assert.ok(w.buttons(p).find(b => b.web_app).web_app.url.includes('x-vercel-protection-bypass=bp'));
  await w.click('send:1');
  assert.deepEqual(w.copies(), ['10'], 'bot DM only to admin');
  assert.deepEqual(w.fwds(), ['self'], 'only Saved Messages log');
  await w.api('settings_set', { preview_allow: ['21', '20'] });
  await w.adminMsg('미리보기 시험2');
  await w.click('send:2');
  assert.deepEqual(w.copies().slice(1), ['10', '20']);
  assert.deepEqual(w.fwds().slice(1), ['21', 'self']);
  const det = (await w.api('job', { id: '2' })).body.job;
  assert.equal(det.items.filter(i => i.status === 'skipped').length, 2);
  // production rejects preview allow-list edits
  const wp = await world({ env: { VERCEL_ENV: 'production' } });
  assert.match((await wp.api('settings_set', { preview_allow: ['21'] })).body.error, /미리보기에서만/);
}

// ---------- 10. ambiguous source: personal 0, bot DM still delivered; log off setting ----------
{
  const w = await world();
  await w.api('register', { ids: ['301'] });
  await w.api('settings_set', { log: false });
  w.fail.ambiguous = true;
  await w.adminMsg('애매한 원본');
  await w.click('send:1');
  assert.deepEqual(w.copies().sort(), ['10', '20', '21', '22']);
  assert.deepEqual(w.fwds(), []);
  const det = (await w.api('job', { id: '1' })).body.job;
  assert.match(det.items.find(i => i.id === '301').error, /원본 확인 실패/);
  assert.ok(!det.items.some(i => i.route === 'log'), 'log disabled by setting');
}

// ---------- 11. remove person cleans all routes and groups; v2.0 commands still answer ----------
{
  const w = await world();
  await w.api('register', { ids: ['21'] });
  const g = (await w.api('group_save', { name: 'g', members: ['21', '22'] })).body.id;
  await w.api('remove', { id: '21' });
  const st = (await w.api('state')).body;
  assert.ok(!st.people.some(p => p.id === '21'));
  assert.deepEqual(st.groups.find(x => x.id === g).members, ['22']);
  await w.adminMsg('/home');
  assert.ok(w.calls.some(c => c.method === 'setChatMenuButton'));
  assert.match(w.lastSend().text, /콜봇 관리자 홈/);
  await w.post({ message: { message_id: 1, chat: { id: 77, type: 'private' }, from: { id: 77 }, text: 'hi' } });
  assert.match(w.lastSend().text, /발송 전용/);
  await w.adminMsg('/revoke');
  assert.match(w.lastSend().text, /답장으로/);
}

await pool.end();
console.log('PASS v2.2 (실제 PostgreSQL · 모의 Telegram): initData 검증, 대화 목록 다중 등록(access_hash 비노출), 통합 명단·경로 전환, 그룹(중복 제거·승인 시 스냅샷 고정), 전체/그룹/개별 범위·0명 차단, 승인 전 미발송·중복 클릭, 개인 채팅 포워딩·저장한 메시지 원본+요약·상세 이력, 정정 확인 버튼·수신 중단자 제외, 첨부 교체(텍스트→PDF, 새 원본 재포워딩), 봇 사본 답장 회수, FloodWait·429 중단·대기 유지·실패/확인 필요 미재발송·이어서 발송, 50명 간격·인보케이션 이어받기, 미리보기 허용 대상 외 미발송, 원본 불명확 시 개인 0건, 명단 삭제 정리');
