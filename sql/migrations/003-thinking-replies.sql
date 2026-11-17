ALTER TABLE turns
  ADD COLUMN thinking_id text,
  ADD COLUMN thinking_started_at timestamptz;
