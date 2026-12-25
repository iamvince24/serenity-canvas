import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../../../types/board";
import { Sidebar, type SidebarProps } from "../Sidebar";

const { signOut } = vi.hoisted(() => ({
  signOut: vi.fn(),
}));

vi.mock("../../../stores/authStore", () => ({
  useAuthStore: (selector: (state: { signOut: typeof signOut }) => unknown) =>
    selector({ signOut }),
}));

const boards: Board[] = [
  { id: "board-1", title: "Board 1", createdAt: 1, updatedAt: 1, nodeCount: 0 },
  { id: "board-2", title: "Board 2", createdAt: 2, updatedAt: 2, nodeCount: 0 },
];

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  const setIsOpen = vi.fn();
  const onSelectBoard = vi.fn();
  const onCreateBoard = vi.fn();
  const onRenameBoard = vi.fn();
  const onDeleteBoard = vi.fn();
  const onDuplicateBoard = vi.fn();

  const props: SidebarProps = {
    isOpen: true,
    setIsOpen,
    boards,
    activeBoardId: "board-1",
    onSelectBoard,
    onCreateBoard,
    onRenameBoard,
    onDeleteBoard,
    onDuplicateBoard,
    duplicatingBoardIds: [],
    ...overrides,
  };

  const view = render(
    <MemoryRouter>
      <Sidebar {...props} />
    </MemoryRouter>,
  );

  return {
    unmount: view.unmount,
    rerenderWithBoards: (nextBoards: Board[]) =>
      view.rerender(
        <MemoryRouter>
          <Sidebar {...props} boards={nextBoards} />
        </MemoryRouter>,
      ),
    setIsOpen,
    onSelectBoard,
    onCreateBoard,
    onRenameBoard,
    onDeleteBoard,
    onDuplicateBoard,
  };
}

