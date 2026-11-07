-- DM imports are shared knowledge for this bot; existing channel imports keep their scope.
ALTER TABLE manual_memories ALTER COLUMN channel_id DROP NOT NULL;
ALTER TABLE manual_memories ALTER COLUMN epoch DROP NOT NULL;
ALTER TABLE manual_memories ADD CHECK (
  (channel_id IS NULL AND epoch IS NULL) OR (channel_id IS NOT NULL AND epoch IS NOT NULL)
);
