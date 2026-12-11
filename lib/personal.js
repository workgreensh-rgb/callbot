// v2.1 personal-account forwarder (MTProto via GramJS).
// Loaded only when PERSONAL_FWD=on. Uses the administrator's own Telegram session
// (TG_USER_SESSION) to forward the bot's copy of a call into existing 1:1 chats,
// so the recipient sees "Forwarded from sh_call_bot" inside the usual private chat.
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import bigInt from 'big-integer';

const SYSTEM_PREFIXES = ['전체 발송 결과', '채널 발송 결과', '수정:', '회수:', '첨부 교체:',
  '발송을 취소', '개인 채팅', '수신자 ', '격리 테스트', '등록이 완료', '명령어:', '사용법:'];

export async function createPersonal(env) {
  if (!env.TG_API_ID || !env.TG_API_HASH || !env.TG_USER_SESSION)
    throw new Error('PERSONAL_FWD requires TG_API_ID, TG_API_HASH, TG_USER_SESSION');
  const client = new TelegramClient(new StringSession(String(env.TG_USER_SESSION).trim()),
    Number(env.TG_API_ID), env.TG_API_HASH, { connectionRetries: 2, requestRetries: 1 });
  client.setLogLevel('error');
  await client.connect();
  let bot;
  const botPeer = async username => (bot ||= await client.getInputEntity(username));
  const peer = t => t.self ? new Api.InputPeerSelf()
    : new Api.InputPeerUser({ userId: bigInt(String(t.user_id)), accessHash: bigInt(String(t.access_hash)) });

  return {
    // The bot's copy in the admin's own bot chat, as seen from the admin's account.
    // Message IDs differ between the bot side and the user side, so we locate it by time
    // and exclude prompts (inline buttons) and bot status messages. Ambiguity => null.
    async findSource(botUsername, sinceSec) {
      const msgs = await client.getMessages(await botPeer(botUsername), { limit: 15 });
      const hits = msgs.filter(m => !m.out && m.date >= sinceSec && !m.replyMarkup &&
        !SYSTEM_PREFIXES.some(p => (m.message || '').startsWith(p)));
      return hits.length === 1 ? hits[0].id : null;
    },
    async forward(botUsername, target, sourceId) {
      const res = await client.forwardMessages(peer(target), {
        messages: [sourceId], fromPeer: await botPeer(botUsername),
      });
      const msg = Array.isArray(res) ? res.find(Boolean) : res;
      if (!msg?.id) throw new Error('forward returned no message');
      return msg.id;
    },
    async remove(target, messageId) {
      await client.deleteMessages(peer(target), [Number(messageId)], { revoke: true });
    },
    // Existing private chats with people (not bots) whose name or @username contains query.
    async search(query, limit = 300) {
      const q = String(query || '').toLowerCase().replace(/^@/, '');
      const dialogs = await client.getDialogs({ limit });
      return dialogs.filter(d => d.isUser && d.entity && !d.entity.bot && !d.entity.self)
        .map(d => ({
          user_id: d.entity.id.toString(), access_hash: d.entity.accessHash.toString(),
          name: [d.entity.firstName, d.entity.lastName].filter(Boolean).join(' ') +
            (d.entity.username ? ` (@${d.entity.username})` : ''),
        }))
        .filter(x => !q || x.user_id === q || x.name.toLowerCase().includes(q));
    },
    async close() { try { await client.destroy(); } catch { /* ignore */ } },
  };
}
