-- Keep the unversioned app's global conflict target while allowing every new
-- receipt to use its actual bot and Telegram update ID. Only one receipt per
-- number occupies the legacy slot. Additional bots leave that slot NULL.
begin;

alter table public.webhook_events add column if not exists bot_update_id bigint;
update public.webhook_events set bot_update_id = telegram_update_id where bot_update_id is null;
alter table public.webhook_events
  alter column bot_update_id set not null,
  alter column telegram_update_id drop not null;
create unique index if not exists webhook_events_bot_update_key
  on public.webhook_events (bot_id, bot_update_id);

-- Archived app versions supply only the legacy column.
create or replace function public.fill_legacy_webhook_update_id()
returns trigger language plpgsql set search_path = pg_catalog as $$
begin
  if new.bot_update_id is null then
    new.bot_update_id := new.telegram_update_id;
  elsif new.telegram_update_id is not null and new.telegram_update_id <> new.bot_update_id then
    raise exception 'Legacy and bot-scoped Telegram update IDs must agree';
  end if;
  return new;
end $$;

create or replace trigger fill_legacy_webhook_update_id
before insert or update of telegram_update_id, bot_update_id on public.webhook_events
for each row execute function public.fill_legacy_webhook_update_id();

-- The old vote functions did not supply bot_id in their history insert, but
-- first recorded the originating bot on the matching webhook receipt.
alter table public.poll_response_events add column if not exists bot_id text;
update public.poll_response_events p set bot_id = w.bot_id
from public.webhook_events w
where p.bot_id is null and w.telegram_update_id = p.telegram_update_id
  and w.update_type = 'poll_answer';

-- Votes restored by hand from screenshots never arrived through a webhook, so
-- they have no receipt. They carry synthetic negative update IDs (Telegram's
-- are positive) and a source tag. Attribute them to the bot that owns the
-- poll's Telegram group, which is the bot that posted the poll. Any other
-- unattributed row still stops this migration below.
update public.poll_response_events p set bot_id = coalesce(g.bot_ref::text, g.bot_id)
from public.scheduled_polls sp
join public.telegram_groups g on g.id = sp.telegram_group_id
where p.bot_id is null and sp.id = p.scheduled_poll_id
  and p.telegram_update_id < 0
  and jsonb_typeof(p.raw_payload) = 'string'
  and p.raw_payload #>> '{}' like '{"source":"manual_screenshot_reconciliation"%';

do $$
begin
  if exists (select 1 from public.poll_response_events where bot_id is null) then
    raise exception 'Cannot identify the originating bot for historical poll responses'
      using hint = 'Reconcile the missing original poll_answer webhook receipts before retrying this migration.';
  end if;
end $$;

alter table public.poll_response_events alter column bot_id set not null;
create unique index if not exists poll_response_events_bot_update_key
  on public.poll_response_events (bot_id, telegram_update_id);
alter table public.poll_response_events
  drop constraint if exists poll_response_events_telegram_update_id_key;

create or replace function public.fill_legacy_poll_response_bot()
returns trigger language plpgsql set search_path = pg_catalog as $$
begin
  select w.bot_id into strict new.bot_id from public.webhook_events w
  where w.telegram_update_id = new.telegram_update_id and w.update_type = 'poll_answer';
  return new;
end $$;

create or replace trigger fill_legacy_poll_response_bot before insert on public.poll_response_events
for each row when (new.bot_id is null) execute function public.fill_legacy_poll_response_bot();

create or replace function public.begin_webhook_event_v2(
  p_update_id bigint, p_bot_id text, p_update_type text
) returns boolean language plpgsql set search_path = pg_catalog as $$
begin
  -- Keep the original globally unique ID available to old workers whenever
  -- possible. Their ON CONFLICT (telegram_update_id) and UPDATE statements
  -- can see only this one row, including after an application rollback.
  insert into public.webhook_events (telegram_update_id, bot_update_id, bot_id, update_type)
  values (p_update_id, p_update_id, p_bot_id, p_update_type)
  on conflict do nothing;
  if found then return true; end if;

  -- A different bot may own the compatibility slot. Concurrent retries for
  -- this bot race on the composite unique index. Reopen only recorded failures.
  insert into public.webhook_events as w (bot_update_id, bot_id, update_type)
  values (p_update_id, p_bot_id, p_update_type)
  on conflict (bot_id, bot_update_id) do update
    set processing_status = 'processing', processed_at = null, error = null
    where w.processing_status = 'failed';
  return found;
end $$;

create or replace function public.apply_poll_response_v3(
  p_update_id bigint, p_poll_id text, p_user_id bigint, p_username text,
  p_first_name text, p_last_name text, p_display_name text,
  p_option_ids integer[], p_raw_payload jsonb, p_bot_id text default 'PRIMARY'
) returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_poll scheduled_polls%rowtype;
  v_group_bot text;
  v_shift event_shifts%rowtype;
  v_selected boolean;
  v_now timestamptz := clock_timestamp();
