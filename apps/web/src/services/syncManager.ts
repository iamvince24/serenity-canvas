import { changeTracker } from "@/db/changeTracker";
import { readPendingChanges } from "@/db/localWriteLock";
import { useAuthStore } from "@/stores/authStore";
import { useSyncStatusStore } from "@/stores/syncStatusStore";
import { imageSyncService } from "./imageSyncService";
import { syncService } from "./syncService";

/** 圖片 pull 快速重試間隔（毫秒） */
const IMAGE_PULL_RETRY_INTERVAL = 5_000;
/** 圖片 pull 快速重試上限（超過後回退至正常 30s 週期） */
const MAX_IMAGE_PULL_RETRIES = 6;

/** 一次 start 對應一份；重新 start 會換新的，舊的拉取晚回來也不會用到。 */
type ImageBackfill = { boardId: string; done: boolean };

class SyncManager {
  /** 每塊白板各自計時：切到別塊時，上一塊還沒推送的變更仍要送出。 */
  private readonly pushTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  /** 離線時延後的推送（白板 → 當時的使用者），恢復連線後補送。 */
  private readonly deferredPushes = new Map<string, string>();
  private pullTimer: ReturnType<typeof setTimeout> | null = null;
  private imagePullRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private activeBoardId: string | null = null;
  private isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
  private readonly pushFailCounts = new Map<string, number>();
  private imagePullRetryCount = 0;
  private readonly maxPushRetries = 3;
  /** 這次打開白板的補傳狀態；沒開白板時是 null。 */
  private imageBackfill: ImageBackfill | null = null;

  start(boardId: string): void {
    this.stop();
    this.activeBoardId = boardId;
    this.imageBackfill = { boardId, done: false };
    this.pushFailCounts.delete(boardId);
    console.info("[sync] start", { boardId });

    window.addEventListener("online", this.handleOnline);
    window.addEventListener("offline", this.handleOffline);

    // 沒開白板的期間收不到連線事件，重開時要重新讀取狀態。
    this.isOnline = navigator.onLine;
    if (this.isOnline) {
      this.syncDeferredBoards();
    }
    this.schedulePull(boardId);
  }

  /** 停止目前白板的定期拉取。已排定的推送不取消，否則切板前的變更要等重開那塊白板才會上傳。 */
  stop(): void {
    if (this.pullTimer) {
      clearTimeout(this.pullTimer);
    }
    if (this.imagePullRetryTimer) {
      clearTimeout(this.imagePullRetryTimer);
    }
    this.pullTimer = null;
    this.imagePullRetryTimer = null;
    this.activeBoardId = null;
    this.imageBackfill = null;
    this.imagePullRetryCount = 0;
    console.info("[sync] stop");

    window.removeEventListener("online", this.handleOnline);
    window.removeEventListener("offline", this.handleOffline);
  }

  schedulePull(boardId: string): void {
    if (!useAuthStore.getState().user || !this.isOnline) {
      return;
    }

    if (this.pullTimer) {
      clearTimeout(this.pullTimer);
    }

    this.pullTimer = setTimeout(() => {
      void (async () => {
        try {
          useSyncStatusStore.getState().setSyncing();
          console.info("[sync] pull:begin", { boardId });
          const backfillImages = this.prepareImageBackfill(boardId);
          await syncService.pullWithConflictDetection(boardId);
          backfillImages();
          // 圖片下載在背景執行，不阻塞文字/邊的 pull 流程
          void imageSyncService
            .pullImages(boardId)
            .then(({ pendingCount }) => {
              if (
                pendingCount > 0 &&
                this.imagePullRetryCount < MAX_IMAGE_PULL_RETRIES
              ) {
                this.imagePullRetryCount += 1;
                this.scheduleImagePullRetry(boardId);
              } else {
                this.imagePullRetryCount = 0;
              }
            })
            .catch((error) => {
              console.warn("[sync] pull:image:error", { boardId, error });
            });
          console.info("[sync] pull:success", { boardId });
          useSyncStatusStore.getState().setLastSync();
          useSyncStatusStore.getState().setIdle();
        } catch (error) {
          console.error("[sync] pull:error", { boardId, error });
          useSyncStatusStore
            .getState()
            .setError(error instanceof Error ? error.message : "同步失敗");
        } finally {
          // 定期重新 pull，確保圖片 blob 等非同步資料最終同步完成
          if (this.activeBoardId === boardId) {
            this.pullTimer = setTimeout(() => {
              this.schedulePull(boardId);
            }, 30_000);
          }
        }
      })();
    }, 500);
  }

  /**
   * 拉取開始前呼叫，回傳拉取成功後要執行的補傳。
   * 每次打開白板只在第一次拉取成功時補傳一次缺的圖；
   * 拉取期間登出或換了帳號就不補傳，避免把圖傳到別人的帳號。
   */
  private prepareImageBackfill(boardId: string): () => void {
    const backfill = this.imageBackfill;
    const userId = useAuthStore.getState().user?.id;

    return () => {
      if (
        !backfill ||
        backfill !== this.imageBackfill ||
        backfill.boardId !== boardId ||
        backfill.done
      ) {
        return;
      }
      backfill.done = true;
      if (!userId || useAuthStore.getState().user?.id !== userId) {
        return;
      }
      void imageSyncService
        .syncImages(boardId, { notifyOnFailure: false, onlyRecorded: true })
        .catch((error) => {
          console.warn("[sync] image:backfill:error", { boardId, error });
        });
    };
  }

