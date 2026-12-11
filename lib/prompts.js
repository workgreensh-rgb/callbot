import { appUrl } from './urls.js';

// Send-confirmation prompt shared by the webhook (buttons) and the Mini App (individual pick).
export function makePrompts({ sql, tg, engine, env }) {
  const webApp = (text, query) => ({ text, web_app: { url: appUrl(env, query) } });
  async function scopeRow(draftId) {
    return (await sql`SELECT * FROM callbot_draft_scopes WHERE draft_id = ${draftId}`)[0];
  }
  async function draftPrompt(draftId, mode = 'main') {
    const s = await scopeRow(draftId);
    const r = await engine.resolveScope({ scope: s?.scope, group_ids: s?.group_ids || [], person_ids: s?.person_ids || [] });
    const n = r.list.length;
    const lines = ['📨 발송 확인 (아래 원본을 보냅니다)', `범위: ${r.label}`,
      `대상 ${n}명 (개인 채팅 ${r.personal} · 봇 DM ${r.bot})`];
    if (r.preview) lines.push(`🧪 시험 모드: 허용 대상 외 ${r.blocked}명은 실제로 보내지 않습니다`);
    const rows = [];
    if (mode === 'groups') {
      const gs = await engine.groups();
      if (!gs.length) lines.push('', '그룹이 없습니다. 관리 화면에서 먼저 만들어 주세요.');
      else lines.push('', '그룹을 고르세요 (여러 개 가능, 중복 인원은 한 번만)');
      const chosen = new Set((s?.scope === 'groups' ? s.group_ids : []).map(String));
      for (const g of gs) rows.push([{ text: `${chosen.has(g.id) ? '✓ ' : ''}${g.name} (${g.members.length})`.slice(0, 60), callback_data: `gt:${draftId}:${g.id}` }]);
      if (!gs.length) rows.push([webApp('👥 그룹 만들기', 'tab=groups')]);
      if (n) rows.push([{ text: `✅ 발송 승인 (${n}명)`, callback_data: `send:${draftId}` }]);
      rows.push([{ text: '← 돌아가기', callback_data: `back:${draftId}` }, { text: '취소', callback_data: `cancel:${draftId}` }]);
    } else {
      if (n) rows.push([{ text: `✅ 발송 승인 (${n}명)`, callback_data: `send:${draftId}` }]);
      else lines.push('', '대상이 0명입니다. 범위를 다시 고르세요.');
      rows.push([
        ...(s?.scope && s.scope !== 'all' ? [{ text: '전체', callback_data: `all:${draftId}` }] : []),
        { text: '그룹 선택', callback_data: `grp:${draftId}` },
        webApp('개별 선택', `draft=${draftId}`),
      ]);
      rows.push([{ text: '취소', callback_data: `cancel:${draftId}` }]);
    }
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
  }
  async function refreshPrompt(chatId, draftId, mode = 'main') {
    const s = await scopeRow(draftId);
    const p = await draftPrompt(draftId, mode);
    if (s?.prompt_message_id)
      await tg('editMessageText', { chat_id: chatId, message_id: s.prompt_message_id, ...p });
  }
  return { scopeRow, draftPrompt, refreshPrompt };
}
