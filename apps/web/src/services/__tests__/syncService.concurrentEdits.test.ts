import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Edge, ImageNode, TextNode } from "@/types/canvas";

type Row = Record<string, unknown> & { id: string };

/** 記憶體版的遠端：upsert 只覆蓋有帶的欄位，並像 sync_guard 一樣用伺服器時間寫 updated_at。 */
const remote = vi.hoisted(() => ({
  tables: {} as Record<string, Map<string, Record<string, unknown>>>,
  /** 每次請求送達時呼叫，用來在請求途中插入使用者操作。 */
  onRequest: null as
    | ((table: string, kind: string) => void | Promise<void>)
    | null,
  /** 伺服器時鐘比本機快多少毫秒。 */
  clockAhead: 0,
}));

vi.mock("@/lib/supabase", () => {
  /** 用 id 篩選時 id 會放進網址，實際的伺服器約 200 個就拒絕。 */
  const MAX_IDS_IN_URL = 200;
  /** 單次回傳的列數上限；實際是 1000，縮小讓測試快一點，程式不該依賴這個數字。 */
  const MAX_ROWS = 100;
  const uriTooLong = { data: null, error: { message: "URI too long" } };
  const rowsOf = (table: string) => (remote.tables[table] ??= new Map());
  const now = () => new Date(Date.now() + remote.clockAhead).toISOString();

  const request = (table: string, kind: string, run: () => unknown) => {
    let result: Promise<unknown> | null = null;
    const start = () =>
      (result ??= (async () => {
        const value = run();
        await remote.onRequest?.(table, kind);
        return value;
      })());
    return {
      then: (
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown,
      ) => start().then(resolve, reject),
    };
  };

  /** 群組的巢狀查詢會帶出成員，同樣有列數上限。 */
  const nestedMembers = (
    table: string,
    groupId: unknown,
  ): Record<string, unknown> =>
    table === "groups"
      ? {
          group_members: [...rowsOf("group_members").values()]
            .filter((member) => member.group_id === groupId)
            .slice(0, 1_000),
        }
      : {};

  const from = (table: string) => ({
    select: () => {
      const read = (filter: (row: Record<string, unknown>) => boolean) =>
        [...rowsOf(table).values()].filter(filter).map((row) => ({
          ...row,
          ...nestedMembers(table, row.id),
        }));
      return {
        eq: (column: string, value: unknown) => {
          const match = (row: Record<string, unknown>) => row[column] === value;
          const one = () =>
            request(table, "select", () => ({
              data: read(match)[0] ?? null,
              error: null,
            }));
          /** 超過單次上限的列會直接截掉，總數放在 count。 */
          const page = (after?: { column: string; value: unknown }) => ({
            gt: (key: string, last: unknown) =>
              page({ column: key, value: last }),
            order: (key: string) =>
              request(table, "select", () => {
                const rows = read(
                  (row) =>
                    match(row) &&
                    (!after || String(row[after.column]) > String(after.value)),
                ).sort((a, b) => (String(a[key]) < String(b[key]) ? -1 : 1));
                return {
                  data: rows.slice(0, MAX_ROWS),
                  count: rows.length,
                  error: null,
                };
              }),
          });
          return { ...page(), single: one, maybeSingle: one };
        },
        in: (column: string, values: unknown[]) =>
          request(table, "select", () =>
            values.length > MAX_IDS_IN_URL
              ? uriTooLong
              : {
                  data: read((row) => values.includes(row[column])),
                  error: null,
                },
          ),
      };
    },
    upsert: (payload: Row[]) => {
      const write = () => {
        const data = payload.map((row) => {
          const next = {
            deleted_at: null,
            ...rowsOf(table).get(row.id),
            ...row,
            updated_at: now(),
          };
          rowsOf(table).set(row.id, next);
          return { ...next };
        });
        return { data, error: null };
      };
      return {
        ...request(table, "upsert", write),
        select: () => request(table, "upsert", write),
      };
    },
    update: (patch: Record<string, unknown>) => {
      const write = (match: (row: Record<string, unknown>) => boolean) => {
        for (const [id, row] of rowsOf(table)) {
          if (match(row)) {
            rowsOf(table).set(id, { ...row, ...patch, updated_at: now() });
          }
        }
        return { data: null, error: null };
      };
      return {
        eq: (column: string, value: unknown) =>
          request(table, "update", () => write((row) => row[column] === value)),
        in: (column: string, values: unknown[]) =>
          request(table, "update", () =>
            values.length > MAX_IDS_IN_URL
              ? uriTooLong
              : write((row) => values.includes(row[column])),
          ),
      };
    },
  });

  return {
    supabase: {
      from,
      /** sync_group_members：把這些群組的成員整批換掉。 */
      rpc: async (
        _name: string,
        args: {
          p_group_ids: string[];
          p_members: { group_id: string; node_id: string }[];
        },
      ) => {
        const members = rowsOf("group_members");
        for (const [key, member] of members) {
          if (args.p_group_ids.includes(String(member.group_id))) {
            members.delete(key);
          }
        }
        for (const member of args.p_members) {
          members.set(`${member.group_id}:${member.node_id}`, { ...member });
        }
        return { error: null };
      },
      auth: {
        getSession: async () => ({ data: { session: null } }),
        onAuthStateChange: () => ({
          data: { subscription: { unsubscribe: () => undefined } },
        }),
      },
    },
  };
});

