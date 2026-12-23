/**
 * 建立一個先進先出的互斥鎖，讓交給它的非同步工作一次只跑一個。
 * 沒有人排隊時會同步開始執行，離頁前的寫入才不會多等一輪。
 * 同一把鎖不可巢狀使用，會互相等待。
 */
export function createMutex(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> | null = null;

  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail ? tail.then(task) : task();
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    tail = settled;
    void settled.then(() => {
      if (tail === settled) {
        tail = null;
      }
    });
    return result;
  };
}
