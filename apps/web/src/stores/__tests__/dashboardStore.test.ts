import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  nodeDeleteAllForBoard,
  nodeGetAllForBoard,
  edgeDeleteAllForBoard,
  groupDeleteAllForBoard,
  fileDeleteAllForBoard,
  boardDelete,
  pullBoardList,
  pullWithConflictDetection,
  renameBoardRemote,
  duplicateInCloud,
  nodeCountForBoard,
  deleteBoardRemote,
} = vi.hoisted(() => ({
  nodeDeleteAllForBoard: vi.fn(),
  nodeGetAllForBoard: vi.fn(),
  edgeDeleteAllForBoard: vi.fn(),
  groupDeleteAllForBoard: vi.fn(),
  fileDeleteAllForBoard: vi.fn(),
  boardDelete: vi.fn(),
  pullBoardList: vi.fn(),
  pullWithConflictDetection: vi.fn(),
  renameBoardRemote: vi.fn(),
  duplicateInCloud: vi.fn(),
  nodeCountForBoard: vi.fn(),
  deleteBoardRemote: vi.fn(),
}));

vi.mock("@/services/boardDuplicateService", () => ({
  duplicateBoard: duplicateInCloud,
}));

vi.mock("../../db/repositories", () => ({
  NodeRepository: {
    deleteAllForBoard: nodeDeleteAllForBoard,
    getAllForBoard: nodeGetAllForBoard,
    countForBoard: nodeCountForBoard,
  },
  EdgeRepository: {
    deleteAllForBoard: edgeDeleteAllForBoard,
  },
  GroupRepository: {
    deleteAllForBoard: groupDeleteAllForBoard,
  },
  FileRepository: {
    deleteAllForBoard: fileDeleteAllForBoard,
  },
  BoardRepository: {
    delete: boardDelete,
  },
}));

vi.mock("../../services/syncService", () => ({
  syncService: {
    pullBoardList,
    pullWithConflictDetection,
    pushBoard: vi.fn(),
    renameBoardRemote,
    deleteBoard: deleteBoardRemote,
  },
}));

import type {
  DuplicateBoardParams,
  DuplicateOutcome,
} from "../../services/boardDuplicateService";
import { useAuthStore } from "../authStore";
import {
  ACTIVE_BOARD_STORAGE_KEY,
  BOARDS_STORAGE_KEY,
  DEFAULT_BOARD_ID,
  DEFAULT_BOARD_TITLE,
  useDashboardStore,
} from "../dashboardStore";

function resetStore() {
  useDashboardStore.setState({
    boards: [],
    activeBoardId: null,
    source: "local",
    duplicatingBoardIds: [],
  });
  useAuthStore.setState({ user: null });
}

