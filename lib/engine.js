// v2.2 send engine: scoped target snapshots, a durable job queue processed in steps
// across serverless invocations, and confirm-first corrections / recalls.
//
// Routes per person: 'bot' (bot DM via Bot API copy) or 'personal' (admin's own account
// forwards the bot's copy into the existing 1:1 chat). Every job also has an 'admin' item
// (the bot's copy in the admin chat = forward source) and, if enabled, a 'log' item
// (forward into the admin's Saved Messages + summary).
//
// Safety rules: targets are fixed when the admin approves; each item is claimed before any
// Telegram call; nothing is retried automatically; Telegram limits halt the job and leave
// the rest waiting; an unclear network result is recorded as "확인 필요" and never resent.

export const LOG_ID = -1;
const ALLOWED_INTERVALS = [1000, 1500, 2000, 3000];

export function media(message) {
  for (const type of ['photo', 'video', 'document', 'animation', 'audio']) {
    if (message?.[type]) return {
      type, id: type === 'photo' ? message.photo.at(-1).file_id : message[type].file_id,
      file_name: message[type]?.file_name || null,
    };
  }
  return null;
}
export function contentMeta(message) {
  const m = media(message);
  return { kind: m?.type || 'text', text: (m ? message.caption : message.text) || '', file: m?.file_name || null };
}

const errText = e => String(e?.errorMessage || e?.message || e || 'error').slice(0, 300);
// Personal (MTProto) errors: Telegram's own refusal = failed; limits/spam/session = halt;
// no Telegram answer (timeout/network) = unknown, never resent.
export function classifyPersonal(e) {
  const m = String(e?.errorMessage || '');
  if (/FLOOD|SPAM|USER_RESTRICTED|AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED|PHONE_NUMBER_BANNED/.test(m) || e?.seconds)
    return 'halt';
  if (m || typeof e?.code === 'number') return 'failed';
  return 'unknown';
}
function classifyBot(result) {
  if (result?.ok) return 'ok';
  if (result?.error_code === 429 || result?.error_code === 401) return 'halt';
  if (result?.network) return 'unknown';
  return 'failed';
}

