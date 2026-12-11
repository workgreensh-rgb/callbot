import { AsyncLocalStorage } from 'node:async_hooks';
import { createEngine, media, contentMeta } from './engine.js';
import { appUrl } from './urls.js';
import { makePrompts } from './prompts.js';
import { ensureSchema } from './schema.js';

function count(rows) {
  return `성공 ${rows.filter(x => x.status === 'sent').length}명 · 실패 ${rows.filter(x => x.status === 'failed').length}명 · 확인 필요 ${rows.filter(x => x.status === 'sending').length}명`;
}

// deps (v2.2, used only when PERSONAL_FWD=on):
//   waitUntil(promise)  keep the invocation alive after the response (Vercel waitUntil)
//   kick(jobId)         hand a job over to a fresh invocation
//   sleep, now, budgetMs
export function createHandler(sql, tg, env, personalFactory = null, deps = {}) {
  const isAdmin = id => !!env.ADMIN_CHAT_ID && id != null && String(id) === String(env.ADMIN_CHAT_ID);
  if (env.ISOLATED_TEST_CHAT_ID && !isAdmin(env.ISOLATED_TEST_CHAT_ID))
    throw new Error('ISOLATED_TEST_CHAT_ID must equal ADMIN_CHAT_ID');
  const send = (id, text, extra = {}) => tg('sendMessage', { chat_id: id, text, ...extra });
  const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const now = deps.now || (() => Date.now());
  const budgetMs = deps.budgetMs ?? 45000;

  // ---- v2.1/v2.2 personal-chat forwarding (off unless PERSONAL_FWD=on) ----
  // One MTProto connection per invocation, closed after the response and any deferred work.
  const requestScope = new AsyncLocalStorage();
  const personalOn = () => !!personalFactory;
  async function pf() {
    const scope = requestScope.getStore();
    return (scope.client ||= await personalFactory());
  }
  const engine = personalOn() ? createEngine({ sql, tg, env, personal: pf, isAdmin, sleep, now,
    kick: deps.kick || (async () => {}), appUrl: q => appUrl(env, q) }) : null;
  const later = fn => { const scope = requestScope.getStore(); scope.pending.push(fn()); };
  const startWork = jobId => later(() => engine.work(jobId, requestScope.getStore().started + budgetMs));

  // Unified list for /list, /padd, /premove, /remove: bot subscribers (admin included, /list order),
  // then personal-only targets. route = 'personal' when registered for personal chat.
  async function unifiedList() {
    const subs = await sql`SELECT chat_id, name, added_at FROM recipients ORDER BY added_at`;
    const targets = personalOn() ? await sql`SELECT user_id, access_hash, name FROM callbot_personal_targets ORDER BY added_at, user_id` : [];
    const tset = new Set(targets.map(t => String(t.user_id)));
    const list = subs.map(r => ({ id: String(r.chat_id), name: r.name, route: tset.has(String(r.chat_id)) ? 'personal' : 'bot', sub: true }));
    for (const t of targets) if (!list.some(x => x.id === String(t.user_id)))
      list.push({ id: String(t.user_id), name: t.name, route: 'personal', sub: false });
    return list;
  }

  async function campaign(source, kind, contentKind = media(source)?.type || 'text') {
    const rows = await sql`INSERT INTO callbot_campaigns
      (source_chat_id, source_message_id, source_kind, content_kind)
      VALUES (${source.chat.id}, ${source.message_id}, ${kind}, ${contentKind})
      ON CONFLICT (source_chat_id, source_message_id) DO NOTHING RETURNING *`;
    return rows[0];
  }
  // v2.0 delivery (channel posts, and every send when PERSONAL_FWD is off).
  async function deliver(job) {
    // Preview deployments can exercise the real bot without contacting subscribers.
    // The test destination must be the administrator's own private chat.
    const isolated = env.ISOLATED_TEST_CHAT_ID && isAdmin(env.ISOLATED_TEST_CHAT_ID);
    const recipients = isolated
      ? [{ chat_id: env.ISOLATED_TEST_CHAT_ID }]
      : await sql`SELECT chat_id FROM recipients`;
    for (let offset = 0; offset < recipients.length; offset += 5) {
      await Promise.all(recipients.slice(offset, offset + 5).map(async recipient => {
      // Claim before calling Telegram. A crash after acceptance remains "sending".
      const claim = await sql`INSERT INTO callbot_deliveries (campaign_id, chat_id, status)
        VALUES (${job.id}, ${recipient.chat_id}, 'sending')
        ON CONFLICT (campaign_id, chat_id) DO NOTHING RETURNING chat_id`;
      if (!claim.length) return;
      let result;
      try {
        result = await tg('copyMessage', {
          chat_id: recipient.chat_id, from_chat_id: job.source_chat_id,
          message_id: job.source_message_id,
        });
      } catch (error) { result = { ok: false, description: error.message }; }
      if (result.ok && result.result?.message_id) {
        await sql`UPDATE callbot_deliveries SET status = 'sent',
          recipient_message_id = ${result.result.message_id}, updated_at = now()
          WHERE campaign_id = ${job.id} AND chat_id = ${recipient.chat_id}`;
      } else {
        await sql`UPDATE callbot_deliveries SET status = 'failed',
          error = ${String(result.description || 'Telegram error').slice(0, 300)}, updated_at = now()
          WHERE campaign_id = ${job.id} AND chat_id = ${recipient.chat_id}`;
      }
      }));
    }
    return count(await sql`SELECT status FROM callbot_deliveries WHERE campaign_id = ${job.id}`);
  }
  async function change(source, replacement, revoke) {
    const jobs = await sql`SELECT * FROM callbot_campaigns
      WHERE source_chat_id = ${source.chat.id} AND source_message_id = ${source.message_id}`;
    if (!jobs.length) return '발송 이력이 없는 원본 메시지입니다.';
    const job = jobs[0];
    const deliveries = await sql`SELECT chat_id, recipient_message_id FROM callbot_deliveries
      WHERE campaign_id = ${job.id} AND status = 'sent'`;
    let success = 0, failed = 0;
    for (const item of deliveries) {
      let method, payload = { chat_id: item.chat_id, message_id: item.recipient_message_id };
      if (revoke) method = 'deleteMessage';
      else if (media(replacement || {})) {
        const file = media(replacement);
        method = 'editMessageMedia';
        payload.media = { type: file.type, media: file.id, caption: replacement.caption || '' };
      } else if (media(source)) {
        method = 'editMessageCaption'; payload.caption = source.caption || '';
      } else {
        method = 'editMessageText'; payload.text = source.text || '';
      }
      let result;
      try { result = await tg(method, payload); }
      catch (error) { result = { ok: false, description: error.message }; }
      const ok = result.ok || (!revoke && /message is not modified/i.test(result.description || ''));
      if (ok) {
        success++;
        await sql`UPDATE callbot_deliveries SET status = ${revoke ? 'revoked' : 'sent'},
          error = NULL, updated_at = now()
          WHERE campaign_id = ${job.id} AND chat_id = ${item.chat_id}`;
      } else {
        failed++;
        await sql`UPDATE callbot_deliveries SET error = ${String(result.description || 'Telegram error').slice(0, 300)},
          updated_at = now() WHERE campaign_id = ${job.id} AND chat_id = ${item.chat_id}`;
      }
    }
    return `${revoke ? '회수' : replacement ? '첨부 교체' : '수정'}: 성공 ${success}명 · 실패 ${failed}명`;
  }

  // ---- v2.2 prompts ----
  const webApp = (text, query) => ({ text, web_app: { url: appUrl(env, query) } });
  const { scopeRow, draftPrompt, refreshPrompt } = engine ? makePrompts({ sql, tg, engine, env }) : {};
  async function campaignFor(chatId, ref) {
    const direct = await sql`SELECT * FROM callbot_campaigns WHERE source_chat_id = ${chatId} AND source_message_id = ${ref.message_id}`;
    if (direct.length) return direct[0];
    // The admin may reply to the bot's copy instead of the original.
    const viaCopy = await sql`SELECT c.* FROM callbot_campaigns c JOIN callbot_deliveries d ON d.campaign_id = c.id
      WHERE d.chat_id = ${chatId} AND d.recipient_message_id = ${ref.message_id}`;
    return viaCopy[0] || null;
  }
  async function changePrompt(chatId, replyTo, job) {
    const p = await engine.previewChange(job.campaign_id);
    const head = job.kind === 'edit' ? `✏️ 원본이 수정되었습니다. 받은 ${p.bot + p.personal}명에게 정정할까요?`
      : job.kind === 'replace' ? `📎 첨부를 교체할까요? (받은 ${p.bot + p.personal}명)`
      : `🗑 회수할까요? 받은 ${p.bot + p.personal}명의 메시지를 삭제합니다.`;
    const lines = [head];
    if (job.kind === 'edit') lines.push(`· 봇 DM ${p.bot}명: 메시지 수정 (알림 없음)`, `· 개인 채팅 ${p.personal}명: 이전 메시지 회수 후 재전송 (알림이 다시 갑니다)`);
    if (job.kind === 'replace') lines.push(`· 봇 DM ${p.bot}명: 첨부 교체 (형식이 달라 교체가 안 되면 삭제 후 새로 전송)`, `· 개인 채팅 ${p.personal}명: 이전 메시지 회수 후 재전송 (알림이 다시 갑니다)`);
    if (job.kind !== 'revoke') lines.push('· 수신을 중단한 분에게는 반영하지 않습니다');
    const okText = job.kind === 'edit' ? '정정 반영' : job.kind === 'replace' ? '교체 반영' : '회수 실행';
    const r = await send(chatId, lines.join('\n'), { reply_to_message_id: replyTo,
      reply_markup: { inline_keyboard: [[{ text: okText, callback_data: `ok:${job.id}` }, { text: job.kind === 'edit' ? '무시' : '취소', callback_data: `no:${job.id}` }]] } });
    if (r?.result?.message_id) await sql`UPDATE callbot_jobs SET prompt_message_id = ${r.result.message_id} WHERE id = ${job.id}`;
  }
  async function beginJob(chatId, job, promptId, promptText) {
    if (promptId) await tg('editMessageText', { chat_id: chatId, message_id: promptId, text: promptText });
    const pm = await send(chatId, '⏳ 준비 중…');
    if (pm?.result?.message_id) await sql`UPDATE callbot_jobs SET progress_message_id = ${pm.result.message_id} WHERE id = ${job.id}`;
    startWork(job.id);
  }
  async function homeMessage(chatId) {
    await tg('setChatMenuButton', { chat_id: chatId, menu_button: { type: 'web_app', text: '관리', web_app: { url: appUrl(env) } } });
    await send(chatId, '🏠 콜봇 관리자 홈\n\n✍️ 콜 작성 및 발송: 이 채팅에 텍스트·PDF·이미지를 보내면 발송 확인이 뜹니다. (텍스트와 첨부는 캡션으로 한 메시지에)\n정정: 원본을 수정하거나 새 첨부로 답장 · 회수: 원본에 /revoke 답장',
      { reply_markup: { inline_keyboard: [[webApp('👥 매니저 명단 관리', 'tab=people')], [webApp('🗂 발송 이력', 'tab=history')], [webApp('⚙️ 설정', 'tab=settings')]] } });
  }

  async function personalCallback(cb, chatId, res) {
    const data = cb.data || '';
    let m;
    if ((m = /^padd:(\d+)$/.exec(data))) {
      const found = (await (await pf()).search(m[1])).find(x => x.user_id === m[1]);
      if (!found) { await send(chatId, '대상을 다시 찾지 못했습니다. /padd 로 다시 검색해 주세요.'); return res.status(200).send('ok'); }
      await sql`INSERT INTO callbot_personal_targets (user_id, access_hash, name)
        VALUES (${found.user_id}, ${found.access_hash}, ${found.name})
        ON CONFLICT (user_id) DO UPDATE SET access_hash = ${found.access_hash}, name = ${found.name}`;
      const dup = await sql`SELECT chat_id FROM recipients WHERE chat_id = ${found.user_id}`;
      await send(chatId, `개인 채팅으로 전환: ${found.name}` +
        (dup.length ? '\n이제 봇 DM 대신 위원님과의 1:1 채팅으로 받습니다.' : '\n(봇 구독자가 아닌 분 · 개인 채팅으로만 받습니다)'));
      return res.status(200).send('ok');
    }
    if ((m = /^(all|grp|back):(\d+)$/.exec(data))) {
      const id = Number(m[2]);
      const pending = await sql`SELECT id FROM callbot_drafts WHERE id = ${id} AND admin_chat_id = ${chatId} AND status = 'pending'`;
      if (!pending.length) return res.status(200).send('ignored');
      if (m[1] === 'all') await sql`UPDATE callbot_draft_scopes SET scope = 'all', updated_at = now() WHERE draft_id = ${id}`;
      await refreshPrompt(chatId, id, m[1] === 'grp' ? 'groups' : 'main');
      return res.status(200).send('ok');
    }
    if ((m = /^gt:(\d+):(\d+)$/.exec(data))) {
      const id = Number(m[1]), gid = String(m[2]);
      const s = await scopeRow(id);
      const pending = await sql`SELECT id FROM callbot_drafts WHERE id = ${id} AND admin_chat_id = ${chatId} AND status = 'pending'`;
      if (!s || !pending.length) return res.status(200).send('ignored');
      const cur = new Set((s.scope === 'groups' ? s.group_ids : []).map(String));
      if (cur.has(gid)) cur.delete(gid); else cur.add(gid);
      await sql`UPDATE callbot_draft_scopes SET scope = 'groups', group_ids = ${[...cur]}, updated_at = now() WHERE draft_id = ${id}`;
      await refreshPrompt(chatId, id, 'groups');
      return res.status(200).send('ok');
    }
    if ((m = /^cancel:(\d+)$/.exec(data))) {
      const id = Number(m[1]);
      const cancelled = await sql`UPDATE callbot_drafts SET status = 'cancelled'
        WHERE id = ${id} AND admin_chat_id = ${chatId} AND status = 'pending' RETURNING id`;
      if (cancelled.length) {
        const s = await scopeRow(id);
        if (s?.prompt_message_id) await tg('editMessageText', { chat_id: chatId, message_id: s.prompt_message_id, text: '발송을 취소했습니다.' });
        else await send(chatId, '발송을 취소했습니다.');
      }
      return res.status(200).send('ok');
    }
    if ((m = /^send:(\d+)$/.exec(data))) {
      const id = Number(m[1]);
      const drafts = await sql`UPDATE callbot_drafts SET status = 'sending'
        WHERE id = ${id} AND admin_chat_id = ${chatId} AND status = 'pending'
          AND created_at > now() - interval '30 minutes' RETURNING *`;
      if (!drafts.length) {
        const old = await sql`SELECT status FROM callbot_drafts WHERE id = ${id} AND status = 'pending'`;
        if (old.length) await send(chatId, '확인 시간(30분)이 지났습니다. 원본을 다시 보내 주세요.');
        return res.status(200).send('already-handled');
      }
      const s = await scopeRow(id);
      const scope = { scope: s?.scope || 'all', group_ids: s?.group_ids || [], person_ids: s?.person_ids || [] };
      if (!(await engine.resolveScope(scope)).list.length) {
        await sql`UPDATE callbot_drafts SET status = 'pending' WHERE id = ${id}`;
        await send(chatId, '대상이 0명이라 발송하지 않았습니다.');
        return res.status(200).send('ok');
      }
      const camp = await campaign({ chat: { id: chatId }, message_id: drafts[0].source_message_id }, 'admin', s?.content_kind || 'text');
      if (!camp) return res.status(200).send('already-sent');
      const made = await engine.createSendJob({ campaign: camp, adminChatId: chatId, scope,
        match: { kind: s?.content_kind || 'text', text: s?.content_text ?? '', file: s?.file_name }, promptMessageId: s?.prompt_message_id });
      await sql`UPDATE callbot_drafts SET status = 'sent' WHERE id = ${id}`;
      if (!made) return res.status(200).send('already-sent');
      const r = made.resolved;
      await beginJob(chatId, made.job, s?.prompt_message_id,
        `✅ 발송 승인 · 범위: ${r.label} · 대상 ${r.list.length}명 (개인 채팅 ${r.personal} · 봇 DM ${r.bot})`);
      return res.status(200).send('ok');
    }
    if ((m = /^(ok|no):(\d+)$/.exec(data))) {
      const id = Number(m[2]);
      const own = await sql`SELECT * FROM callbot_jobs WHERE id = ${id} AND admin_chat_id = ${chatId}`;
      if (!own.length) return res.status(200).send('ignored');
      if (m[1] === 'no') {
        const c = await sql`UPDATE callbot_jobs SET status = 'cancelled' WHERE id = ${id} AND status = 'pending' RETURNING id`;
        if (c.length && own[0].prompt_message_id) await tg('editMessageText', { chat_id: chatId, message_id: own[0].prompt_message_id, text: '취소했습니다. 받은 분들의 메시지는 그대로입니다.' });
        return res.status(200).send('ok');
      }
      const job = await engine.confirmJob(id);
      if (!job) return res.status(200).send('already-handled');
      const label = { edit: '정정', replace: '첨부 교체', revoke: '회수' }[job.kind];
      await beginJob(chatId, job, job.prompt_message_id, `✅ ${label} 승인`);
      return res.status(200).send('ok');
    }
    if ((m = /^resume:(\d+)$/.exec(data))) {
      const job = await engine.resume(Number(m[1]));
      if (job && String(job.admin_chat_id) === String(chatId)) {
        await tg('editMessageText', { chat_id: chatId, message_id: cb.message.message_id, text: '▶ 남은 대상 이어서 발송합니다.' });
        startWork(job.id);
      }
      return res.status(200).send('ok');
    }
    return res.status(200).send('ignored');
  }

  async function personalAdminMessage(msg, value, chatId, res) {
    if (/^\/(home|menu)(?:\s|@|$)/.test(value)) { await homeMessage(chatId); return res.status(200).send('ok'); }
    if (/^\/revoke(?:\s|$)/.test(value)) {
      const camp = msg.reply_to_message ? await campaignFor(chatId, msg.reply_to_message) : null;
      if (!msg.reply_to_message) await send(chatId, '회수할 원본 메시지에 답장으로 /revoke를 입력해주세요.');
      else if (!camp) await send(chatId, '발송 이력이 없는 메시지입니다. 위원님이 보낸 원본(또는 봇 사본)에 답장해 주세요.');
      else await changePrompt(chatId, msg.message_id, await engine.createChangeJob({ campaignId: camp.id, kind: 'revoke', adminChatId: chatId }));
      return res.status(200).send('ok');
    }
    if (media(msg) && msg.reply_to_message) {
      const camp = await campaignFor(chatId, msg.reply_to_message);
      if (!camp) await send(chatId, '발송 이력이 없는 원본 메시지입니다.');
      else await changePrompt(chatId, msg.message_id, await engine.createChangeJob({ campaignId: camp.id, kind: 'replace', adminChatId: chatId, replacement: msg }));
      return res.status(200).send('ok');
    }
    return null;
  }

  // Preview-only webhook switch, so nobody has to handle the bot token by hand.
  // Reachable only on a Vercel *preview* deployment (behind Vercel Authentication) with
  // PERSONAL_FWD=on. Targets are fixed: this preview, or the production domain.
  async function webhookAdmin(req, res) {
    const action = new URL(req.url, 'http://x').searchParams.get('action') || 'status';
    const allowed = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'callback_query'];
    const show = async () => {
      const i = (await tg('getWebhookInfo', {})).result || {};
      let host = '(none)'; try { host = new URL(i.url).host; } catch { /* empty */ }
      return { host, pending: i.pending_update_count || 0, last_error: i.last_error_message || null };
    };
    let result = null;
    if (action === 'preview') {
      if (!env.VERCEL_BRANCH_URL || !env.VERCEL_AUTOMATION_BYPASS_SECRET)
        return res.status(400).json({ error: 'VERCEL_BRANCH_URL or VERCEL_AUTOMATION_BYPASS_SECRET missing' });
      const url = `https://${env.VERCEL_BRANCH_URL}/api/webhook?x-vercel-protection-bypass=${encodeURIComponent(env.VERCEL_AUTOMATION_BYPASS_SECRET)}`;
      result = await tg('setWebhook', { url, secret_token: env.TG_SECRET, allowed_updates: allowed });
    } else if (action === 'production') {
      const url = `https://${env.PRODUCTION_HOST || 'callbot-hazel.vercel.app'}/api/webhook`;
      result = await tg('setWebhook', { url, secret_token: env.TG_SECRET, allowed_updates: allowed });
    }
    // Format check only; never returns the session itself.
    const sess = String(env.TG_USER_SESSION || '').trim();
    const session_check = { length: sess.length, starts_with_1: sess.startsWith('1'),
      base64_chars_only: /^[A-Za-z0-9+/=_-]*$/.test(sess.slice(1)),
      api_id_numeric: /^\d+$/.test(String(env.TG_API_ID || '').trim()),
      api_hash_len: String(env.TG_API_HASH || '').trim().length };
    return res.status(200).json({ action, ok: result ? !!result.ok : null, session_check,
      description: result?.description || null, webhook: await show() });
  }

  const handle = async (req, res) => {
    if (req.method === 'GET' && env.VERCEL_ENV === 'preview' && personalOn() &&
        /[?&]admin=webhook(?:&|$)/.test(req.url || '')) return webhookAdmin(req, res);
    if (req.method !== 'POST') return res.status(200).send('ok');
    if (!env.TG_SECRET || req.headers['x-telegram-bot-api-secret-token'] !== env.TG_SECRET)
      return res.status(401).send('unauthorized');
    const update = req.body || {};
    try {
      if (personalOn()) await ensureSchema(sql);
      if (update.callback_query) {
        const cb = update.callback_query, chatId = cb.message?.chat?.id;
        await tg('answerCallbackQuery', { callback_query_id: cb.id });
        if (!isAdmin(cb.from?.id) || !isAdmin(chatId)) return res.status(200).send('ignored');
        if (personalOn()) return personalCallback(cb, chatId, res);
        const match = /^(send|cancel):(\d+)$/.exec(cb.data || '');
        if (!match) return res.status(200).send('ignored');
        const id = Number(match[2]);
        if (match[1] === 'cancel') {
          const cancelled = await sql`UPDATE callbot_drafts SET status = 'cancelled'
            WHERE id = ${id} AND admin_chat_id = ${chatId} AND status = 'pending' RETURNING id`;
          if (cancelled.length) await send(chatId, '발송을 취소했습니다.');
          return res.status(200).send('ok');
        }
        const drafts = await sql`UPDATE callbot_drafts SET status = 'sending'
          WHERE id = ${id} AND admin_chat_id = ${chatId} AND status = 'pending'
            AND created_at > now() - interval '15 minutes' RETURNING *`;
        if (!drafts.length) return res.status(200).send('already-handled');
        const source = { chat: { id: chatId }, message_id: drafts[0].source_message_id };
        const job = await campaign(source, 'admin');
        if (!job) return res.status(200).send('already-sent');
        const report = await deliver(job);
        await sql`UPDATE callbot_drafts SET status = 'sent' WHERE id = ${id}`;
        await send(chatId, `전체 발송 결과: ${report}`);
        return res.status(200).send('ok');
      }
      if (update.channel_post) {
        const post = update.channel_post;
        if (env.CHANNEL_ID && String(post.chat.id) !== String(env.CHANNEL_ID))
          return res.status(200).send('ignored');
        const job = await campaign(post, 'channel');
        if (!job) return res.status(200).send('already-sent');
        const report = await deliver(job);
        if (env.ADMIN_CHAT_ID) await send(env.ADMIN_CHAT_ID, `채널 발송 결과: ${report}`);
        return res.status(200).send('ok');
      }
      if (update.edited_channel_post) {
        const post = update.edited_channel_post;
        if (env.CHANNEL_ID && String(post.chat.id) !== String(env.CHANNEL_ID))
          return res.status(200).send('ignored');
        if (env.ADMIN_CHAT_ID) await send(env.ADMIN_CHAT_ID, await change(post));
        return res.status(200).send('ok');
      }
      if (update.edited_message?.chat?.type === 'private') {
        const msg = update.edited_message;
        if (isAdmin(msg.chat.id) && isAdmin(msg.from?.id)) {
          if (!personalOn()) { await send(msg.chat.id, await change(msg)); return res.status(200).send('ok'); }
          // v2.2: an edit before approval updates the draft; after sending it asks before correcting.
          const meta = contentMeta(msg);
          const draft = await sql`SELECT d.id, d.status FROM callbot_drafts d
            WHERE d.admin_chat_id = ${msg.chat.id} AND d.source_message_id = ${msg.message_id}`;
          const camp = await sql`SELECT * FROM callbot_campaigns WHERE source_chat_id = ${msg.chat.id} AND source_message_id = ${msg.message_id}`;
          if (camp.length) {
            const job = await engine.createChangeJob({ campaignId: camp[0].id, kind: 'edit', adminChatId: msg.chat.id, newText: meta.text });
            await changePrompt(msg.chat.id, msg.message_id, job);
          } else if (draft.length) {
            await sql`UPDATE callbot_draft_scopes SET content_text = ${meta.text}, updated_at = now() WHERE draft_id = ${draft[0].id}`;
          } else await send(msg.chat.id, '발송 이력이 없는 원본 메시지입니다.');
        }
        return res.status(200).send('ok');
      }
      const msg = update.message;
      if (msg?.chat?.type !== 'private') return res.status(200).send('ok');
      const chatId = msg.chat.id, from = msg.from || {}, value = (msg.text || '').trim();
      const name = [from.first_name, from.last_name].filter(Boolean).join(' ') +
        (from.username ? ` (@${from.username})` : '');
      const admin = isAdmin(chatId) && isAdmin(from.id);
      if (/^\/start(?:\s|$)/.test(value)) {
        await sql`INSERT INTO recipients (chat_id, name) VALUES (${chatId}, ${name})
          ON CONFLICT (chat_id) DO UPDATE SET name = ${name}`;
        await send(chatId, [
          '등록이 완료되었습니다. 앞으로 콜 메세지를 이 채팅으로 받게 됩니다.', '', '[안내사항]',
          '안녕하세요 교보증권 이상호 연구원입니다. 조금 더 효율적으로 메세지 송부를 위해서 call bot 등록을 요청 드렸습니다 응해주셔서 감사합니다. 좋은 아이디어를 조금 더 많이 콜하며 업무에 도움이 되도록 보답하겠습니다. 오늘도 좋은하루 되십시오.',
          '', '* 이 봇은 발송 전용입니다. 이 채팅에 남기신 메시지는 발신자에게 전달되지 않습니다.',
          '* 문의 및 회신은 발신자에게 직접 연락 부탁드립니다.',
          '* 수신을 중단하시려면 /stop, 다시 받으시려면 /start 를 입력해주세요.',
        ].join('\n'));
        if (admin && personalOn()) await homeMessage(chatId);
        return res.status(200).send('ok');
      }
      if (/^\/stop(?:\s|$)/.test(value)) {
        await sql`DELETE FROM recipients WHERE chat_id = ${chatId}`;
        await send(chatId, '수신이 중단되었습니다. 다시 받으시려면 /start 를 입력해주세요.');
        return res.status(200).send('ok');
      }
      if (!admin) {
        await send(chatId, '이 봇은 콜 메시지 발송 전용입니다.\n이 채팅에 남기신 메시지는 발신자에게 전달되지 않습니다. 문의는 발신자에게 직접 연락 부탁드립니다.\n\n수신 중단 /stop · 수신 재개 /start');
        return res.status(200).send('ok');
      }
      // Preview only: admin sends /restore to point the bot back at production (no browser needed).
      if (env.VERCEL_ENV === 'preview' && personalOn() && /^\/restore(?:\s|$)/.test(value)) {
        const url = `https://${env.PRODUCTION_HOST || 'callbot-hazel.vercel.app'}/api/webhook`;
        const r = await tg('setWebhook', { url, secret_token: env.TG_SECRET,
          allowed_updates: ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'callback_query'] });
        if (r.ok) await tg('setChatMenuButton', { chat_id: chatId, menu_button: { type: 'default' } });
        await send(chatId, r.ok ? `운영 복구 완료: 봇 연결 → ${new URL(url).host}` : `운영 복구 실패: ${r.description || 'unknown'} (다시 /restore)`);
        return res.status(200).send('ok');
      }
      if (/^\/list(?:\s|$)/.test(value)) {
        let text;
        if (personalOn()) {
          const list = await unifiedList();
          const nb = list.filter(x => x.route === 'bot').length, np = list.length - nb;
          text = list.length
            ? `수신자 ${list.length}명 (봇 DM ${nb} · 개인 채팅 ${np})\n` + list.map((x, i) =>
                `${i + 1}. ${x.name || '(이름없음)'} — ${x.route === 'personal' ? '개인 채팅' : '봇 DM'}${x.sub ? '' : ' (봇 미구독)'} — ${x.id}`).join('\n') +
              '\n\n/padd 번호 → 개인 채팅으로 전환 · /premove 번호 → 봇 DM으로 되돌림 · 관리 화면: /home'
            : '등록된 수신자가 없습니다.';
        } else {
          const rows = await sql`SELECT chat_id, name, added_at FROM recipients ORDER BY added_at`;
          text = rows.length
            ? `수신자 ${rows.length}명\n${rows.map((r, i) => `${i + 1}. ${r.name || '(이름없음)'} — ${r.chat_id}`).join('\n')}`
            : '등록된 수신자가 없습니다.';
        }
        await send(chatId, text);
        return res.status(200).send('ok');
      }
      if (personalOn() && /^\/padd(?:\s|$)/.test(value)) {
        const query = value.replace(/^\/padd\s*/, '').trim();
        if (!query) { await send(chatId, '사용법: /padd 이름 또는 @아이디 (기존 1:1 채팅이 있는 분만 검색됩니다) · 여러 명은 /home → 매니저 명단 관리'); return res.status(200).send('ok'); }
        if (/^\d{1,3}$/.test(query)) {
          const list = await unifiedList(), item = list[Number(query) - 1];
          if (!item) { await send(chatId, `/list 에 ${query}번이 없습니다.`); return res.status(200).send('ok'); }
          if (isAdmin(item.id)) { await send(chatId, '본인 계정은 개인 채팅으로 전환할 수 없습니다.'); return res.status(200).send('ok'); }
          const hit = (await (await pf()).search(item.id)).find(x => x.user_id === item.id);
          if (!hit) { await send(chatId, `${item.name || item.id} 님과의 1:1 채팅을 찾지 못했습니다. 위원님 계정으로 먼저 대화를 한 번 나눈 뒤 다시 시도해 주세요.`); return res.status(200).send('ok'); }
          await sql`INSERT INTO callbot_personal_targets (user_id, access_hash, name)
            VALUES (${hit.user_id}, ${hit.access_hash}, ${hit.name})
            ON CONFLICT (user_id) DO UPDATE SET access_hash = ${hit.access_hash}, name = ${hit.name}`;
          await send(chatId, `${query}. ${hit.name} → 개인 채팅으로 전환했습니다. 이제 봇 DM 대신 1:1 채팅으로 받습니다.`);
          return res.status(200).send('ok');
        }
        const found = (await (await pf()).search(query)).slice(0, 8);
        await send(chatId, found.length ? `「${query}」 검색 결과 ${found.length}건 — 추가할 분을 누르세요` : `「${query}」와 일치하는 개인 채팅이 없습니다.`,
          found.length ? { reply_markup: { inline_keyboard: found.map(f => [{ text: `추가: ${f.name}`.slice(0, 60), callback_data: `padd:${f.user_id}` }]) } } : {});
        return res.status(200).send('ok');
      }
      if (personalOn() && /^\/premove(?:\s|$)/.test(value)) {
        const n = Number(value.split(/\s+/)[1]);
        const list = await unifiedList(), item = list[n - 1];
        if (!n || !item || item.route !== 'personal') await send(chatId, '사용법: /premove 번호 (/list 에서 「개인 채팅」인 번호)');
        else {
          await sql`DELETE FROM callbot_personal_targets WHERE user_id = ${item.id}`;
          await send(chatId, `${n}. ${item.name} → ${item.sub ? '봇 DM으로 되돌렸습니다.' : '수신 목록에서 제외했습니다 (봇 미구독).'}`);
        }
        return res.status(200).send('ok');
      }
      if (/^\/remove(?:\s|$)/.test(value)) {
        let target = value.split(/\s+/)[1], label = target;
        // v2.1: a short number means the /list position; removes from both routes.
        if (personalOn() && /^\d{1,3}$/.test(target || '')) {
          const item = (await unifiedList())[Number(target) - 1];
          if (!item) { await send(chatId, `/list 에 ${target}번이 없습니다.`); return res.status(200).send('ok'); }
          target = item.id; label = `${item.name || ''} (${item.id})`;
        }
        if (!target) await send(chatId, '사용법: /remove 번호 또는 chat_id\n(/list 로 확인)');
        else if (isAdmin(target)) await send(chatId, '본인 계정은 삭제할 수 없습니다.');
        else {
          const removed = await sql`DELETE FROM recipients WHERE chat_id = ${target} RETURNING chat_id`;
          const premoved = personalOn() ? await sql`DELETE FROM callbot_personal_targets WHERE user_id = ${target} RETURNING user_id` : [];
          await send(chatId, removed.length || premoved.length
            ? `삭제 완료: ${label}${premoved.length ? ' (개인 채팅 등록도 해제)' : ''}\n다시 넣기: /add ${target}`
            : `해당 chat_id가 없습니다: ${target}`);
        }
        return res.status(200).send('ok');
      }
      if (/^\/add(?:\s|$)/.test(value)) {
        const target = (value.split(/\s+/)[1] || '').trim();
        if (!/^\d{5,}$/.test(target)) { await send(chatId, '사용법: /add chat_id (봇을 한 번이라도 시작했던 분만 가능)'); return res.status(200).send('ok'); }
        const info = await tg('getChat', { chat_id: target });
        if (!info.ok || info.result?.type !== 'private') {
          await send(chatId, `추가 실패: 봇을 시작한 적이 없거나 봇을 차단한 분입니다 (${target}). 그분이 /start 를 누르면 자동 등록됩니다.`);
          return res.status(200).send('ok');
        }
        const c = info.result;
        const nm = [c.first_name, c.last_name].filter(Boolean).join(' ') + (c.username ? ` (@${c.username})` : '');
        await sql`INSERT INTO recipients (chat_id, name) VALUES (${target}, ${nm})
          ON CONFLICT (chat_id) DO UPDATE SET name = ${nm}`;
        await send(chatId, `봇 DM 명단에 추가: ${nm} — ${target}`);
        return res.status(200).send('ok');
      }
      if (personalOn()) {
        const handled = await personalAdminMessage(msg, value, chatId, res);
        if (handled) return handled;
      }
      if (/^\/revoke(?:\s|$)/.test(value)) {
        await send(chatId, msg.reply_to_message
          ? await change(msg.reply_to_message, null, true)
          : '회수할 원본 메시지에 답장으로 /revoke를 입력해주세요.');
        return res.status(200).send('ok');
      }
      if (media(msg) && msg.reply_to_message) {
        await send(chatId, await change(msg.reply_to_message, msg, false));
        return res.status(200).send('ok');
      }
      if (value.startsWith('/')) {
        await send(chatId, '명령어: /list · /remove chat_id · /add chat_id · /revoke (원본에 답장). 원본을 수정하면 수신자 메시지도 수정됩니다. 첨부 교체는 원본에 새 첨부로 답장하세요.' +
          (personalOn() ? '\n관리 화면: /home · 개인 채팅: /padd 번호(또는 이름) · /premove 번호. 원본 수정·첨부 교체·회수는 확인 버튼을 누른 뒤 반영됩니다.' : ''));
        return res.status(200).send('ok');
      }
      if (!value && !media(msg)) return res.status(200).send('ignored');
      const draft = await sql`INSERT INTO callbot_drafts (admin_chat_id, source_message_id)
        VALUES (${chatId}, ${msg.message_id})
        ON CONFLICT (admin_chat_id, source_message_id) DO NOTHING RETURNING id`;
      if (!draft.length) return res.status(200).send('duplicate');
      if (personalOn()) {
        const meta = contentMeta(msg);
        await sql`INSERT INTO callbot_draft_scopes (draft_id, scope, content_kind, content_text, file_name)
          VALUES (${draft[0].id}, 'all', ${meta.kind}, ${meta.text}, ${meta.file}) ON CONFLICT (draft_id) DO NOTHING`;
        const p = await draftPrompt(draft[0].id);
        if (msg.media_group_id) p.text += '\n⚠️ 앨범은 사진마다 따로 확인·발송됩니다. 한 장씩 또는 PDF로 보내는 것을 권장합니다.';
        const r = await send(chatId, p.text, { reply_to_message_id: msg.message_id, reply_markup: p.reply_markup });
        if (r?.result?.message_id) await sql`UPDATE callbot_draft_scopes SET prompt_message_id = ${r.result.message_id} WHERE draft_id = ${draft[0].id}`;
        return res.status(200).send('ok');
      }
      const isolated = env.ISOLATED_TEST_CHAT_ID && isAdmin(env.ISOLATED_TEST_CHAT_ID);
      const recipients = isolated ? [{ chat_id: env.ISOLATED_TEST_CHAT_ID }] : await sql`SELECT chat_id FROM recipients`;
      const head = isolated ? '격리 테스트: 본인 계정' : `수신자 ${recipients.length}명`;
      await send(chatId, `${head}에게 전체 발송하시겠습니까?`, {
        reply_markup: { inline_keyboard: [[
          { text: '전체 발송', callback_data: `send:${draft[0].id}` },
          { text: '취소', callback_data: `cancel:${draft[0].id}` },
        ]] },
        reply_to_message_id: msg.message_id,
      });
      return res.status(200).send('ok');
    } catch (error) {
      console.error('callbot webhook failed', error);
      return res.status(500).send('retry');
    }
  };
  return async (req, res) => {
    const scope = { pending: [], started: now() };
    let closeNow = true;
    try { return await requestScope.run(scope, () => handle(req, res)); }
    finally {
      if (scope.pending.length) {
        closeNow = false;
        const all = Promise.allSettled(scope.pending).then(async results => {
          for (const r of results) if (r.status === 'rejected') console.error('callbot job step failed', r.reason);
          if (scope.client) await scope.client.close();
        });
        if (deps.waitUntil) deps.waitUntil(all); else await all;
      }
      if (closeNow && scope.client) await scope.client.close();
    }
  };
}