describe("Sidebar", () => {
  beforeEach(() => {
    signOut.mockReset();
    signOut.mockResolvedValue(undefined);
  });

  it("isOpen 會切換 aside 寬度 class", () => {
    const { rerender } = render(
      <MemoryRouter>
        <Sidebar
          isOpen
          setIsOpen={vi.fn()}
          boards={boards}
          activeBoardId="board-1"
          onSelectBoard={vi.fn()}
          onCreateBoard={vi.fn()}
          onRenameBoard={vi.fn()}
          onDeleteBoard={vi.fn()}
          onDuplicateBoard={vi.fn()}
          duplicatingBoardIds={[]}
        />
      </MemoryRouter>,
    );

    let aside = screen.getByLabelText("sidebar.collapse").closest("aside");
    if (!aside) {
      throw new Error("aside not found");
    }
    expect(aside.className.includes("w-64")).toBe(true);

    rerender(
      <MemoryRouter>
        <Sidebar
          isOpen={false}
          setIsOpen={vi.fn()}
          boards={boards}
          activeBoardId="board-1"
          onSelectBoard={vi.fn()}
          onCreateBoard={vi.fn()}
          onRenameBoard={vi.fn()}
          onDeleteBoard={vi.fn()}
          onDuplicateBoard={vi.fn()}
          duplicatingBoardIds={[]}
        />
      </MemoryRouter>,
    );

    aside = screen.getByLabelText("sidebar.collapse").closest("aside");
    if (!aside) {
      throw new Error("aside not found");
    }
    expect(aside.className.includes("w-0")).toBe(true);
  });

  it("點擊收合按鈕會呼叫 setIsOpen(false)", () => {
    const { setIsOpen } = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "sidebar.collapse" }));
    expect(setIsOpen).toHaveBeenCalledWith(false);
  });

  it("會渲染所有 boards", () => {
    renderSidebar();
    expect(screen.getByText("Board 1")).toBeTruthy();
    expect(screen.getByText("Board 2")).toBeTruthy();
  });

  it("會顯示每個 board 的 nodeCount", () => {
    renderSidebar();
    expect(screen.getAllByText("0")).toHaveLength(2);
  });

  it("active board 套用 active 樣式 class", () => {
    renderSidebar({ activeBoardId: "board-2" });
    const row = screen.getByText("Board 2").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    expect(row.className.includes("bg-[#FFFFFF]")).toBe(true);
    expect(row.className.includes("border-[#E5E3DF]")).toBe(true);
  });

  it("hover board 時顯示 MoreHorizontal 按鈕", () => {
    renderSidebar();
    const row = screen.getByText("Board 1").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    const actionButton = screen.getAllByRole("button", {
      name: "sidebar.boardMenu",
    })[0];
    expect(actionButton.className.includes("opacity-0")).toBe(true);

    fireEvent.mouseEnter(row);
    expect(actionButton.className.includes("opacity-100")).toBe(true);
  });

  it("點擊 board item 會呼叫 onSelectBoard", () => {
    const { onSelectBoard } = renderSidebar();
    fireEvent.click(screen.getByText("Board 2"));
    expect(onSelectBoard).toHaveBeenCalledWith("board-2");
  });

  it("點擊 Plus 會建立 Untitled Board", () => {
    const { onCreateBoard } = renderSidebar();
    fireEvent.click(
      screen.getByRole("button", { name: "sidebar.createBoard" }),
    );
    expect(onCreateBoard).toHaveBeenCalledWith("sidebar.defaultBoardTitle");
  });

  it("點擊 MoreHorizontal 會開啟 DropdownMenu", () => {
    renderSidebar();
    const row = screen.getByText("Board 1").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    fireEvent.mouseEnter(row);
    const trigger = screen.getAllByRole("button", {
      name: "sidebar.boardMenu",
    })[0];
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    expect(screen.getByText("sidebar.rename")).toBeTruthy();
    expect(screen.getByText("sidebar.delete")).toBeTruthy();
  });

  it("右鍵 board item 會開啟 DropdownMenu", () => {
    renderSidebar();
    const row = screen.getByText("Board 1").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    fireEvent.contextMenu(row);
    expect(screen.getByText("sidebar.rename")).toBeTruthy();
  });

  it("DropdownMenu 開啟後點擊外部會關閉", async () => {
    renderSidebar();
    const row = screen.getByText("Board 1").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    fireEvent.contextMenu(row);
    expect(screen.getByText("sidebar.rename")).toBeTruthy();

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "sidebar.createBoard" }),
    );
    await waitFor(() => {
      expect(screen.queryByText("sidebar.rename")).toBeNull();
    });
  });

  it("僅剩一個 board 時 Delete item 為 disabled", () => {
    renderSidebar({
      boards: [
        {
          id: "board-1",
          title: "Only",
          createdAt: 1,
          updatedAt: 1,
          nodeCount: 0,
        },
      ],
      activeBoardId: "board-1",
    });
    const row = screen.getByText("Only").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    fireEvent.contextMenu(row);
    const deleteItem = screen.getByText("sidebar.delete");
    expect(deleteItem.getAttribute("data-disabled")).not.toBeNull();
  });

  it("inline rename: Enter 與 blur 會呼叫 onRenameBoard", () => {
    const { onRenameBoard } = renderSidebar();

    const row = screen.getByText("Board 1").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByText("sidebar.rename"));

    const input = screen.getByLabelText("sidebar.renameLabel");
    fireEvent.change(input, { target: { value: "Board One" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRenameBoard).toHaveBeenCalledWith("board-1", "Board One");

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByText("sidebar.rename"));
    const inputForBlur = screen.getByLabelText("sidebar.renameLabel");
    fireEvent.change(inputForBlur, { target: { value: "Board Uno" } });
    fireEvent.blur(inputForBlur);
    expect(onRenameBoard).toHaveBeenCalledWith("board-1", "Board Uno");
  });

  it("inline rename: 空白 title 不會呼叫 onRenameBoard", () => {
    const { onRenameBoard } = renderSidebar();
    const row = screen.getByText("Board 1").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByText("sidebar.rename"));

    const input = screen.getByLabelText("sidebar.renameLabel");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onRenameBoard).not.toHaveBeenCalled();
  });

  it("確認 AlertDialog 刪除後會呼叫 onDeleteBoard", () => {
    const { onDeleteBoard } = renderSidebar();
    const row = screen.getByText("Board 1").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByText("sidebar.delete"));
    fireEvent.click(
      screen.getByRole("button", { name: "sidebar.deleteDialog.confirm" }),
    );

    expect(onDeleteBoard).toHaveBeenCalledWith("board-1");
  });

  it("點擊 Settings 會開啟 DropdownMenu 並顯示登出按鈕", () => {
    renderSidebar();

    const trigger = screen.getByRole("button", { name: "sidebar.settings" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });

    expect(screen.getByText("header.button.signOut")).toBeTruthy();
  });

  it("點擊登出會呼叫 signOut", async () => {
    renderSidebar();

    const trigger = screen.getByRole("button", { name: "sidebar.settings" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByText("header.button.signOut"));

    await waitFor(() => {
      expect(signOut).toHaveBeenCalledTimes(1);
    });
  });
});

