import {
  serenityDB,
  type DirtyAction,
  type DirtyChangeRow,
  type DirtyEntityType,
} from "./database";

export type DirtyRecord = DirtyChangeRow;

class ChangeTracker {
  private lastDirtyAt = 0;
  private queued: DirtyRecord[] = [];
  private queuedWrite: Promise<void> | null = null;

  private toPk(boardId: string, entityType: DirtyEntityType, entityId: string) {
    return `${boardId}:${entityType}:${entityId}`;
  }

  /** 同一輪呼叫會合成一筆交易；一次改動數百張卡片時才不會逐張排隊。 */
  markDirty(
    boardId: string,
    entityType: DirtyEntityType,
    entityId: string,
    action: DirtyAction,
    deletedWith: string[] = [],
  ): Promise<void> {
    // 嚴格遞增：同一毫秒內的兩次編輯也要分得出來，clearChanges 才不會清到較新的那次。
    this.lastDirtyAt = Math.max(Date.now(), this.lastDirtyAt + 1);
    this.queued.push({
      pk: this.toPk(boardId, entityType, entityId),
      boardId,
      entityType,
      entityId,
      action,
      dirtyAt: this.lastDirtyAt,
      ...(deletedWith.length > 0 ? { deletedWith } : {}),
    });
    this.queuedWrite ??= Promise.resolve().then(() => {
      const records = this.queued;
      this.queued = [];
      this.queuedWrite = null;
      return this.writeRecords(records);
    });
    return this.queuedWrite;
  }

  private async writeRecords(records: DirtyRecord[]): Promise<void> {
    const deletedIds = (entityType: DirtyEntityType) =>
      records
        .filter(
          (record) =>
            record.action === "delete" && record.entityType === entityType,
        )
        .map((record) => record.entityId);

    // 讀版本和寫紀錄要在同一筆交易，acknowledgePush 才不會剛好插在中間。
    await serenityDB.transaction(
      "rw",
      serenityDB.dirtyChanges,
      serenityDB.nodes,
      serenityDB.edges,
      async () => {
        const previous = await serenityDB.dirtyChanges.bulkGet(
          records.map((record) => record.pk),
        );
        const deletedRows = [
          ...(await serenityDB.nodes.bulkGet(deletedIds("node"))),
          ...(await serenityDB.edges.bulkGet(deletedIds("edge"))),
        ];
        const storedVersionById = new Map(
          deletedRows.map((row) => [row?.id, row?.updatedAt]),
        );
        await serenityDB.dirtyChanges.bulkPut(
          records.map((record, index) => {
            const known = [
              // 刪除後復原又再刪除時，沿用先前已知的版本。
              previous[index]?.baseUpdatedAt,
              record.action === "delete"
                ? storedVersionById.get(record.entityId)
                : undefined,
            ].filter((version) => version !== undefined);
            return known.length > 0
              ? { ...record, baseUpdatedAt: Math.max(...known) }
              : record;
          }),
        );
      },
    );
  }

  /**
   * 推送成功後記下伺服器給的版本時間。
   * 推送途中被刪除的實體已經不在 IndexedDB，只剩 dirty 紀錄能記；
   * 沒記的話，下次會把自己剛推上去的版本當成別的裝置的修改，刪除就失效。
   */
  async acknowledgePush(
    boardId: string,
    entityType: DirtyEntityType,
    pushed: { id: string; serverAt: number }[],
  ): Promise<void> {
    const serverAtByPk = new Map(
      pushed.map(({ id, serverAt }) => [
        this.toPk(boardId, entityType, id),
        serverAt,
      ]),
    );
    await serenityDB.dirtyChanges
      .where("pk")
      .anyOf([...serverAtByPk.keys()])
      .modify((record) => {
        if (record.action === "delete" || record.baseUpdatedAt !== undefined) {
          record.baseUpdatedAt = Math.max(
            record.baseUpdatedAt ?? 0,
            serverAtByPk.get(record.pk) ?? 0,
          );
        }
      });
  }

  async getPendingChanges(boardId: string): Promise<DirtyRecord[]> {
    return serenityDB.dirtyChanges.where("boardId").equals(boardId).toArray();
  }

  /**
   * 清掉已處理的 dirty flags。只清內容與傳入紀錄相同的：
   * 推送期間又被編輯過的實體，flag 已經換新，必須留給下一次推送。
   */
  async clearChanges(boardId: string, changes: DirtyRecord[]): Promise<void> {
    if (changes.length === 0) {
      return;
    }

    await serenityDB.transaction("rw", serenityDB.dirtyChanges, async () => {
      const current = await serenityDB.dirtyChanges.bulkGet(
        changes.map((change) => change.pk),
      );
      const handledPks = changes
        .filter(
          (change, index) =>
            change.boardId === boardId &&
            current[index]?.dirtyAt === change.dirtyAt,
        )
        .map((change) => change.pk);
      await serenityDB.dirtyChanges.bulkDelete(handledPks);
    });
  }

  async hasPendingChanges(boardId: string): Promise<boolean> {
    return (
      (await serenityDB.dirtyChanges.where("boardId").equals(boardId).count()) >
      0
    );
  }
}

export const changeTracker = new ChangeTracker();
