ALTER TABLE messages
  ADD COLUMN author_name text,
  ADD COLUMN role text CHECK (role IN ('user', 'assistant')),
  ADD COLUMN content text,
  ADD COLUMN created_at timestamptz,
  ADD COLUMN reference_id text,
  ADD COLUMN ocr text;

UPDATE messages SET
  author_name = snapshot->>'author',
  role = snapshot->>'role',
  content = snapshot->>'text',
  created_at = (snapshot->>'createdAt')::timestamptz,
  reference_id = snapshot->>'referenceId',
  ocr = snapshot->>'ocr';

CREATE TABLE message_attachments (
  message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position > 0),
  id text NOT NULL,
  filename text NOT NULL,
  url text NOT NULL,
  content_type text,
  bytes bigint NOT NULL,
  width integer,
  height integer,
  PRIMARY KEY (message_id, position)
);

INSERT INTO message_attachments (message_id, position, id, filename, url, content_type, bytes, width, height)
SELECT m.id, position, attachment->>'id', attachment->>'filename', attachment->>'url',
  attachment->>'contentType', (attachment->>'bytes')::bigint,
  (attachment->>'width')::integer, (attachment->>'height')::integer
FROM messages m
CROSS JOIN LATERAL jsonb_array_elements(m.snapshot->'attachments') WITH ORDINALITY AS a(attachment, position);

ALTER TABLE messages
  ALTER COLUMN author_name SET NOT NULL,
  ALTER COLUMN role SET NOT NULL,
  ALTER COLUMN content SET NOT NULL,
  ALTER COLUMN created_at SET NOT NULL,
  DROP COLUMN snapshot;

ALTER TABLE turns ADD COLUMN installed_at_receipt boolean;

UPDATE turns t SET installed_at_receipt = true WHERE trigger = 'installed';

UPDATE turns t SET installed_at_receipt = (
  SELECT e.action = 'install'
  FROM channel_installation_events e
  WHERE e.guild_id = c.guild_id AND e.channel_id = t.channel_id
    AND e.changed AND e.occurred_at <= m.created_at
  ORDER BY e.occurred_at DESC, e.interaction_id DESC LIMIT 1
)
FROM messages m JOIN channels c ON c.id = m.channel_id
WHERE m.id = t.id AND t.installed_at_receipt IS NULL;

CREATE INDEX turns_installed_intake ON turns(channel_id, created_at DESC)
  WHERE installed_at_receipt IS TRUE;

