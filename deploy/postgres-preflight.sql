-- Run separately for each bot database using psql -X -v ON_ERROR_STOP=1.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT current_database() AS database,
       current_setting('server_version') AS postgres_version,
       (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS pgvector_version;

SELECT ARRAY(SELECT version FROM bot_migrations ORDER BY version) AS applied_versions;

SELECT state, count(*) AS turns
FROM turns
WHERE state IN ('queued', 'processing', 'ready', 'sending')
GROUP BY state
ORDER BY state;

COMMIT;
