-- v2.2 (sh_call_bot v2.1 final plan): groups, scoped sends, durable job queue, settings.
-- New tables only. recipients, v2.0 tables and v2.1 tables are unchanged.
-- Apply after a Neon backup branch. Shared DB: do not touch other services' tables.
CREATE TABLE IF NOT EXISTS callbot_groups (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS callbot_group_members (
  group_id BIGINT NOT NULL REFERENCES callbot_groups(id) ON DELETE CASCADE,
  person_id BIGINT NOT NULL,               -- Telegram user id (= bot chat id in a private chat)
  PRIMARY KEY (group_id, person_id)
);
CREATE TABLE IF NOT EXISTS callbot_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Scope chosen for a draft before approval (send prompt).
CREATE TABLE IF NOT EXISTS callbot_draft_scopes (
  draft_id BIGINT PRIMARY KEY REFERENCES callbot_drafts(id),
  scope TEXT NOT NULL DEFAULT 'all' CHECK (scope IN ('all','groups','people')),
  group_ids BIGINT[] NOT NULL DEFAULT '{}',
  person_ids BIGINT[] NOT NULL DEFAULT '{}',
  prompt_message_id BIGINT,
  content_kind TEXT,                       -- text/photo/document/... of the original
  content_text TEXT,                       -- text or caption, for locating the forward source
  file_name TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One job = one send / correction / replacement / recall, processed in steps across invocations.
CREATE TABLE IF NOT EXISTS callbot_jobs (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES callbot_campaigns(id),
  kind TEXT NOT NULL CHECK (kind IN ('send','edit','replace','revoke')),
  status TEXT NOT NULL CHECK (status IN ('pending','queued','running','halted','done','cancelled')),
  admin_chat_id BIGINT NOT NULL,
  scope_label TEXT,
  new_text TEXT,                           -- edit: text/caption after the edit
  replacement_message_id BIGINT,           -- replace: admin's new attachment message
  replacement_media TEXT,                  -- replace: JSON {type,id,caption} of the new attachment
  match_kind TEXT,                         -- content used to locate the bot copy from the admin's account
  match_text TEXT,
  match_file TEXT,
  personal_source_id BIGINT,               -- bot copy id as seen from the admin's account
  prompt_message_id BIGINT,
  progress_message_id BIGINT,
  halt_reason TEXT,
  lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS callbot_jobs_one_send ON callbot_jobs (campaign_id) WHERE kind = 'send';
-- Target snapshot fixed at approval. route: admin (bot copy = forward source), bot, personal, log (Saved Messages).
CREATE TABLE IF NOT EXISTS callbot_job_items (
  job_id BIGINT NOT NULL REFERENCES callbot_jobs(id),
  route TEXT NOT NULL CHECK (route IN ('admin','bot','personal','log')),
  person_id BIGINT NOT NULL,
  seq INT NOT NULL,
  name TEXT,
  access_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','sending','sent','failed','skipped','unknown')),
  error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, route, person_id)
);
