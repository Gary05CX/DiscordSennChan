-- The store serializes transactions on this file. Foreign keys that depend on
-- mutable rows are checked by store operations; DuckDB has no cascading deletes.
CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  adult BOOLEAN NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 0,
  observed_at TIMESTAMPTZ NOT NULL,
  history_after TIMESTAMPTZ,
  installed_at TIMESTAMPTZ,
  installed_by TEXT
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  reference_id TEXT,
  ocr TEXT,
  author_is_bot BOOLEAN NOT NULL
);
CREATE INDEX messages_scope ON messages(channel_id, epoch);

CREATE TABLE message_attachments (
  message_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position > 0),
  id TEXT NOT NULL,
  filename TEXT NOT NULL,
  url TEXT NOT NULL,
  content_type TEXT,
  bytes BIGINT NOT NULL,
  width INTEGER,
  height INTEGER,
  PRIMARY KEY (message_id, position)
);

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  adult BOOLEAN NOT NULL,
  trigger TEXT CHECK (trigger IN ('mention', 'reply', 'installed')),
  state TEXT NOT NULL CHECK (state IN (
    'queued', 'processing', 'ready', 'sending', 'skipped', 'failed',
    'refused', 'interrupted', 'sent', 'delivery_failed', 'delivery_unknown'
  )),
  reply TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  send_started_at TIMESTAMPTZ,
  send_attempts INTEGER NOT NULL DEFAULT 0,
  response_id TEXT UNIQUE,
  thinking_id TEXT,
  thinking_started_at TIMESTAMPTZ,
  installed_at_receipt BOOLEAN,
  peer_pending BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE channel_installation_events (
  interaction_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('install', 'uninstall')),
  occurred_at TIMESTAMPTZ NOT NULL,
  changed BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE command_log (
  interaction_id TEXT PRIMARY KEY,
  guild_id TEXT,
  channel_id TEXT,
  actor_id TEXT,
  user_nickname TEXT,
  command_name TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  outcome TEXT NOT NULL CHECK (outcome IN (
    'received', 'succeeded', 'no_change', 'no_data', 'denied', 'failed', 'ignored', 'interrupted'
  )),
  result_code TEXT,
  reply_text TEXT,
  reply_status TEXT CHECK (reply_status IN ('pending', 'sent', 'failed', 'unknown')),
  setting_changed BOOLEAN,
  installed_after BOOLEAN,
  input_text TEXT,
  CHECK ((reply_text IS NULL) = (reply_status IS NULL))
);

CREATE SEQUENCE audit_event_sequence;
CREATE TABLE audit_events (
  id UUID PRIMARY KEY,
  sequence BIGINT NOT NULL DEFAULT nextval('audit_event_sequence'),
  turn_id TEXT,
  command_interaction_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  stage TEXT NOT NULL,
  outcome TEXT NOT NULL,
  route_id TEXT,
  requested_model TEXT,
  CHECK ((turn_id IS NULL) <> (command_interaction_id IS NULL))
);
CREATE INDEX audit_events_turn ON audit_events(turn_id, sequence);
CREATE INDEX audit_events_command ON audit_events(command_interaction_id, sequence);

CREATE TABLE audit_event_fields (
  event_id UUID NOT NULL,
  ordinal INTEGER NOT NULL,
  path TEXT[] NOT NULL,
  value_type TEXT NOT NULL,
  text_value TEXT,
  -- Store the JSON number spelling, including integers beyond DOUBLE precision.
  number_value TEXT,
  boolean_value BOOLEAN,
  vector_values DOUBLE[],
  PRIMARY KEY (event_id, ordinal)
);

CREATE TABLE message_embeddings (
  message_id TEXT NOT NULL,
  model_key TEXT NOT NULL,
  embedding DOUBLE[] NOT NULL CHECK (len(embedding) BETWEEN 1 AND 16000),
  PRIMARY KEY (message_id, model_key)
);

CREATE TABLE manual_memories (
  interaction_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  channel_id TEXT,
  epoch INTEGER,
  actor_id TEXT NOT NULL,
  user_nickname TEXT NOT NULL,
  content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 700),
  model_key TEXT NOT NULL,
  embedding DOUBLE[] NOT NULL CHECK (len(embedding) BETWEEN 1 AND 16000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (interaction_id, chunk_index),
  CHECK ((channel_id IS NULL) = (epoch IS NULL))
);

CREATE TABLE journal_receipts (id UUID PRIMARY KEY);
CREATE TABLE peer_turn_claims (
  turn_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  human_message_id TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX peer_turn_claims_anchor ON peer_turn_claims(channel_id, epoch, human_message_id);

CREATE MACRO audit_token_count(value) AS
  CASE WHEN value ~ '^[0-9]{1,18}$' THEN value::BIGINT END;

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
      AND TRY_CAST(used.number_value AS DOUBLE) = (url.path[2])::integer + 1
  ) END AS model_reported_used
