CREATE TABLE command_log (
  interaction_id text PRIMARY KEY,
  guild_id text,
  channel_id text,
  actor_id text,
  user_nickname text,
  command_name text NOT NULL,
  occurred_at timestamptz NOT NULL,
  completed_at timestamptz,
  outcome text NOT NULL CHECK (outcome IN (
    'received', 'succeeded', 'no_change', 'no_data', 'denied', 'failed', 'ignored', 'interrupted'
  )),
  result_code text,
  reply_text text,
  reply_status text CHECK (reply_status IN ('pending', 'sent', 'failed', 'unknown')),
  setting_changed boolean,
  installed_after boolean,
  CHECK ((reply_text IS NULL) = (reply_status IS NULL))
);

CREATE INDEX command_log_channel_history ON command_log(guild_id, channel_id, occurred_at DESC);
CREATE INDEX command_log_actor_history ON command_log(actor_id, occurred_at DESC);

INSERT INTO command_log (
  interaction_id, guild_id, channel_id, actor_id, command_name, occurred_at,
  outcome, result_code, setting_changed, installed_after
)
SELECT interaction_id, guild_id, channel_id, actor_id, action, occurred_at,
  CASE WHEN changed THEN 'succeeded' ELSE 'no_change' END,
  CASE WHEN changed THEN 'settings_changed' ELSE 'settings_unchanged' END,
  changed, action = 'install'
FROM channel_installation_events;
