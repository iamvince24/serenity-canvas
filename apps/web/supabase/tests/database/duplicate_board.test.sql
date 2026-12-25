-- pgTAP tests for public.duplicate_board() and the files update trigger.
--
-- Run against the local database (migrations applied). Everything is rolled back:
--   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -v ON_ERROR_STOP=1 \
--     -f apps/web/supabase/tests/database/duplicate_board.test.sql
--
-- psql exits 0 even when an assertion fails. The run passed only if the output has no
-- "not ok" line and finish() reports no plan mismatch.
--
-- now() is constant inside the transaction, so updated_at alone cannot reveal an
-- unwanted write. "Unchanged" is always checked with ctid plus the full row.

\set QUIET on
\pset format unaligned
\pset tuples_only on
\pset pager off

begin;

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(73);

-- =============================================================
-- Helpers
-- =============================================================

-- Runs one statement as the given role and JWT claims. Returns its single value,
-- or "SQLSTATE: message" when it fails. The role is always restored.
create function pg_temp.call_as(p_role text, p_claims text, p_sql text)
returns text
language plpgsql
as $$
declare
  v_result text;
begin
  execute format('set local request.jwt.claims = %L', p_claims);
  execute format('set local role %I', p_role);
  execute p_sql into v_result;
  reset role;
  set local request.jwt.claims = '';
  return v_result;
exception when others then
  -- The implicit savepoint already restored role and claims.
  return sqlstate || ': ' || sqlerrm;
end;
$$;

create function pg_temp.duplicate_as(
  p_user_id uuid, p_source uuid, p_new uuid, p_prefix text default 'Copy: '
)
returns text
language sql
as $$
  select pg_temp.call_as(
    'authenticated',
    jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text,
    format('select public.duplicate_board(%L::uuid, %L::uuid, %L::text)', p_source, p_new, p_prefix)
  );
$$;

-- Row count and digest (ctid + full row) per table, for one board or for everything.
create function pg_temp.snapshot(p_board_id uuid default null)
returns jsonb
language sql
as $$
  with all_rows as (
    select 'boards' as tbl, t.ctid::text as pos, to_jsonb(t) as data
      from public.boards t where p_board_id is null or t.id = p_board_id
    union all
    select 'nodes', t.ctid::text, to_jsonb(t)
      from public.nodes t where p_board_id is null or t.board_id = p_board_id
    union all
    select 'edges', t.ctid::text, to_jsonb(t)
      from public.edges t where p_board_id is null or t.board_id = p_board_id
    union all
    select 'groups', t.ctid::text, to_jsonb(t)
      from public.groups t where p_board_id is null or t.board_id = p_board_id
    union all
    select 'group_members', t.ctid::text, to_jsonb(t)
      from public.group_members t
      where p_board_id is null
        or t.group_id in (select g.id from public.groups g where g.board_id = p_board_id)
    union all
    select 'files', t.ctid::text, to_jsonb(t)
      from public.files t where p_board_id is null or t.board_id = p_board_id
  ), per_table as (
    select tbl, count(*) || ':' || md5(string_agg(pos || data::text, '|' order by pos)) as digest
    from all_rows
    group by tbl
  )
  select coalesce(jsonb_object_agg(tbl, digest), '{}'::jsonb) from per_table;
$$;

create function pg_temp.board_ctid(p_board_id uuid)
returns text
language sql
as $$ select ctid::text from public.boards where id = p_board_id; $$;

-- =============================================================
-- Fixtures
-- =============================================================

\set u1 '''d0000000-0000-4000-8000-000000000001'''
\set u2 '''d0000000-0000-4000-8000-000000000002'''
\set u1_claims '''{"sub":"d0000000-0000-4000-8000-000000000001","role":"authenticated"}'''
\set u2_claims '''{"sub":"d0000000-0000-4000-8000-000000000002","role":"authenticated"}'''

-- Source boards of U1
\set board_a '''da000000-0000-4000-8000-000000000001'''
\set board_other '''da000000-0000-4000-8000-000000000002'''
\set board_public '''da000000-0000-4000-8000-000000000003'''
\set board_empty '''da000000-0000-4000-8000-000000000004'''
\set board_trigger '''da000000-0000-4000-8000-000000000005'''
\set board_large '''da000000-0000-4000-8000-000000000006'''
-- Board of U2
\set board_u2 '''da000000-0000-4000-8000-000000000007'''
\set board_unknown '''da000000-0000-4000-8000-0000000000ff'''

