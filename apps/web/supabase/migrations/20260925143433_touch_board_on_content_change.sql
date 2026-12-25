-- =============================================================
-- Bump boards.updated_at whenever nodes / edges / groups / files change,
-- so board lists ordered by updated_at reflect the latest content edit
-- without clients upserting the whole boards row.
-- =============================================================

-- SECURITY INVOKER (default) on purpose: the UPDATE stays subject to boards RLS,
-- so rows written with someone else's board_id cannot touch that board.
-- sync_guard_boards overwrites updated_at with now() anyway.
CREATE OR REPLACE FUNCTION public.touch_board_from_content()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  UPDATE public.boards
  SET updated_at = now()
  WHERE id IN (SELECT DISTINCT board_id FROM changed_rows);
  RETURN NULL;
END;
$$;

-- Transition tables require one event per trigger, hence separate INSERT / UPDATE triggers.
CREATE TRIGGER touch_board_on_nodes_insert
  AFTER INSERT ON public.nodes
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.touch_board_from_content();
CREATE TRIGGER touch_board_on_nodes_update
  AFTER UPDATE ON public.nodes
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.touch_board_from_content();

CREATE TRIGGER touch_board_on_edges_insert
  AFTER INSERT ON public.edges
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.touch_board_from_content();
CREATE TRIGGER touch_board_on_edges_update
  AFTER UPDATE ON public.edges
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.touch_board_from_content();

CREATE TRIGGER touch_board_on_groups_insert
  AFTER INSERT ON public.groups
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.touch_board_from_content();
CREATE TRIGGER touch_board_on_groups_update
  AFTER UPDATE ON public.groups
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.touch_board_from_content();

CREATE TRIGGER touch_board_on_files_insert
  AFTER INSERT ON public.files
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.touch_board_from_content();
CREATE TRIGGER touch_board_on_files_update
  AFTER UPDATE ON public.files
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.touch_board_from_content();
