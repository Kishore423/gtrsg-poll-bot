-- Optional database downgrade after all v2 workers have stopped.
-- Rolling back the app alone does not require dropping these functions.
begin;
drop function if exists public.claim_due_confirmations_v2(integer);
drop function if exists public.apply_poll_response_v2(bigint,text,bigint,text,text,text,text,integer[],jsonb,text);
drop function if exists public.weekly_confirmation_batch_v2(uuid);
commit;
