-- The 10-minute keep-warm ping kept render-server awake 24/7 and used almost
-- all of Render's 750 free monthly hours. The alerts function now wakes the
-- server only when a check needs it.
do $$
declare
  existing_job bigint;
begin
  select jobid into existing_job from cron.job where jobname = 'render-server-keep-warm';
  if existing_job is not null then
    perform cron.unschedule(existing_job);
  end if;
end $$;
