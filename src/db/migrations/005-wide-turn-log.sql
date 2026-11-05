ALTER VIEW turn_log RENAME TO turn_log_base;
ALTER VIEW turn_log_base RENAME COLUMN author_name TO user_nickname;

CREATE FUNCTION audit_token_count(value text)
RETURNS bigint LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN value ~ '^[0-9]{1,18}$' THEN value::bigint END;
$$;

CREATE VIEW turn_log_projection AS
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
  -- Older releases only captured the history in the actual chat API request.
  SELECT parsed.history
  FROM audit_events e
  JOIN audit_event_fields f ON f.event_id = e.id AND f.path = ARRAY['messages', '1', 'content']
  CROSS JOIN LATERAL (
    SELECT CASE WHEN f.text_value IS JSON OBJECT THEN f.text_value::jsonb->'history' END AS history
  ) parsed
  WHERE captured.id IS NULL AND e.turn_id = base.message_id AND e.outcome = 'started'
    AND e.stage IN ('decide', 'filter_input', 'draft', 'answer', 'filter_output')
    AND jsonb_typeof(parsed.history) = 'array'
  ORDER BY e.sequence LIMIT 1
) legacy ON true
LEFT JOIN LATERAL (
  SELECT
    CASE WHEN captured.id IS NOT NULL OR legacy.history IS NOT NULL
      THEN COALESCE(array_agg(message_id ORDER BY position), ARRAY[]::text[]) END AS message_ids,
    CASE WHEN captured.id IS NOT NULL OR legacy.history IS NOT NULL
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
    WHERE f.event_id = captured.id AND f.path[1] = 'history' AND cardinality(f.path) = 3
    GROUP BY f.path[2]
    UNION ALL
    SELECT position, item->>'id', item->>'author', item->>'role', item->>'text', item->>'imageText'
    FROM jsonb_array_elements(legacy.history) WITH ORDINALITY AS h(item, position)
  ) entries
) history ON true
LEFT JOIN LATERAL (
  SELECT
    count(*) FILTER (WHERE stage <> 'embedding' AND
      num_nonnulls(input_tokens, output_tokens, total_tokens) > 0) AS llm_usage_reports,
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

CREATE TABLE turn_log AS TABLE turn_log_projection WITH NO DATA;
ALTER TABLE turn_log
  ADD PRIMARY KEY (message_id),
  ADD FOREIGN KEY (message_id) REFERENCES turns(id) ON DELETE CASCADE;
CREATE INDEX turn_log_channel_history ON turn_log(guild_id, channel_id, logged_at DESC);
CREATE INDEX turn_log_author ON turn_log(author_id);

INSERT INTO turn_log SELECT * FROM turn_log_projection;

-- The turn lock serializes replacements. Readers see either the old row or the new row.
CREATE FUNCTION refresh_turn_log(target_id text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM turns WHERE id = target_id FOR NO KEY UPDATE;
  DELETE FROM turn_log WHERE message_id = target_id;
  INSERT INTO turn_log SELECT * FROM turn_log_projection WHERE message_id = target_id;
END;
$$;