describe("dashboardStore", () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();

    nodeDeleteAllForBoard.mockReset().mockResolvedValue(undefined);
    edgeDeleteAllForBoard.mockReset().mockResolvedValue(undefined);
    groupDeleteAllForBoard.mockReset().mockResolvedValue(undefined);
    fileDeleteAllForBoard.mockReset().mockResolvedValue(undefined);
    boardDelete.mockReset().mockResolvedValue(undefined);
    nodeGetAllForBoard.mockReset().mockResolvedValue([]);
    pullBoardList.mockReset();
    pullWithConflictDetection.mockReset().mockResolvedValue(undefined);
  });

  it("loadBoards: localStorage 為空時初始化預設 local-board", () => {
    useDashboardStore.getState().loadBoards();

    const boards = useDashboardStore.getState().boards;
    expect(boards).toHaveLength(1);
    expect(boards[0].id).toBe(DEFAULT_BOARD_ID);
    expect(boards[0].title).toBe(DEFAULT_BOARD_TITLE);
    expect(boards[0].nodeCount).toBe(0);

    const raw = localStorage.getItem(BOARDS_STORAGE_KEY);
    expect(raw).not.toBeNull();
  });

  it("loadBoards: localStorage JSON 損壞時 fallback 預設資料", () => {
    localStorage.setItem(BOARDS_STORAGE_KEY, "{");

    expect(() => useDashboardStore.getState().loadBoards()).not.toThrow();
    expect(useDashboardStore.getState().boards[0].id).toBe(DEFAULT_BOARD_ID);
  });

  it("loadBoards: 舊資料缺少 nodeCount 時 fallback 為 0", () => {
    localStorage.setItem(
      BOARDS_STORAGE_KEY,
      JSON.stringify([
        {
          id: "board-legacy",
          title: "Legacy",
          createdAt: 1,
          updatedAt: 1,
        },
      ]),
    );

    useDashboardStore.getState().loadBoards();
    expect(useDashboardStore.getState().boards[0]).toEqual({
      id: "board-legacy",
      title: "Legacy",
      createdAt: 1,
      updatedAt: 1,
      nodeCount: 0,
    });
  });

  it("createBoard: 新增白板後長度 +1，id 唯一且時間戳合理", () => {
    useDashboardStore.getState().loadBoards();
    const uuidSpy = vi
      .spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("11111111-1111-1111-1111-111111111111")
      .mockReturnValueOnce("22222222-2222-2222-2222-222222222222");

    try {
      const before = Date.now();
      useDashboardStore.getState().createBoard("Board A");
      useDashboardStore.getState().createBoard("Board B");
      const after = Date.now();

      const boards = useDashboardStore.getState().boards;
      expect(boards).toHaveLength(3);

      // 兩個新建 board 的 updatedAt 最新，排在預設 board 之前；
      // 兩者可能同毫秒，故只驗「都在最前兩位」而非嚴格順序。
      const topTwoIds = [boards[0].id, boards[1].id];
      expect(topTwoIds).toContain("11111111-1111-1111-1111-111111111111");
      expect(topTwoIds).toContain("22222222-2222-2222-2222-222222222222");
      expect(boards[0].id).not.toBe(boards[1].id);
      expect(boards[2].id).toBe(DEFAULT_BOARD_ID);
      expect(boards[0].nodeCount).toBe(0);
      expect(boards[1].nodeCount).toBe(0);

      expect(boards[0].createdAt).toBeGreaterThanOrEqual(before);
      expect(boards[0].createdAt).toBeLessThanOrEqual(after);
      expect(boards[0].updatedAt).toBeGreaterThanOrEqual(before);
      expect(boards[0].updatedAt).toBeLessThanOrEqual(after);
    } finally {
      uuidSpy.mockRestore();
    }
  });

  it("boards 依 updatedAt 降序排列", () => {
    useDashboardStore.setState({
      boards: [
        {
          id: "board-old",
          title: "Old",
          createdAt: 100,
          updatedAt: 100,
          nodeCount: 0,
        },
        {
          id: "board-new",
          title: "New",
          createdAt: 200,
          updatedAt: 200,
          nodeCount: 0,
        },
      ],
    });

    useDashboardStore.getState().renameBoard("board-old", "Old Renamed");

    const boards = useDashboardStore.getState().boards;
    expect(boards[0].id).toBe("board-old");
    expect(boards[1].id).toBe("board-new");
  });

  it("renameBoard: 更新 title 與 updatedAt，createdAt 不變", () => {
    const now = Date.now();
    useDashboardStore.setState({
      boards: [
        {
          id: "board-1",
          title: "Old",
          createdAt: now - 1000,
          updatedAt: now - 1000,
          nodeCount: 0,
        },
      ],
    });

    useDashboardStore.getState().renameBoard("board-1", "New");
    const board = useDashboardStore.getState().boards[0];

    expect(board.title).toBe("New");
    expect(board.createdAt).toBe(now - 1000);
    expect(board.updatedAt).toBeGreaterThanOrEqual(now - 1000);
  });

  it("renameBoard: title 為空字串時不更新任何欄位", () => {
    useDashboardStore.setState({
      boards: [
        {
          id: "board-1",
          title: "Keep",
          createdAt: 100,
          updatedAt: 200,
          nodeCount: 0,
        },
      ],
    });

    useDashboardStore.getState().renameBoard("board-1", "");
    expect(useDashboardStore.getState().boards[0]).toEqual({
      id: "board-1",
      title: "Keep",
      createdAt: 100,
      updatedAt: 200,
      nodeCount: 0,
    });
  });

  it("setBoardNodeCount: 更新 nodeCount 並同步 localStorage", () => {
    useDashboardStore.setState({
      boards: [
        { id: "board-1", title: "A", createdAt: 1, updatedAt: 1, nodeCount: 0 },
      ],
    });

    useDashboardStore.getState().setBoardNodeCount("board-1", 3);

    expect(useDashboardStore.getState().boards[0].nodeCount).toBe(3);
    const persisted = JSON.parse(
      localStorage.getItem(BOARDS_STORAGE_KEY) ?? "[]",
    );
    expect(persisted[0].nodeCount).toBe(3);
  });

  it("setBoardNodeCount: 不會 bump updatedAt 或重排（點開白板不改順序）", () => {
    useDashboardStore.setState({
      boards: [
        {
          id: "board-new",
          title: "New",
          createdAt: 200,
          updatedAt: 200,
          nodeCount: 0,
        },
        {
          id: "board-old",
          title: "Old",
          createdAt: 100,
          updatedAt: 100,
          nodeCount: 0,
        },
      ],
    });

    useDashboardStore.getState().setBoardNodeCount("board-old", 5);

    const boards = useDashboardStore.getState().boards;
    // 順序不變，被更新的 board 不會跳到最上面
    expect(boards[0].id).toBe("board-new");
    expect(boards[1].id).toBe("board-old");
    expect(boards[1].nodeCount).toBe(5);
    expect(boards[1].updatedAt).toBe(100);
  });

  it("deleteBoard: 會移除白板、同步 localStorage，並觸發 IDB 清理", () => {
    useDashboardStore.setState({
      boards: [
        { id: "board-1", title: "A", createdAt: 1, updatedAt: 1, nodeCount: 0 },
        { id: "board-2", title: "B", createdAt: 2, updatedAt: 2, nodeCount: 0 },
      ],
    });

    useDashboardStore.getState().deleteBoard("board-1");
    expect(useDashboardStore.getState().boards).toEqual([
      { id: "board-2", title: "B", createdAt: 2, updatedAt: 2, nodeCount: 0 },
    ]);

    const persisted = JSON.parse(
      localStorage.getItem(BOARDS_STORAGE_KEY) ?? "[]",
    );
    expect(persisted).toEqual([
      { id: "board-2", title: "B", createdAt: 2, updatedAt: 2, nodeCount: 0 },
    ]);

    expect(nodeDeleteAllForBoard).toHaveBeenCalledWith("board-1");
    expect(edgeDeleteAllForBoard).toHaveBeenCalledWith("board-1");
    expect(groupDeleteAllForBoard).toHaveBeenCalledWith("board-1");
    expect(fileDeleteAllForBoard).toHaveBeenCalledWith("board-1");
    expect(boardDelete).toHaveBeenCalledWith("board-1");
  });

  it("deleteBoard: 僅剩一個白板時不允許刪除", () => {
    useDashboardStore.setState({
      boards: [
        {
          id: "board-1",
          title: "Only",
          createdAt: 1,
          updatedAt: 1,
          nodeCount: 0,
        },
      ],
    });

    useDashboardStore.getState().deleteBoard("board-1");
    expect(useDashboardStore.getState().boards).toHaveLength(1);
    expect(useDashboardStore.getState().boards[0].id).toBe("board-1");
    expect(nodeDeleteAllForBoard).not.toHaveBeenCalled();
  });

  it("loadBoards: 設定 activeBoardId 為第一個白板", () => {
    useDashboardStore.getState().loadBoards();

    expect(useDashboardStore.getState().activeBoardId).toBe(DEFAULT_BOARD_ID);
    expect(localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY)).toBe(
      DEFAULT_BOARD_ID,
    );
  });

  it("loadBoards: 已有 activeBoardId 時不覆蓋", () => {
    useDashboardStore.setState({ activeBoardId: "existing-id" });
    localStorage.setItem(ACTIVE_BOARD_STORAGE_KEY, "persisted-id");
    useDashboardStore.getState().loadBoards();

    // existing-id 不在 boards，會自動 fallback 到第一個合法 board。
    expect(useDashboardStore.getState().activeBoardId).toBe(DEFAULT_BOARD_ID);
    expect(localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY)).toBe(
      DEFAULT_BOARD_ID,
    );
  });

  it("loadBoards: 會優先還原 localStorage 的 activeBoardId", () => {
    localStorage.setItem(
      BOARDS_STORAGE_KEY,
      JSON.stringify([
        {
          id: "board-1",
          title: "A",
          createdAt: 1,
          updatedAt: 1,
          nodeCount: 0,
        },
        {
          id: "board-2",
          title: "B",
          createdAt: 2,
          updatedAt: 2,
          nodeCount: 0,
        },
      ]),
    );
    localStorage.setItem(ACTIVE_BOARD_STORAGE_KEY, "board-2");

    useDashboardStore.getState().loadBoards();

    expect(useDashboardStore.getState().activeBoardId).toBe("board-2");
  });

  it("loadBoards: localStorage activeBoardId 無效時 fallback 第一個 board", () => {
    localStorage.setItem(
      BOARDS_STORAGE_KEY,
      JSON.stringify([
        {
          id: "board-1",
          title: "A",
          createdAt: 1,
          updatedAt: 1,
          nodeCount: 0,
        },
      ]),
    );
    localStorage.setItem(ACTIVE_BOARD_STORAGE_KEY, "missing-board");

    useDashboardStore.getState().loadBoards();

    expect(useDashboardStore.getState().activeBoardId).toBe("board-1");
    expect(localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY)).toBe("board-1");
  });

  it("setActiveBoardId: 切換 activeBoardId", () => {
    useDashboardStore.getState().setActiveBoardId("board-42");
    expect(useDashboardStore.getState().activeBoardId).toBe("board-42");
    expect(localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY)).toBe("board-42");
  });

  it("createBoard: 建立後 activeBoardId 設為新白板", () => {
    useDashboardStore.getState().loadBoards();
    const newId = useDashboardStore.getState().createBoard("New Board");

    expect(useDashboardStore.getState().activeBoardId).toBe(newId);
    expect(localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY)).toBe(newId);
  });

  it("deleteBoard: 刪除 active 白板後切到剩餘第一個", () => {
    useDashboardStore.setState({
      boards: [
        { id: "board-1", title: "A", createdAt: 1, updatedAt: 1, nodeCount: 0 },
        { id: "board-2", title: "B", createdAt: 2, updatedAt: 2, nodeCount: 0 },
      ],
      activeBoardId: "board-1",
    });

    useDashboardStore.getState().deleteBoard("board-1");
    expect(useDashboardStore.getState().activeBoardId).toBe("board-2");
    expect(localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY)).toBe("board-2");
  });

  it("deleteBoard: 刪除非 active 白板不影響 activeBoardId", () => {
    useDashboardStore.setState({
      boards: [
        { id: "board-1", title: "A", createdAt: 1, updatedAt: 1, nodeCount: 0 },
        { id: "board-2", title: "B", createdAt: 2, updatedAt: 2, nodeCount: 0 },
      ],
      activeBoardId: "board-1",
    });

    useDashboardStore.getState().deleteBoard("board-2");
    expect(useDashboardStore.getState().activeBoardId).toBe("board-1");
    expect(localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY)).toBe("board-1");
  });

  it("loadBoards: remote pull 保留較新的本地 updatedAt", async () => {
    useAuthStore.setState({
      user: { id: "user-1" } as NonNullable<
        ReturnType<typeof useAuthStore.getState>["user"]
      >,
    });
    useDashboardStore.setState({
      boards: [
        {
          id: "board-1",
          title: "Local",
          createdAt: 1,
          updatedAt: 500,
          nodeCount: 3,
        },
      ],
      activeBoardId: "board-1",
    });
    pullBoardList.mockResolvedValue([
      {
        id: "board-1",
        title: "Remote",
        createdAt: 1,
        updatedAt: 100,
        nodeCount: 0,
      },
    ]);
    nodeGetAllForBoard.mockResolvedValue([{ id: "n1" }, { id: "n2" }]);

    useDashboardStore.getState().loadBoards();

    await vi.waitFor(() => {
      expect(useDashboardStore.getState().boards[0]?.title).toBe("Remote");
    });

    const board = useDashboardStore.getState().boards[0];
    expect(board?.updatedAt).toBe(500);
    expect(board?.nodeCount).toBe(2);
    expect(useDashboardStore.getState().source).toBe("remote");
  });

  it("loadBoards: remote 失敗時用 IDB 重算 nodeCount", async () => {
    useAuthStore.setState({
      user: { id: "user-1" } as NonNullable<
        ReturnType<typeof useAuthStore.getState>["user"]
      >,
    });
    localStorage.setItem(
      BOARDS_STORAGE_KEY,
      JSON.stringify([
        {
          id: "board-1",
          title: "A",
          createdAt: 1,
          updatedAt: 1,
          nodeCount: 9,
        },
      ]),
    );
    pullBoardList.mockRejectedValue(new Error("offline"));
    nodeGetAllForBoard.mockResolvedValue([{}, {}]);

    useDashboardStore.getState().loadBoards();

    await vi.waitFor(() => {
      expect(useDashboardStore.getState().boards[0]?.nodeCount).toBe(2);
    });
    expect(useDashboardStore.getState().source).toBe("local");
  });
});

