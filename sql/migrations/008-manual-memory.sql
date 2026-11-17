ALTER TABLE command_log ADD COLUMN input_text text;

-- Command model calls share the existing typed audit fields without creating fake chat turns.
ALTER TABLE audit_events ALTER COLUMN turn_id DROP NOT NULL;
ALTER TABLE audit_events ADD COLUMN command_interaction_id text
  REFERENCES command_log(interaction_id) ON DELETE CASCADE;
ALTER TABLE audit_events ADD CHECK (num_nonnulls(turn_id, command_interaction_id) = 1);
CREATE INDEX audit_events_command ON audit_events(command_interaction_id, sequence)
  WHERE command_interaction_id IS NOT NULL;

CREATE TABLE manual_memories (
  interaction_id text NOT NULL REFERENCES command_log(interaction_id) ON DELETE CASCADE,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  epoch integer NOT NULL,
  actor_id text NOT NULL,
  user_nickname text NOT NULL,
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 700),
  model_key text NOT NULL,
  embedding vector NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (interaction_id, chunk_index)
);
CREATE INDEX manual_memories_scope ON manual_memories(channel_id, epoch, model_key);
