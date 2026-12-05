import { neon } from '@neondatabase/serverless';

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

export function createHandler(sql, tg, env) {
  const isAdmin = id => !!env.ADMIN_CHAT_ID && id != null && String(id) === String(env.ADMIN_CHAT_ID);
  if (env.ISOLATED_TEST_CHAT_ID && !isAdmin(env.ISOLATED_TEST_CHAT_ID))
    throw new Error('ISOLATED_TEST_CHAT_ID must equal ADMIN_CHAT_ID');
  const send = (id, text, extra = {}) => tg('sendMessage', { chat_id: id, text, ...extra });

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
  return async (req, res) => {
    if (req.method !== 'POST') return res.status(200).send('ok');
    if (!env.TG_SECRET || req.headers['x-telegram-bot-api-secret-token'] !== env.TG_SECRET)
      return res.status(401).send('unauthorized');
    const update = req.body || {};
    try {
      if (update.callback_query) {
        const cb = update.callback_query, chatId = cb.message?.chat?.id;
        await tg('answerCallbackQuery', { callback_query_id: cb.id });
        if (!isAdmin(cb.from?.id) || !isAdmin(chatId)) return res.status(200).send('ignored');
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
        if (!env.CHANNEL_ID || String(post.chat.id) !== String(env.CHANNEL_ID))
          return res.status(200).send('ignored');
        const job = await campaign(post, 'channel');
        if (!job) return res.status(200).send('already-sent');
        const report = await deliver(job);
        if (env.ADMIN_CHAT_ID) await send(env.ADMIN_CHAT_ID, `채널 발송 결과: ${report}`);
        return res.status(200).send('ok');
      }
      if (update.edited_channel_post) {
        const post = update.edited_channel_post;
        if (!env.CHANNEL_ID || String(post.chat.id) !== String(env.CHANNEL_ID))
          return res.status(200).send('ignored');
        if (env.ADMIN_CHAT_ID) await send(env.ADMIN_CHAT_ID, await change(post));
        return res.status(200).send('ok');
      }
      if (update.edited_message?.chat?.type === 'private') {
        const msg = update.edited_message;
        if (isAdmin(msg.chat.id) && isAdmin(msg.from?.id)) await send(msg.chat.id, await change(msg));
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
      if (/^\/list(?:\s|$)/.test(value)) {
        const rows = await sql`SELECT chat_id, name, added_at FROM recipients ORDER BY added_at`;
        await send(chatId, rows.length
          ? `수신자 ${rows.length}명\n${rows.map((r, i) => `${i + 1}. ${r.name || '(이름없음)'} — ${r.chat_id}`).join('\n')}`
          : '등록된 수신자가 없습니다.');
        return res.status(200).send('ok');
      }
      if (/^\/remove(?:\s|$)/.test(value)) {
        const target = value.split(/\s+/)[1];
        if (!target) await send(chatId, '사용법: /remove chat_id\n(/list 로 chat_id 확인)');
        else {
          const removed = await sql`DELETE FROM recipients WHERE chat_id = ${target} RETURNING chat_id`;
          await send(chatId, removed.length ? `삭제 완료: ${target}` : `해당 chat_id가 없습니다: ${target}`);
        }
        return res.status(200).send('ok');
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
        await send(chatId, '명령어: /list · /remove chat_id · /revoke (원본에 답장). 원본을 수정하면 수신자 메시지도 수정됩니다. 첨부 교체는 원본에 새 첨부로 답장하세요.');
        return res.status(200).send('ok');
      }
      if (!value && !media(msg)) return res.status(200).send('ignored');
      const draft = await sql`INSERT INTO callbot_drafts (admin_chat_id, source_message_id)
        VALUES (${chatId}, ${msg.message_id})
        ON CONFLICT (admin_chat_id, source_message_id) DO NOTHING RETURNING id`;
      if (!draft.length) return res.status(200).send('duplicate');
      const isolated = env.ISOLATED_TEST_CHAT_ID && isAdmin(env.ISOLATED_TEST_CHAT_ID);
      const recipients = isolated ? [{ chat_id: env.ISOLATED_TEST_CHAT_ID }] : await sql`SELECT chat_id FROM recipients`;
      await send(chatId, `${isolated ? '격리 테스트: 본인 계정' : `수신자 ${recipients.length}명`}에게 전체 발송하시겠습니까?`, {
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
}
export default createHandler(db, telegram, process.env);
