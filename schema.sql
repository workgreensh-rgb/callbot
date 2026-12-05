-- Run after backing up the existing database. The recipients table is unchanged.
CREATE TABLE IF NOT EXISTS callbot_drafts (
  id BIGSERIAL PRIMARY KEY,
  admin_chat_id BIGINT NOT NULL,
  source_message_id BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (admin_chat_id, source_message_id)
);
CREATE TABLE IF NOT EXISTS callbot_campaigns (
  id BIGSERIAL PRIMARY KEY,
  source_chat_id BIGINT NOT NULL,
  source_message_id BIGINT NOT NULL,
  source_kind TEXT NOT NULL,
  content_kind TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_chat_id, source_message_id)
);
CREATE TABLE IF NOT EXISTS callbot_deliveries (
  campaign_id BIGINT NOT NULL REFERENCES callbot_campaigns(id),
  chat_id BIGINT NOT NULL,
  recipient_message_id BIGINT,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','failed','revoked')),
  error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, chat_id)
);
