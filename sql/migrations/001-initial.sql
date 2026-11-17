CREATE TABLE channels (
  id text PRIMARY KEY,
  guild_id text NOT NULL,
  adult boolean NOT NULL,
  epoch integer NOT NULL DEFAULT 0,
  observed_at timestamptz NOT NULL,
  history_after timestamptz,
  installed_at timestamptz,
  installed_by text
);

CREATE TABLE messages (
  id text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES channels(id),
  epoch integer NOT NULL,
  author_id text NOT NULL,
  snapshot jsonb NOT NULL
);
CREATE INDEX messages_scope_order ON messages(channel_id, epoch, (id::numeric) DESC);
CREATE INDEX messages_author ON messages(author_id);

CREATE TABLE turns (
  id text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES channels(id),
  epoch integer NOT NULL,
  adult boolean NOT NULL,
  trigger text CHECK (trigger IN ('mention', 'reply', 'installed')),
  state text NOT NULL CHECK (state IN (
    'queued', 'processing', 'ready', 'sending', 'skipped', 'failed',
    'refused', 'interrupted', 'sent', 'delivery_failed', 'delivery_unknown'
  )),
  reply text,
  created_at timestamptz NOT NULL DEFAULT now(),
  send_started_at timestamptz,
  send_attempts integer NOT NULL DEFAULT 0,
  response_id text REFERENCES messages(id) ON DELETE SET NULL UNIQUE
);
CREATE INDEX turns_pending ON turns ((id::numeric)) WHERE state IN ('queued', 'ready', 'sending');

CREATE TABLE audit_events (
  id uuid PRIMARY KEY,
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  turn_id text NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  stage text NOT NULL,
  outcome text NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX audit_events_turn ON audit_events(turn_id, sequence);

CREATE TABLE message_embeddings (
  message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  model_key text NOT NULL,
  embedding vector NOT NULL,
  PRIMARY KEY (message_id, model_key)
);

CREATE TABLE journal_receipts (id uuid PRIMARY KEY);