vi.mock("@/services/imageSyncService", () => ({
  imageSyncService: {
    syncImages: vi.fn().mockResolvedValue(undefined),
    pullImages: vi.fn().mockResolvedValue({ pendingCount: 0 }),
  },
}));

const { serenityDB } = await import("@/db/database");
const { NodeRepository } = await import("@/db/repositories");
const { changeTracker } = await import("@/db/changeTracker");
const { readPendingChanges } = await import("@/db/localWriteLock");
const { useAuthStore } = await import("@/stores/authStore");
const { flushCanvasPersistence, useCanvasStore } =
  await import("@/stores/canvasStore");
const { syncManager } = await import("@/services/syncManager");
const { syncService } = await import("@/services/syncService");

const BOARD = "board-1";
const OTHER_BOARD = "board-2";

function textNode(id: string, contentMarkdown: string): TextNode {
  return {
    id,
    type: "text",
    x: 0,
    y: 0,
    width: 280,
    height: 200,
    heightMode: "auto",
    color: null,
    contentMarkdown,
  };
}

function edgeBetween(id: string, fromNode: string, toNode: string): Edge {
  return {
    id,
    fromNode,
    toNode,
    fromAnchor: "right",
    toAnchor: "left",
    direction: "forward",
    label: "",
    lineStyle: "solid",
    color: null,
  };
}

const canvas = () => useCanvasStore.getState();
const textOnCanvas = (id: string) => {
  const node = canvas().nodes[id];
  return node?.type === "text" ? node.contentMarkdown : undefined;
};
const remoteNode = (id: string) => remote.tables.nodes?.get(id);
const remoteText = (id: string) =>
  (remoteNode(id)?.content as { content_markdown?: string } | undefined)
    ?.content_markdown;

