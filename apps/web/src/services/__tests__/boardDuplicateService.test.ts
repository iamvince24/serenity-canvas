import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  renameBoardRemote: vi.fn(),
  pullBoardMeta: vi.fn(),
  pullWithConflictDetection: vi.fn(),
  syncImages: vi.fn(),
  rpc: vi.fn(),
  /** from("boards").select(columns).eq("id", id).maybeSingle() */
  readBoard: vi.fn(),
}));

vi.mock("@/services/syncService", () => ({
  syncService: {
    renameBoardRemote: mocks.renameBoardRemote,
    pullBoardMeta: mocks.pullBoardMeta,
    pullWithConflictDetection: mocks.pullWithConflictDetection,
  },
}));

vi.mock("@/services/imageSyncService", () => ({
  imageSyncService: { syncImages: mocks.syncImages },
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    rpc: mocks.rpc,
    from: (table: string) => ({
      select: (columns: string) => ({
        eq: (_column: string, id: string) => ({
          maybeSingle: () => mocks.readBoard(table, columns, id),
        }),
      }),
    }),
  },
}));

const { serenityDB } = await import("@/db/database");
const { BoardRepository, NodeRepository } = await import("@/db/repositories");
const { useAuthStore } = await import("@/stores/authStore");
const { duplicateBoard } = await import("@/services/boardDuplicateService");

const SOURCE = "source";
const COPY = "copy";
const params = { sourceId: SOURCE, newId: COPY, titlePrefix: "複本：" };
const failed = { status: "failed" };

function signInAs(id: string | null) {
  useAuthStore.setState({
    user: id
      ? ({ id } as NonNullable<
          ReturnType<typeof useAuthStore.getState>["user"]
        >)
      : null,
  });
}

/** 依發生順序列出送出的請求。 */
let calls: string[] = [];
/** 指定的請求做完時切換使用者。 */
let switchUserAfter: string | null = null;
/** 指定的請求改成丟例外。 */
let throwAt: string | null = null;

async function request<T>(name: string, result: T): Promise<T> {
  calls.push(name);
  if (throwAt === name) {
    throw new Error(name);
  }
  await Promise.resolve();
  if (switchUserAfter === name) {
    signInAs("user-2");
  }
  return result;
}

const UNTIL_RPC = [
  `meta:${SOURCE}`,
  `sync:${SOURCE}`,
  `images:${SOURCE}`,
  "rpc",
];