-- Copies
\set copy_a '''dc000000-0000-4000-8000-000000000001'''
\set copy_public '''dc000000-0000-4000-8000-000000000003'''
\set copy_empty '''dc000000-0000-4000-8000-000000000004'''
\set copy_large '''dc000000-0000-4000-8000-000000000006'''
\set copy_of_copy '''dc000000-0000-4000-8000-000000000007'''
\set copy_a_again '''dc000000-0000-4000-8000-000000000008'''
\set copy_rejected '''dc000000-0000-4000-8000-0000000000ff'''

\set changeset_1 '''de000000-0000-4000-8000-000000000001'''
\set changeset_2 '''de000000-0000-4000-8000-000000000002'''

insert into auth.users (id, email) values
  (:u1, 'duplicate-board-u1@example.test'),
  (:u2, 'duplicate-board-u2@example.test');

insert into public.boards (id, user_id, title, share_mode, share_id, share_assets_status) values
  (:board_a, :u1, 'Board A', 'private', null, 'pending'),
  (:board_other, :u1, 'Other board', 'private', null, 'pending'),
  (:board_public, :u1, 'Public board', 'public', 'dupTest_01', 'ready'),
  (:board_empty, :u1, repeat('long title ', 60), 'private', null, 'pending'),
  (:board_trigger, :u1, 'Trigger board', 'private', null, 'pending'),
  (:board_large, :u1, 'Large board', 'private', null, 'pending'),
  (:board_u2, :u2, 'Board of U2', 'private', null, 'pending');

-- Board A: every kind of card
insert into public.nodes
  (id, board_id, user_id, type, x, y, width, height, color, content,
   source_url, source_title, change_status, changeset_id, deleted_at)
values
  ('d1000000-0000-4000-8000-000000000001', :board_a, :u1, 'text', 10.5, -20, 280, 240, '1',
   '{"content_markdown":"text one","height_mode":"auto"}', 'https://example.test/a', 'Source A', 'accepted', null, null),
  ('d1000000-0000-4000-8000-000000000002', :board_a, :u1, 'text', 15, -10, 300, 260, null,
   '{"content_markdown":"text two","height_mode":"fixed"}', null, null, 'accepted', null, null),
  ('d1000000-0000-4000-8000-000000000003', :board_a, :u1, 'image', 400, 0, 320, 200, '4',
   '{"caption":"in cloud","asset_id":"asset-cloud","height_mode":"fixed"}', null, null, 'accepted', null, null),
  ('d1000000-0000-4000-8000-000000000004', :board_a, :u1, 'image', 800, 0, 320, 200, null,
   '{"caption":"path on other board","asset_id":"asset-other"}', null, null, 'accepted', null, null),
  ('d1000000-0000-4000-8000-000000000005', :board_a, :u1, 'image', 1200, 0, 320, 200, null,
   '{"caption":"missing","asset_id":"asset-missing"}', null, null, 'accepted', null, null),
  ('d1000000-0000-4000-8000-000000000006', :board_a, :u1, 'image', 1600, 0, 320, 200, null,
   '{"caption":"missing twice","asset_id":"asset-missing"}', null, null, 'accepted', null, null),
  ('d1000000-0000-4000-8000-000000000007', :board_a, :u1, 'image', 2000, 0, 320, 200, null,
   '{"caption":"no file row","asset_id":"asset-no-row"}', null, null, 'accepted', null, null),
  ('d1000000-0000-4000-8000-000000000008', :board_a, :u1, 'text', 0, 500, 280, 240, null,
   '{"content_markdown":"deleted text"}', null, null, 'accepted', null, now()),
  ('d1000000-0000-4000-8000-000000000009', :board_a, :u1, 'image', 0, 900, 320, 200, null,
   '{"caption":"deleted image","asset_id":"asset-deleted-card"}', null, null, 'accepted', null, now()),
  ('d1000000-0000-4000-8000-000000000010', :board_a, :u1, 'image', 2400, 0, 320, 200, null,
   '{"caption":"empty asset id","asset_id":""}', null, null, 'accepted', null, null),
  ('d1000000-0000-4000-8000-000000000011', :board_a, :u1, 'text', 0, 1300, 280, 240, null,
   '{"content_markdown":"pending new card"}', null, null, 'pending', :changeset_1, null),
  ('d1000000-0000-4000-8000-000000000012', :board_a, :u1, 'text', 400, 1300, 280, 240, null,
   '{"content_markdown":"pending edited card"}', null, null, 'pending', :changeset_2, null);

insert into public.edges
  (id, board_id, user_id, from_node, to_node, label, line_style, direction,
   from_anchor, to_anchor, color, change_status, changeset_id, deleted_at)
