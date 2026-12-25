-- =============================================================
-- 1. duplicate_board: copy a whole board in a single transaction
-- =============================================================

-- Returns the number of distinct image assets on the copied cards that have no
-- uploaded file yet (the client shows a "some images are missing" notice).
--
-- SECURITY INVOKER on purpose: every write stays subject to RLS. RLS alone is not
-- enough for reads though, because cards / edges / groups of public boards are
-- readable by anyone and other users can insert rows carrying this board_id.
-- Hence the explicit owner check on the board and user_id filters on every table.
--
-- New ids are uuid_generate_v5(new board id, old id), so references can be
-- remapped without a lookup table.
CREATE FUNCTION public.duplicate_board(
  p_source_board_id uuid,
  p_new_board_id uuid,
  p_title_prefix text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_title text;
  v_node_order jsonb;
  v_missing_assets integer;
BEGIN
  IF v_user_id IS NULL
    OR p_source_board_id IS NULL
    OR p_new_board_id IS NULL
    OR p_title_prefix IS NULL
  THEN
    RAISE EXCEPTION 'board_not_found' USING ERRCODE = 'P0002';
  END IF;

  -- The row lock makes concurrent content writes wait (their triggers update this
  -- row), so the statements below all see the same content.
  SELECT b.title, b.node_order
  INTO v_title, v_node_order
  FROM public.boards b
  WHERE b.id = p_source_board_id
    AND b.user_id = v_user_id
  FOR SHARE;

  -- Same error for missing, private and public boards of other users.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'board_not_found' USING ERRCODE = 'P0002';
  END IF;

  -- Counted before copying: a path that arrives meanwhile (path-only updates do not
  -- take the board lock) can only cause a superfluous notice, never a missing one.
  SELECT count(DISTINCT n.content ->> 'asset_id')::integer
  INTO v_missing_assets
  FROM public.nodes n
  WHERE n.board_id = p_source_board_id
    AND n.user_id = v_user_id
    AND n.deleted_at IS NULL
    AND n.type = 'image'
    AND n.content ->> 'asset_id' <> ''
    AND NOT EXISTS (
      SELECT 1
      FROM public.files f
      JOIN public.boards b ON b.id = f.board_id AND b.user_id = v_user_id
      WHERE f.asset_id = n.content ->> 'asset_id'
        AND f.image_path <> ''
    );

  -- No ON CONFLICT anywhere: an id that is already taken must abort the whole copy.
  -- Share columns are left to their defaults, so the copy is always private.
  INSERT INTO public.boards (id, user_id, title, node_order)
  VALUES (
    p_new_board_id,
    v_user_id,
    p_title_prefix || v_title,
    (
      SELECT coalesce(
        jsonb_agg(
          extensions.uuid_generate_v5(p_new_board_id, n.id::text)
          ORDER BY o.position
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements_text(v_node_order) WITH ORDINALITY AS o(node_id, position)
      JOIN public.nodes n ON n.id::text = o.node_id
      WHERE n.board_id = p_source_board_id
        AND n.user_id = v_user_id
        AND n.deleted_at IS NULL
    )
  );

  INSERT INTO public.nodes (
    id, board_id, user_id, type, x, y, width, height, color, content,
    source_url, source_title, change_status, changeset_id
  )
  SELECT
    extensions.uuid_generate_v5(p_new_board_id, n.id::text),
    p_new_board_id,
    v_user_id,
    n.type, n.x, n.y, n.width, n.height, n.color, n.content,
    n.source_url, n.source_title, n.change_status,
    -- NULL stays NULL (uuid_generate_v5 is strict).
    extensions.uuid_generate_v5(p_new_board_id, n.changeset_id::text)
  FROM public.nodes n
  WHERE n.board_id = p_source_board_id
    AND n.user_id = v_user_id
    AND n.deleted_at IS NULL;

  INSERT INTO public.edges (
    id, board_id, user_id, from_node, to_node, label, line_style, direction,
    from_anchor, to_anchor, color, change_status, changeset_id
  )
  SELECT
    extensions.uuid_generate_v5(p_new_board_id, e.id::text),
    p_new_board_id,
    v_user_id,
    extensions.uuid_generate_v5(p_new_board_id, e.from_node::text),
    extensions.uuid_generate_v5(p_new_board_id, e.to_node::text),
    e.label, e.line_style, e.direction,
    e.from_anchor, e.to_anchor, e.color, e.change_status,
    extensions.uuid_generate_v5(p_new_board_id, e.changeset_id::text)
  FROM public.edges e
  JOIN public.nodes source_node ON source_node.id = e.from_node
  JOIN public.nodes target_node ON target_node.id = e.to_node
  WHERE e.board_id = p_source_board_id
    AND e.user_id = v_user_id
    AND e.deleted_at IS NULL
    AND source_node.board_id = p_source_board_id
    AND source_node.user_id = v_user_id
    AND source_node.deleted_at IS NULL
    AND target_node.board_id = p_source_board_id
    AND target_node.user_id = v_user_id
    AND target_node.deleted_at IS NULL;

  INSERT INTO public.groups (id, board_id, user_id, label, color)
  SELECT
    extensions.uuid_generate_v5(p_new_board_id, g.id::text),
    p_new_board_id,
    v_user_id,
    g.label, g.color
  FROM public.groups g
  WHERE g.board_id = p_source_board_id
    AND g.user_id = v_user_id
    AND g.deleted_at IS NULL;

  INSERT INTO public.group_members (group_id, node_id)
  SELECT
    extensions.uuid_generate_v5(p_new_board_id, m.group_id::text),
    extensions.uuid_generate_v5(p_new_board_id, m.node_id::text)
  FROM public.group_members m
  JOIN public.groups g ON g.id = m.group_id
  JOIN public.nodes n ON n.id = m.node_id
  WHERE g.board_id = p_source_board_id
    AND g.user_id = v_user_id
    AND g.deleted_at IS NULL
    AND n.board_id = p_source_board_id
    AND n.user_id = v_user_id
    AND n.deleted_at IS NULL;

  -- files has no user_id; ownership comes from the board. Image objects are shared,
  -- not copied: the storage path depends only on the user and the asset.
  INSERT INTO public.files (
    id, board_id, asset_id, file_name, mime_type, size_bytes, image_path,
    original_width, original_height
  )
  SELECT
    extensions.uuid_generate_v5(p_new_board_id, f.id::text),
    p_new_board_id,
    f.asset_id, f.file_name, f.mime_type, f.size_bytes,
    coalesce(
      nullif(f.image_path, ''),
      (
        SELECT other.image_path
        FROM public.files other
        JOIN public.boards b ON b.id = other.board_id AND b.user_id = v_user_id
        WHERE other.asset_id = f.asset_id
          AND other.image_path <> ''
        ORDER BY other.created_at, other.id
        LIMIT 1
      )
    ),
    f.original_width, f.original_height
  FROM public.files f
  WHERE f.board_id = p_source_board_id
    AND f.deleted_at IS NULL;

  RETURN v_missing_assets;
END;
$$;

-- Default privileges grant EXECUTE to anon explicitly, so revoking PUBLIC is not enough.
REVOKE ALL ON FUNCTION public.duplicate_board(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.duplicate_board(uuid, uuid, text) TO authenticated;

-- =============================================================
-- 2. files: recording an uploaded image path is not a content edit
-- =============================================================

-- SECURITY INVOKER (default) on purpose, same as touch_board_from_content():
-- the UPDATE stays subject to boards RLS.
CREATE FUNCTION public.touch_board_from_file_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  UPDATE public.boards
  SET updated_at = now()
  WHERE id = NEW.board_id;
  RETURN NULL;
END;
$$;

-- Row level because WHEN needs OLD / NEW. The INSERT trigger is unchanged.
DROP TRIGGER touch_board_on_files_update ON public.files;
CREATE TRIGGER touch_board_on_files_update
  AFTER UPDATE ON public.files
  FOR EACH ROW
  WHEN (
    (to_jsonb(OLD) - 'image_path' - 'updated_at')
    IS DISTINCT FROM (to_jsonb(NEW) - 'image_path' - 'updated_at')
  )
  EXECUTE FUNCTION public.touch_board_from_file_row();
