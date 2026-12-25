import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import type { FileRecord, ImageNode } from "@/types/canvas";

const mocks = vi.hoisted(() => ({
  pull: vi.fn(),
  upload: vi.fn(),
  updateRemotePath: vi.fn(),
  getImageAssetBlob: vi.fn(),
  retry: vi.fn(),
}));

vi.mock("@/services/syncService", () => ({
  syncService: { pullWithConflictDetection: mocks.pull, fullSync: mocks.pull },
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    storage: { from: () => ({ upload: mocks.upload }) },
    from: () => ({
      update: (patch: { image_path: string }) => ({
        eq: (_boardColumn: string, boardId: string) => ({
          eq: (_assetColumn: string, assetId: string) =>
            mocks.updateRemotePath(boardId, assetId, patch.image_path),
        }),
      }),
    }),
  },
}));

vi.mock("@/features/canvas/images/imageAssetStorage", () => ({
  getImageAssetBlob: mocks.getImageAssetBlob,
  hasImageAsset: vi.fn().mockResolvedValue(true),
  saveImageAsset: vi.fn(),
}));

// 預設不重試；要測重試的測試再換回真的實作。
vi.mock("@/lib/retryWithBackoff", () => ({ retryWithBackoff: mocks.retry }));

const { serenityDB } = await import("@/db/database");
const { FileRepository, NodeRepository } = await import("@/db/repositories");
const { useAuthStore } = await import("@/stores/authStore");
const { useSyncNoticeStore } = await import("@/stores/syncNoticeStore");
const { useSyncStatusStore } = await import("@/stores/syncStatusStore");
const { imageSyncService } = await import("@/services/imageSyncService");
const { syncManager } = await import("@/services/syncManager");

const BOARD = "copy";
const SOURCE = "source";
const ASSET = "asset-1";
const PATH = `user-1/${ASSET}`;

const imageNode: ImageNode = {
  id: "image-1",
  type: "image",
  x: 0,
  y: 0,
  width: 320,
  height: 220,
  heightMode: "fixed",
  color: null,
  content: "",
  asset_id: ASSET,
};

function fileRecord(id: string, imagePath: string | null): FileRecord {
  return {
    id,
    asset_id: ASSET,
    mime_type: "image/webp",
    original_width: 10,
    original_height: 10,
    byte_size: 10,
    created_at: 1,
    updatedAt: 1,
    image_path: imagePath,
  };
}

function signInAs(id: string | null) {
  useAuthStore.setState({
    user: id
      ? ({ id } as NonNullable<
          ReturnType<typeof useAuthStore.getState>["user"]
        >)
      : null,
  });
}

function setOnline(online: boolean) {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
}

