// Check the functions this release calls through the application's database role.
// Catalog lookups do not execute the functions or read application rows.
async function isReleaseDatabaseReady(sql) {
  const [result] = await sql`
    select has_schema_privilege(current_user, 'public', 'USAGE')
      and not exists (
        select 1 from (values
          ('public.begin_webhook_event_v2(bigint,text,text)'),
          ('public.apply_poll_response_v3(bigint,text,bigint,text,text,text,text,integer[],jsonb,text)'),
          ('public.weekly_confirmation_batch_v2(uuid)'),
          ('public.claim_due_confirmations_v2(integer)')
        ) required(signature)
        where has_function_privilege(current_user, to_regprocedure(signature), 'EXECUTE') is not true
      ) as ready`;
  return result.ready === true;
}

module.exports = { isReleaseDatabaseReady };