describe("dashboardStore duplicateBoard", () => {
  const success: DuplicateOutcome = {
    status: "success",
    title: "複本：A",
    missingImages: 0,
  };

  function signIn(id: string) {
    useAuthStore.setState({
      user: { id } as NonNullable<
        ReturnType<typeof useAuthStore.getState>["user"]
      >,
    });
  }

  function seedBoards(sourceId: string, source: "local" | "remote" = "remote") {
    useDashboardStore.setState({
      boards: [
        { id: "b", title: "B", createdAt: 2, updatedAt: 2, nodeCount: 0 },
        { id: sourceId, title: "A", createdAt: 1, updatedAt: 1, nodeCount: 3 },
      ],
      activeBoardId: "b",
      source,
    });
  }

  function deferOutcome() {
    let resolve: (outcome: DuplicateOutcome) => void = () => {};
    duplicateInCloud.mockReturnValue(
      new Promise<DuplicateOutcome>((done) => {
        resolve = done;
      }),
    );
    return (outcome: DuplicateOutcome) => resolve(outcome);
  }

  function sentParams(call: number): DuplicateBoardParams {
    return duplicateInCloud.mock.calls[call][0] as DuplicateBoardParams;
  }

  const duplicate = (id: string) =>
    useDashboardStore.getState().duplicateBoard(id, "複本：");

  beforeEach(() => {
    localStorage.clear();
    resetStore();
    signIn("user-1");
    duplicateInCloud.mockReset().mockResolvedValue(success);
    nodeCountForBoard.mockReset().mockResolvedValue(3);
    renameBoardRemote.mockReset().mockResolvedValue(undefined);
    deleteBoardRemote.mockReset().mockResolvedValue(undefined);
    nodeDeleteAllForBoard.mockReset().mockResolvedValue(undefined);
  });

  it("成功時把複本放到最上面並切過去", async () => {
    seedBoards("a");

    await expect(duplicate("a")).resolves.toEqual(success);

    const { boards, activeBoardId, duplicatingBoardIds } =
      useDashboardStore.getState();
    const newId = sentParams(0).newId;
    expect(boards.map((board) => board.title)).toEqual(["複本：A", "B", "A"]);
    expect(boards[0]).toMatchObject({ id: newId, nodeCount: 3 });
    expect(activeBoardId).toBe(newId);
    expect(localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY)).toBe(newId);
    expect(localStorage.getItem(BOARDS_STORAGE_KEY)).toBeNull();
    expect(duplicatingBoardIds).toEqual([]);
  });

  it("讀不到雲端名稱時用前綴組名稱，local 模式寫 localStorage", async () => {
    seedBoards("a", "local");
    duplicateInCloud.mockResolvedValue({ ...success, title: null });

    await duplicate("a");

    const persisted = JSON.parse(
      localStorage.getItem(BOARDS_STORAGE_KEY) ?? "[]",
    ) as { title: string }[];
    expect(persisted[0].title).toBe("複本：A");
  });

  it("清單已有同一個 id 時取代而不是多一筆", async () => {
    seedBoards("a");
    duplicateInCloud.mockImplementation(
      async ({ newId }: DuplicateBoardParams) => {
        useDashboardStore.setState((state) => ({
          boards: [
            ...state.boards,
            {
              id: newId,
              title: "舊",
              createdAt: 1,
              updatedAt: 1,
              nodeCount: 0,
            },
          ],
        }));
        return success;
      },
    );

    await duplicate("a");

    expect(
      useDashboardStore.getState().boards.map((board) => board.title),
    ).toEqual(["複本：A", "B", "A"]);
  });

  it("清單有比本機現在晚的白板時，複本仍在最上面", async () => {
    seedBoards("a");
    const future = Date.now() + 60_000;
    useDashboardStore.setState((state) => ({
      boards: state.boards.map((board) =>
        board.id === "b" ? { ...board, updatedAt: future } : board,
      ),
    }));

    await duplicate("a");

    const [copy] = useDashboardStore.getState().boards;
    expect(copy.title).toBe("複本：A");
    expect(copy.updatedAt).toBe(future + 1);
  });

  it("進行中記錄 id，同一塊重複觸發不再送出，別塊照常", async () => {
    seedBoards("a");
    const finish = deferOutcome();

    const first = duplicate("a");
    await expect(duplicate("a")).resolves.toBeNull();
    const other = duplicate("b");

    expect(useDashboardStore.getState().duplicatingBoardIds).toEqual([
      "a",
      "b",
    ]);
    expect(duplicateInCloud).toHaveBeenCalledTimes(2);
    finish({ status: "failed" });
    await Promise.all([first, other]);
    expect(useDashboardStore.getState().duplicatingBoardIds).toEqual([]);
  });

  it.each([{ status: "failed" }, { status: "offline" }] as const)(
    "$status 時不動清單",
    async (outcome) => {
      seedBoards("a");
      duplicateInCloud.mockResolvedValue(outcome);

      await expect(duplicate("a")).resolves.toEqual(outcome);

      const state = useDashboardStore.getState();
      expect(state.boards).toHaveLength(2);
      expect(state.activeBoardId).toBe("b");
      expect(state.duplicatingBoardIds).toEqual([]);
    },
  );

  it("沒登入或清單沒有這塊時回 null", async () => {
    seedBoards("a");
    await expect(duplicate("missing")).resolves.toBeNull();
    useAuthStore.setState({ user: null });
    await expect(duplicate("a")).resolves.toBeNull();

    expect(duplicateInCloud).not.toHaveBeenCalled();
  });

  it.each([null, "user-2"])(
    "回來時登入者變成 %s：回 null、不動清單",
    async (nextUser) => {
      seedBoards("a");
      const finish = deferOutcome();
      const pending = duplicate("a");

      if (nextUser) {
        signIn(nextUser);
      } else {
        useAuthStore.setState({ user: null });
      }
      finish(success);

      await expect(pending).resolves.toBeNull();
      const state = useDashboardStore.getState();
      expect(state.boards).toHaveLength(2);
      expect(state.activeBoardId).toBe("b");
      expect(state.duplicatingBoardIds).toEqual([]);
    },
  );

  it("改名請求失敗時第一次複製補送，成功後第二次不再送", async () => {
    seedBoards("retry");
    renameBoardRemote.mockRejectedValue(new Error("offline"));
    duplicateInCloud.mockImplementation(
      async ({ onTitleConfirmed }: DuplicateBoardParams) => {
        onTitleConfirmed?.();
        return success;
      },
    );

    useDashboardStore.getState().renameBoard("retry", "A2");
    await duplicate("retry");
    await duplicate("retry");

    expect(sentParams(0).unconfirmedTitle).toBe("A2");
    expect(sentParams(1).unconfirmedTitle).toBeUndefined();
  });

  it("改名成功後複製不送名稱", async () => {
    seedBoards("renamed");

    useDashboardStore.getState().renameBoard("renamed", "A2");
    await Promise.resolve();
    await duplicate("renamed");

    expect(sentParams(0).unconfirmedTitle).toBeUndefined();
  });

  it("較早的改名成功不會清掉還沒確認的新名稱", async () => {
    seedBoards("twice");
    renameBoardRemote
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"));

    useDashboardStore.getState().renameBoard("twice", "A2");
    useDashboardStore.getState().renameBoard("twice", "A3");
    await Promise.resolve();
    await duplicate("twice");

    expect(sentParams(0).unconfirmedTitle).toBe("A3");
  });

  it("清單套用雲端資料後丟掉還沒確認的名稱", async () => {
    seedBoards("reloaded");
    renameBoardRemote.mockRejectedValue(new Error("offline"));
    pullBoardList.mockResolvedValue([
      {
        id: "reloaded",
        title: "別台改的名稱",
        createdAt: 1,
        updatedAt: 1,
        nodeCount: 0,
      },
    ]);
    useDashboardStore.getState().renameBoard("reloaded", "A2");

    useDashboardStore.getState().loadBoards();
    await vi.waitFor(() => {
      expect(useDashboardStore.getState().boards[0]?.title).toBe(
        "別台改的名稱",
      );
    });
    await duplicate("reloaded");

    expect(sentParams(0).unconfirmedTitle).toBeUndefined();
  });

  it("刪除白板會丟掉它還沒確認的名稱", async () => {
    seedBoards("gone");
    renameBoardRemote.mockRejectedValue(new Error("offline"));
    useDashboardStore.getState().renameBoard("gone", "A2");

    useDashboardStore.getState().deleteBoard("gone");
    seedBoards("gone");
    await duplicate("gone");

    expect(sentParams(0).unconfirmedTitle).toBeUndefined();
  });
});