function makeBoards(...titles: string[]): Board[] {
  return titles.map((title, index) => ({
    id: `board-${index + 1}`,
    title,
    createdAt: index,
    updatedAt: index,
    nodeCount: 0,
  }));
}

function getSearchInput() {
  return screen.getByRole<HTMLInputElement>("textbox", {
    name: "sidebar.search.placeholder",
  });
}

function typeQuery(value: string) {
  fireEvent.change(getSearchInput(), { target: { value } });
}

function visibleTitles(): string[] {
  return screen
    .queryAllByRole("listitem")
    .map((item) => item.querySelector("span")?.textContent ?? "");
}

function openBoardMenu(title: string) {
  const row = screen.getByText(title).closest('[role="button"]');
  if (!row) {
    throw new Error("row not found");
  }

  fireEvent.contextMenu(row);
}

describe("Sidebar 白板搜尋", () => {
  const travelBoards = makeBoards("旅行計畫", "讀書筆記", "旅行照片");

  it("顯示空的搜尋框，且標題列與搜尋框不在捲動區內", () => {
    renderSidebar();
    const input = getSearchInput();

    expect(input.value).toBe("");
    expect(input.placeholder).toBe("sidebar.search.placeholder");
    expect(input.closest(".overflow-y-auto")).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "sidebar.createBoard" })
        .closest(".overflow-y-auto"),
    ).toBeNull();
    expect(screen.getByRole("list").closest(".overflow-y-auto")).not.toBeNull();
  });

  it("輸入後即時過濾並維持順序", () => {
    renderSidebar({ boards: travelBoards });
    typeQuery("旅行");

    expect(visibleTitles()).toEqual(["旅行計畫", "旅行照片"]);
  });

  it("清空按鈕只在有文字時出現，按下後清空並把焦點放回搜尋框", () => {
    renderSidebar({ boards: travelBoards });
    const clearName = { name: "sidebar.search.clear" };
    expect(screen.queryByRole("button", clearName)).toBeNull();

    typeQuery("   ");
    expect(visibleTitles()).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", clearName));

    expect(getSearchInput().value).toBe("");
    expect(visibleTitles()).toHaveLength(3);
    expect(screen.queryByRole("button", clearName)).toBeNull();
    expect(document.activeElement).toBe(getSearchInput());
  });

  it("沒有符合時顯示訊息，清空後消失", () => {
    renderSidebar();
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");

    typeQuery("zzz");

    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("sidebar.search.noResults");

    typeQuery("");
    expect(status.textContent).toBe("");
    expect(screen.queryByText("sidebar.search.noResults")).toBeNull();
    expect(visibleTitles()).toEqual(["Board 1", "Board 2"]);
  });

  it("清單尚未載入時不顯示找不到訊息", () => {
    renderSidebar({ boards: [] });
    typeQuery("zzz");

    expect(screen.queryByText("sidebar.search.noResults")).toBeNull();
  });

  it("搜尋結果裡的開啟、改名、刪除作用在該白板", () => {
    const { onSelectBoard, onRenameBoard, onDeleteBoard } = renderSidebar({
      boards: travelBoards,
    });
    typeQuery("照片");

    fireEvent.click(screen.getByText("旅行照片"));
    expect(onSelectBoard).toHaveBeenCalledWith("board-3");

    openBoardMenu("旅行照片");
    fireEvent.click(screen.getByText("sidebar.rename"));
    const renameInput = screen.getByLabelText("sidebar.renameLabel");
    fireEvent.change(renameInput, { target: { value: "新照片" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(onRenameBoard).toHaveBeenCalledWith("board-3", "新照片");

    openBoardMenu("旅行照片");
    fireEvent.click(screen.getByText("sidebar.delete"));
    fireEvent.click(
      screen.getByRole("button", { name: "sidebar.deleteDialog.confirm" }),
    );
    expect(onDeleteBoard).toHaveBeenCalledWith("board-3");
  });

  it("只剩一筆結果但全部不只一個時仍可刪除", () => {
    renderSidebar({ boards: travelBoards });
    typeQuery("讀書");
    openBoardMenu("讀書筆記");

    expect(
      screen.getByText("sidebar.delete").getAttribute("data-disabled"),
    ).toBeNull();
  });

  it("全部只有一個白板時，搜尋中刪除仍停用", () => {
    renderSidebar({ boards: makeBoards("Only") });
    typeQuery("On");
    openBoardMenu("Only");

    expect(
      screen.getByText("sidebar.delete").getAttribute("data-disabled"),
    ).not.toBeNull();
  });

  it("改名後不再符合就從清單消失", () => {
    const { rerenderWithBoards } = renderSidebar({ boards: travelBoards });
    typeQuery("旅行");

    rerenderWithBoards(makeBoards("出差計畫", "讀書筆記", "旅行照片"));

    expect(visibleTitles()).toEqual(["旅行照片"]);
  });

  it("搜尋與清空不會切換目前白板", () => {
    const { onSelectBoard } = renderSidebar();
    typeQuery("Board 2");
    fireEvent.click(
      screen.getByRole("button", { name: "sidebar.search.clear" }),
    );

    expect(onSelectBoard).not.toHaveBeenCalled();
  });

  it("搜尋框的按鍵事件目標是 input", () => {
    renderSidebar();
    const targets: EventTarget[] = [];
    const record = (event: KeyboardEvent) => {
      if (event.target) {
        targets.push(event.target);
      }
    };
    window.addEventListener("keydown", record);

    const keys = ["v", "c", " ", "Backspace", "ArrowLeft"];
    for (const key of keys) {
      fireEvent.keyDown(getSearchInput(), { key });
    }
    fireEvent.keyDown(getSearchInput(), { key: "z", metaKey: true });
    window.removeEventListener("keydown", record);

    expect(targets).toHaveLength(keys.length + 1);
    expect(targets.every((target) => target === getSearchInput())).toBe(true);
  });

  function recordWindowKeys() {
    const keys: string[] = [];
    const record = (event: KeyboardEvent) => keys.push(event.key);
    window.addEventListener("keydown", record);

    return {
      keys,
      stop: () => window.removeEventListener("keydown", record),
    };
  }

  it("按 Esc 清空搜尋文字、焦點不動，window 收不到", () => {
    renderSidebar();
    getSearchInput().focus();
    typeQuery("Board 2");
    const windowKeys = recordWindowKeys();

    fireEvent.keyDown(getSearchInput(), { key: "Escape" });
    windowKeys.stop();

    expect(getSearchInput().value).toBe("");
    expect(visibleTitles()).toEqual(["Board 1", "Board 2"]);
    expect(document.activeElement).toBe(getSearchInput());
    expect(windowKeys.keys).toEqual([]);
  });

  it("空搜尋框按 Esc，window 也收不到", () => {
    renderSidebar();
    const windowKeys = recordWindowKeys();

    fireEvent.keyDown(getSearchInput(), { key: "Escape" });
    windowKeys.stop();

    expect(windowKeys.keys).toEqual([]);
  });

  it.each([
    { name: "事件標記組字中", startComposition: false, isComposing: true },
    { name: "本地組字狀態", startComposition: true, isComposing: false },
  ])(
    "組字中按 Esc（$name）不清空，window 收不到",
    ({ startComposition, isComposing }) => {
      renderSidebar({ boards: makeBoards("專案計畫", "讀書筆記") });
      typeQuery("專");
      if (startComposition) {
        fireEvent.compositionStart(getSearchInput());
      }
      const windowKeys = recordWindowKeys();

      fireEvent.keyDown(getSearchInput(), { key: "Escape", isComposing });
      windowKeys.stop();

      expect(getSearchInput().value).toBe("專");
      expect(windowKeys.keys).toEqual([]);
    },
  );

  it("Esc 以外的按鍵 window 仍收得到", () => {
    renderSidebar();
    const windowKeys = recordWindowKeys();

    fireEvent.keyDown(getSearchInput(), { key: "Enter" });
    fireEvent.keyDown(getSearchInput(), { key: "\\", metaKey: true });
    windowKeys.stop();

    expect(windowKeys.keys).toEqual(["Enter", "\\"]);
  });

  it("重新掛載後搜尋框是空的", () => {
    const { unmount } = renderSidebar();
    typeQuery("Board 2");
    unmount();

    renderSidebar();

    expect(getSearchInput().value).toBe("");
    expect(visibleTitles()).toEqual(["Board 1", "Board 2"]);
  });

  it("按 + 會先清空搜尋再建立白板", () => {
    const { onCreateBoard } = renderSidebar();
    typeQuery("Board 2");

    fireEvent.click(
      screen.getByRole("button", { name: "sidebar.createBoard" }),
    );

    expect(onCreateBoard).toHaveBeenCalledWith("sidebar.defaultBoardTitle");
    expect(getSearchInput().value).toBe("");
    expect(visibleTitles()).toEqual(["Board 1", "Board 2"]);
  });

  it("組字中忽略未成字注音，送出後用完整文字", () => {
    renderSidebar({ boards: makeBoards("專案計畫", "讀書筆記") });
    fireEvent.compositionStart(getSearchInput());

    typeQuery("ㄓ");
    expect(visibleTitles()).toEqual(["專案計畫", "讀書筆記"]);
    expect(screen.queryByText("sidebar.search.noResults")).toBeNull();

    typeQuery("專ㄢ");
    expect(visibleTitles()).toEqual(["專案計畫"]);

    fireEvent.compositionEnd(getSearchInput());
    expect(screen.getByText("sidebar.search.noResults")).toBeTruthy();
  });

  it.each(["sidebar.search.clear", "sidebar.createBoard"])(
    "按下 %s 會一併清掉組字狀態",
    (buttonName) => {
      renderSidebar();
      fireEvent.compositionStart(getSearchInput());
      typeQuery("ㄓ");

      fireEvent.click(screen.getByRole("button", { name: buttonName }));
      typeQuery("ㄓ");

      expect(screen.getByText("sidebar.search.noResults")).toBeTruthy();
    },
  );
});

describe("Sidebar 複製白板", () => {
  function item(label: string) {
    return screen.getByText(label);
  }

  function isDisabled(label: string) {
    return item(label).getAttribute("data-disabled") !== null;
  }

  it("「複製」在「重新命名」下方，按下後關閉選單並呼叫，不開啟該白板", async () => {
    const { onDuplicateBoard, onSelectBoard } = renderSidebar();
    openBoardMenu("Board 2");

    const labels = screen
      .getAllByRole("menuitem")
      .map((element) => element.textContent);
    expect(labels).toEqual([
      "sidebar.rename",
      "sidebar.duplicate",
      "sidebar.delete",
    ]);
    fireEvent.click(item("sidebar.duplicate"));

    expect(onDuplicateBoard).toHaveBeenCalledWith("board-2");
    expect(onSelectBoard).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByText("sidebar.duplicate")).toBeNull();
    });
  });

  it.each(["Enter", " "])(
    "鍵盤在「複製」按 %j 只呼叫複製，不開啟該白板",
    (key) => {
      const { onDuplicateBoard, onSelectBoard } = renderSidebar();
      openBoardMenu("Board 2");

      fireEvent.keyDown(item("sidebar.duplicate"), { key });

      expect(onDuplicateBoard).toHaveBeenCalledTimes(1);
      expect(onDuplicateBoard).toHaveBeenCalledWith("board-2");
      expect(onSelectBoard).not.toHaveBeenCalled();
    },
  );

  it.each(["sidebar.rename", "sidebar.delete"])(
    "鍵盤在 %s 按 Enter 不開啟該白板",
    (label) => {
      const { onSelectBoard } = renderSidebar();
      openBoardMenu("Board 2");

      fireEvent.keyDown(item(label), { key: "Enter" });

      expect(onSelectBoard).not.toHaveBeenCalled();
    },
  );

  it("鍵盤在「…」按鈕按 Enter 開啟選單，不開啟該白板", () => {
    const { onSelectBoard } = renderSidebar();

    fireEvent.keyDown(
      screen.getAllByRole("button", { name: "sidebar.boardMenu" })[1],
      { key: "Enter" },
    );

    expect(item("sidebar.duplicate")).toBeTruthy();
    expect(onSelectBoard).not.toHaveBeenCalled();
  });

  it.each(["Enter", " "])("白板列本身按 %j 仍會選取", (key) => {
    const { onSelectBoard } = renderSidebar();
    const row = screen.getByText("Board 2").closest('[role="button"]');
    if (!row) {
      throw new Error("row not found");
    }

    fireEvent.keyDown(row, { key });

    expect(onSelectBoard).toHaveBeenCalledWith("board-2");
  });

  it("複製中的那一列顯示「複製中」，只停用複製與刪除", () => {
    const { onDuplicateBoard } = renderSidebar({
      duplicatingBoardIds: ["board-1"],
    });
    const row = screen.getByText("Board 1").closest('[role="button"]');
    expect(row?.textContent).toContain("sidebar.duplicating");
    expect(screen.getAllByText("0")).toHaveLength(1);

    openBoardMenu("Board 1");

    expect(isDisabled("sidebar.duplicate")).toBe(true);
    expect(isDisabled("sidebar.delete")).toBe(true);
    expect(isDisabled("sidebar.rename")).toBe(false);
    fireEvent.click(item("sidebar.duplicate"));
    expect(onDuplicateBoard).not.toHaveBeenCalled();
  });

  it("別塊白板的三個選項照常", () => {
    renderSidebar({ duplicatingBoardIds: ["board-1"] });
    openBoardMenu("Board 2");

    expect(isDisabled("sidebar.rename")).toBe(false);
    expect(isDisabled("sidebar.duplicate")).toBe(false);
    expect(isDisabled("sidebar.delete")).toBe(false);
  });

  it("只有一塊白板時仍可複製", () => {
    renderSidebar({ boards: makeBoards("Only") });
    openBoardMenu("Only");

    expect(isDisabled("sidebar.duplicate")).toBe(false);
    expect(isDisabled("sidebar.delete")).toBe(true);
  });

  it("搜尋中複製保留搜尋文字", () => {
    const { onDuplicateBoard } = renderSidebar();
    typeQuery("Board 2");
    openBoardMenu("Board 2");

    fireEvent.click(item("sidebar.duplicate"));

    expect(onDuplicateBoard).toHaveBeenCalledWith("board-2");
    expect(getSearchInput().value).toBe("Board 2");
  });
});
