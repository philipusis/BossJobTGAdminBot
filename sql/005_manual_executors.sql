BEGIN;

ALTER TABLE public.executors ALTER COLUMN telegram_user_id DROP NOT NULL;
ALTER TABLE public.invitations ADD COLUMN IF NOT EXISTS executor_id bigint
    REFERENCES public.executors(id) CHECK (executor_id IS NULL OR kind = 'executor');

COMMIT;
