// v2.1 personal-account forwarder (MTProto via GramJS).
// Loaded only when PERSONAL_FWD=on. Uses the administrator's own Telegram session
// (TG_USER_SESSION) to forward the bot's copy of a call into existing 1:1 chats,
// so the recipient sees "Forwarded from sh_call_bot" inside the usual private chat.
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import bigInt from 'big-integer';

export function sameContent(m, match) {
  const text = (m.message || '').trim(), want = String(match.text || '').trim();
  if (text !== want) return false;
  const md = m.media;
  if (match.kind === 'text') return !md || md.className === 'MessageMediaWebPage';
  if (match.kind === 'photo') return md?.className === 'MessageMediaPhoto';
  if (!md?.document) return false;
  if (match.file) {
    const name = (md.document.attributes || []).find(a => a.fileName)?.fileName;
    if (name && name !== match.file) return false;
  }
  return true;
}
const SYSTEM_PREFIXES = ['전체 발송 결과', '채널 발송 결과', '수정:', '회수:', '첨부 교체:',
  '발송을 취소', '개인 채팅', '수신자 ', '격리 테스트', '등록이 완료', '명령어:', '사용법:',
  '📨', '⏳', '✅', '⚠️', '✏️', '📎', '🗑', '남은 ', '🏠'];

export async function createPersonal(env) {
  if (!env.TG_API_ID || !env.TG_API_HASH || !env.TG_USER_SESSION)
    throw new Error('PERSONAL_FWD requires TG_API_ID, TG_API_HASH, TG_USER_SESSION');
  const client = new TelegramClient(new StringSession(String(env.TG_USER_SESSION).trim()),
    Number(String(env.TG_API_ID).trim()), String(env.TG_API_HASH).trim(), { connectionRetries: 2, requestRetries: 1 });
  client.setLogLevel('error');
  client.floodSleepThreshold = 0;   // never sleep through a FloodWait silently: surface it and halt
  await client.connect();
  let bot;
  const botPeer = async username => (bot ||= await client.getInputEntity(username));
  const peer = t => t.self ? new Api.InputPeerSelf()
    : new Api.InputPeerUser({ userId: bigInt(String(t.user_id)), accessHash: bigInt(String(t.access_hash)) });

  return {
    // The bot's copy in the admin's own bot chat, as seen from the admin's account.
    // Message IDs differ between the bot side and the user side, so we locate it by time and
    // content (text/caption, media kind, file name), excluding prompts (inline buttons) and
    // bot status messages. Not exactly one match => null (nothing is forwarded).
    async findSource(botUsername, sinceSec, match = null) {
      const msgs = await client.getMessages(await botPeer(botUsername), { limit: 20 });
      const hits = msgs.filter(m => !m.out && m.date >= sinceSec && !m.replyMarkup &&
        !SYSTEM_PREFIXES.some(p => (m.message || '').startsWith(p)) && (!match || sameContent(m, match)));
      return hits.length === 1 ? hits[0].id : null;
    },
    // Raw messages.forwardMessages so the new message id is read from the
    // UpdateMessageID matching our random id (GramJS's helper loses it for Saved Messages).
    async forward(botUsername, target, sourceId) {
      const randomId = bigInt.randBetween('-9223372036854775808', '9223372036854775807');
      const updates = await client.invoke(new Api.messages.ForwardMessages({
        fromPeer: await botPeer(botUsername), id: [Number(sourceId)],
        randomId: [randomId], toPeer: peer(target),
      }));
      const list = updates.updates || [];
      const byRandom = list.find(u => u instanceof Api.UpdateMessageID && String(u.randomId) === String(randomId));
      if (byRandom) return byRandom.id;
      const created = list.find(u => (u instanceof Api.UpdateNewMessage) && u.message?.id);
      if (created) return created.message.id;
      throw new Error('forward sent but message id not returned');
    },
    async sendSelf(text) {
      await client.invoke(new Api.messages.SendMessage({
        peer: new Api.InputPeerSelf(), message: text,
        randomId: bigInt.randBetween('-9223372036854775808', '9223372036854775807'),
      }));
    },
    async remove(target, messageId) {
      await client.deleteMessages(peer(target), [Number(messageId)], { revoke: true });
    },
    // Existing private chats with people (not bots) whose name or @username contains query.
    async search(query, limit = 300) {
      const q = String(query || '').toLowerCase().replace(/^@/, '');
      const dialogs = await client.getDialogs({ limit });
      return dialogs.filter(d => d.isUser && d.entity && !d.entity.bot && !d.entity.self &&
          !d.entity.support && String(d.entity.id) !== '777000')   // hide Telegram's service account
        .map(d => ({
          user_id: d.entity.id.toString(), access_hash: d.entity.accessHash.toString(),
          name: [d.entity.firstName, d.entity.lastName].filter(Boolean).join(' ') +
            (d.entity.username ? ` (@${d.entity.username})` : ''),
        }))
        .filter(x => !q || x.user_id === q || x.name.toLowerCase().includes(q));
    },
    // Recent private chats with people (most recent first), for the registration screen.
    async dialogs(limit = 300) {
      return (await this.search('', limit));
    },
    async close() { try { await client.destroy(); } catch { /* ignore */ } },
  };
}
