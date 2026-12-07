-- Users may append audit rows about their own actions (never read, update or delete them).
grant insert on audit_log to harvestrun_api;
create policy audit_self_insert on audit_log for insert with check (actor_id = app.uid());