FROM audit_events e
JOIN audit_event_fields url ON url.event_id = e.id AND len(url.path) = 3
  AND url.path[1] = 'sources' AND url.path[3] = 'url' AND url.path[2] ~ '^[0-9]{1,9}$'
LEFT JOIN audit_event_fields title ON title.event_id = e.id AND title.path = ARRAY['sources', url.path[2], 'title']
LEFT JOIN audit_event_fields snippet ON snippet.event_id = e.id AND snippet.path = ARRAY['sources', url.path[2], 'snippet']
LEFT JOIN audit_events report ON report.turn_id = e.turn_id AND report.stage = 'answer_sources'
  AND report.outcome = 'reported'
WHERE e.stage = 'web_search' AND e.outcome = 'received';

CREATE VIEW turn_log_base AS
SELECT t.id AS message_id, c.guild_id, t.channel_id, t.installed_at_receipt, t.adult, t.trigger,
  t.created_at AS logged_at, m.created_at AS message_created_at, m.author_id, m.author_name AS user_nickname,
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

CREATE VIEW turn_log AS
SELECT base.*,
  CASE
    WHEN base.processing_outcome = 'answered' THEN true
    WHEN base.processing_outcome IN ('skipped', 'refused') THEN false
  END AS reply_accepted,
  CASE WHEN base.processing_outcome = 'answered' THEN
    COALESCE(NULLIF(base.decision_reason, ''), CASE base.trigger
      WHEN 'mention' THEN 'direct_mention'
      WHEN 'reply' THEN 'reply_to_bot'
      WHEN 'installed' THEN 'automatic_reply_selected'
    END)
  ELSE base.processing_reason END AS reply_reason,
  review.input_outcome AS input_review_outcome, review.input_reason AS input_review_reason,
  review.output_outcome AS output_review_outcome, review.output_reason AS output_review_reason,
  history.message_ids AS context_message_ids, history.transcript AS context_text,
  usage.*,
  sources.titles AS search_source_titles, sources.snippets AS search_source_snippets,
  tools.names AS tool_names, tools.arguments AS tool_arguments, tools.outcomes AS tool_outcomes,
  tools.started_at AS tool_started_at
