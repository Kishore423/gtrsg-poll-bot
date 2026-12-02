-- The old app replaces the unversioned functions on cold start. Keep this API
-- independent, including calls between functions, so application rollback does
-- not change the definitions used by the next release.

create or replace function public.weekly_confirmation_batch_v2(p_id uuid)
returns setof public.confirmation_messages
language sql stable security definer set search_path=public as $$
  with target as (
    select cm.scheduled_poll_id, cm.telegram_group_id, sp.weekly_schedule_id,
      sp.is_custom, date_trunc('week',e.event_date::timestamp) as event_week,
      array(select tag from unnest(e.operational_tags) tag
        where tag like 'template-testing:%' or tag like 'rehearsal:%'
        order by tag) as test_tags
    from confirmation_messages cm
    join scheduled_polls sp on sp.id=cm.scheduled_poll_id
    join events e on e.id=sp.event_id
    where cm.id=p_id and cm.confirmation_send_type='weekly_summary'
  )
  select cm.* from target t
  join scheduled_polls sp on sp.telegram_group_id=t.telegram_group_id
    and (sp.id=t.scheduled_poll_id or
      (t.weekly_schedule_id is not null and not t.is_custom and not sp.is_custom
        and sp.weekly_schedule_id=t.weekly_schedule_id))
  join events e on e.id=sp.event_id
    and date_trunc('week',e.event_date::timestamp)=t.event_week
    and array(select tag from unnest(e.operational_tags) tag
      where tag like 'template-testing:%' or tag like 'rehearsal:%'
      order by tag)=t.test_tags
  join confirmation_messages cm on cm.scheduled_poll_id=sp.id
  where cm.confirmation_send_type='weekly_summary' and cm.status<>'cancelled'
    and sp.status<>'cancelled' and sp.telegram_poll_id is not null
  order by e.event_date, cm.id
$$;

create or replace function public.apply_poll_response_v2(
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
  insert into webhook_events(telegram_update_id, bot_id, update_type)
  values (p_update_id, p_bot_id, 'poll_answer')
  on conflict (telegram_update_id) do nothing;
  if not found then return false; end if;

  select * into v_poll from scheduled_polls where telegram_poll_id = p_poll_id for update;
  if not found then
    update webhook_events set processing_status='ignored', processed_at=clock_timestamp()
    where telegram_update_id=p_update_id;
    return true;
  end if;
  select coalesce(bot_ref::text, bot_id) into v_group_bot
  from telegram_groups where id=v_poll.telegram_group_id;
  if p_bot_id is distinct from v_group_bot then
    update webhook_events set processing_status='ignored', processed_at=clock_timestamp(),
      error='poll belongs to a different bot' where telegram_update_id=p_update_id;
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
    received_at, telegram_update_id, raw_payload)
  select v_poll.event_id, v_poll.id, p_poll_id, p_user_id, p_option_ids,
    coalesce(array_agg(s.id order by s.display_order) filter (where s.id is not null), '{}'),
    cardinality(p_option_ids) > 0, v_now, p_update_id, p_raw_payload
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
  where telegram_update_id=p_update_id;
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
exception when others then
  update webhook_events set processing_status='failed', processed_at=clock_timestamp(), error=sqlerrm
  where telegram_update_id=p_update_id;
  return false;
end $$;

create or replace function public.claim_due_confirmations_v2(p_limit integer default 10)
returns table (
  id uuid, event_id uuid, scheduled_poll_id uuid, service text, telegram_chat_id bigint,
  telegram_message_id bigint, header_text text, footer_text text, resolved_send_at timestamptz,
  show_waiting_list boolean, show_empty_shifts boolean, confirmation_send_type text, claim_token uuid
) language plpgsql security definer set search_path=public as $$
begin
  return query
  with candidates as (
    select cm.id from confirmation_messages cm
    join scheduled_polls sp on sp.id=cm.scheduled_poll_id
    join events e on e.id=sp.event_id
    join telegram_groups g on g.id=cm.telegram_group_id and g.enabled
    left join weekly_poll_schedules w on w.id=sp.weekly_schedule_id
    where cm.status in ('scheduled','failed') and cm.resolved_send_at <= now()
      -- Never announce an event whose Telegram poll was not successfully
      -- posted. A failed or delayed poll stays eligible for its normal
      -- send retry instead of producing an empty confirmation message.
      and sp.telegram_poll_id is not null
      and (cm.claimed_at is null or cm.claimed_at < now() - interval '10 minutes')
      and (w.id is null or not w.testing_mode or
        ('template-testing:' || w.testing_batch_id::text)=any(e.operational_tags))
    order by cm.resolved_send_at, cm.id
    -- Lock the group while expanding seeds, so concurrent workers cannot
    -- take disjoint days from the same weekly message.
    for update of g skip locked limit greatest(1, least(p_limit, 50))
  ), batch_candidates as (
    select c.id from candidates c
    union
    select b.id from candidates c
    cross join lateral public.weekly_confirmation_batch_v2(c.id) b
    where b.status in ('scheduled','failed') and b.resolved_send_at <= now()
      and (b.claimed_at is null or b.claimed_at < now() - interval '10 minutes')
  ), claimed as (
    update confirmation_messages cm set status='sending', claim_token=gen_random_uuid(),
      claimed_at=now(), updated_at=now()
    from batch_candidates c where cm.id=c.id
      and cm.status in ('scheduled','failed')
      and (cm.claimed_at is null or cm.claimed_at < now() - interval '10 minutes')
    returning cm.*
  )
  select c.id, c.event_id, c.scheduled_poll_id, coalesce(g.bot_ref::text, g.bot_id),
    g.telegram_chat_id, c.telegram_message_id, c.header_text, c.footer_text, c.resolved_send_at,
    c.show_waiting_list, c.show_empty_shifts, c.confirmation_send_type, c.claim_token
  from claimed c join telegram_groups g on g.id=c.telegram_group_id and g.enabled;
end $$;

revoke all on function public.weekly_confirmation_batch_v2(uuid) from public, anon, authenticated;
revoke all on function public.apply_poll_response_v2(bigint,text,bigint,text,text,text,text,integer[],jsonb,text) from public, anon, authenticated;
revoke all on function public.claim_due_confirmations_v2(integer) from public, anon, authenticated;
