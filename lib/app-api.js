// Admin Mini App API (/api/app). Every call needs Telegram WebApp initData signed for this bot
// and issued to ADMIN_CHAT_ID. The worker hand-over (op=work) needs the internal secret instead.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createEngine, LOG_ID } from './engine.js';
import { makePrompts } from './prompts.js';
import { appUrl } from './urls.js';
import { ensureSchema } from './schema.js';

export function verifyInitData(initData, botToken, nowSec = Math.floor(Date.now() / 1000), maxAge = 86400) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expect = createHmac('sha256', secret).update(check).digest('hex');
  if (expect.length !== hash.length || !timingSafeEqual(Buffer.from(expect), Buffer.from(hash))) return null;
  const authDate = Number(params.get('auth_date'));
  if (!authDate || nowSec - authDate > maxAge) return null;
  try { return JSON.parse(params.get('user') || 'null'); } catch { return null; }
}

export function createAppApi(sql, tg, env, personalFactory, deps = {}) {
  const isAdmin = id => !!env.ADMIN_CHAT_ID && id != null && String(id) === String(env.ADMIN_CHAT_ID);
  const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const now = deps.now || (() => Date.now());
  const budgetMs = deps.budgetMs ?? 45000;

  return async (req, res) => {
    const started = now();
    let client = null;
    const personal = async () => (client ||= await personalFactory());
    const engine = createEngine({ sql, tg, env, personal, isAdmin, sleep, now,
      kick: deps.kick || (async () => {}), appUrl: q => appUrl(env, q) });
    const pending = [];
    const work = jobId => pending.push(engine.work(jobId, started + budgetMs));
    const finish = async () => {
      if (pending.length) {
        const all = Promise.allSettled(pending).then(async rs => {
          for (const r of rs) if (r.status === 'rejected') console.error('callbot job step failed', r.reason);
          if (client) await client.close();
        });
        if (deps.waitUntil) deps.waitUntil(all); else await all;
      } else if (client) await client.close();
    };
    const url = new URL(req.url || '/', 'http://x');
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      await ensureSchema(sql);
      const op = url.searchParams.get('op') || req.body?.op;
      if (op === 'work') {
        if (!env.TG_SECRET || req.headers['x-callbot-worker'] !== env.TG_SECRET) return res.status(401).json({ error: 'unauthorized' });
        work(Number(url.searchParams.get('job')));
        res.status(202).json({ ok: true });
        return;
      }
      const user = verifyInitData(req.headers['x-tg-init-data'], env.TG_TOKEN, Math.floor(now() / 1000));
      if (!user || !isAdmin(user.id)) return res.status(401).json({ error: '관리자 전용입니다. 텔레그램 콜봇 채팅에서 열어 주세요.' });
      const b = req.body || {};
      const result = await run(op, b);
      return res.status(result?.error ? 400 : 200).json(result);
    } catch (e) {
      console.error('callbot app failed', e);
      return res.status(500).json({ error: String(e?.errorMessage || e?.message || e).slice(0, 200) });
    } finally { await finish(); }

    async function peopleWithGroups() {
      const [list, groups] = [await engine.people(), await engine.groups()];
      return list.map(p => ({ id: p.id, name: p.name, route: p.route, sub: p.sub,
        groups: groups.filter(g => g.members.includes(p.id)).map(g => g.id) }));
    }
    async function dialogs(q) {
      const [list, rows] = [await engine.people(), await (await personal()).search(q || '', 300)];
      const byId = new Map(list.map(p => [p.id, p]));
      return rows.filter(r => !isAdmin(r.user_id)).map(r => ({ id: r.user_id, name: r.name,
        registered: byId.get(r.user_id)?.route === 'personal', sub: !!byId.get(r.user_id)?.sub }));
    }
    async function addTargets(ids) {
      const want = new Set(ids.map(String));
      const rows = (await (await personal()).search('', 500)).filter(r => want.has(r.user_id) && !isAdmin(r.user_id));
      for (const r of rows) await sql`INSERT INTO callbot_personal_targets (user_id, access_hash, name)
        VALUES (${r.user_id}, ${r.access_hash}, ${r.name})
        ON CONFLICT (user_id) DO UPDATE SET access_hash = ${r.access_hash}, name = ${r.name}`;
      return { added: rows.length, missing: want.size - rows.length };
    }
    async function jobInfo(id) {
      const j = (await sql`SELECT j.*, s.content_text, s.content_kind FROM callbot_jobs j
        JOIN callbot_campaigns c ON c.id = j.campaign_id
        LEFT JOIN callbot_drafts d ON d.admin_chat_id = c.source_chat_id AND d.source_message_id = c.source_message_id
        LEFT JOIN callbot_draft_scopes s ON s.draft_id = d.id
        WHERE j.id = ${id}`)[0];
      if (!j) return null;
      const c = await engine.counts(j.id);
      return { id: String(j.id), campaign_id: String(j.campaign_id), kind: j.kind, status: j.status, scope: j.scope_label,
        created_at: j.created_at, finished_at: j.finished_at, halt_reason: j.halt_reason,
        preview: (j.content_text || '').slice(0, 120), content_kind: j.content_kind,
        total: c.total, personal: c.personal, bot: c.bot, sent: c.sent, failed: c.failed, unknown: c.unknown,
        skipped: c.skipped, queued: c.queued,
        items: c.items.filter(i => i.route !== 'admin').map(i => ({ route: i.route, id: String(i.person_id), name: i.name,
          status: i.status, error: i.error })) };
    }
    async function startJob(job, text) {
      const pm = await tg('sendMessage', { chat_id: job.admin_chat_id, text });
      if (pm?.result?.message_id) await sql`UPDATE callbot_jobs SET progress_message_id = ${pm.result.message_id} WHERE id = ${job.id}`;
      work(job.id);
    }

    async function run(op, b) {
      switch (op) {
        case 'state': {
          for (const s of await engine.stalled()) work(Number(s.id));
          const set = await engine.settings();
          return { people: await peopleWithGroups(), groups: (await engine.groups()).map(g => ({ id: g.id, name: g.name, members: g.members })),
            settings: { interval_ms: set.interval_ms, log: set.log }, preview: engine.previewMode(),
            preview_allow: engine.previewMode() ? set.preview_allow : [] };
        }
        case 'dialogs': return { dialogs: await dialogs(b.q) };
        case 'register': {
          const ids = (b.ids || []).slice(0, 100);
          if (!ids.length) return { error: '선택한 사람이 없습니다.' };
          return await addTargets(ids);
        }
        case 'route': {
          const id = String(b.id || '');
          if (isAdmin(id)) return { error: '본인 계정은 바꿀 수 없습니다.' };
          if (b.route === 'personal') {
            const r = await addTargets([id]);
            return r.added ? { ok: true } : { error: '위원님 계정과의 1:1 대화를 찾지 못했습니다. 먼저 대화를 한 번 나눠 주세요.' };
          }
          const sub = await sql`SELECT chat_id FROM recipients WHERE chat_id = ${id}`;
          if (!sub.length) return { error: '봇을 구독하지 않은 분은 봇 DM으로 받을 수 없습니다.' };
          await sql`DELETE FROM callbot_personal_targets WHERE user_id = ${id}`;
          return { ok: true };
        }
        case 'remove': {
          const id = String(b.id || '');
          if (isAdmin(id)) return { error: '본인 계정은 삭제할 수 없습니다.' };
          await sql`DELETE FROM recipients WHERE chat_id = ${id}`;
          await sql`DELETE FROM callbot_personal_targets WHERE user_id = ${id}`;
          await sql`DELETE FROM callbot_group_members WHERE person_id = ${id}`;
          return { ok: true };
        }
        case 'group_save': {
          const name = String(b.name || '').trim().slice(0, 30);
          if (!name) return { error: '그룹 이름을 입력해 주세요.' };
          let id = b.id ? String(b.id) : null;
          if (id) {
            const dup = await sql`SELECT id FROM callbot_groups WHERE name = ${name} AND id <> ${id}`;
            if (dup.length) return { error: '같은 이름의 그룹이 있습니다.' };
            await sql`UPDATE callbot_groups SET name = ${name} WHERE id = ${id}`;
          } else {
            const made = await sql`INSERT INTO callbot_groups (name) VALUES (${name}) ON CONFLICT (name) DO NOTHING RETURNING id`;
            if (!made.length) return { error: '같은 이름의 그룹이 있습니다.' };
            id = String(made[0].id);
          }
          if (Array.isArray(b.members)) {
            await sql`DELETE FROM callbot_group_members WHERE group_id = ${id}`;
            for (const m of [...new Set(b.members.map(String))].filter(x => !isAdmin(x)))
              await sql`INSERT INTO callbot_group_members (group_id, person_id) VALUES (${id}, ${m}) ON CONFLICT DO NOTHING`;
          }
          return { ok: true, id };
        }
        case 'group_delete':
          await sql`DELETE FROM callbot_groups WHERE id = ${String(b.id)}`;
          return { ok: true };
        case 'settings_set': {
          if (b.interval_ms != null) await engine.setSetting('interval_ms', Number(b.interval_ms));
          if (b.log != null) await engine.setSetting('log', b.log ? 'on' : 'off');
          if (b.preview_allow != null) {
            if (!engine.previewMode()) return { error: '시험 허용 대상은 미리보기에서만 설정합니다.' };
            await engine.setSetting('preview_allow', (b.preview_allow || []).map(String).filter(x => /^\d+$/.test(x)).join(','));
          }
          return { ok: true };
        }
        case 'jobs': {
          const rows = await sql`SELECT id FROM callbot_jobs WHERE status <> 'pending' ORDER BY id DESC LIMIT 30`;
          const out = [];
          for (const r of rows) { const j = await jobInfo(r.id); delete j.items; out.push(j); }
          return { jobs: out };
        }
        case 'job': return { job: await jobInfo(String(b.id)) };
        case 'job_resume': {
          const job = await engine.resume(String(b.id));
          if (!job) return { error: '중단된 작업만 이어서 보낼 수 있습니다.' };
          work(Number(job.id));
          return { ok: true };
        }
        case 'job_revoke': {
          const j = (await sql`SELECT campaign_id, admin_chat_id FROM callbot_jobs WHERE id = ${String(b.id)} AND kind = 'send'`)[0];
          if (!j) return { error: '발송 작업이 아닙니다.' };
          const busy = await sql`SELECT id FROM callbot_jobs WHERE campaign_id = ${j.campaign_id} AND status IN ('queued','running')`;
          if (busy.length) return { error: '진행 중인 작업이 끝난 뒤 회수할 수 있습니다.' };
          const pendingJob = await engine.createChangeJob({ campaignId: j.campaign_id, kind: 'revoke', adminChatId: j.admin_chat_id });
          const job = await engine.confirmJob(pendingJob.id);
          await startJob(job, '🗑 회수 시작 (관리 화면에서 승인)');
          return { ok: true, id: String(job.id) };
        }
        case 'draft_get': {
          const { scopeRow } = makePrompts({ sql, tg, engine, env });
          const s = await scopeRow(String(b.draft));
          const d = (await sql`SELECT status FROM callbot_drafts WHERE id = ${String(b.draft)}`)[0];
          if (!s || !d) return { error: '발송 확인 메시지를 찾지 못했습니다.' };
          return { status: d.status, scope: s.scope, group_ids: (s.group_ids || []).map(String),
            person_ids: (s.person_ids || []).map(String), preview: (s.content_text || '').slice(0, 200), content_kind: s.content_kind };
        }
        case 'draft_scope': {
          const id = String(b.draft);
          const d = (await sql`SELECT admin_chat_id, status FROM callbot_drafts WHERE id = ${id}`)[0];
          if (!d || d.status !== 'pending') return { error: '이미 발송했거나 취소된 콜입니다.' };
          const scope = ['all', 'groups', 'people'].includes(b.scope) ? b.scope : 'all';
          const gids = (b.group_ids || []).map(String).filter(x => /^\d+$/.test(x));
          const pids = (b.person_ids || []).map(String).filter(x => /^\d+$/.test(x));
          await sql`UPDATE callbot_draft_scopes SET scope = ${scope}, group_ids = ${gids}, person_ids = ${pids}, updated_at = now()
            WHERE draft_id = ${id}`;
          await makePrompts({ sql, tg, engine, env }).refreshPrompt(d.admin_chat_id, id);
          const r = await engine.resolveScope({ scope, group_ids: gids, person_ids: pids });
          return { ok: true, total: r.list.length, personal: r.personal, bot: r.bot, label: r.label, blocked: r.blocked };
        }
        case 'scope_count': {
          const r = await engine.resolveScope({ scope: b.scope, group_ids: b.group_ids || [], person_ids: b.person_ids || [] });
          return { total: r.list.length, personal: r.personal, bot: r.bot, label: r.label, blocked: r.blocked };
        }
        default: return { error: `unknown op ${op}` };
      }
    }
  };
}
export { LOG_ID };
