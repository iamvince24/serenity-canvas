import type { Board } from "../../types/board";

// Bopomofo (U+3105–U+312F, U+31A0–U+31BF) and tone marks (ˇ ˉ ˊ ˋ ˙).
const UNFINISHED_ZHUYIN_PATTERN =
  /[\u3105-\u312F\u31A0-\u31BF\u02C7\u02C9\u02CA\u02CB\u02D9]/g;

export function filterBoardsByQuery(
  boards: Board[],
  query: string,
  { isComposing }: { isComposing: boolean },
): Board[] {
  const text = isComposing
    ? query.replace(UNFINISHED_ZHUYIN_PATTERN, "")
    : query;
  const needle = text.trim().toLowerCase();

  if (needle === "") {
    return boards;
  }

  return boards.filter((board) => board.title.toLowerCase().includes(needle));
}
