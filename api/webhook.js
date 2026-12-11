import { neon } from '@neondatabase/serverless';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createPersonal } from '../lib/personal.js';

const db = neon(process.env.DATABASE_URL);
const endpoint = `https://api.telegram.org/bot${process.env.TG_TOKEN}`;
async function telegram(method, payload) {
  const response = await fetch(`${endpoint}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return response.json();
}
function media(message) {
  for (const type of ['photo', 'video', 'document', 'animation', 'audio']) {
    if (message[type]) return {
      type, id: type === 'photo' ? message.photo.at(-1).file_id : message[type].file_id,
    };
  }
  return null;
}
function count(rows) {
  return `성공 ${rows.filter(x => x.status === 'sent').length}명 · 실패 ${rows.filter(x => x.status === 'failed').length}명 · 확인 필요 ${rows.filter(x => x.status === 'sending').length}명`;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function createHandler(sql, tg, env, personalFactory = null) {
  const isAdmin = id => !!env.ADMIN_CHAT_ID && id != null && String(id) === String(env.ADMIN_CHAT_ID);
  if (env.ISOLATED_TEST_CHAT_ID && !isAdmin(env.ISOLATED_TEST_CHAT_ID))
    throw new Error('ISOLATED_TEST_CHAT_ID must equal ADMIN_CHAT_ID');
  const send = (id, text, extra = {}) => tg('sendMessage', { chat_id: id, text, ...extra });
  const isIsolated = () => !!(env.ISOLATED_TEST_CHAT_ID && isAdmin(env.ISOLATED_TEST_CHAT_ID));

  // ---- v2.1 personal-chat forwarding (off unless PERSONAL_FWD=on) ----
  // One MTProto connection per request, closed when the request ends.
  const requestScope = new AsyncLocalStorage();
  let botName = null;
  const personalOn = () => !!personalFactory;
  async function pf() {
    const scope = requestScope.getStore();
    return (scope.client ||= await personalFactory());
  }
  async function botUsername() {
    if (botName) return botName;
    if (env.BOT_USERNAME) return (botName = env.BOT_USERNAME.replace(/^@/, ''));
    const me = await tg('getMe', {});
    return (botName = me.result?.username);
  }
  // Isolated test: the only personal target is the admin's own Saved Messages.
  async function personalTargets() {
    // PERSONAL_REAL_TARGETS=on (preview only): bot broadcast stays isolated to the admin,
    // but personal forwarding goes to the registered real targets — for a one-person live trial.
    if (isIsolated() && !(env.PERSONAL_REAL_TARGETS === 'on' && env.VERCEL_ENV === 'preview'))
      return [{ user_id: 0, self: true, name: '저장한 메시지(격리 테스트)' }];
    return sql`SELECT user_id, access_hash, name FROM callbot_personal_targets ORDER BY added_at, user_id`;
  }
  // Unified list: bot subscribers in /list order, then personal-only targets.
  // route = 'personal' when the person is a registered personal-chat target.
  async function unifiedList() {
    const subs = await sql`SELECT chat_id, name, added_at FROM recipients ORDER BY added_at`;
    const targets = personalOn() ? await sql`SELECT user_id, access_hash, name FROM callbot_personal_targets ORDER BY added_at, user_id` : [];
    const tset = new Set(targets.map(t => String(t.user_id)));
    const list = subs.map(r => ({ id: String(r.chat_id), name: r.name, route: tset.has(String(r.chat_id)) ? 'personal' : 'bot', sub: true }));
    for (const t of targets) if (!list.some(x => x.id === String(t.user_id)))
      list.push({ id: String(t.user_id), name: t.name, route: 'personal', sub: false });
    return list;
  }
  const pcount = rows => `성공 ${rows.filter(x => x.status === 'sent').length}명 · 실패 ${rows.filter(x => x.status === 'failed').length}명 · 확인 필요 ${rows.filter(x => x.status === 'sending').length}명`;

  // Saved Messages log (user_id -1): a copy of every sent call + a one-line summary.
  // Skipped in pure isolated mode, where the only target is already Saved Messages.
  const LOG_ID = -1;
  const logOn = () => env.PERSONAL_LOG !== 'off' &&
    !(isIsolated() && !(env.PERSONAL_REAL_TARGETS === 'on' && env.VERCEL_ENV === 'preview'));
  const kst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(5, 16).replace('-', '/').replace('T', ' ');

  async function personalSend(job, sinceSec, botReport) {
    const baseTargets = await personalTargets();
    const targets = logOn() ? [...baseTargets, { user_id: LOG_ID, self: true, name: '저장한 메시지(발송 기록)' }] : baseTargets;
    if (!targets.length) return null;
    const client = await pf(), bot = await botUsername();
    let sourceId = null;
    for (let i = 0; i < 3 && !sourceId; i++) {
      sourceId = await client.findSource(bot, sinceSec);
      if (!sourceId) await sleep(800);
    }
    if (!sourceId) return '개인 채팅: 원본 확인 실패로 전달하지 않음 (0명)';
    for (const t of targets) {
      const claim = await sql`INSERT INTO callbot_personal_deliveries
        (campaign_id, target_user_id, source_user_message_id, status)
        VALUES (${job.id}, ${t.user_id}, ${sourceId}, 'sending')
        ON CONFLICT (campaign_id, target_user_id) DO NOTHING RETURNING target_user_id`;
      if (!claim.length) continue;
      try {
        const fwd = await client.forward(bot, t, sourceId);
        await sql`UPDATE callbot_personal_deliveries SET status = 'sent', forwarded_message_id = ${fwd},
          error = NULL, updated_at = now() WHERE campaign_id = ${job.id} AND target_user_id = ${t.user_id}`;
      } catch (error) {
        await sql`UPDATE callbot_personal_deliveries SET status = 'failed',
          error = ${String(error.message || error).slice(0, 300)}, updated_at = now()
          WHERE campaign_id = ${job.id} AND target_user_id = ${t.user_id}`;
      }
      await sleep(700);
    }
    const rows = await sql`SELECT target_user_id, status FROM callbot_personal_deliveries WHERE campaign_id = ${job.id}`;
    const people = rows.filter(r => Number(r.target_user_id) !== LOG_ID);
    const report = `개인 채팅: ${pcount(people)}`;
    if (logOn()) {
      const names = baseTargets.filter(t => people.some(r => String(r.target_user_id) === String(t.user_id) && r.status === 'sent'))
        .map(t => (t.name || '').replace(/\s*\(@[^)]*\)/, '')).join(', ');
      try {
        await client.sendSelf(`📤 발송 기록 ${kst()} KST\n봇 구독: ${botReport || '-'}\n${report}${names ? ` (${names})` : ''}`);
      } catch { /* log is best-effort */ }
    }
    return report;
  }
  // Correction = delete the old forward in each personal chat, then forward the edited copy again.
  async function personalChange(source, revoke) {
    const jobs = await sql`SELECT id FROM callbot_campaigns
      WHERE source_chat_id = ${source.chat.id} AND source_message_id = ${source.message_id}`;
    if (!jobs.length) return null;
    const rows = await sql`SELECT d.target_user_id, d.source_user_message_id, d.forwarded_message_id,
        t.access_hash FROM callbot_personal_deliveries d
      LEFT JOIN callbot_personal_targets t ON t.user_id = d.target_user_id
      WHERE d.campaign_id = ${jobs[0].id} AND d.status = 'sent'`;
    if (!rows.length) return null;
    const client = await pf(), bot = await botUsername();
    let success = 0, failed = 0;
    for (const r of rows) {
      const t = { user_id: r.target_user_id, access_hash: r.access_hash, self: Number(r.target_user_id) <= 0 };
      try {
        await client.remove(t, r.forwarded_message_id);
        if (revoke) {
          await sql`UPDATE callbot_personal_deliveries SET status = 'revoked', updated_at = now()
            WHERE campaign_id = ${jobs[0].id} AND target_user_id = ${r.target_user_id}`;
        } else {
          const fwd = await client.forward(bot, t, r.source_user_message_id);
          await sql`UPDATE callbot_personal_deliveries SET forwarded_message_id = ${fwd}, updated_at = now()
            WHERE campaign_id = ${jobs[0].id} AND target_user_id = ${r.target_user_id}`;
        }
        if (Number(r.target_user_id) !== LOG_ID) success++;
      } catch (error) {
        if (Number(r.target_user_id) !== LOG_ID) failed++;
        await sql`UPDATE callbot_personal_deliveries SET error = ${String(error.message || error).slice(0, 300)},
          updated_at = now() WHERE campaign_id = ${jobs[0].id} AND target_user_id = ${r.target_user_id}`;
      }
      await sleep(700);
    }
    const line = `개인 채팅 ${revoke ? '회수' : '회수 후 재전달'}: 성공 ${success}명 · 실패 ${failed}명`;
    if (logOn() && rows.some(r => Number(r.target_user_id) === LOG_ID)) {
      try { await client.sendSelf(`📤 ${revoke ? '회수' : '정정'} 기록 ${kst()} KST\n${line}`); } catch { /* best-effort */ }
    }
    return line;
  }
  async function withPersonal(source, base, revoke = false) {
    if (!personalOn()) return base;
    let extra;
    try { extra = await personalChange(source, revoke); }
    catch (error) { extra = `개인 채팅 처리 오류: ${String(error.message || error).slice(0, 120)}`; }
    return extra ? `${base}\n${extra}` : base;
  }

  async function campaign(source, kind) {
    const rows = await sql`INSERT INTO callbot_campaigns
      (source_chat_id, source_message_id, source_kind, content_kind)
      VALUES (${source.chat.id}, ${source.message_id}, ${kind}, ${media(source)?.type || 'text'})
      ON CONFLICT (source_chat_id, source_message_id) DO NOTHING RETURNING *`;
    return rows[0];
  }
  async function deliver(job) {
    // Preview deployments can exercise the real bot without contacting subscribers.
    // The test destination must be the administrator's own private chat.
    const isolated = env.ISOLATED_TEST_CHAT_ID && isAdmin(env.ISOLATED_TEST_CHAT_ID);
    const recipients = isolated
      ? [{ chat_id: env.ISOLATED_TEST_CHAT_ID }]
      : await sql`SELECT chat_id FROM recipients`;
    // Merged list: people registered for personal chat get the call there instead of a bot DM.
    if (personalOn() && !isolated && job.source_kind === 'admin') {
      const ptargets = await sql`SELECT user_id FROM callbot_personal_targets`;
      const pset = new Set(ptargets.map(t => String(t.user_id)));
      for (let i = recipients.length - 1; i >= 0; i--)
        if (pset.has(String(recipients[i].chat_id)) && !isAdmin(recipients[i].chat_id)) recipients.splice(i, 1);
    }
    // Personal forwarding needs the bot's copy in the admin's own chat as the forward source.
    if (personalOn() && job.source_kind === 'admin' &&
        !recipients.some(r => isAdmin(r.chat_id))) recipients.push({ chat_id: env.ADMIN_CHAT_ID });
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
      if (update.callback_query) {
        const cb = update.callback_query, chatId = cb.message?.chat?.id;
        await tg('answerCallbackQuery', { callback_query_id: cb.id });
        if (!isAdmin(cb.from?.id) || !isAdmin(chatId)) return res.status(200).send('ignored');
        const add = /^padd:(\d+)$/.exec(cb.data || '');
        if (add && personalOn()) {
          const found = (await (await pf()).search(add[1])).find(x => x.user_id === add[1]);
          if (!found) { await send(chatId, '대상을 다시 찾지 못했습니다. /padd 로 다시 검색해 주세요.'); return res.status(200).send('ok'); }
          await sql`INSERT INTO callbot_personal_targets (user_id, access_hash, name)
            VALUES (${found.user_id}, ${found.access_hash}, ${found.name})
            ON CONFLICT (user_id) DO UPDATE SET access_hash = ${found.access_hash}, name = ${found.name}`;
          const dup = await sql`SELECT chat_id FROM recipients WHERE chat_id = ${found.user_id}`;
          await send(chatId, `개인 채팅으로 전환: ${found.name}` +
            (dup.length ? '\n이제 봇 DM 대신 위원님과의 1:1 채팅으로 받습니다.' : '\n(봇 구독자가 아닌 분 · 개인 채팅으로만 받습니다)'));
          return res.status(200).send('ok');
        }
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
        const sinceSec = Math.floor(Date.now() / 1000) - 3;
        const report = await deliver(job);
        await sql`UPDATE callbot_drafts SET status = 'sent' WHERE id = ${id}`;
        let personalReport = null;
        if (personalOn()) {
          try { personalReport = await personalSend(job, sinceSec, report); }
          catch (error) { personalReport = `개인 채팅 처리 오류: ${String(error.message || error).slice(0, 120)}`; }
        }
        await send(chatId, `전체 발송 결과: ${report}` + (personalReport ? `\n${personalReport}` : ''));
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
        if (isAdmin(msg.chat.id) && isAdmin(msg.from?.id))
          await send(msg.chat.id, await withPersonal(msg, await change(msg)));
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
              '\n\n/padd 번호 → 개인 채팅으로 전환 · /premove 번호 → 봇 DM으로 되돌림'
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
        if (!query) { await send(chatId, '사용법: /padd 이름 또는 @아이디 (기존 1:1 채팅이 있는 분만 검색됩니다)'); return res.status(200).send('ok'); }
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
      if (/^\/revoke(?:\s|$)/.test(value)) {
        await send(chatId, msg.reply_to_message
          ? await withPersonal(msg.reply_to_message, await change(msg.reply_to_message, null, true), true)
          : '회수할 원본 메시지에 답장으로 /revoke를 입력해주세요.');
        return res.status(200).send('ok');
      }
      if (media(msg) && msg.reply_to_message) {
        await send(chatId, await withPersonal(msg.reply_to_message, await change(msg.reply_to_message, msg, false)));
        return res.status(200).send('ok');
      }
      if (value.startsWith('/')) {
        await send(chatId, '명령어: /list · /remove chat_id · /add chat_id · /revoke (원본에 답장). 원본을 수정하면 수신자 메시지도 수정됩니다. 첨부 교체는 원본에 새 첨부로 답장하세요.' +
          (personalOn() ? '\n개인 채팅: /padd 번호(또는 이름) · /premove 번호. 원본 수정 시 개인 채팅은 이전 메시지 회수 후 재전달됩니다.' : ''));
        return res.status(200).send('ok');
      }
      if (!value && !media(msg)) return res.status(200).send('ignored');
      const draft = await sql`INSERT INTO callbot_drafts (admin_chat_id, source_message_id)
        VALUES (${chatId}, ${msg.message_id})
        ON CONFLICT (admin_chat_id, source_message_id) DO NOTHING RETURNING id`;
      if (!draft.length) return res.status(200).send('duplicate');
      const isolated = env.ISOLATED_TEST_CHAT_ID && isAdmin(env.ISOLATED_TEST_CHAT_ID);
      const recipients = isolated ? [{ chat_id: env.ISOLATED_TEST_CHAT_ID }] : await sql`SELECT chat_id FROM recipients`;
      let head;
      if (personalOn() && !isolated) {
        const list = await unifiedList(); const nb = list.filter(x => x.route === 'bot').length;
        head = `수신자 ${list.length}명 (봇 DM ${nb} · 개인 채팅 ${list.length - nb})`;
      } else if (personalOn()) head = `격리 테스트: 본인 계정 + 개인 채팅 ${(await personalTargets()).length}명`;
      else head = isolated ? '격리 테스트: 본인 계정' : `수신자 ${recipients.length}명`;
      await send(chatId, `${head}에게 전체 발송하시겠습니까?`, {
        reply_to_message_id: msg.message_id,
        reply_markup: { inline_keyboard: [[
          { text: '전체 발송', callback_data: `send:${draft[0].id}` },
          { text: '취소', callback_data: `cancel:${draft[0].id}` },
        ]] },
      });
      return res.status(200).send('ok');
    } catch (error) {
      console.error('callbot webhook failed', error);
      return res.status(500).send('retry');
    }
  };
  return async (req, res) => {
    const scope = {};
    try { return await requestScope.run(scope, () => handle(req, res)); }
    finally { if (scope.client) await scope.client.close(); }
  };
}
const personal = process.env.PERSONAL_FWD === 'on' ? () => createPersonal(process.env) : null;
export default createHandler(db, telegram, process.env, personal);
