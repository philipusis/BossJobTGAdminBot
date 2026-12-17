BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(1247035970, hashtext(current_schema()));
SELECT pg_advisory_xact_lock(1247035972, 0);

ALTER TABLE public.requests
    DROP CONSTRAINT IF EXISTS requests_one_contact,
    DROP CONSTRAINT IF EXISTS requests_at_least_one_contact;
COMMIT;