-- Paths use zero-based array indexes. Container rows preserve empty arrays and objects
-- and distinguish object keys from array indexes when reconstructing a payload.
CREATE TABLE audit_event_fields (
  event_id uuid NOT NULL REFERENCES audit_events(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  path text[] NOT NULL,
  value_type text NOT NULL,
  text_value text,
  number_value numeric,
  boolean_value boolean,
  vector_values numeric[],
  PRIMARY KEY (event_id, ordinal),
  CHECK (
    value_type IN ('null', 'object', 'array') AND num_nonnulls(text_value, number_value, boolean_value, vector_values) = 0
    OR num_nonnulls(text_value, number_value, boolean_value, vector_values) = 1 AND (
      (value_type = 'string' AND text_value IS NOT NULL)
      OR (value_type = 'number' AND number_value IS NOT NULL)
      OR (value_type = 'boolean' AND boolean_value IS NOT NULL)
      OR (value_type = 'embedding' AND vector_values IS NOT NULL)
    )
  )
);

-- Reuse the same expansion for historical events and new journal writes.
-- Keep embedding coordinates in one typed array per result to avoid thousands of rows per vector.
CREATE FUNCTION write_audit_fields(target_id uuid, event_stage text, payload jsonb)
RETURNS void LANGUAGE sql AS $$
  WITH RECURSIVE nodes(path, value, kind) AS (
    SELECT ARRAY[]::text[], payload, jsonb_typeof(payload)
    UNION ALL
    SELECT array_append(n.path, child.key), child.value,
      CASE WHEN event_stage = 'embedding' AND cardinality(n.path) = 2
        AND n.path[1] = 'data' AND child.key = 'embedding' AND jsonb_typeof(child.value) = 'array'
        THEN CASE WHEN NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(child.value) AS item
          WHERE jsonb_typeof(item) <> 'number'
        ) THEN 'embedding' ELSE 'array' END
        ELSE jsonb_typeof(child.value)
      END
    FROM nodes n
    CROSS JOIN LATERAL (
      SELECT key, value FROM jsonb_each(CASE WHEN n.kind = 'object' THEN n.value END)
      UNION ALL
      SELECT (position - 1)::text, value
      FROM jsonb_array_elements(CASE WHEN n.kind = 'array' THEN n.value END)
        WITH ORDINALITY AS item(value, position)
    ) child
  )
  INSERT INTO audit_event_fields (event_id, ordinal, path, value_type, text_value, number_value, boolean_value, vector_values)
  SELECT target_id, row_number() OVER (), path, kind,
    CASE WHEN kind = 'string' THEN value #>> '{}' END,
    CASE WHEN kind = 'number' THEN (value #>> '{}')::numeric END,
    CASE WHEN kind = 'boolean' THEN (value #>> '{}')::boolean END,
    CASE WHEN kind = 'embedding' THEN ARRAY(
      SELECT coordinate::numeric FROM jsonb_array_elements_text(value) WITH ORDINALITY AS v(coordinate, position)
      ORDER BY position
    ) END
  FROM nodes
  WHERE path <> '{}' OR value <> '{}'::jsonb;
$$;

DO $$
DECLARE
  event record;
BEGIN
  FOR event IN SELECT id, stage, data FROM audit_events LOOP
    PERFORM write_audit_fields(event.id, event.stage, event.data);
  END LOOP;
END
$$;

ALTER TABLE audit_events DROP COLUMN data;

CREATE VIEW audit_model_reasoning AS
SELECT e.turn_id, e.id AS event_id, e.sequence, e.stage, e.created_at,
  f.path, f.text_value AS reasoning
FROM audit_events e
JOIN audit_event_fields f ON f.event_id = e.id
WHERE e.outcome = 'received' AND f.value_type = 'string' AND (
  f.path[1] IN ('reasoning_content', 'reasoning', 'reasoning_details')
  OR (f.path[1] = 'choices' AND f.path[3] = 'message'
    AND f.path[4] IN ('reasoning_content', 'reasoning', 'reasoning_details'))
);

CREATE VIEW audit_search_sources AS
SELECT e.turn_id, e.id AS event_id, e.sequence, (url.path[2])::integer + 1 AS source_index,
  title.text_value AS title, url.text_value AS url, snippet.text_value AS snippet,
  CASE WHEN report.id IS NOT NULL THEN EXISTS (
    SELECT 1 FROM audit_event_fields used
    WHERE used.event_id = report.id AND used.path[1] = 'usedIndices'
      AND used.number_value = (url.path[2])::integer + 1
  ) END AS model_reported_used
FROM audit_events e
JOIN audit_event_fields url ON url.event_id = e.id AND cardinality(url.path) = 3
  AND url.path[1] = 'sources' AND url.path[3] = 'url' AND url.path[2] ~ '^[0-9]{1,9}$'
LEFT JOIN audit_event_fields title ON title.event_id = e.id AND title.path = ARRAY['sources', url.path[2], 'title']
LEFT JOIN audit_event_fields snippet ON snippet.event_id = e.id AND snippet.path = ARRAY['sources', url.path[2], 'snippet']
LEFT JOIN audit_events report ON report.turn_id = e.turn_id AND report.stage = 'answer_sources'
  AND report.outcome = 'reported'
WHERE e.stage = 'web_search' AND e.outcome = 'received';

CREATE VIEW turn_log AS
SELECT t.id AS message_id, c.guild_id, t.channel_id, t.installed_at_receipt, t.adult, t.trigger,
  t.created_at AS logged_at, m.created_at AS message_created_at, m.author_id, m.author_name,
  m.content AS input_text, m.reference_id, t.state,
  decision.outcome AS decision, decision.reason AS decision_reason,
  COALESCE(finish.outcome, CASE WHEN t.state = 'skipped' THEN t.state END) AS processing_outcome,
  CASE
    WHEN finish.outcome = 'refused' THEN COALESCE(review.reason, 'minor_sexualization_or_exploitation')
    WHEN finish.outcome = 'skipped' THEN decision.reason
    WHEN finish.outcome IS NOT NULL THEN finish.reason
    WHEN t.state = 'skipped' AND intake.stale THEN 'stale_scope'
    WHEN t.state = 'skipped' AND t.trigger IS NULL AND intake.reference_failed THEN 'reply_reference_lookup_failed'
    WHEN t.state = 'skipped' AND t.trigger IS NULL THEN 'no_trigger'
    WHEN t.state = 'skipped' THEN 'missing_input'
  END AS processing_reason,
  CASE WHEN finish.outcome = 'refused' THEN review.stage END AS refusal_stage, t.reply AS prepared_reply,
  delivery.outcome AS delivery_outcome, delivery.reason AS delivery_reason,
  t.response_id, response.content AS delivered_reply,
  ARRAY(
    SELECT r.reasoning FROM audit_model_reasoning r
    WHERE r.turn_id = t.id AND r.stage IN ('draft', 'answer')
    ORDER BY r.sequence, r.path
  ) AS generation_reasoning,
  ARRAY(
    SELECT s.url FROM audit_search_sources s
    WHERE s.turn_id = t.id ORDER BY s.sequence, s.source_index
  ) AS search_source_urls,
  CASE WHEN EXISTS (
    SELECT 1 FROM audit_events e
    WHERE e.turn_id = t.id AND e.stage = 'answer_sources' AND e.outcome = 'reported'
  ) THEN ARRAY(
    SELECT s.url FROM audit_search_sources s
    WHERE s.turn_id = t.id AND s.model_reported_used ORDER BY s.sequence, s.source_index
  ) END AS model_reported_source_urls
FROM turns t
JOIN channels c ON c.id = t.channel_id
LEFT JOIN messages m ON m.id = t.id
LEFT JOIN messages response ON response.id = t.response_id
LEFT JOIN LATERAL (
  SELECT e.outcome, f.text_value AS reason FROM audit_events e
  LEFT JOIN audit_event_fields f ON f.event_id = e.id AND f.path = ARRAY['reason']
  WHERE e.turn_id = t.id AND e.stage = 'decision' ORDER BY e.sequence DESC LIMIT 1
) decision ON true
LEFT JOIN LATERAL (
  SELECT e.outcome, f.text_value AS reason FROM audit_events e
  LEFT JOIN audit_event_fields f ON f.event_id = e.id AND f.path IN (ARRAY['detail', 'reason'], ARRAY['reason'])
  WHERE e.turn_id = t.id AND e.stage = 'turn' AND e.outcome <> 'started'
  ORDER BY e.sequence DESC LIMIT 1
) finish ON true
LEFT JOIN LATERAL (
  SELECT e.stage, f.text_value AS reason FROM audit_events e
  LEFT JOIN audit_event_fields f ON f.event_id = e.id AND f.path = ARRAY['reason']
  WHERE e.turn_id = t.id AND e.stage IN ('filter_input', 'filter_output') AND e.outcome = 'reject'
  ORDER BY e.sequence DESC LIMIT 1
) review ON true
LEFT JOIN LATERAL (
  SELECT e.outcome, f.text_value AS reason FROM audit_events e
  LEFT JOIN audit_event_fields f ON f.event_id = e.id AND f.path = ARRAY['detail', 'reason']
  WHERE e.turn_id = t.id AND e.stage = 'delivery' ORDER BY e.sequence DESC LIMIT 1
) delivery ON true
LEFT JOIN LATERAL (
  SELECT stale.boolean_value AS stale, reference.boolean_value AS reference_failed FROM audit_events e
  LEFT JOIN audit_event_fields stale ON stale.event_id = e.id AND stale.path = ARRAY['stale']
  LEFT JOIN audit_event_fields reference ON reference.event_id = e.id AND reference.path = ARRAY['referenceLookupFailed']
  WHERE e.turn_id = t.id AND e.stage = 'trigger' LIMIT 1
) intake ON t.state = 'skipped';