values
  ('d2000000-0000-4000-8000-000000000001', :board_a, :u1,
   'd1000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000002',
   'styled', 'dashed', 'both', 'bottom', 'top', '5', 'accepted', null, null),
  ('d2000000-0000-4000-8000-000000000002', :board_a, :u1,
   'd1000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000011',
   'pending', 'solid', 'forward', 'right', 'left', null, 'pending', :changeset_1, null),
  ('d2000000-0000-4000-8000-000000000003', :board_a, :u1,
   'd1000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000003',
   'deleted', 'solid', 'forward', 'right', 'left', null, 'accepted', null, now()),
  ('d2000000-0000-4000-8000-000000000004', :board_a, :u1,
   'd1000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000008',
   'to deleted card', 'solid', 'forward', 'right', 'left', null, 'accepted', null, null),
  ('d2000000-0000-4000-8000-000000000005', :board_a, :u1,
   'd1000000-0000-4000-8000-0000000000ff', 'd1000000-0000-4000-8000-000000000001',
   'from unknown card', 'solid', 'forward', 'right', 'left', null, 'accepted', null, null);

insert into public.groups (id, board_id, user_id, label, color, deleted_at) values
  ('d3000000-0000-4000-8000-000000000001', :board_a, :u1, 'group one', '3', null),
  ('d3000000-0000-4000-8000-000000000002', :board_a, :u1, 'deleted group', null, now()),
  ('d3000000-0000-4000-8000-000000000003', :board_a, :u1, 'group without members', null, null);

insert into public.group_members (group_id, node_id) values
  ('d3000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001'),
  ('d3000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000003'),
  ('d3000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000008'),
  ('d3000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000002');

insert into public.files
  (id, board_id, asset_id, file_name, mime_type, size_bytes, image_path, original_width, original_height, deleted_at)
values
  ('d4000000-0000-4000-8000-000000000001', :board_a, 'asset-cloud', 'cloud.webp', 'image/webp', 111, 'u1/asset-cloud', 640, 480, null),
  ('d4000000-0000-4000-8000-000000000002', :board_a, 'asset-other', 'other.png', 'image/png', 222, null, 320, 240, null),
  ('d4000000-0000-4000-8000-000000000003', :board_a, 'asset-missing', 'missing.jpg', 'image/jpeg', 333, null, null, null, null),
  ('d4000000-0000-4000-8000-000000000004', :board_a, 'asset-deleted-file', 'deleted.jpg', 'image/jpeg', 444, 'u1/deleted', 1, 1, now()),
  ('d4000000-0000-4000-8000-000000000005', :board_other, 'asset-other', 'other.png', 'image/png', 222, 'u1/asset-other', 320, 240, null),
  ('d4000000-0000-4000-8000-000000000006', :board_other, 'asset-missing', 'missing.jpg', 'image/jpeg', 333, null, null, null, null),
  -- U2 has uploaded the same asset ids: must never leak into copies of U1.
  ('d4000000-0000-4000-8000-000000000007', :board_u2, 'asset-missing', 'missing.jpg', 'image/jpeg', 333, 'u2/asset-missing', null, null, null),
  ('d4000000-0000-4000-8000-000000000008', :board_trigger, 'asset-trigger', 'trigger.png', 'image/png', 1, null, 1, 1, null);

-- Order: image below text one; includes a deleted card, an unknown id and a non-uuid.
update public.boards set node_order = '[
  "d1000000-0000-4000-8000-000000000003",
  "d1000000-0000-4000-8000-000000000001",
  "d1000000-0000-4000-8000-000000000008",
  "d1000000-0000-4000-8000-000000000012",
  "d1000000-0000-4000-8000-0000000000ff",
  "d1000000-0000-4000-8000-000000000002",
  "not-a-uuid",
  "d1000000-0000-4000-8000-000000000011"
]' where id = :board_a;

-- Public board: two cards of U1, plus rows inserted by U2 through RLS.
insert into public.nodes (id, board_id, user_id, type, x, y, width, height, content) values
  ('d5000000-0000-4000-8000-000000000001', :board_public, :u1, 'text', 0, 0, 280, 240, '{"content_markdown":"public one"}'),
  ('d5000000-0000-4000-8000-000000000002', :board_public, :u1, 'text', 400, 0, 280, 240, '{"content_markdown":"public two"}');

set local request.jwt.claims = :u2_claims;
set local role authenticated;
insert into public.nodes (id, board_id, user_id, type, x, y, width, height, content) values
  ('d6000000-0000-4000-8000-000000000001', :board_public, :u2, 'image', 0, 0, 280, 240,
   '{"caption":"planted","asset_id":"asset-planted"}');
