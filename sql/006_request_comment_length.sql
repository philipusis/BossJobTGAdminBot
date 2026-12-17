BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(1247035970, hashtext(current_schema()));
SELECT pg_advisory_xact_lock(1247035972, 0);

ALTER TABLE public.requests DROP CONSTRAINT IF EXISTS requests_comment_length,
    ADD CONSTRAINT requests_comment_length CHECK (
        client_comment IS NULL OR (btrim(client_comment) <> '' AND char_length(client_comment) <= 3000)
    );
COMMIT;
