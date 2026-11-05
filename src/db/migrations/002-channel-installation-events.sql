CREATE TABLE channel_installation_events (
  interaction_id text PRIMARY KEY,
  guild_id text NOT NULL,
  channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  actor_id text,
  action text NOT NULL CHECK (action IN ('install', 'uninstall')),
  occurred_at timestamptz NOT NULL,
  changed boolean NOT NULL DEFAULT false
);

CREATE INDEX channel_installation_events_history
  ON channel_installation_events(guild_id, channel_id, occurred_at DESC);

INSERT INTO channel_installation_events (
  interaction_id, guild_id, channel_id, actor_id, action, occurred_at, changed
)
SELECT 'legacy:' || id, guild_id, id, installed_by, 'install', installed_at, true
FROM channels WHERE installed_at IS NOT NULL;