export function createEngine({ sql, tg, env, personal, isAdmin, sleep, now = () => Date.now(), kick, appUrl }) {
  const previewMode = () => env.VERCEL_ENV === 'preview' || !!env.ISOLATED_TEST_CHAT_ID;
  const call = async (method, payload) => {
    try { return await tg(method, payload); }
    catch (error) { return { ok: false, network: true, description: errText(error) }; }
  };

  async function settings() {
    const rows = await sql`SELECT key, value FROM callbot_settings`;
    const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
    const iv = Number(map.interval_ms);
    return {
      interval_ms: ALLOWED_INTERVALS.includes(iv) ? iv : 1500,
      log: map.log !== 'off' && env.PERSONAL_LOG !== 'off',
      preview_allow: (map.preview_allow || '').split(',').filter(Boolean),
    };
  }
  async function setSetting(key, value) {
    await sql`INSERT INTO callbot_settings (key, value) VALUES (${key}, ${String(value)})
      ON CONFLICT (key) DO UPDATE SET value = ${String(value)}, updated_at = now()`;
  }

  // Unified list (admin excluded): bot subscribers in /list order, then personal-only targets.
  async function people() {
    const subs = await sql`SELECT chat_id, name, added_at FROM recipients ORDER BY added_at`;
    const targets = await sql`SELECT user_id, access_hash, name FROM callbot_personal_targets ORDER BY added_at, user_id`;
    const tmap = new Map(targets.map(t => [String(t.user_id), t]));
    const list = [];
    for (const r of subs) {
      const id = String(r.chat_id), t = tmap.get(id);
      if (isAdmin(id)) continue;
      list.push({ id, name: t?.name || r.name, route: t ? 'personal' : 'bot', sub: true, access_hash: t?.access_hash || null });
    }
    for (const t of targets) if (!isAdmin(t.user_id) && !list.some(x => x.id === String(t.user_id)))
      list.push({ id: String(t.user_id), name: t.name, route: 'personal', sub: false, access_hash: t.access_hash });
    return list;
  }
  async function groups() {
    const gs = await sql`SELECT id, name FROM callbot_groups ORDER BY id`;
    const ms = await sql`SELECT group_id, person_id FROM callbot_group_members`;
    return gs.map(g => ({ id: String(g.id), name: g.name,
      members: ms.filter(m => String(m.group_id) === String(g.id)).map(m => String(m.person_id)) }));
  }
  async function resolveScope(scope) {
    const all = await people();
    const kind = scope?.scope || 'all';
    let list = all, label = '전체';
    if (kind === 'groups') {
      const gs = (await groups()).filter(g => (scope.group_ids || []).map(String).includes(g.id));
      const ids = new Set(gs.flatMap(g => g.members));
      list = all.filter(p => ids.has(p.id));
      label = gs.length ? `그룹: ${gs.map(g => g.name).join(', ')}` : '그룹: (선택 없음)';
    } else if (kind === 'people') {
      const ids = new Set((scope.person_ids || []).map(String));
      list = all.filter(p => ids.has(p.id));
      label = '개별 선택';
    }
    const set = await settings();
    const allow = new Set(set.preview_allow);
    const blocked = previewMode() ? list.filter(p => !allow.has(p.id)).length : 0;
    return { list, label, personal: list.filter(p => p.route === 'personal').length,
      bot: list.filter(p => p.route === 'bot').length, blocked, preview: previewMode() };
  }

  async function addItems(jobId, items) {
    let seq = 0;
    for (const it of items) {
      await sql`INSERT INTO callbot_job_items (job_id, route, person_id, seq, name, access_hash, status, error)
        VALUES (${jobId}, ${it.route}, ${it.person_id}, ${seq++}, ${it.name || null}, ${it.access_hash || null},
          ${it.status || 'queued'}, ${it.error || null})
        ON CONFLICT (job_id, route, person_id) DO NOTHING`;
    }
  }

  // Approval of a send: fix the snapshot. Returns null if this campaign already has a send job.
  async function createSendJob({ campaign, adminChatId, scope, match, promptMessageId }) {
    const resolved = await resolveScope(scope);
    const set = await settings();
    const rows = await sql`INSERT INTO callbot_jobs (campaign_id, kind, status, admin_chat_id, scope_label,
        match_kind, match_text, match_file, prompt_message_id)
      VALUES (${campaign.id}, 'send', 'queued', ${adminChatId}, ${resolved.label},
        ${match?.kind || null}, ${match?.text ?? null}, ${match?.file || null}, ${promptMessageId || null})
      ON CONFLICT DO NOTHING RETURNING *`;
    if (!rows.length) return null;
    const allow = new Set(set.preview_allow);
    const items = [{ route: 'admin', person_id: adminChatId, name: '본인(전달 원본)' }];
    for (const p of resolved.list) {
      const blocked = previewMode() && !allow.has(p.id);
      items.push({ route: p.route, person_id: p.id, name: p.name, access_hash: p.access_hash,
        status: blocked ? 'skipped' : 'queued', error: blocked ? '시험 모드: 허용 대상 아님(미발송)' : null });
    }
    if (set.log) items.push({ route: 'log', person_id: LOG_ID, name: '저장한 메시지(발송 기록)' });
    await addItems(rows[0].id, items);
    return { job: rows[0], resolved };
  }

  // Correction / replacement / recall: a pending job first; items are fixed on confirmation.
  async function createChangeJob({ campaignId, kind, adminChatId, newText = null, replacement = null }) {
    await sql`UPDATE callbot_jobs SET status = 'cancelled' WHERE campaign_id = ${campaignId}
      AND kind <> 'send' AND status = 'pending'`;
    const meta = replacement ? contentMeta(replacement) : null;
    const rm = replacement ? media(replacement) : null;
    const rows = await sql`INSERT INTO callbot_jobs (campaign_id, kind, status, admin_chat_id, new_text,
        replacement_message_id, replacement_media, match_kind, match_text, match_file)
      VALUES (${campaignId}, ${kind}, 'pending', ${adminChatId}, ${newText},
        ${replacement?.message_id || null}, ${rm ? JSON.stringify({ ...rm, caption: replacement.caption || '' }) : null},
        ${meta?.kind || null}, ${meta?.text ?? null}, ${meta?.file || null})
      RETURNING *`;
    return rows[0];
  }
  // Who currently holds a message of this campaign.
  async function holders(campaignId) {
    const bots = await sql`SELECT chat_id FROM callbot_deliveries WHERE campaign_id = ${campaignId} AND status = 'sent'`;
    const pers = await sql`SELECT target_user_id FROM callbot_personal_deliveries WHERE campaign_id = ${campaignId} AND status = 'sent'`;
    return { bots: bots.map(r => String(r.chat_id)), pers: pers.map(r => String(r.target_user_id)) };
  }
  async function previewChange(campaignId) {
    const h = await holders(campaignId);
    return { bot: h.bots.filter(id => !isAdmin(id)).length, personal: h.pers.filter(id => Number(id) > 0).length };
  }
  async function confirmJob(jobId) {
    const rows = await sql`UPDATE callbot_jobs SET status = 'queued' WHERE id = ${jobId} AND status = 'pending' RETURNING *`;
    if (!rows.length) return null;
    const job = rows[0];
    const h = await holders(job.campaign_id);
    const list = await people(), byId = new Map(list.map(p => [p.id, p]));
    const subs = new Set((await sql`SELECT chat_id FROM recipients`).map(r => String(r.chat_id)));
    const targets = new Map((await sql`SELECT user_id, access_hash, name FROM callbot_personal_targets`).map(t => [String(t.user_id), t]));
    const keepOld = job.kind === 'revoke';                 // recall reaches everyone who has it
    const items = [];
    for (const id of h.bots) {
      if (isAdmin(id)) { items.unshift({ route: 'admin', person_id: id, name: '본인(전달 원본)' }); continue; }
      const off = !keepOld && !subs.has(id) && !targets.has(id);
      items.push({ route: 'bot', person_id: id, name: byId.get(id)?.name || id,
        status: off ? 'skipped' : 'queued', error: off ? '수신 중단(반영 안 함)' : null });
    }
    for (const id of h.pers) {
      if (Number(id) === LOG_ID) continue;
      const t = targets.get(id);
      const off = !keepOld && !t;
      items.push({ route: 'personal', person_id: id, name: t?.name || byId.get(id)?.name || id, access_hash: t?.access_hash,
        status: off ? 'skipped' : 'queued', error: off ? '수신 중단(반영 안 함)' : null });
    }
    if (h.pers.some(id => Number(id) === LOG_ID)) items.push({ route: 'log', person_id: LOG_ID, name: '저장한 메시지(발송 기록)' });
    await addItems(job.id, items);
    return job;
  }

  // ---- worker ----
  async function delivery(campaignId, chatId) {
    return (await sql`SELECT recipient_message_id, status FROM callbot_deliveries
      WHERE campaign_id = ${campaignId} AND chat_id = ${chatId}`)[0];
  }
  async function pdelivery(campaignId, targetId) {
    return (await sql`SELECT source_user_message_id, forwarded_message_id, status FROM callbot_personal_deliveries
      WHERE campaign_id = ${campaignId} AND target_user_id = ${targetId}`)[0];
  }
  const target = item => item.route === 'log' ? { user_id: LOG_ID, self: true }
    : { user_id: item.person_id, access_hash: item.access_hash };

  async function botCopy(campaign, chatId, fromChat, fromMsg) {
    const claim = await sql`INSERT INTO callbot_deliveries (campaign_id, chat_id, status)
      VALUES (${campaign.id}, ${chatId}, 'sending') ON CONFLICT (campaign_id, chat_id) DO NOTHING RETURNING chat_id`;
    if (!claim.length) {
      const d = await delivery(campaign.id, chatId);
      return d?.status === 'sent' ? { status: 'sent' } : { status: 'unknown', error: '이전 시도 결과 확인 필요(재발송 안 함)' };
    }
    const r = await call('copyMessage', { chat_id: chatId, from_chat_id: fromChat, message_id: fromMsg });
    const c = classifyBot(r);
    if (c === 'ok' && r.result?.message_id) {
      await sql`UPDATE callbot_deliveries SET status = 'sent', recipient_message_id = ${r.result.message_id},
        error = NULL, updated_at = now() WHERE campaign_id = ${campaign.id} AND chat_id = ${chatId}`;
      return { status: 'sent', touched: true };
    }
    if (c === 'unknown') return { status: 'unknown', error: r.description, touched: true };
    await sql`UPDATE callbot_deliveries SET status = 'failed', error = ${String(r.description || 'Telegram error').slice(0, 300)},
      updated_at = now() WHERE campaign_id = ${campaign.id} AND chat_id = ${chatId}`;
    return { status: 'failed', error: r.description, halt: c === 'halt', touched: true };
  }

  async function locateSource(job, sinceSec) {
    const client = await personal();
    const bot = await botUsernameCached();
    const match = { kind: job.match_kind || 'text', text: job.match_text ?? '', file: job.match_file };
    for (let i = 0; i < 4; i++) {
      const id = await client.findSource(bot, sinceSec, match);
      if (id) return id;
      await sleep(900);
    }
    return null;
  }
  let botName = null;
  async function botUsernameCached() {
    if (botName) return botName;
    if (env.BOT_USERNAME) return (botName = env.BOT_USERNAME.replace(/^@/, ''));
    const me = await tg('getMe', {});
    return (botName = me.result?.username);
  }
  async function skipRemainingPersonal(jobId, reason) {
    await sql`UPDATE callbot_job_items SET status = 'skipped', error = ${reason}, updated_at = now()
      WHERE job_id = ${jobId} AND route IN ('personal','log') AND status = 'queued'`;
  }

  async function personalForward(job, campaign, item, sourceId) {
    const tid = item.route === 'log' ? LOG_ID : item.person_id;
    const claim = await sql`INSERT INTO callbot_personal_deliveries (campaign_id, target_user_id, source_user_message_id, status)
      VALUES (${campaign.id}, ${tid}, ${sourceId}, 'sending')
      ON CONFLICT (campaign_id, target_user_id) DO NOTHING RETURNING target_user_id`;
    if (!claim.length) {
      const d = await pdelivery(campaign.id, tid);
      return d?.status === 'sent' ? { status: 'sent' } : { status: 'unknown', error: '이전 시도 결과 확인 필요(재발송 안 함)' };
    }
    try {
      const fwd = await (await personal()).forward(await botUsernameCached(), target(item), sourceId);
      await sql`UPDATE callbot_personal_deliveries SET status = 'sent', forwarded_message_id = ${fwd}, error = NULL,
        updated_at = now() WHERE campaign_id = ${campaign.id} AND target_user_id = ${tid}`;
      return { status: 'sent', touched: true };
    } catch (e) {
      const c = classifyPersonal(e);
      if (c === 'unknown') {
        await sql`UPDATE callbot_personal_deliveries SET error = ${errText(e)}, updated_at = now()
          WHERE campaign_id = ${campaign.id} AND target_user_id = ${tid}`;
        return { status: 'unknown', error: errText(e), touched: true };
      }
      await sql`UPDATE callbot_personal_deliveries SET status = 'failed', error = ${errText(e)}, updated_at = now()
        WHERE campaign_id = ${campaign.id} AND target_user_id = ${tid}`;
      return { status: 'failed', error: errText(e), halt: c === 'halt', touched: true };
    }
  }

  // Remove the old forward, then forward again. A failed removal never re-forwards (no duplicates).
  async function personalRedo(job, campaign, item, revokeOnly, newSource = null) {
    const tid = item.route === 'log' ? LOG_ID : item.person_id;
    const d = await pdelivery(campaign.id, tid);
    if (!d || d.status !== 'sent') return { status: 'skipped', error: '전달된 메시지 없음' };
    const client = await personal();
    try { await client.remove(target(item), d.forwarded_message_id); }
    catch (e) {
      const c = classifyPersonal(e);
      return { status: c === 'unknown' ? 'unknown' : 'failed', error: `이전 메시지 회수 실패(재전송 안 함): ${errText(e)}`,
        halt: c === 'halt', touched: true };
    }
    if (revokeOnly) {
      await sql`UPDATE callbot_personal_deliveries SET status = 'revoked', updated_at = now()
        WHERE campaign_id = ${campaign.id} AND target_user_id = ${tid}`;
      return { status: 'sent', touched: true };
    }
    const source = newSource || d.source_user_message_id;
    try {
      const fwd = await client.forward(await botUsernameCached(), target(item), source);
      await sql`UPDATE callbot_personal_deliveries SET forwarded_message_id = ${fwd}, source_user_message_id = ${source},
        error = NULL, updated_at = now() WHERE campaign_id = ${campaign.id} AND target_user_id = ${tid}`;
      return { status: 'sent', touched: true };
    } catch (e) {
      const c = classifyPersonal(e);
      await sql`UPDATE callbot_personal_deliveries SET status = 'revoked', error = ${`회수 후 재전송 실패: ${errText(e)}`},
        updated_at = now() WHERE campaign_id = ${campaign.id} AND target_user_id = ${tid}`;
      return { status: c === 'unknown' ? 'unknown' : 'failed', error: `이전 메시지는 회수됨 · 재전송 실패: ${errText(e)}`,
        halt: c === 'halt', touched: true };
    }
  }

  async function botChange(job, campaign, item) {
    const chatId = item.route === 'admin' ? job.admin_chat_id : item.person_id;
    const d = await delivery(campaign.id, chatId);
    if (!d || d.status !== 'sent') return { status: 'skipped', error: '전달된 메시지 없음' };
    const base = { chat_id: chatId, message_id: d.recipient_message_id };
    const save = async (status, msgId = d.recipient_message_id) =>
      sql`UPDATE callbot_deliveries SET status = ${status}, recipient_message_id = ${msgId}, error = NULL, updated_at = now()
        WHERE campaign_id = ${campaign.id} AND chat_id = ${chatId}`;
    if (job.kind === 'revoke') {
      const r = await call('deleteMessage', base);
      const c = classifyBot(r);
      if (c === 'ok') { await save('revoked'); return { status: 'sent', touched: true }; }
      return { status: c === 'unknown' ? 'unknown' : 'failed', error: r.description, halt: c === 'halt', touched: true };
    }
    if (job.kind === 'edit') {
      const r = campaign.content_kind === 'text'
        ? await call('editMessageText', { ...base, text: job.new_text || '' })
        : await call('editMessageCaption', { ...base, caption: job.new_text || '' });
      const c = classifyBot(r);
      if (c === 'ok' || /not modified/i.test(r.description || '')) return { status: 'sent', touched: true };
      return { status: c === 'unknown' ? 'unknown' : 'failed', error: r.description, halt: c === 'halt', touched: true };
    }
    // replace: edit the media in place; if the old message cannot take it (e.g. text -> PDF), delete and send anew.
    const m = JSON.parse(job.replacement_media || '{}');
    const r = await call('editMessageMedia', { ...base, media: { type: m.type, media: m.id, caption: m.caption || '' } });
    const c = classifyBot(r);
    if (c === 'ok') return { status: 'sent', touched: true, inPlace: true };
    if (c !== 'failed') return { status: c === 'unknown' ? 'unknown' : 'failed', error: r.description, halt: c === 'halt', touched: true };
    const del = await call('deleteMessage', base);
    if (!del.ok) return { status: 'failed', error: `교체 실패, 이전 메시지 삭제도 실패: ${del.description}`, touched: true };
    const cp = await call('copyMessage', { chat_id: chatId, from_chat_id: job.admin_chat_id, message_id: job.replacement_message_id });
    if (cp.ok && cp.result?.message_id) { await save('sent', cp.result.message_id); return { status: 'sent', touched: true, inPlace: false }; }
    await save('revoked');
    return { status: cp.network ? 'unknown' : 'failed', error: `이전 메시지 삭제됨 · 새 첨부 전송 실패: ${cp.description}`,
      halt: classifyBot(cp) === 'halt', touched: true };
  }

  async function processItem(job, campaign, item) {
    if (job.kind === 'send') {
      if (item.route === 'admin') {
        const r = await botCopy(campaign, job.admin_chat_id, campaign.source_chat_id, campaign.source_message_id);
        const needs = (await sql`SELECT 1 FROM callbot_job_items WHERE job_id = ${job.id}
          AND route IN ('personal','log') AND status = 'queued' LIMIT 1`).length;
        if (needs) {
          if (r.status !== 'sent') await skipRemainingPersonal(job.id, '본인 사본 실패로 개인 채팅 전달 안 함');
          else {
            const since = Math.floor(now() / 1000) - 60;   // the copy was made just now
            let src = null;
            try { src = await locateSource(job, since); }
            catch (e) { r.personalError = errText(e); }
            if (src) {
              job.personal_source_id = src;
              await sql`UPDATE callbot_jobs SET personal_source_id = ${src} WHERE id = ${job.id}`;
            } else await skipRemainingPersonal(job.id, r.personalError
              ? `개인 계정 연결 실패로 전달 안 함: ${r.personalError}` : '원본 확인 실패로 개인 채팅 전달 안 함(0건)');
          }
        }
        return r;
      }
      if (item.route === 'bot') return botCopy(campaign, item.person_id, campaign.source_chat_id, campaign.source_message_id);
      if (!job.personal_source_id) return { status: 'skipped', error: '원본 확인 실패' };
      return personalForward(job, campaign, item, job.personal_source_id);
    }
    if (item.route === 'admin' || item.route === 'bot') {
      const r = await botChange(job, campaign, item);
      if (job.kind === 'replace' && item.route === 'admin') {
        if (r.status === 'sent' && r.inPlace === false) {
          const since = Math.floor(now() / 1000) - 60;
          let src = null;
          try { src = await locateSource(job, since); } catch { /* handled below */ }
          if (src) { job.personal_source_id = src; await sql`UPDATE callbot_jobs SET personal_source_id = ${src} WHERE id = ${job.id}`; }
          else await skipRemainingPersonal(job.id, '새 원본 확인 실패로 개인 채팅 교체 안 함(이전 메시지 유지)');
        } else if (r.status !== 'sent') await skipRemainingPersonal(job.id, '본인 사본 교체 실패로 개인 채팅 교체 안 함(이전 메시지 유지)');
      }
      return r;
    }
    return personalRedo(job, campaign, item, job.kind === 'revoke', job.kind === 'replace' ? job.personal_source_id : null);
  }

  async function counts(jobId) {
    const items = await sql`SELECT route, person_id, name, status, error FROM callbot_job_items WHERE job_id = ${jobId} ORDER BY seq`;
    const ppl = items.filter(i => i.route === 'bot' || i.route === 'personal');
    const by = s => ppl.filter(i => i.status === s).length;
    return { items, total: ppl.length, personal: ppl.filter(i => i.route === 'personal').length,
      bot: ppl.filter(i => i.route === 'bot').length,
      sent: by('sent'), failed: by('failed'), unknown: by('unknown') + by('sending'), skipped: by('skipped'), queued: by('queued') };
  }
  const KIND = { send: '발송', edit: '정정', replace: '첨부 교체', revoke: '회수' };
  const kst = ms => new Date(ms + 9 * 3600e3).toISOString().slice(5, 16).replace('-', '/').replace('T', ' ');
  function summaryText(job, c, head) {
    const fails = c.items.filter(i => (i.route === 'bot' || i.route === 'personal') && (i.status === 'failed' || i.status === 'unknown'));
    return [
      `${head} ${kst(now())} KST`,
      job.kind === 'send' ? `범위: ${job.scope_label || '전체'}` : `${KIND[job.kind]} 대상: 기존 수신자`,
      `대상 ${c.total}명 (개인 채팅 ${c.personal} · 봇 DM ${c.bot})`,
      `성공 ${c.sent} · 실패 ${c.failed} · 확인 필요 ${c.unknown} · 제외 ${c.skipped} · 대기 ${c.queued}`,
      ...fails.slice(0, 10).map(i => `- ${i.status === 'unknown' ? '확인 필요' : '실패'}: ${i.name || i.person_id} (${i.route === 'personal' ? '개인' : '봇'}) ${String(i.error || '').slice(0, 60)}`),
      ...(fails.length > 10 ? [`- 외 ${fails.length - 10}명`] : []),
    ].join('\n');
  }
  const detailButton = jobId => appUrl
    ? { inline_keyboard: [[{ text: '🗂 상세 이력', web_app: { url: appUrl(`job=${jobId}`) } }]] } : undefined;

  async function progress(job, final = null) {
    const c = await counts(job.id);
    const text = final || `⏳ ${KIND[job.kind]} 진행 중 · ${c.sent + c.failed + c.unknown + c.skipped}/${c.total}\n` +
      `성공 ${c.sent} · 실패 ${c.failed} · 확인 필요 ${c.unknown} · 대기 ${c.queued}`;
    if (job.progress_message_id) {
      const r = await call('editMessageText', { chat_id: job.admin_chat_id, message_id: job.progress_message_id, text,
        ...(final && detailButton(job.id) ? { reply_markup: detailButton(job.id) } : {}) });
      if (r.ok || /not modified/i.test(r.description || '')) return;
    }
    if (final) await call('sendMessage', { chat_id: job.admin_chat_id, text, ...(detailButton(job.id) ? { reply_markup: detailButton(job.id) } : {}) });
  }

  async function finish(job) {
    await sql`UPDATE callbot_jobs SET status = 'done', finished_at = now(), lease_until = NULL WHERE id = ${job.id}`;
    const c = await counts(job.id);
    const text = summaryText(job, c, `✅ ${KIND[job.kind]} 완료`);
    await progress(job, text);
    const hasLog = c.items.some(i => i.route === 'log' && i.status === 'sent');
    if (hasLog) {
      try { await (await personal()).sendSelf(summaryText(job, c, `📤 ${KIND[job.kind]} 기록`)); }
      catch { /* best-effort */ }
    }
  }
  async function halt(job, reason) {
    await sql`UPDATE callbot_jobs SET status = 'halted', halt_reason = ${String(reason || '').slice(0, 300)},
      lease_until = NULL WHERE id = ${job.id}`;
    const c = await counts(job.id);
    const text = summaryText(job, c, `⚠️ ${KIND[job.kind]} 중단 (텔레그램 제한 의심: ${String(reason || '').slice(0, 80)})`) +
      '\n대기 인원은 자동으로 다시 보내지 않습니다.';
    await progress(job, text);
    if (c.queued) await call('sendMessage', { chat_id: job.admin_chat_id, text: `남은 ${c.queued}명을 이어서 보내려면 잠시 뒤 눌러 주세요.`,
      reply_markup: { inline_keyboard: [[{ text: `▶ 남은 ${c.queued}명 이어서 발송`, callback_data: `resume:${job.id}` }]] } });
  }

  // One step: process items until the time budget runs out, then hand over to a fresh invocation.
  async function work(jobId, deadlineMs) {
    const rows = await sql`UPDATE callbot_jobs SET status = 'running', started_at = COALESCE(started_at, now()),
        lease_until = now() + interval '90 seconds'
      WHERE id = ${jobId} AND status IN ('queued','running') AND (lease_until IS NULL OR lease_until < now())
      RETURNING *`;
    if (!rows.length) return 'busy';
    const job = rows[0];
    const campaign = (await sql`SELECT * FROM callbot_campaigns WHERE id = ${job.campaign_id}`)[0];
    const set = await settings();
    let done = 0, lastShown = now();
    for (;;) {
      if (now() > deadlineMs) {
        await sql`UPDATE callbot_jobs SET lease_until = NULL WHERE id = ${job.id}`;
        await progress(job);
        try { await kick(job.id); } catch (e) { console.error('kick failed', e); }
        return 'continued';
      }
      const claimed = await sql`UPDATE callbot_job_items SET status = 'sending', updated_at = now()
        WHERE job_id = ${job.id} AND (route, person_id) = (SELECT route, person_id FROM callbot_job_items
          WHERE job_id = ${job.id} AND status = 'queued' ORDER BY seq LIMIT 1)
        RETURNING *`;
      if (!claimed.length) { await finish(job); return 'done'; }
      const item = claimed[0];
      let r;
      try { r = await processItem(job, campaign, item); }
      catch (e) { r = { status: 'unknown', error: errText(e), touched: true }; }
      await sql`UPDATE callbot_job_items SET status = ${r.status}, error = ${r.error ? String(r.error).slice(0, 300) : null},
        updated_at = now() WHERE job_id = ${job.id} AND route = ${item.route} AND person_id = ${item.person_id}`;
      if (r.halt) { await halt(job, r.error); return 'halted'; }
      done++;
      if (done % 5 === 0 || now() - lastShown > 8000) { await progress(job); lastShown = now(); }
      if (r.touched) await sleep(set.interval_ms);
    }
  }

  // Jobs whose handover was lost (lease expired, still queued/running) are resumed, never restarted.
  async function stalled() {
    return sql`SELECT id FROM callbot_jobs WHERE status IN ('queued','running')
      AND (lease_until IS NULL OR lease_until < now()) AND created_at > now() - interval '2 days'
      AND COALESCE(started_at, created_at) < now() - interval '20 seconds'`;
  }
  async function resume(jobId) {
    const rows = await sql`UPDATE callbot_jobs SET status = 'queued', halt_reason = NULL
      WHERE id = ${jobId} AND status = 'halted' RETURNING *`;
    return rows[0] || null;
  }

  return { settings, setSetting, people, groups, resolveScope, createSendJob, createChangeJob, confirmJob,
    previewChange, work, counts, stalled, resume, summaryText, previewMode };
}