insert into public.edges (id, board_id, user_id, from_node, to_node, label) values
  ('d6000000-0000-4000-8000-000000000002', :board_public, :u2,
   'd5000000-0000-4000-8000-000000000001', 'd5000000-0000-4000-8000-000000000002', 'planted edge');
insert into public.groups (id, board_id, user_id, label) values
  ('d6000000-0000-4000-8000-000000000003', :board_public, :u2, 'planted group');
insert into public.group_members (group_id, node_id) values
  ('d6000000-0000-4000-8000-000000000003', 'd5000000-0000-4000-8000-000000000001');
reset role;
set local request.jwt.claims = '';

insert into public.edges (id, board_id, user_id, from_node, to_node, label) values
  ('d5000000-0000-4000-8000-000000000003', :board_public, :u1,
   'd5000000-0000-4000-8000-000000000001', 'd5000000-0000-4000-8000-000000000002', 'own edge'),
  ('d5000000-0000-4000-8000-000000000004', :board_public, :u1,
   'd5000000-0000-4000-8000-000000000001', 'd6000000-0000-4000-8000-000000000001', 'own edge to planted card'),
  ('d5000000-0000-4000-8000-000000000005', :board_public, :u1,
   'd6000000-0000-4000-8000-000000000001', 'd5000000-0000-4000-8000-000000000001', 'own edge from planted card');
insert into public.groups (id, board_id, user_id, label) values
  ('d5000000-0000-4000-8000-000000000006', :board_public, :u1, 'own group');
insert into public.group_members (group_id, node_id) values
  ('d5000000-0000-4000-8000-000000000006', 'd5000000-0000-4000-8000-000000000001'),
  ('d5000000-0000-4000-8000-000000000006', 'd6000000-0000-4000-8000-000000000001');

-- sync_guard cancels same-transaction updates of rows without NULLs (shared boards),
-- so bypass it for this fixture only.
alter table public.boards disable trigger sync_guard_boards;
update public.boards set node_order = '[
  "d5000000-0000-4000-8000-000000000002",
  "d6000000-0000-4000-8000-000000000001",
  "d5000000-0000-4000-8000-000000000001"
]' where id = :board_public;
alter table public.boards enable trigger sync_guard_boards;

-- =============================================================
-- Function attributes and privileges
-- =============================================================

\set signature '''public.duplicate_board(uuid, uuid, text)'''

select is(prosecdef, false, 'duplicate_board is security invoker')
  from pg_proc where oid = :signature::regprocedure;
select is(proconfig, array['search_path=""'], 'duplicate_board pins an empty search_path')
  from pg_proc where oid = :signature::regprocedure;
select is(has_function_privilege('anon', :signature, 'execute'), false, 'anon has no execute privilege');
select is(has_function_privilege('authenticated', :signature, 'execute'), true, 'authenticated has execute privilege');
select is(
  (select count(*)::int
   from pg_proc p, aclexplode(p.proacl) a
   where p.oid = :signature::regprocedure and a.grantee = 0),
  0, 'PUBLIC has no execute privilege');
select is(prosecdef, false, 'touch_board_from_file_row is security invoker')
  from pg_proc where oid = 'public.touch_board_from_file_row()'::regprocedure;

-- =============================================================
-- Rejected calls: nothing may be written
-- =============================================================

select pg_temp.snapshot() as before_rejected \gset

select is(
  pg_temp.call_as('authenticated', :u2_claims,
    'select count(*) from public.nodes where id = ''d5000000-0000-4000-8000-000000000001'''),
  '1', 'control: U2 can read a card of the public board');
select is(
  pg_temp.call_as('authenticated', :u2_claims,
    'select count(*) from public.nodes where user_id = auth.uid() and board_id = ''da000000-0000-4000-8000-000000000003'''),
  '1', 'control: U2 owns a planted card on the public board');

select is(pg_temp.duplicate_as(:u2, :board_a, :copy_rejected),
  'P0002: board_not_found', 'U2 cannot copy a private board of U1');
select is(pg_temp.duplicate_as(:u2, :board_public, :copy_rejected),
  'P0002: board_not_found', 'U2 cannot copy a public board of U1, even with own rows on it');
select is(pg_temp.duplicate_as(:u2, :board_unknown, :copy_rejected),
  'P0002: board_not_found', 'an unknown board id fails with the same error');

select is(
  pg_temp.call_as('authenticated', '{"role":"authenticated"}',
    format('select public.duplicate_board(%L, %L, %L)', :board_a, :copy_rejected, 'x')),
  'P0002: board_not_found', 'claims without sub are rejected');
