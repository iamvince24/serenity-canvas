import { changeTracker, type DirtyRecord } from "./changeTracker";
import { createMutex } from "@/lib/createMutex";

/**
 * 畫布寫入 IndexedDB 與遠端資料合併回 IndexedDB 共用的鎖。
 * 兩者都是「多張表＋dirty flags」的多步驟寫入，交錯時合併會漏看剛寫入的變更並把它蓋掉。
 */
export const runLocalWrite = createMutex();

/**
 * 讀取待推送的變更。等本地這一批寫入結束才讀，
 * 同一次操作刪掉的卡片、連線、群組才會在同一次推送裡一起判斷。
 * 不可在 runLocalWrite 裡呼叫，會互相等待。
 */
export function readPendingChanges(boardId: string): Promise<DirtyRecord[]> {
  return runLocalWrite(() => changeTracker.getPendingChanges(boardId));
}
