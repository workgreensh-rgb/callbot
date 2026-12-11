-- v2.1 personal-chat forwarding. New tables only; recipients and v2.0 tables are unchanged.
-- Apply after a Neon backup branch. Shared DB: do not touch other services' tables.
CREATE TABLE IF NOT EXISTS callbot_personal_targets (
  user_id BIGINT PRIMARY KEY,              -- Telegram user id of the existing 1:1 chat partner
  access_hash TEXT NOT NULL,               -- MTProto peer hash from the admin's session
  name TEXT,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS callbot_personal_deliveries (
  campaign_id BIGINT NOT NULL REFERENCES callbot_campaigns(id),
  target_user_id BIGINT NOT NULL,          -- 0 = admin's own Saved Messages (isolated test)
  source_user_message_id BIGINT NOT NULL,  -- bot copy id as seen from the admin's account
  forwarded_message_id BIGINT,             -- current forward in the target chat
  status TEXT NOT NULL CHECK (status IN ('sending','sent','failed','revoked')),
  error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, target_user_id)
);