select is(
  pg_temp.call_as('authenticated', '{"role":"authenticated"}',
    format('select public.duplicate_board(%L, %L, %L)', :board_public, :copy_rejected, 'x')),
  'P0002: board_not_found', 'claims without sub are rejected for a public board');

select is(pg_temp.duplicate_as(:u1, null, :copy_rejected),
  'P0002: board_not_found', 'null source id is rejected');
select is(pg_temp.duplicate_as(:u1, :board_a, null),
  'P0002: board_not_found', 'null new id is rejected');
select is(pg_temp.duplicate_as(:u1, :board_a, :copy_rejected, null),
  'P0002: board_not_found', 'null title prefix is rejected');

select is(
  pg_temp.call_as('anon', '{"role":"anon"}',
    format('select public.duplicate_board(%L, %L, %L)', :board_a, :copy_rejected, 'x')),
  '42501: permission denied for function duplicate_board', 'anon cannot call the function');
select is(
  pg_temp.call_as('anon', '{"role":"anon"}',
    format('select public.duplicate_board(%L, %L, %L)', :board_public, :copy_rejected, 'x')),
  '42501: permission denied for function duplicate_board', 'anon cannot copy a public board');

\set pkey_error '''23505: duplicate key value violates unique constraint "boards_pkey"'''
select is(pg_temp.duplicate_as(:u2, :board_u2, :board_a),
  :pkey_error, 'new id taken by a board of another user is rejected');
select is(pg_temp.duplicate_as(:u1, :board_a, :board_other),
  :pkey_error, 'new id taken by another own board is rejected');
select is(pg_temp.duplicate_as(:u1, :board_a, :board_a),
  :pkey_error, 'new id equal to the source id is rejected');

select is(pg_temp.snapshot(), :'before_rejected'::jsonb, 'rejected calls leave every table untouched');

-- =============================================================
-- Copy of board A
-- =============================================================

select pg_temp.snapshot(:board_a) as before_a \gset

select is(pg_temp.duplicate_as(:u1, :board_a, :copy_a), '2',
  'returns the distinct missing assets: no path anywhere of its own, or no file row');
select is(pg_temp.snapshot(:board_a), :'before_a'::jsonb, 'source board and its rows are untouched');

select is(
  (select to_jsonb(b) - 'node_order' - 'created_at' - 'updated_at' from public.boards b where id = :copy_a),
  jsonb_build_object(
    'id', :copy_a, 'user_id', :u1, 'title', 'Copy: Board A',
    'share_mode', 'private', 'share_id', null, 'share_assets_status', 'pending'),
  'board row: prefixed title, owner, private');

prepare source_cards as
  select to_jsonb(n) - 'id' - 'board_id' - 'changeset_id' - 'created_at' - 'updated_at'
  from public.nodes n where board_id = :board_a and deleted_at is null
  order by content::text;
prepare copied_cards as
  select to_jsonb(n) - 'id' - 'board_id' - 'changeset_id' - 'created_at' - 'updated_at'
  from public.nodes n where board_id = :copy_a
  order by content::text;
select is((select count(*)::int from public.nodes where board_id = :copy_a), 10, 'deleted cards are not copied');
select results_eq('copied_cards', 'source_cards', 'cards keep every content column');

select is(
  (select count(*)::int from public.nodes c
   join public.nodes s on c.id = extensions.uuid_generate_v5(:copy_a, s.id::text)
     and s.board_id = :board_a and s.content = c.content
   where c.board_id = :copy_a),
  10, 'card ids are uuid v5 of the new board id and the old id');

-- References are compared through card content, not through the id formula.
select results_eq(
  format($q$
    select e.label, f.content ->> 'content_markdown', t.content ->> 'content_markdown',
      e.line_style, e.direction, e.from_anchor, e.to_anchor, e.color, e.change_status, e.user_id
    from public.edges e
    join public.nodes f on f.id = e.from_node and f.board_id = e.board_id
    join public.nodes t on t.id = e.to_node and t.board_id = e.board_id
    where e.board_id = %L order by e.label $q$, :copy_a),
  format($q$ values
    ('pending'::text, 'text two'::text, 'pending new card'::text, 'solid'::text, 'forward'::text,
     'right'::text, 'left'::text, null::text, 'pending'::text, %1$L::uuid),
    ('styled', 'text one', 'text two', 'dashed', 'both', 'bottom', 'top', '5', 'accepted', %1$L::uuid) $q$, :u1),
  'edges keep their style and connect the matching copied cards');
select is((select count(*)::int from public.edges where board_id = :copy_a), 2,
  'deleted edges and edges with a deleted or unknown end are not copied');