  schedulePush(boardId: string): void {
    const userId = useAuthStore.getState().user?.id;
    if (!userId) {
      return;
    }
    if (!this.isOnline) {
      this.deferredPushes.set(boardId, userId);
      return;
    }

    clearTimeout(this.pushTimers.get(boardId));

    const timer = setTimeout(() => {
      this.pushTimers.delete(boardId);
      // 等待期間登出或換了帳號就不推，避免用別人的身分寫入。
      if (useAuthStore.getState().user?.id !== userId) {
        return;
      }
      void (async () => {
        try {
          useSyncStatusStore.getState().setSyncing();
          const changes = await readPendingChanges(boardId);
          console.info("[sync] push:begin", {
            boardId,
            changes: changes.length,
          });
          await syncService.pushPendingChanges(boardId, changes);
          await changeTracker.clearChanges(boardId, changes);
          const hasFileUpserts = changes.some(
            (c) => c.entityType === "file" && c.action === "upsert",
          );
          void imageSyncService
            .syncImages(boardId)
            .then(() => {
              if (hasFileUpserts) {
                return syncService.maybeRepublishAssets(boardId);
              }
            })
            .catch((error) => {
              console.warn("[sync] push:image:error", { boardId, error });
            });
          console.info("[sync] push:success", {
            boardId,
            changes: changes.length,
          });
          this.pushFailCounts.delete(boardId);
          useSyncStatusStore.getState().setLastSync();
          useSyncStatusStore.getState().setIdle();
        } catch (error) {
          console.error("[sync] push:error", { boardId, error });
          const failCount = (this.pushFailCounts.get(boardId) ?? 0) + 1;
          this.pushFailCounts.set(boardId, failCount);
          if (failCount >= this.maxPushRetries) {
            useSyncStatusStore
              .getState()
              .setError("同步失敗，請檢查網路連線或稍後再試");
            return;
          }
          this.schedulePush(boardId);
        }
      })();
    }, 2000);
    this.pushTimers.set(boardId, timer);
  }

  /** 僅重試圖片 pull，不觸發完整同步週期。 */
  private scheduleImagePullRetry(boardId: string): void {
    if (this.imagePullRetryTimer) {
      clearTimeout(this.imagePullRetryTimer);
    }
    this.imagePullRetryTimer = setTimeout(() => {
      this.imagePullRetryTimer = null;
      if (this.activeBoardId !== boardId || !this.isOnline) {
        return;
      }
      void imageSyncService
        .pullImages(boardId)
        .then(({ pendingCount }) => {
          if (
            pendingCount > 0 &&
            this.imagePullRetryCount < MAX_IMAGE_PULL_RETRIES
          ) {
            this.imagePullRetryCount += 1;
            this.scheduleImagePullRetry(boardId);
          } else {
            this.imagePullRetryCount = 0;
          }
        })
        .catch((error) => {
          console.warn("[sync] pull:image:retry:error", { boardId, error });
        });
    }, IMAGE_PULL_RETRY_INTERVAL);
  }

  /**
   * 補送其他白板離線時的變更；目前開著的白板由它自己的拉取處理。
   * 離線期間別的裝置可能改得更晚，所以要先拉取比對時間，不能直接推送。
   */
  private syncDeferredBoards(): void {
    for (const [boardId, userId] of [...this.deferredPushes]) {
      if (boardId === this.activeBoardId) {
        continue;
      }
      this.deferredPushes.delete(boardId);
      if (useAuthStore.getState().user?.id !== userId) {
        continue;
      }
      void syncService
        .pullWithConflictDetection(boardId)
        .then(() => imageSyncService.syncImages(boardId))
        .catch((error) => {
          // dirty flags 還在，留到下次連線或重開那塊白板時再同步。
          console.error("[sync] deferred:error", { boardId, error });
          this.deferredPushes.set(boardId, userId);
        });
    }
  }

  private readonly handleOnline = (): void => {
    this.isOnline = true;
    this.pushFailCounts.clear();
    console.info("[sync] online");
    this.syncDeferredBoards();
    useSyncStatusStore.getState().setIdle();
    if (!this.activeBoardId) {
      return;
    }

    useSyncStatusStore.getState().setSyncing();
    const backfillImages = this.prepareImageBackfill(this.activeBoardId);
    void syncService
      .fullSync(this.activeBoardId)
      .then(() => {
        backfillImages();
        useSyncStatusStore.getState().setLastSync();
        useSyncStatusStore.getState().setIdle();
      })
      .catch((error) => {
        useSyncStatusStore
          .getState()
          .setError(error instanceof Error ? error.message : "上線同步失敗");
      });
  };

  private readonly handleOffline = (): void => {
    this.isOnline = false;
    console.info("[sync] offline");
    useSyncStatusStore.getState().setOffline();
    const userId = useAuthStore.getState().user?.id;
    for (const [boardId, timer] of this.pushTimers) {
      clearTimeout(timer);
      if (userId) {
        this.deferredPushes.set(boardId, userId);
      }
    }
    this.pushTimers.clear();
    if (this.pullTimer) {
      clearTimeout(this.pullTimer);
      this.pullTimer = null;
    }
    if (this.imagePullRetryTimer) {
      clearTimeout(this.imagePullRetryTimer);
      this.imagePullRetryTimer = null;
    }
  };
}

export const syncManager = new SyncManager();