/** 只假造 setTimeout，IndexedDB 照常運作；讓已經開始的工作做完。 */
const settle = () => vi.advanceTimersByTimeAsync(0).then(flushIndexedDb);
async function flushIndexedDb() {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

describe("打開白板時補傳缺的圖", () => {
  let syncImages: MockInstance<typeof imageSyncService.syncImages>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.pull.mockReset().mockResolvedValue(undefined);
    mocks.upload.mockReset().mockResolvedValue({ error: null });
    mocks.updateRemotePath.mockReset().mockResolvedValue({ error: null });
    mocks.getImageAssetBlob
      .mockReset()
      .mockResolvedValue(new Blob(["x"], { type: "image/webp" }));
    mocks.retry
      .mockReset()
      .mockImplementation((task: () => Promise<unknown>) => task());
    syncImages = vi.spyOn(imageSyncService, "syncImages");

    await Promise.all(serenityDB.tables.map((table) => table.clear()));
    await NodeRepository.bulkPut(BOARD, [imageNode]);
    useSyncNoticeStore.getState().dismissWarning();
    signInAs("user-1");
    setOnline(true);
  });

  afterEach(async () => {
    syncManager.stop();
    await settle();
    signInAs(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("檔案紀錄沒有路徑時上傳一次並記下路徑，即使別塊白板已有路徑", async () => {
    await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
    await FileRepository.bulkPut(SOURCE, [fileRecord("file-source", PATH)]);

    syncManager.start(BOARD);
    await advance(500);

    expect(syncImages).toHaveBeenCalledExactlyOnceWith(BOARD, {
      notifyOnFailure: false,
      onlyRecorded: true,
    });
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(mocks.upload.mock.calls[0][0]).toBe(PATH);
    expect(mocks.updateRemotePath).toHaveBeenCalledExactlyOnceWith(
      BOARD,
      ASSET,
      PATH,
    );
    const [file] = await FileRepository.getAllForBoard(BOARD);
    expect(file.image_path).toBe(PATH);
  });

  it("這塊白板沒有檔案紀錄時不上傳", async () => {
    await FileRepository.bulkPut(SOURCE, [fileRecord("file-source", null)]);

    syncManager.start(BOARD);
    await advance(500);

    expect(syncImages).toHaveBeenCalledTimes(1);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it.each([
    ["換了使用者", "user-2"],
    ["登出", null],
  ])("拉取期間%s時不上傳", async (_name, nextUser) => {
    await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
    mocks.pull.mockImplementation(async () => signInAs(nextUser));

    syncManager.start(BOARD);
    await advance(500);

    expect(mocks.pull).toHaveBeenCalledTimes(1);
    expect(syncImages).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("之後的定期拉取不再補傳，重新打開才再補一次", async () => {
    syncManager.start(BOARD);
    await advance(500);
    await advance(30_500);

    expect(mocks.pull).toHaveBeenCalledTimes(2);
    expect(syncImages).toHaveBeenCalledTimes(1);

    syncManager.start(BOARD);
    await advance(500);
    expect(syncImages).toHaveBeenCalledTimes(2);
  });

  it("第一次拉取失敗時，等到拉取成功才補傳", async () => {
    mocks.pull.mockRejectedValueOnce(new Error("network"));

    syncManager.start(BOARD);
    await advance(500);
    expect(syncImages).not.toHaveBeenCalled();

    await advance(30_500);
    expect(syncImages).toHaveBeenCalledTimes(1);
  });

  it("拉取完成前已關閉白板時不補傳", async () => {
    mocks.pull.mockImplementation(async () => syncManager.stop());

    syncManager.start(BOARD);
    await advance(500);

    expect(mocks.pull).toHaveBeenCalledTimes(1);
    expect(syncImages).not.toHaveBeenCalled();
  });

  it("離線時打開，恢復連線後補傳一次", async () => {
    await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
    setOnline(false);
    syncManager.start(BOARD);
    await advance(500);
    expect(syncImages).not.toHaveBeenCalled();

    setOnline(true);
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(syncImages).toHaveBeenCalledTimes(1);
    expect(mocks.upload).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("online"));
    await settle();
    expect(syncImages).toHaveBeenCalledTimes(1);
  });

  it("恢復連線的同步期間換了使用者時不上傳", async () => {
    await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
    setOnline(false);
    syncManager.start(BOARD);
    mocks.pull.mockImplementation(async () => signInAs("user-2"));

    setOnline(true);
    window.dispatchEvent(new Event("online"));
    await settle();

    expect(mocks.pull).toHaveBeenCalledTimes(1);
    expect(syncImages).not.toHaveBeenCalled();
  });

  it("補傳失敗不跳提示；推送後的上傳失敗照舊提示", async () => {
    await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
    mocks.upload.mockResolvedValue({ error: new Error("storage") });

    syncManager.start(BOARD);
    await advance(500);
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(useSyncNoticeStore.getState().warningMessage).toBeNull();

    await imageSyncService.syncImages(BOARD);
    expect(useSyncNoticeStore.getState().warningMessage).not.toBeNull();
  });

  describe("上傳途中換帳號", () => {
    /** 比一批的上限（5 張）多，才會有第二批。 */
    const ASSETS = Array.from({ length: 7 }, (_, i) => `batch-${i}`);
    const FIRST_BATCH_PATHS = ASSETS.slice(0, 5).map((id) => `user-1/${id}`);
    const uploadedPaths = () => mocks.upload.mock.calls.map(([path]) => path);

    async function useRealRetry() {
      const actual = await vi.importActual<
        typeof import("@/lib/retryWithBackoff")
      >("@/lib/retryWithBackoff");
      mocks.retry.mockImplementation(actual.retryWithBackoff);
    }

    async function expectNothingRecorded() {
      expect(mocks.updateRemotePath).not.toHaveBeenCalled();
      const files = await FileRepository.getAllForBoard(BOARD);
      expect(files.length).toBeGreaterThan(0);
      expect(files.every((file) => file.image_path === null)).toBe(true);
      expect(useSyncNoticeStore.getState().warningMessage).toBeNull();
    }

    /** 要在換帳號之前呼叫，reject 才一定有人接。 */
    async function expectStopped(syncing: Promise<void>) {
      await expect(syncing).rejects.toThrow("signed-in user changed");
      expect(useSyncStatusStore.getState().state).toBe("idle");
      expect(useSyncStatusStore.getState().progress).toBeUndefined();
    }

    async function seedBatch() {
      await serenityDB.nodes.clear();
      await NodeRepository.bulkPut(
        BOARD,
        ASSETS.map((id) => ({ ...imageNode, id: `node-${id}`, asset_id: id })),
      );
      await FileRepository.bulkPut(
        BOARD,
        ASSETS.map((id) => ({
          ...fileRecord(`file-${id}`, null),
          asset_id: id,
        })),
      );
    }

    it.each([
      ["換了使用者，已送出的成功", "user-2", null],
      ["換了使用者，已送出的失敗", "user-2", new Error("storage")],
      ["登出，已送出的成功", null, null],
      ["登出，已送出的失敗", null, new Error("storage")],
    ])(
      "第一批進行中%s：不再上傳也不寫紀錄，最後 reject",
      async (_name, nextUser, error) => {
        await seedBatch();
        let finishUploads = () => {};
        const uploadsFinished = new Promise<void>((resolve) => {
          finishUploads = resolve;
        });
        mocks.upload.mockImplementation(() =>
          uploadsFinished.then(() => ({ error })),
        );

        const syncing = imageSyncService.syncImages(BOARD);
        await settle();
        expect(uploadedPaths().sort()).toEqual(FIRST_BATCH_PATHS);

        const stopped = expectStopped(syncing);
        signInAs(nextUser);
        finishUploads();
        await stopped;

        expect(uploadedPaths().sort()).toEqual(FIRST_BATCH_PATHS);
        await expectNothingRecorded();
      },
    );

    it("換了使用者又換回來：略過的圖沒上傳，仍然 reject", async () => {
      await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
      mocks.getImageAssetBlob.mockImplementation(async () => {
        signInAs("user-2");
        return new Blob(["x"]);
      });
      // 上傳那一步因換帳號略過，之後才換回來。
      mocks.retry.mockImplementation(async (task: () => Promise<unknown>) => {
        await task();
        signInAs("user-1");
      });

      await expectStopped(imageSyncService.syncImages(BOARD));

      expect(mocks.upload).not.toHaveBeenCalled();
      await expectNothingRecorded();
    });

    it("讀取圖片期間換了使用者時不上傳", async () => {
      await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
      mocks.getImageAssetBlob.mockImplementation(async () => {
        signInAs("user-2");
        return new Blob(["x"]);
      });

      await expectStopped(imageSyncService.syncImages(BOARD));

      expect(mocks.getImageAssetBlob).toHaveBeenCalledTimes(1);
      expect(mocks.upload).not.toHaveBeenCalled();
      await expectNothingRecorded();
    });

    it.each([
      ["換了使用者", "user-2"],
      ["登出", null],
    ])(
      "上傳失敗、重試之前%s：不再重試，最後 reject",
      async (_name, nextUser) => {
        await useRealRetry();
        await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
        mocks.upload.mockResolvedValue({ error: new Error("storage") });

        const syncing = imageSyncService.syncImages(BOARD);
        await settle();
        expect(uploadedPaths()).toEqual([PATH]);

        const stopped = expectStopped(syncing);
        signInAs(nextUser);
        await advance(10_000);
        await stopped;

        expect(uploadedPaths()).toEqual([PATH]);
        await expectNothingRecorded();
      },
    );

    it("沒換帳號時照常重試並記下路徑", async () => {
      await useRealRetry();
      await FileRepository.bulkPut(BOARD, [fileRecord("file-copy", null)]);
      mocks.upload.mockResolvedValueOnce({ error: new Error("storage") });

      const syncing = imageSyncService.syncImages(BOARD);
      await settle();
      await advance(1_000);
      await syncing;

      expect(uploadedPaths()).toEqual([PATH, PATH]);
      const [file] = await FileRepository.getAllForBoard(BOARD);
      expect(file.image_path).toBe(PATH);
    });
  });

  it("沒登入時，有圖片才報錯", async () => {
    signInAs(null);
    await expect(imageSyncService.syncImages(BOARD)).rejects.toThrow(
      "requires authenticated user",
    );
    await expect(imageSyncService.syncImages(SOURCE)).resolves.toBeUndefined();
    expect(mocks.upload).not.toHaveBeenCalled();
  });
});