select results_eq(
  format('select label, color, user_id from public.groups where board_id = %L order by label', :copy_a),
  format($q$ values ('group one'::text, '3'::text, %1$L::uuid), ('group without members', null, %1$L::uuid) $q$, :u1),
  'groups keep label and color; deleted groups are not copied');
select results_eq(
  format($q$
    select g.label, n.board_id, n.content
    from public.group_members m
    join public.groups g on g.id = m.group_id
    left join public.nodes n on n.id = m.node_id
    where g.board_id = %L order by n.content ->> 'content_markdown' nulls last $q$, :copy_a),
  format($q$ values
    ('group one'::text, %1$L::uuid, '{"content_markdown":"text one","height_mode":"auto"}'::jsonb),
    ('group one', %1$L::uuid, '{"caption":"in cloud","asset_id":"asset-cloud","height_mode":"fixed"}'::jsonb) $q$, :copy_a),
  'group members are the matching copied cards, without the deleted one');

select is(
  (select array_agg(coalesce(n.content ->> 'content_markdown', n.content ->> 'caption') order by o.position)
   from public.boards b
   cross join jsonb_array_elements_text(b.node_order) with ordinality as o(node_id, position)
   left join public.nodes n on n.id::text = o.node_id and n.board_id = b.id
   where b.id = :copy_a),
  array['in cloud', 'text one', 'pending edited card', 'text two', 'pending new card'],
  'node_order keeps the order, with copied card ids only');

select results_eq(
  format($q$
    select asset_id, file_name, mime_type, size_bytes, image_path, original_width, original_height
    from public.files where board_id = %L order by asset_id $q$, :copy_a),
  $q$ values
    ('asset-cloud'::text, 'cloud.webp'::text, 'image/webp'::text, 111::bigint, 'u1/asset-cloud'::text, 640, 480),
    ('asset-missing', 'missing.jpg', 'image/jpeg', 333, null, null, null),
    ('asset-other', 'other.png', 'image/png', 222, 'u1/asset-other', 320, 240) $q$,
  'files: own path kept, path of another own board reused, path of another user never used');

select is_empty(
  format($q$
    with source_ids as (
      select id::text from public.nodes where board_id = %1$L
      union all select id::text from public.edges where board_id = %1$L
      union all select id::text from public.groups where board_id = %1$L
      union all select id::text from public.files where board_id = %1$L
      union all select changeset_id::text from public.nodes where board_id = %1$L and changeset_id is not null
      union all select %1$L
    ), copied as (
      select to_jsonb(b)::text as data from public.boards b where id = %2$L
      union all select to_jsonb(n)::text from public.nodes n where board_id = %2$L
      union all select to_jsonb(e)::text from public.edges e where board_id = %2$L
      union all select to_jsonb(g)::text from public.groups g where board_id = %2$L
      union all select to_jsonb(f)::text from public.files f where board_id = %2$L
      union all select to_jsonb(m)::text from public.group_members m
        join public.groups g on g.id = m.group_id where g.board_id = %2$L
    )
    select data from copied join source_ids s on position(s.id in data) > 0 $q$, :board_a, :copy_a),
  'no id of the source appears anywhere in the copy');

-- Pending AI changes
select results_eq(
  format($q$
    select content ->> 'content_markdown', change_status, changeset_id
    from public.nodes where board_id = %L and changeset_id is not null order by 1 $q$, :copy_a),
  format($q$ values
    ('pending edited card'::text, 'pending'::text, extensions.uuid_generate_v5(%1$L, %3$L)),
    ('pending new card', 'pending', extensions.uuid_generate_v5(%1$L, %2$L)) $q$,
    :copy_a, :changeset_1, :changeset_2),
  'pending cards stay pending, with a new changeset id per changeset');
select is(
  (select e.changeset_id from public.edges e where e.board_id = :copy_a and e.label = 'pending'),
  (select n.changeset_id from public.nodes n
   where n.board_id = :copy_a and n.content ->> 'content_markdown' = 'pending new card'),
  'a pending edge stays in the same changeset as its card');
select is(
  (select count(*)::int from public.nodes where board_id = :copy_a and changeset_id is null), 8,
  'cards without a changeset keep a null changeset id');

-- Calling again with the same new id must not touch the finished copy.
select pg_temp.snapshot() as before_repeat \gset
select is(pg_temp.duplicate_as(:u1, :board_a, :copy_a), :pkey_error, 'the same new id cannot be used twice');
select is(pg_temp.snapshot(), :'before_repeat'::jsonb, 'the repeated call leaves every table untouched');