function once(table: string, kind: string, action: () => void | Promise<void>) {
  remote.onRequest = async (requestTable, requestKind) => {
    if (requestTable === table && requestKind === kind) {
      remote.onRequest = null;
      await action();
    }
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等工作做完，但被鎖擋住時不要卡死；沒有鎖的話它會在時限內做完。 */
const settleOrBlocked = (work: Promise<unknown>) =>
  Promise.race([work, pause(100)]);

/** 模擬別的裝置改了卡片內容。 */
function editRemotely(id: string, text: string, at: number) {
  remote.tables.nodes?.set(id, {
    ...remoteNode(id),
    content: { content_markdown: text, height_mode: "auto" },
    updated_at: new Date(at).toISOString(),
  });
}

function setOnline(online: boolean) {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
}

/** 在白板 A 離線編輯後切到白板 B。 */
async function editOfflineThenSwitchBoard(edit: () => void) {
  syncManager.start(BOARD);
  setOnline(false);
  window.dispatchEvent(new Event("offline"));
  edit();
  await canvas().initFromDB(OTHER_BOARD);
  syncManager.stop();
}

/** 把畫布上的內容全部存到遠端，作為測試的起點。 */
async function sync() {
  await syncService.pullWithConflictDetection(BOARD);
}

describe("同步期間的編輯", () => {
  beforeEach(async () => {
    remote.onRequest = null;
    remote.clockAhead = 0;
    remote.tables = {
      boards: new Map(
        [BOARD, OTHER_BOARD].map((id) => [id, { id, node_order: [] }]),
      ),
    };
    await Promise.all(serenityDB.tables.map((table) => table.clear()));
    useAuthStore.setState({
      user: { id: "user-1" } as NonNullable<
        ReturnType<typeof useAuthStore.getState>["user"]
      >,
    });
    await canvas().initFromDB(BOARD);
  });

  afterEach(async () => {
    // 先讓延遲寫入落地，再登出，排定的推送就不會跑進下一個測試。
    await flushCanvasPersistence();
    useAuthStore.setState({ user: null });
    vi.restoreAllMocks();
  });

  it("拉取前剛新增的卡片，同步後仍在畫布、IndexedDB 和遠端", async () => {
    canvas().addNode(textNode("new", "剛新增"));

    await sync();

    expect(textOnCanvas("new")).toBe("剛新增");
    expect(await NodeRepository.getAllForBoard(BOARD)).toHaveLength(1);
    expect(remoteText("new")).toBe("剛新增");
  });

  it("推送途中繼續輸入的文字不會被較舊的版本蓋掉，下次同步會上傳", async () => {
    remote.clockAhead = 60_000;
    canvas().addNode(textNode("n", "開頭"));
    once("nodes", "upsert", () => {
      canvas().updateNodeContent("n", "開頭和後面");
    });

    await sync();

    expect(textOnCanvas("n")).toBe("開頭和後面");
    await sync();
    expect(textOnCanvas("n")).toBe("開頭和後面");
    expect(remoteText("n")).toBe("開頭和後面");
  });

  it("推送期間產生的 dirty flag 不會被一起清掉", async () => {
    canvas().addNode(textNode("n", "第一版"));
    once("nodes", "upsert", async () => {
      canvas().updateNodeContent("n", "第二版");
      await flushCanvasPersistence();
    });
    await flushCanvasPersistence();
    const changes = await changeTracker.getPendingChanges(BOARD);

    await syncService.pushPendingChanges(BOARD, changes);
    await changeTracker.clearChanges(BOARD, changes);

    const left = await changeTracker.getPendingChanges(BOARD);
    expect(left.map((change) => change.entityId)).toContain("n");
  });

  it("推送途中已寫進 IndexedDB 的編輯，不會因為伺服器時間較晚被丟棄", async () => {
    remote.clockAhead = 60_000;
    canvas().addNode(textNode("n", "第一版"));
    once("nodes", "upsert", async () => {
      canvas().updateNodeContent("n", "第二版");
      await flushCanvasPersistence();
    });
    await flushCanvasPersistence();
    const changes = await changeTracker.getPendingChanges(BOARD);
    await syncService.pushPendingChanges(BOARD, changes);
    await changeTracker.clearChanges(BOARD, changes);

    await sync();

    expect(textOnCanvas("n")).toBe("第二版");
    expect(remoteText("n")).toBe("第二版");
  });

  it("拉取途中新增、刪除卡片，合併後都維持使用者的操作", async () => {
    canvas().addNode(textNode("old", "要刪的"));
    await sync();
    once("nodes", "select", () => {
      canvas().deleteNode("old");
      canvas().addNode(textNode("new", "途中新增"));
    });

    await sync();

    expect(Object.keys(canvas().nodes)).toEqual(["new"]);
    expect(canvas().nodeOrder).toEqual(["new"]);
    await sync();
    expect(Object.keys(canvas().nodes)).toEqual(["new"]);
    expect(remoteNode("old")?.deleted_at).toEqual(expect.any(String));
  });

  it("有還沒落地的編輯時，遠端帶來的變更不會被當成本機編輯推回去", async () => {
    canvas().addNode(textNode("mine", "我的"));
    canvas().addNode(textNode("theirs", "別人的舊內容"));
    await sync();
    const row = remoteNode("theirs");
    remote.tables.nodes?.set("theirs", {
      ...row,
      content: { content_markdown: "別人的新內容", height_mode: "auto" },
      updated_at: new Date(Date.now() + 5_000).toISOString(),
    });
    const replaceNodes = NodeRepository.replaceAllForBoard;
    vi.spyOn(NodeRepository, "replaceAllForBoard").mockImplementationOnce(
      async (boardId, nodes) => {
        canvas().updateNodeContent("mine", "我改過");
        await replaceNodes.call(NodeRepository, boardId, nodes);
      },
    );

    await sync();
    canvas().updateNodeContent("mine", "我又改過");
    await flushCanvasPersistence();

    expect(textOnCanvas("theirs")).toBe("別人的新內容");
    const pending = await changeTracker.getPendingChanges(BOARD);
    expect(pending.map((change) => change.entityId)).toEqual(["mine"]);
  });

  it("刪除同步後復原，遠端的刪除標記會清掉", async () => {
    canvas().addNode(textNode("n", "要復原的"));
    await sync();
    canvas().deleteNode("n");
    await sync();
    expect(remoteNode("n")?.deleted_at).toEqual(expect.any(String));

    canvas().undo();
    await sync();

    expect(remoteNode("n")?.deleted_at).toBeNull();
    expect(textOnCanvas("n")).toBe("要復原的");
  });

  it("別的裝置在本機編輯之後才刪除時，以刪除為準", async () => {
    canvas().addNode(textNode("n", "內容"));
    await sync();
    canvas().updateNodeContent("n", "較早的編輯");
    await flushCanvasPersistence();
    remote.tables.nodes?.set("n", {
      ...remoteNode("n"),
      deleted_at: new Date(Date.now() + 5_000).toISOString(),
    });

    await sync();

    expect(remoteNode("n")?.deleted_at).toEqual(expect.any(String));
    expect(canvas().nodes.n).toBeUndefined();
  });

  it("別的裝置較晚的修改仍會覆蓋本機較早的修改", async () => {
    canvas().addNode(textNode("n", "內容"));
    await sync();
    canvas().updateNodeContent("n", "本機較早");
    await flushCanvasPersistence();
    remote.tables.nodes?.set("n", {
      ...remoteNode("n"),
      content: { content_markdown: "別的裝置較晚", height_mode: "auto" },
      updated_at: new Date(Date.now() + 5_000).toISOString(),
    });

    await sync();

    expect(textOnCanvas("n")).toBe("別的裝置較晚");
    expect(remoteText("n")).toBe("別的裝置較晚");
  });

  it("切換白板後，前一塊白板的變更仍會上傳", async () => {
    syncManager.start(BOARD);
    canvas().addNode(textNode("n", "切換前新增"));

    await canvas().initFromDB(OTHER_BOARD);
    syncManager.stop();
    syncManager.start(OTHER_BOARD);

    await vi.waitFor(() => expect(remoteText("n")).toBe("切換前新增"), {
      timeout: 4_000,
    });
    expect(remoteNode("n")?.board_id).toBe(BOARD);
    syncManager.stop();
  });

  it("登出後不再推送先前排定的變更", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const push = vi.spyOn(syncService, "pushPendingChanges");
      syncManager.schedulePush(BOARD);
      useAuthStore.setState({ user: null });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(push).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("一次同步數百張卡片的新增和刪除都能完成", async () => {
    const ids = Array.from({ length: 250 }, (_, index) => `n${index}`);
    useCanvasStore.setState({
      nodes: Object.fromEntries(ids.map((id) => [id, textNode(id, id)])),
      nodeOrder: ids,
    });
    await sync();
    expect(remote.tables.nodes?.size).toBe(250);

    useCanvasStore.setState({ nodes: {}, nodeOrder: [] });
    await sync();

    const alive = [...(remote.tables.nodes?.values() ?? [])].filter(
      (row) => row.deleted_at === null,
    );
    expect(alive).toHaveLength(0);
    expect(await changeTracker.getPendingChanges(BOARD)).toEqual([]);
  });

  it("自動量到的高度只存在本機，之後的拉取不會把高度改回去", async () => {
    canvas().addNode(textNode("n", "內容"));
    await sync();

    canvas().previewNodeSize("n", 280, 260);
    await flushCanvasPersistence();

    expect(await changeTracker.getPendingChanges(BOARD)).toEqual([]);
    await sync();
    await sync();
    expect(canvas().nodes.n?.height).toBe(260);
    const [stored] = await NodeRepository.getAllForBoard(BOARD);
    expect(stored?.height).toBe(260);
  });

  it("編輯文字後量到的高度會跟著文字一起上傳", async () => {
    canvas().addNode(textNode("n", "內容"));
    await sync();
    canvas().updateNodeContent("n", "變長的內容");
    canvas().previewNodeSize("n", 280, 260);

    await sync();

    expect(remoteText("n")).toBe("變長的內容");
    expect(remoteNode("n")?.height).toBe(260);
  });

  it("只是打開白板量高度，不會讓別的裝置刪掉的卡片復活", async () => {
    canvas().addNode(textNode("n", "內容"));
    await sync();
    remote.tables.nodes?.set("n", {
      ...remoteNode("n"),
      deleted_at: new Date().toISOString(),
    });
    await pause(5);
    await canvas().initFromDB(BOARD);
    canvas().previewNodeSize("n", 280, 260);

    await sync();

    expect(remoteNode("n")?.deleted_at).toEqual(expect.any(String));
    expect(canvas().nodes.n).toBeUndefined();
  });

  it("只是打開白板量高度，不會用舊內容蓋掉別的裝置的修改", async () => {
    canvas().addNode(textNode("n", "舊內容"));
    await sync();
    await sync();
    editRemotely("n", "別的裝置的新內容", Date.now() + 1);
    await pause(20);
    await canvas().initFromDB(BOARD);
    canvas().previewNodeSize("n", 280, 260);

    await sync();

    expect(textOnCanvas("n")).toBe("別的裝置的新內容");
    expect(remoteText("n")).toBe("別的裝置的新內容");
  });

  it("同一塊白板重新載入不算編輯：不會清掉雲端的順序，也不會讓刪掉的卡片復活", async () => {
    canvas().addNode(textNode("a", "一"));
    canvas().addNode(textNode("b", "二"));
    await sync();
    const boardBefore = { ...remote.tables.boards?.get(BOARD) };
    remote.tables.nodes?.set("b", {
      ...remoteNode("b"),
      deleted_at: new Date().toISOString(),
    });
    await pause(5);

    await canvas().initFromDB(BOARD);
    await flushCanvasPersistence();

    expect(await changeTracker.getPendingChanges(BOARD)).toEqual([]);
    await sync();
    expect(remoteNode("b")?.deleted_at).toEqual(expect.any(String));
    expect(Object.keys(canvas().nodes)).toEqual(["a"]);
    expect(remote.tables.boards?.get(BOARD)).toEqual(boardBefore);
  });

  it("重新載入失敗時，不會把畫布上的卡片當成被使用者刪除", async () => {
    canvas().addNode(textNode("n", "內容"));
    await sync();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(NodeRepository, "getByBoardId").mockRejectedValueOnce(
      new Error("讀取失敗"),
    );

    await canvas().initFromDB(BOARD);
    await sync();

    expect(remoteNode("n")?.deleted_at).toBeNull();
    expect(textOnCanvas("n")).toBe("內容");
  });

  it("合併途中量到高度，仍採用遠端的修改和刪除，也不會產生待上傳的變更", async () => {
    canvas().addNode(textNode("edited", "舊內容"));
    canvas().addNode(textNode("deleted", "會被刪掉"));
    await sync();
    await sync();
    editRemotely("edited", "遠端的新內容", Date.now() + 5_000);
    remote.tables.nodes?.set("deleted", {
      ...remoteNode("deleted"),
      deleted_at: new Date().toISOString(),
    });
    const replaceNodes = NodeRepository.replaceAllForBoard;
    vi.spyOn(NodeRepository, "replaceAllForBoard").mockImplementationOnce(
      async (boardId, nodes) => {
        canvas().previewNodeSize("edited", 280, 260);
        canvas().previewNodeSize("deleted", 280, 260);
        await replaceNodes.call(NodeRepository, boardId, nodes);
      },
    );

    await sync();
    await flushCanvasPersistence();

    expect(Object.keys(canvas().nodes)).toEqual(["edited"]);
    expect(textOnCanvas("edited")).toBe("遠端的新內容");
    expect(canvas().nodes.edited?.height).toBe(260);
    const stored = await NodeRepository.getAllForBoard(BOARD);
    expect(stored.map((node) => [node.id, node.height])).toEqual([
      ["edited", 260],
    ]);
    expect(await changeTracker.getPendingChanges(BOARD)).toEqual([]);
  });

  it("合併寫入途中的編輯，畫布和 IndexedDB 都保留使用者的版本", async () => {
    canvas().addNode(textNode("n", "內容"));
    await sync();
    const replaceNodes = NodeRepository.replaceAllForBoard;
    vi.spyOn(NodeRepository, "replaceAllForBoard").mockImplementationOnce(
      async (boardId, nodes) => {
        canvas().updateNodeContent("n", "合併途中的編輯");
        await settleOrBlocked(flushCanvasPersistence());
        await replaceNodes.call(NodeRepository, boardId, nodes);
      },
    );

    await sync();
    expect(textOnCanvas("n")).toBe("合併途中的編輯");
    await flushCanvasPersistence();

    const [stored] = await NodeRepository.getAllForBoard(BOARD);
    expect(stored).toMatchObject({ contentMarkdown: "合併途中的編輯" });
  });

  it("合併寫入途中新增的卡片會留在畫布，之後會上傳", async () => {
    canvas().addNode(textNode("old", "原本的"));
    await sync();
    const replaceNodes = NodeRepository.replaceAllForBoard;
    vi.spyOn(NodeRepository, "replaceAllForBoard").mockImplementationOnce(
      async (boardId, nodes) => {
        canvas().addNode(textNode("new", "合併途中新增"));
        await replaceNodes.call(NodeRepository, boardId, nodes);
      },
    );

    await sync();
    expect(textOnCanvas("new")).toBe("合併途中新增");

    await sync();
    expect(textOnCanvas("new")).toBe("合併途中新增");
    expect(remoteText("new")).toBe("合併途中新增");
  });

  it("拉取途中排定的推送會等合併結束，剛推送的卡片不會消失", async () => {
    canvas().addNode(textNode("old", "原本的"));
    await sync();
    let push: Promise<void> | undefined;
    once("nodes", "select", async () => {
      canvas().addNode(textNode("new", "途中新增"));
      await flushCanvasPersistence();
      push = (async () => {
        const changes = await changeTracker.getPendingChanges(BOARD);
        await syncService.pushPendingChanges(BOARD, changes);
        await changeTracker.clearChanges(BOARD, changes);
      })();
      await settleOrBlocked(push);
    });

    await sync();
    await push;

    expect(textOnCanvas("new")).toBe("途中新增");
    expect(remoteText("new")).toBe("途中新增");
  });

  it("拉取途中建立的群組，合併後仍在畫布上", async () => {
    canvas().addNode(textNode("a", "一"));
    canvas().addNode(textNode("b", "二"));
    await sync();
    once("nodes", "select", async () => {
      canvas().createGroup(["a", "b"]);
      await flushCanvasPersistence();
    });
    // 第一次拉取時沒有待推送的變更，群組要等下一次同步才上傳。
    const hasPending = vi
      .spyOn(changeTracker, "hasPendingChanges")
      .mockResolvedValueOnce(false);

    await sync();

    expect(hasPending).toHaveBeenCalled();
    expect(Object.values(canvas().groups).map((g) => g.nodeIds)).toEqual([
      ["a", "b"],
    ]);
  });

  it("離線時編輯後切到別的白板，恢復連線會補送", async () => {
    await editOfflineThenSwitchBoard(() =>
      canvas().addNode(textNode("n", "離線新增")),
    );
    syncManager.start(OTHER_BOARD);

    setOnline(true);
    window.dispatchEvent(new Event("online"));

    await vi.waitFor(() => expect(remoteText("n")).toBe("離線新增"));
    syncManager.stop();
  });

  it("沒開著白板時恢復連線，下次打開任何白板會補送", async () => {
    await editOfflineThenSwitchBoard(() =>
      canvas().addNode(textNode("n", "離線新增")),
    );

    setOnline(true);
    syncManager.start(OTHER_BOARD);

    await vi.waitFor(() => expect(remoteText("n")).toBe("離線新增"));
    syncManager.stop();
  });

  it("補送離線編輯時，不會蓋掉別的裝置較晚的修改", async () => {
    canvas().addNode(textNode("n", "原始"));
    await sync();
    await sync();
    await editOfflineThenSwitchBoard(() =>
      canvas().updateNodeContent("n", "離線時較早的編輯"),
    );
    syncManager.start(OTHER_BOARD);
    editRemotely("n", "別的裝置較晚", Date.now() + 5_000);

    setOnline(true);
    window.dispatchEvent(new Event("online"));

    await vi.waitFor(async () =>
      expect(await changeTracker.getPendingChanges(BOARD)).toEqual([]),
    );
    await pause(2_200);
    expect(remoteText("n")).toBe("別的裝置較晚");
    syncManager.stop();
  });

  it("超過伺服器單次上限的白板會完整下載，本機卡片不會被移除", async () => {
    const ids = Array.from({ length: 230 }, (_, index) => `n${index}`);
    remote.tables.nodes = new Map(
      ids.map((id) => [
        id,
        {
          id,
          board_id: BOARD,
          type: "text",
          x: 0,
          y: 0,
          width: 280,
          height: 240,
          color: null,
          content: { content_markdown: id, height_mode: "auto" },
          updated_at: new Date().toISOString(),
          deleted_at: null,
        },
      ]),
    );

    await sync();
    await sync();

    expect(Object.keys(canvas().nodes)).toHaveLength(230);
    expect(await NodeRepository.getAllForBoard(BOARD)).toHaveLength(230);
  });

  it("成員超過單次上限的群組會完整下載", async () => {
    const memberIds = Array.from({ length: 1_200 }, (_, index) => `n${index}`);
    remote.tables.group_members = new Map(
      memberIds.map((id) => [id, { group_id: "g", node_id: id }]),
    );
    remote.tables.groups = new Map([
      [
        "g",
        {
          id: "g",
          board_id: BOARD,
          label: "群組",
          color: null,
        },
      ],
    ]);

    await sync();

    expect(canvas().groups.g?.nodeIds).toHaveLength(1_200);
  });

  it("本機刪除之後別的裝置才修改：留下對方的修改和連線，沒人改過的照樣刪除", async () => {
    for (const id of ["edited", "deleted", "other"]) {
      canvas().addNode(textNode(id, id));
    }
    canvas().addEdge(edgeBetween("kept-edge", "edited", "other"));
    canvas().addEdge(edgeBetween("gone-edge", "edited", "deleted"));
    await sync();
    canvas().deleteNode("edited");
    canvas().deleteNode("deleted");
    await flushCanvasPersistence();
    editRemotely("edited", "別的裝置較晚改的", Date.now() + 5_000);

    await sync();

    expect(Object.keys(canvas().nodes).sort()).toEqual(["edited", "other"]);
    expect(textOnCanvas("edited")).toBe("別的裝置較晚改的");
    expect(remoteNode("edited")?.deleted_at).toBeNull();
    expect(remoteNode("deleted")?.deleted_at).toEqual(expect.any(String));
    expect(Object.keys(canvas().edges)).toEqual(["kept-edge"]);
    expect(await changeTracker.getPendingChanges(BOARD)).toEqual([]);
  });

  it("別的裝置先修改、本機較晚才刪除時，以刪除為準", async () => {
    canvas().addNode(textNode("n", "內容"));
    await sync();
    editRemotely("n", "別的裝置較早改的", Date.now());
    await pause(20);
    canvas().deleteNode("n");

    await sync();

    expect(remoteNode("n")?.deleted_at).toEqual(expect.any(String));
    expect(canvas().nodes.n).toBeUndefined();
  });

  it("伺服器時鐘較快時，刪除自己剛上傳的卡片仍然有效", async () => {
    remote.clockAhead = 60_000;
    canvas().addNode(textNode("n", "內容"));
    canvas().addNode(textNode("m", "刪除、復原、再刪除"));
    await sync();
    canvas().deleteNode("n");
    canvas().deleteNode("m");
    await flushCanvasPersistence();
    canvas().undo();
    await flushCanvasPersistence();
    canvas().deleteNode("m");

    await sync();

    expect(remoteNode("n")?.deleted_at).toEqual(expect.any(String));
    expect(remoteNode("m")?.deleted_at).toEqual(expect.any(String));
    expect(canvas().nodes).toEqual({});
  });

  it("上傳途中刪除的卡片，不會因為自己剛上傳的版本較新而留下", async () => {
    remote.clockAhead = 60_000;
    canvas().addNode(textNode("n", "內容"));
    once("nodes", "upsert", async () => {
      canvas().deleteNode("n");
      await flushCanvasPersistence();
    });

    await sync();
    await sync();

    expect(remoteNode("n")?.deleted_at).toEqual(expect.any(String));
    expect(canvas().nodes.n).toBeUndefined();
  });

  it("清空畫布時只留下別的裝置較晚改過的圖片卡片和它的圖片檔", async () => {
    const image: ImageNode = {
      id: "img",
      type: "image",
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      heightMode: "fixed",
      color: null,
      content: "",
      asset_id: "asset-1",
    };
    for (const n of [1, 2]) {
      canvas().addFile({
        id: `file-${n}`,
        asset_id: `asset-${n}`,
        mime_type: "image/png",
        original_width: 320,
        original_height: 240,
        byte_size: 10,
        created_at: Date.now(),
      });
    }
    canvas().addNode(image);
    await sync();
    canvas().clearCanvas();
    await flushCanvasPersistence();
    remote.tables.nodes?.set("img", {
      ...remoteNode("img"),
      x: 500,
      updated_at: new Date(Date.now() + 5_000).toISOString(),
    });

    await sync();

    expect(canvas().nodes.img?.x).toBe(500);
    expect(remote.tables.files?.get("file-1")?.deleted_at).toBeNull();
    expect(remote.tables.files?.get("file-2")?.deleted_at).toEqual(
      expect.any(String),
    );
    expect(Object.keys(canvas().files)).toEqual(["file-1"]);
  });

  it("相隔很久的刪除各自記錄時間，較早的刪除不會壓過之後的修改", async () => {
    canvas().addNode(textNode("early", "先刪的"));
    canvas().addNode(textNode("late", "後刪的"));
    await sync();
    canvas().deleteNode("early");
    canvas().deleteNode("late");
    await flushCanvasPersistence();
    // 把其中一張改成一分鐘前就刪了。
    await serenityDB.dirtyChanges
      .where("boardId")
      .equals(BOARD)
      .modify((record) => {
        if (record.entityId === "early") {
          record.dirtyAt -= 60_000;
        }
      });

    await sync();

    const deletedAt = (id: string) =>
      new Date(String(remoteNode(id)?.deleted_at)).getTime();
    expect(deletedAt("late") - deletedAt("early")).toBeGreaterThan(50_000);
  });

  it("因別的裝置較晚改過而留下的卡片，仍屬於原本的群組", async () => {
    for (const id of ["a", "b", "c"]) {
      canvas().addNode(textNode(id, id));
    }
    canvas().createGroup(["a", "b", "c"]);
    await sync();
    canvas().deleteNode("a");
    await flushCanvasPersistence();
    editRemotely("a", "別的裝置較晚改的", Date.now() + 5_000);

    await sync();

    const [group] = Object.values(canvas().groups);
    expect([...(group?.nodeIds ?? [])].sort()).toEqual(["a", "b", "c"]);
  });

  it("卡片確定刪除時，別的裝置改過的連線也一起刪除，不留下懸空的連線", async () => {
    canvas().addNode(textNode("a", "一"));
    canvas().addNode(textNode("b", "二"));
    canvas().addEdge(edgeBetween("e", "a", "b"));
    await sync();
    canvas().deleteNode("a");
    await flushCanvasPersistence();
    remote.tables.edges?.set("e", {
      ...remote.tables.edges.get("e"),
      label: "別的裝置較晚改的",
      updated_at: new Date(Date.now() + 5_000).toISOString(),
    });

    await sync();

    expect(remote.tables.edges?.get("e")?.deleted_at).toEqual(
      expect.any(String),
    );
    expect(canvas().edges).toEqual({});
  });

  it("刪除標記寫到一半時推送，留下的卡片不會失去連線", async () => {
    canvas().addNode(textNode("a", "一"));
    canvas().addNode(textNode("b", "二"));
    canvas().addEdge(edgeBetween("e", "a", "b"));
    await sync();
    canvas().deleteNode("a");
    editRemotely("a", "別的裝置較晚改的", Date.now() + 5_000);
    let push: Promise<void> | undefined;
    const deleteNodes = NodeRepository.bulkDelete;
    vi.spyOn(NodeRepository, "bulkDelete").mockImplementationOnce(
      async (ids) => {
        await deleteNodes.call(NodeRepository, ids);
        push = (async () => {
          const changes = await readPendingChanges(BOARD);
          await syncService.pushPendingChanges(BOARD, changes);
          await changeTracker.clearChanges(BOARD, changes);
        })();
        await settleOrBlocked(push);
      },
    );

    await flushCanvasPersistence();
    await push;
    await sync();

    expect(Object.keys(canvas().nodes).sort()).toEqual(["a", "b"]);
    expect(Object.keys(canvas().edges)).toEqual(["e"]);
  });

  it("留下的卡片還沒下載回來時又改了群組，也不會被移出群組", async () => {
    for (const id of ["a", "b", "c", "d"]) {
      canvas().addNode(textNode(id, id));
    }
    canvas().createGroup(["a", "b", "c", "d"]);
    await sync();
    canvas().deleteNode("a");
    canvas().deleteNode("d");
    await flushCanvasPersistence();
    editRemotely("a", "別的裝置較晚改的", Date.now() + 5_000);
    const push = async () => {
      const changes = await readPendingChanges(BOARD);
      await syncService.pushPendingChanges(BOARD, changes);
      await changeTracker.clearChanges(BOARD, changes);
    };
    await push();

    const [groupId] = Object.keys(canvas().groups);
    canvas().updateGroup(groupId ?? "", { label: "改名" });
    await flushCanvasPersistence();
    await push();
    await sync();

    const [group] = Object.values(canvas().groups);
    expect(group?.label).toBe("改名");
    expect([...(group?.nodeIds ?? [])].sort()).toEqual(["a", "b", "c"]);
  });

  it("使用者把卡片移出群組時照常移出", async () => {
    for (const id of ["a", "b", "c"]) {
      canvas().addNode(textNode(id, id));
    }
    canvas().createGroup(["a", "b", "c"]);
    await sync();
    const [groupId] = Object.keys(canvas().groups);
    canvas().updateGroup(groupId ?? "", { nodeIds: ["b", "c"] });

    await sync();

    const [group] = Object.values(canvas().groups);
    expect([...(group?.nodeIds ?? [])].sort()).toEqual(["b", "c"]);
  });

  it("端點卡片已在別的裝置刪掉時，較晚改過的連線不會復活", async () => {
    canvas().addNode(textNode("a", "一"));
    canvas().addNode(textNode("b", "二"));
    canvas().addEdge(edgeBetween("e", "a", "b"));
    await sync();
    const deletedAt = new Date().toISOString();
    remote.tables.nodes?.set("a", {
      ...remoteNode("a"),
      deleted_at: deletedAt,
    });
    remote.tables.edges?.set("e", {
      ...remote.tables.edges.get("e"),
      deleted_at: deletedAt,
    });
    await pause(5);
    canvas().updateEdge("e", { label: "較晚改的" });

    await sync();

    expect(remote.tables.edges?.get("e")?.deleted_at).toBe(deletedAt);
    expect(canvas().edges).toEqual({});
  });
});
