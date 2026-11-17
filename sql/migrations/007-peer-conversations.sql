ALTER TABLE messages ADD COLUMN author_is_bot boolean NOT NULL DEFAULT false;
UPDATE messages SET author_is_bot = true WHERE role = 'assistant';
ALTER TABLE turns ADD COLUMN peer_pending boolean NOT NULL DEFAULT false;

-- Reserve an evaluation before any model, embedding, OCR or placeholder work.
-- Skips and failures consume their reservation too; restart never resets the budget.
CREATE TABLE peer_turn_claims (
  turn_id text PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
  channel_id text NOT NULL REFERENCES channels(id),
  epoch integer NOT NULL,
  human_message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX peer_turn_claims_anchor ON peer_turn_claims(channel_id, epoch, human_message_id);
CREATE INDEX peer_turn_claims_cooldown ON peer_turn_claims(channel_id, claimed_at DESC);