FROM turn_log_base base
LEFT JOIN LATERAL (
  SELECT
    max(outcome) FILTER (WHERE stage = 'filter_input') AS input_outcome,
    max(reason) FILTER (WHERE stage = 'filter_input') AS input_reason,
    max(outcome) FILTER (WHERE stage = 'filter_output') AS output_outcome,
    max(reason) FILTER (WHERE stage = 'filter_output') AS output_reason
  FROM (
    SELECT DISTINCT ON (e.stage) e.stage, e.outcome, f.text_value AS reason
    FROM audit_events e
    LEFT JOIN audit_event_fields f ON f.event_id = e.id AND f.path = ARRAY['reason']
    WHERE e.turn_id = base.message_id AND e.stage IN ('filter_input', 'filter_output')
      AND e.outcome IN ('allow', 'reject')
    ORDER BY e.stage, e.sequence DESC
  ) verdicts
) review ON true
LEFT JOIN LATERAL (
  SELECT e.id
  FROM audit_events e
  JOIN audit_event_fields f ON f.event_id = e.id AND f.path = ARRAY['history'] AND f.value_type = 'array'
  WHERE e.turn_id = base.message_id AND e.stage = 'context' AND e.outcome = 'assembled'
  ORDER BY e.sequence DESC LIMIT 1
) captured ON true
LEFT JOIN LATERAL (
  SELECT
    CASE WHEN captured.id IS NOT NULL
      THEN COALESCE(array_agg(message_id ORDER BY position), ARRAY[]::text[]) END AS message_ids,
    CASE WHEN captured.id IS NOT NULL
      THEN COALESCE(string_agg(
        concat('[', message_id, '] ', author, ' (', role, ')', E'\n', content,
          CASE WHEN ocr IS NOT NULL THEN E'\n[OCR] ' || ocr END),
        E'\n\n' ORDER BY position
      ), '') END AS transcript
  FROM (
    SELECT f.path[2]::integer AS position,
      max(f.text_value) FILTER (WHERE f.path[3] = 'id') AS message_id,
      max(f.text_value) FILTER (WHERE f.path[3] = 'author') AS author,
      max(f.text_value) FILTER (WHERE f.path[3] = 'role') AS role,
      max(f.text_value) FILTER (WHERE f.path[3] = 'text') AS content,
      max(f.text_value) FILTER (WHERE f.path[3] = 'imageText') AS ocr
    FROM audit_event_fields f
    WHERE f.event_id = captured.id AND f.path[1] = 'history' AND len(f.path) = 3
    GROUP BY f.path[2]
  ) entries
) history ON true
LEFT JOIN LATERAL (
  SELECT
    count(*) FILTER (WHERE stage <> 'embedding' AND
      (input_tokens IS NOT NULL OR output_tokens IS NOT NULL OR total_tokens IS NOT NULL)) AS llm_usage_reports,
    sum(input_tokens) FILTER (WHERE stage <> 'embedding') AS llm_input_tokens,
    sum(cached_tokens) FILTER (WHERE stage <> 'embedding') AS llm_cached_input_tokens,
    sum(CASE WHEN cached_tokens <= input_tokens THEN input_tokens - cached_tokens END)
      FILTER (WHERE stage <> 'embedding') AS llm_uncached_input_tokens,
    sum(output_tokens) FILTER (WHERE stage <> 'embedding') AS llm_output_tokens,
    sum(reasoning_tokens) FILTER (WHERE stage <> 'embedding') AS llm_reasoning_tokens,
    sum(coalesce(total_tokens, input_tokens + output_tokens)) FILTER (WHERE stage <> 'embedding') AS llm_total_tokens,
    sum(input_tokens) FILTER (WHERE stage = 'decide') AS decision_input_tokens,
    sum(output_tokens) FILTER (WHERE stage = 'decide') AS decision_output_tokens,
    sum(input_tokens) FILTER (WHERE stage IN ('filter_input', 'filter_output')) AS moderation_input_tokens,
    sum(output_tokens) FILTER (WHERE stage IN ('filter_input', 'filter_output')) AS moderation_output_tokens,
    sum(input_tokens) FILTER (WHERE stage IN ('draft', 'answer')) AS generation_input_tokens,
    sum(output_tokens) FILTER (WHERE stage IN ('draft', 'answer')) AS generation_output_tokens,
    sum(input_tokens) FILTER (WHERE stage = 'search_gate') AS search_gate_input_tokens,
    sum(output_tokens) FILTER (WHERE stage = 'search_gate') AS search_gate_output_tokens,
    sum(input_tokens) FILTER (WHERE stage = 'embedding') AS embedding_input_tokens,
    sum(coalesce(total_tokens, input_tokens)) FILTER (WHERE stage = 'embedding') AS embedding_total_tokens
  FROM audit_events e
  CROSS JOIN LATERAL (
    SELECT max(tokens) FILTER (WHERE path IN (ARRAY['usage', 'prompt_tokens'], ARRAY['usage', 'input_tokens']))
        AS input_tokens,
      coalesce(
        max(tokens) FILTER (WHERE path IN (ARRAY['usage', 'prompt_tokens_details', 'cached_tokens'],
          ARRAY['usage', 'input_tokens_details', 'cached_tokens'])),
        max(tokens) FILTER (WHERE path = ARRAY['usage', 'prompt_cache_hit_tokens'])
      ) AS cached_tokens,
      max(tokens) FILTER (WHERE path IN (ARRAY['usage', 'completion_tokens'], ARRAY['usage', 'output_tokens']))
        AS output_tokens,
      max(tokens) FILTER (WHERE path IN (ARRAY['usage', 'completion_tokens_details', 'reasoning_tokens'],
        ARRAY['usage', 'output_tokens_details', 'reasoning_tokens'])) AS reasoning_tokens,
      max(tokens) FILTER (WHERE path = ARRAY['usage', 'total_tokens']) AS total_tokens
    FROM (
      SELECT path, audit_token_count(coalesce(number_value::text, text_value)) AS tokens
      FROM audit_event_fields WHERE event_id = e.id AND path[1] = 'usage'
    ) fields
  ) tokens
  WHERE e.turn_id = base.message_id AND e.outcome = 'received'
    AND e.stage IN ('decide', 'filter_input', 'filter_output', 'draft', 'search_gate', 'answer', 'embedding')
) usage ON true
LEFT JOIN LATERAL (
  SELECT array_agg(s.title ORDER BY s.sequence, s.source_index) AS titles,
    array_agg(s.snippet ORDER BY s.sequence, s.source_index) AS snippets
  FROM audit_search_sources s WHERE s.turn_id = base.message_id
) sources ON true
LEFT JOIN LATERAL (
  SELECT array_agg(call.stage ORDER BY call.sequence) AS names,
    array_agg(argument.text_value ORDER BY call.sequence) AS arguments,
    array_agg(result.outcome ORDER BY call.sequence) AS outcomes,
    array_agg(call.created_at ORDER BY call.sequence) AS started_at
  FROM audit_events call
  LEFT JOIN audit_event_fields argument ON argument.event_id = call.id
    AND argument.path = CASE call.stage WHEN 'web_search' THEN ARRAY['query'] WHEN 'ocr' THEN ARRAY['attachmentId'] END
  LEFT JOIN LATERAL (
    SELECT e.outcome FROM audit_events e
    WHERE e.turn_id = call.turn_id AND e.stage = call.stage AND e.sequence > call.sequence
    ORDER BY e.sequence LIMIT 1
  ) result ON result.outcome <> 'started'
  WHERE call.turn_id = base.message_id AND call.outcome = 'started'
    AND call.stage IN ('web_search', 'ocr', 'discord_history', 'memory', 'embedding')
) tools ON true;
