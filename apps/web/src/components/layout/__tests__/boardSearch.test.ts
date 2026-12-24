import { describe, expect, it } from "vitest";
import type { Board } from "../../../types/board";
import { filterBoardsByQuery } from "../boardSearch";

function makeBoards(...titles: string[]): Board[] {
  return titles.map((title, index) => ({
    id: `board-${index}`,
    title,
    createdAt: index,
    updatedAt: index,
    nodeCount: 0,
  }));
}

function filterTitles(
  titles: string[],
  query: string,
  isComposing = false,
): string[] {
  return filterBoardsByQuery(makeBoards(...titles), query, {
    isComposing,
  }).map((board) => board.title);
}

describe("filterBoardsByQuery", () => {
  it("部分比對並維持原本順序", () => {
    expect(filterTitles(["旅行計畫", "讀書筆記", "旅行照片"], "旅行")).toEqual([
      "旅行計畫",
      "旅行照片",
    ]);
  });

  it("英文不分大小寫", () => {
    expect(
      filterTitles(["Roadmap 2026", "road trip", "Notes"], "ROAD"),
    ).toEqual(["Roadmap 2026", "road trip"]);
  });

  it("去掉前後空白", () => {
    expect(filterTitles(["road trip", "Notes"], "  road ")).toEqual([
      "road trip",
    ]);
  });

  it("空字串或只有空白時回傳原陣列", () => {
    const boards = makeBoards("road trip", "Notes");

    expect(filterBoardsByQuery(boards, "", { isComposing: false })).toBe(
      boards,
    );
    expect(filterBoardsByQuery(boards, "   ", { isComposing: false })).toBe(
      boards,
    );
  });

  it("組字中忽略注音與聲調符號", () => {
    const titles = ["專案計畫", "讀書筆記"];

    expect(filterTitles(titles, "專ㄢ", true)).toEqual(["專案計畫"]);
    expect(filterTitles(titles, "專ㄢˋ", true)).toEqual(["專案計畫"]);
    expect(filterTitles(titles, "ㄓ", true)).toEqual(titles);
    expect(filterTitles(titles, "ㆠˇˉˊˋ˙", true)).toEqual(titles);
  });

  it("非組字時不忽略注音", () => {
    expect(filterTitles(["專案計畫", "ㄅㄆㄇ 練習"], "ㄅㄆ")).toEqual([
      "ㄅㄆㄇ 練習",
    ]);
    expect(filterTitles(["專案計畫"], "專ㄢ")).toEqual([]);
  });
});