begin
  if not public.begin_webhook_event_v2(p_update_id, p_bot_id, 'poll_answer') then
    return false;
  end if;

  select * into v_poll from scheduled_polls where telegram_poll_id = p_poll_id for update;
  if not found then
    update webhook_events set processing_status='ignored', processed_at=clock_timestamp()
    where bot_id=p_bot_id and bot_update_id=p_update_id;
    return true;
  end if;
  select coalesce(bot_ref::text, bot_id) into v_group_bot
  from telegram_groups where id=v_poll.telegram_group_id;
  if p_bot_id is distinct from v_group_bot then
    update webhook_events set processing_status='ignored', processed_at=clock_timestamp(),
      error='poll belongs to a different bot' where bot_id=p_bot_id and bot_update_id=p_update_id;
    return true;
  end if;

  insert into telegram_users(telegram_user_id, telegram_username, first_name, last_name, display_name)
  values (p_user_id, p_username, p_first_name, p_last_name, p_display_name)
  on conflict (telegram_user_id) do update set
    telegram_username=coalesce(excluded.telegram_username, telegram_users.telegram_username),
    first_name=coalesce(excluded.first_name, telegram_users.first_name),
    last_name=coalesce(excluded.last_name, telegram_users.last_name),
    display_name=coalesce(excluded.display_name, telegram_users.display_name), updated_at=now();

  insert into poll_response_events(event_id, scheduled_poll_id, telegram_poll_id,
    telegram_user_id, selected_option_ids, selected_shift_ids, qualifying_response,
    received_at, telegram_update_id, bot_id, raw_payload)
  select v_poll.event_id, v_poll.id, p_poll_id, p_user_id, p_option_ids,
    coalesce(array_agg(s.id order by s.display_order) filter (where s.id is not null), '{}'),
    cardinality(p_option_ids) > 0, v_now, p_update_id, p_bot_id, p_raw_payload
  from event_shifts s where s.event_id=v_poll.event_id
    and s.display_order = any(p_option_ids);

  for v_shift in select * from event_shifts where event_id=v_poll.event_id for update loop
    v_selected := v_shift.display_order = any(p_option_ids);
    insert into poll_participants(event_id, shift_id, telegram_user_id, current_response,
      qualifying_since, status)
    values (v_poll.event_id, v_shift.id, p_user_id, v_selected,
      case when v_selected then v_now end, case when v_selected then 'not_qualified' else 'withdrawn' end)
    on conflict (event_id, shift_id, telegram_user_id) do update set
      current_response=excluded.current_response,
      qualifying_since=case
        when excluded.current_response and not poll_participants.current_response then excluded.qualifying_since
        when excluded.current_response then poll_participants.qualifying_since
        else null end,
      status=case when excluded.current_response then poll_participants.status else 'withdrawn' end,
      confirmed_position=case when excluded.current_response then poll_participants.confirmed_position end,
      waiting_list_position=case when excluded.current_response then poll_participants.waiting_list_position end,
      updated_at=now();
    perform recalculate_shift_allocation(v_shift.id, 'telegram_response');
  end loop;

  update webhook_events set processing_status='processed', processed_at=clock_timestamp()
  where bot_id=p_bot_id and bot_update_id=p_update_id;
  -- Re-arm the full stable week and retain its original due time. Calling
  -- clock_timestamp() per row would split the week into different batches.
  update confirmation_messages cm
  set status='scheduled', updated_at=now()
  from confirmation_messages changed
  where changed.scheduled_poll_id=v_poll.id
    and changed.status in ('sent','updated')
    and (
      (changed.confirmation_send_type='weekly_summary'
        and cm.id in (select b.id from public.weekly_confirmation_batch_v2(changed.id) b)
        and cm.status in ('sent','updated'))
      or
      (changed.confirmation_send_type<>'weekly_summary'
        and cm.id=changed.id)
    );
  return true;
end $$;

-- Keep callers from the preceding release on the corrected implementation.
-- The new app calls v3 directly, so it cannot silently use pre-migration SQL.
create or replace function public.apply_poll_response_v2(
  p_update_id bigint, p_poll_id text, p_user_id bigint, p_username text,
  p_first_name text, p_last_name text, p_display_name text,
  p_option_ids integer[], p_raw_payload jsonb, p_bot_id text default 'PRIMARY'
) returns boolean language sql security definer set search_path = pg_catalog as $$
  select public.apply_poll_response_v3(
    p_update_id, p_poll_id, p_user_id, p_username, p_first_name, p_last_name,
    p_display_name, p_option_ids, p_raw_payload, p_bot_id
  )
$$;

revoke all on function public.fill_legacy_webhook_update_id() from public, anon, authenticated;
revoke all on function public.fill_legacy_poll_response_bot() from public, anon, authenticated;
revoke all on function public.begin_webhook_event_v2(bigint,text,text) from public, anon, authenticated;
revoke all on function public.apply_poll_response_v2(bigint,text,bigint,text,text,text,text,integer[],jsonb,text)
  from public, anon, authenticated;
revoke all on function public.apply_poll_response_v3(bigint,text,bigint,text,text,text,text,integer[],jsonb,text)
  from public, anon, authenticated;

commit;