-- Same source again, and a copy of the copy
select is(pg_temp.duplicate_as(:u1, :board_a, :copy_a_again), '2', 'the same board can be copied again');
select is((select title from public.boards where id = :copy_a_again), 'Copy: Board A', 'titles are not numbered');
select is(pg_temp.duplicate_as(:u1, :copy_a, :copy_of_copy), '2', 'a copy can be copied');
select is((select title from public.boards where id = :copy_of_copy), 'Copy: Copy: Board A', 'prefix is added again');
select is((select count(*)::int from public.nodes where board_id = :copy_of_copy), 10, 'the copy of a copy is complete');

-- =============================================================
-- Empty board, long title
-- =============================================================

select is((select xmax::text from public.boards where id = :board_empty), '0', 'control: the source row is not locked yet');
select is(pg_temp.duplicate_as(:u1, :board_empty, :copy_empty), '0', 'an empty board can be copied');
select isnt((select xmax::text from public.boards where id = :board_empty), '0',
  'the source board row stays locked until the end of the transaction');
select is(
  (select jsonb_build_array(title, node_order) from public.boards where id = :copy_empty),
  jsonb_build_array('Copy: ' || repeat('long title ', 60), '[]'::jsonb),
  'long title is stored in full, node_order is an empty array');
select is(
  (select count(*)::int from jsonb_object_keys(pg_temp.snapshot(:copy_empty))), 1,
  'the copy of an empty board has no child rows');

-- =============================================================
-- Public board with rows planted by another user
-- =============================================================

select pg_temp.snapshot(:board_public) as before_public \gset
select is(pg_temp.duplicate_as(:u1, :board_public, :copy_public), '0',
  'planted image card is not counted as missing');
select is(pg_temp.snapshot(:board_public), :'before_public'::jsonb,
  'public source keeps its share settings and rows');
select results_eq(
  format('select share_mode, share_id, share_assets_status from public.boards where id = %L', :copy_public),
  $q$ values ('private'::text, null::text, 'pending'::text) $q$,
  'the copy of a public board is private');
select is(
  pg_temp.call_as('authenticated', :u2_claims,
    'select count(*) from public.nodes where board_id = ''dc000000-0000-4000-8000-000000000003'''),
  '0', 'U2 cannot read the copy of the public board');
select results_eq(
  format($q$ select content ->> 'content_markdown', user_id from public.nodes where board_id = %L order by 1 $q$, :copy_public),
  format($q$ values ('public one'::text, %1$L::uuid), ('public two', %1$L::uuid) $q$, :u1),
  'planted card is not copied');
select results_eq(
  format('select label from public.edges where board_id = %L', :copy_public),
  $q$ values ('own edge'::text) $q$,
  'planted edge and own edges to or from a planted card are not copied');
select results_eq(
  format('select label from public.groups where board_id = %L', :copy_public),
  $q$ values ('own group'::text) $q$,
  'planted group is not copied');
select results_eq(
  format($q$
    select n.content ->> 'content_markdown' from public.group_members m
    join public.groups g on g.id = m.group_id
    left join public.nodes n on n.id = m.node_id and n.board_id = g.board_id
    where g.board_id = %L $q$, :copy_public),
  $q$ values ('public one'::text) $q$,
  'planted card is dropped from the members of an own group');
select is(
  (select array_agg(n.content ->> 'content_markdown' order by o.position)
   from public.boards b
   cross join jsonb_array_elements_text(b.node_order) with ordinality as o(node_id, position)
   left join public.nodes n on n.id::text = o.node_id and n.board_id = b.id
   where b.id = :copy_public),
  array['public two', 'public one'],
  'planted card is dropped from node_order');

-- =============================================================
-- Copy and source are independent
-- =============================================================

select pg_temp.snapshot(:board_a) as before_copy_edit \gset
set local request.jwt.claims = :u1_claims;
set local role authenticated;
-- Reject on the copy, the way the client does it.
update public.nodes set deleted_at = now()
  where board_id = :copy_a and changeset_id = extensions.uuid_generate_v5(:copy_a, :changeset_2);
update public.boards set title = 'renamed copy' where id = :copy_a;
update public.nodes set x = x + 100, content = '{"content_markdown":"edited"}' where board_id = :copy_a and type = 'text';
reset role;
select is(
  (select count(*)::int from public.nodes where board_id = :copy_a and deleted_at is not null), 1,
  'control: rejecting on the copy deletes the pending card there');
select is(pg_temp.snapshot(:board_a), :'before_copy_edit'::jsonb, 'editing the copy does not change the source');

set local role authenticated;
delete from public.boards where id = :copy_a;
reset role;
select is(pg_temp.snapshot(:copy_a), '{}'::jsonb, 'control: the copy is gone');
select is(pg_temp.snapshot(:board_a), :'before_copy_edit'::jsonb, 'deleting the copy does not change the source');