describe("duplicateBoard", () => {
  beforeEach(async () => {
    calls = [];
    switchUserAfter = null;
    throwAt = null;
    await Promise.all(serenityDB.tables.map((table) => table.clear()));
    signInAs("user-1");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    mocks.renameBoardRemote.mockImplementation(() =>
      request("rename", undefined),
    );
    mocks.pullBoardMeta.mockImplementation((id: string) =>
      request(`meta:${id}`, { nodeOrder: ["n2", "n1"], updatedAt: 1 }),
    );
    mocks.pullWithConflictDetection.mockImplementation(async (id: string) => {
      await request(`sync:${id}`, undefined);
      if (id === COPY) {
        await NodeRepository.bulkPut(
          COPY,
          ["n1", "n2"].map((nodeId) => ({
            id: nodeId,
            type: "text",
            x: 0,
            y: 0,
            width: 280,
            height: 240,
            heightMode: "auto",
            color: null,
            contentMarkdown: nodeId,
          })),
        );
      }
    });
    mocks.syncImages.mockImplementation((id: string) =>
      request(`images:${id}`, undefined),
    );
    mocks.rpc.mockImplementation(() =>
      request("rpc", { data: 0, error: null }),
    );
    mocks.readBoard.mockImplementation((_table: string, columns: string) =>
      request(`read:${columns}`, {
        data: { id: COPY, title: "複本：A" },
        error: null,
      }),
    );
  });

  afterEach(() => {
    signInAs(null);
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("依序同步原本、上傳圖片、建立複本，再下載複本", async () => {
    mocks.rpc.mockImplementation(() =>
      request("rpc", { data: 2, error: null }),
    );

    await expect(duplicateBoard(params)).resolves.toEqual({
      status: "success",
      title: "複本：A",
      missingImages: 2,
    });

    expect(calls).toEqual([
      ...UNTIL_RPC,
      `sync:${COPY}`,
      `meta:${COPY}`,
      "read:title",
    ]);
    expect(mocks.syncImages).toHaveBeenCalledWith(SOURCE, {
      notifyOnFailure: false,
    });
    expect(mocks.rpc).toHaveBeenCalledWith("duplicate_board", {
      p_source_board_id: SOURCE,
      p_new_board_id: COPY,
      p_title_prefix: "複本：",
    });
    expect(mocks.readBoard).toHaveBeenCalledWith("boards", "title", COPY);
    await expect(BoardRepository.getById(COPY)).resolves.toMatchObject({
      nodeOrder: ["n2", "n1"],
      nodeCount: 2,
    });
  });

  it("離線時不送任何請求", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    await expect(
      duplicateBoard({ ...params, unconfirmedTitle: "A2" }),
    ).resolves.toEqual({ status: "offline" });
    expect(calls).toEqual([]);
  });

  it("沒登入時失敗，不送任何請求", async () => {
    signInAs(null);

    await expect(duplicateBoard(params)).resolves.toEqual(failed);
    expect(calls).toEqual([]);
  });

  it("有還沒確認的名稱時先補送，成功後通知呼叫端", async () => {
    const onTitleConfirmed = vi.fn(() => calls.push("confirmed"));

    await duplicateBoard({
      ...params,
      unconfirmedTitle: "A2",
      onTitleConfirmed,
    });

    expect(mocks.renameBoardRemote).toHaveBeenCalledWith(SOURCE, "A2");
    expect(calls.slice(0, 3)).toEqual([
      "rename",
      "confirmed",
      `meta:${SOURCE}`,
    ]);
  });

  it("補送名稱失敗時停止，不通知呼叫端", async () => {
    throwAt = "rename";
    const onTitleConfirmed = vi.fn();

    await expect(
      duplicateBoard({ ...params, unconfirmedTitle: "A2", onTitleConfirmed }),
    ).resolves.toEqual(failed);
    expect(onTitleConfirmed).not.toHaveBeenCalled();
    expect(calls).toEqual(["rename"]);
  });

  it("雲端沒有原本的白板時失敗，不拉取空的內容", async () => {
    mocks.pullBoardMeta.mockImplementation((id: string) =>
      request(`meta:${id}`, null),
    );

    await expect(duplicateBoard(params)).resolves.toEqual(failed);
    expect(calls).toEqual([`meta:${SOURCE}`]);
  });

  it.each(UNTIL_RPC.slice(0, 3))(
    "%s 丟出錯誤時失敗，不建立複本",
    async (step) => {
      throwAt = step;

      await expect(duplicateBoard(params)).resolves.toEqual(failed);
      expect(calls.at(-1)).toBe(step);
    },
  );

  describe("資料庫函式沒有回報成功", () => {
    const rpcError = () =>
      request("rpc", { data: null, error: { message: "fetch failed" } });

    it.each([
      ["回傳錯誤", () => mocks.rpc.mockImplementation(rpcError)],
      ["丟出例外", () => (throwAt = "rpc")],
    ])("%s，但查得到複本：當成功", async (_name, arrange) => {
      arrange();

      await expect(duplicateBoard(params)).resolves.toEqual({
        status: "success",
        title: "複本：A",
        missingImages: 0,
      });
      expect(mocks.readBoard).toHaveBeenCalledWith("boards", "id", COPY);
      expect(calls).toContain(`sync:${COPY}`);
    });

    it.each([
      ["查不到複本", async () => ({ data: null, error: null })],
      ["回查回傳錯誤", async () => ({ data: null, error: { message: "x" } })],
      ["回查丟出例外", () => Promise.reject(new Error("offline"))],
    ])("%s：失敗，不下載", async (_name, lookup) => {
      mocks.rpc.mockImplementation(rpcError);
      mocks.readBoard.mockImplementation(lookup);

      await expect(duplicateBoard(params)).resolves.toEqual(failed);
      expect(calls).toEqual(UNTIL_RPC);
    });

    it("期間換了使用者：失敗，不回查", async () => {
      mocks.rpc.mockImplementation(rpcError);
      switchUserAfter = "rpc";

      await expect(duplicateBoard(params)).resolves.toEqual(failed);
      expect(calls).toEqual(UNTIL_RPC);
    });
  });

  describe("建立複本之後的失敗不影響成功", () => {
    it("下載失敗時仍回傳雲端的名稱，不寫本機白板列", async () => {
      throwAt = `sync:${COPY}`;

      await expect(duplicateBoard(params)).resolves.toEqual({
        status: "success",
        title: "複本：A",
        missingImages: 0,
      });
      await expect(BoardRepository.getById(COPY)).resolves.toBeNull();
    });

    it("讀不到名稱時 title 是 null", async () => {
      throwAt = "read:title";

      await expect(duplicateBoard(params)).resolves.toEqual({
        status: "success",
        title: null,
        missingImages: 0,
      });
    });
  });

  describe("途中換了使用者", () => {
    it("補送名稱之後：不再送任何請求", async () => {
      switchUserAfter = "rename";

      await expect(
        duplicateBoard({ ...params, unconfirmedTitle: "A2" }),
      ).resolves.toEqual(failed);
      expect(calls).toEqual(["rename"]);
    });

    it.each([
      ["讀取原本白板（第 3 步）", 0],
      ["同步原本白板（第 4 步）", 1],
      ["上傳圖片（第 5 步）", 2],
    ])("%s之後：失敗，不再送任何請求", async (_name, index) => {
      switchUserAfter = UNTIL_RPC[index];

      await expect(duplicateBoard(params)).resolves.toEqual(failed);
      expect(calls).toEqual(UNTIL_RPC.slice(0, index + 1));
      expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it("建立複本（第 6 步）之後：仍算成功，但不下載", async () => {
      switchUserAfter = "rpc";

      await expect(duplicateBoard(params)).resolves.toEqual({
        status: "success",
        title: null,
        missingImages: 0,
      });
      expect(calls).toEqual(UNTIL_RPC);
      await expect(BoardRepository.getById(COPY)).resolves.toBeNull();
    });

    it("下載複本途中：不再送後面的請求", async () => {
      switchUserAfter = `sync:${COPY}`;

      await expect(duplicateBoard(params)).resolves.toEqual({
        status: "success",
        title: null,
        missingImages: 0,
      });
      expect(calls).toEqual([...UNTIL_RPC, `sync:${COPY}`]);
    });
  });
});