select pg_temp.snapshot(:copy_a_again) as before_source_edit \gset
set local role authenticated;
-- Accept on the source, the way the client does it.
update public.nodes set change_status = 'accepted' where board_id = :board_a and changeset_id = :changeset_1;
update public.boards set title = 'renamed source' where id = :board_a;
reset role;
select is(pg_temp.snapshot(:copy_a_again), :'before_source_edit'::jsonb, 'editing the source does not change the copy');
set local role authenticated;
delete from public.boards where id = :board_a;
reset role;
set local request.jwt.claims = '';
select is(pg_temp.snapshot(:board_a), '{}'::jsonb, 'control: the source is gone');
select is(pg_temp.snapshot(:copy_a_again), :'before_source_edit'::jsonb, 'deleting the source does not change the copy');

-- =============================================================
-- files update trigger: only path-only updates leave the board alone
-- =============================================================

select pg_temp.board_ctid(:board_trigger) as ctid_0 \gset
set local request.jwt.claims = :u1_claims;
set local role authenticated;
update public.files set image_path = 'u1/asset-trigger', updated_at = now() + interval '1 minute'
  where board_id = :board_trigger;
reset role;
select is((select image_path from public.files where board_id = :board_trigger), 'u1/asset-trigger',
  'control: the image path was updated');
select is(pg_temp.board_ctid(:board_trigger), :'ctid_0', 'updating image_path and updated_at does not touch the board');

set local role authenticated;
update public.files set size_bytes = 2, image_path = 'u1/asset-trigger-2' where board_id = :board_trigger;
reset role;
select isnt(pg_temp.board_ctid(:board_trigger), :'ctid_0', 'updating another column touches the board');

select pg_temp.board_ctid(:board_trigger) as ctid_1 \gset
set local role authenticated;
update public.files set deleted_at = now() where board_id = :board_trigger;
reset role;
select isnt(pg_temp.board_ctid(:board_trigger), :'ctid_1', 'updating deleted_at touches the board');

select pg_temp.board_ctid(:board_trigger) as ctid_2 \gset
set local role authenticated;
insert into public.files (board_id, asset_id, file_name, mime_type)
  values (:board_trigger, 'asset-trigger-new', 'new.png', 'image/png');
reset role;
set local request.jwt.claims = '';
select isnt(pg_temp.board_ctid(:board_trigger), :'ctid_2', 'inserting a file still touches the board');

-- =============================================================
-- Large board: 1,500 cards, 1,200 edges, a group with 1,200 members
-- =============================================================

insert into public.nodes (id, board_id, user_id, type, x, y, width, height, content)
  select extensions.uuid_generate_v5(:board_large, 'node-' || i), :board_large, :u1, 'text',
    i * 300, 0, 280, 240, jsonb_build_object('content_markdown', 'card ' || i)
  from generate_series(1, 1500) i;
insert into public.edges (board_id, user_id, from_node, to_node, label)
  select :board_large, :u1,
    extensions.uuid_generate_v5(:board_large, 'node-' || i),
    extensions.uuid_generate_v5(:board_large, 'node-' || (i + 1)), 'edge ' || i
  from generate_series(1, 1200) i;
insert into public.groups (id, board_id, user_id, label)
  values ('d7000000-0000-4000-8000-000000000001', :board_large, :u1, 'large group');
insert into public.group_members (group_id, node_id)
  select 'd7000000-0000-4000-8000-000000000001', extensions.uuid_generate_v5(:board_large, 'node-' || i)
  from generate_series(1, 1200) i;
update public.boards
  set node_order = (
    select jsonb_agg(extensions.uuid_generate_v5(:board_large, 'node-' || i) order by i desc)
    from generate_series(1, 1500) i)
  where id = :board_large;

-- Same limit as the authenticated role has through the API.
set local statement_timeout = '8s';
select is(pg_temp.duplicate_as(:u1, :board_large, :copy_large), '0', 'the large board is copied within 8 seconds');
set local statement_timeout = 0;

select results_eq(
  format($q$ select
    (select count(*)::int from public.nodes where board_id = %1$L),
    (select count(*)::int from public.edges where board_id = %1$L),
    (select count(*)::int from public.group_members m join public.groups g on g.id = m.group_id where g.board_id = %1$L),
    (select jsonb_array_length(node_order) from public.boards where id = %1$L) $q$, :copy_large),
  $q$ values (1500, 1200, 1200, 1500) $q$,
  'large board: card, edge, member and node_order counts match');

select * from finish();
rollback;
