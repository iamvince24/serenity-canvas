import { BoardRepository, NodeRepository } from "@/db/repositories";
import { supabase } from "@/lib/supabase";
import { useAuthStore } from "@/stores/authStore";
import { imageSyncService } from "./imageSyncService";
import { syncService } from "./syncService";

export type DuplicateBoardParams = {
  sourceId: string;
  /** 複本的 id，由呼叫端產生；收不到回應時靠它回查複本有沒有建好。 */
  newId: string;
  titlePrefix: string;
  /** 還沒確認寫進雲端的名稱；有值就先補送，複本才會用到新名稱。 */
  unconfirmedTitle?: string;
  onTitleConfirmed?: () => void;
};

export type DuplicateOutcome =
  | {
      status: "success";
      /** 雲端的複本名稱；讀不到時是 null。 */
      title: string | null;
      missingImages: number;
    }
  | { status: "offline" }
  | { status: "failed" };

type IsSameUser = () => boolean;

function currentUserId(): string | undefined {
  return useAuthStore.getState().user?.id;
}

/** 把原本白板的最新內容送上雲端；中途換了帳號或雲端沒有這塊白板時回 false。 */
async function uploadSource(
  { sourceId, unconfirmedTitle, onTitleConfirmed }: DuplicateBoardParams,
  isSameUser: IsSameUser,
): Promise<boolean> {
  if (unconfirmedTitle !== undefined) {
    await syncService.renameBoardRemote(sourceId, unconfirmedTitle);
    onTitleConfirmed?.();
  }

  if (!isSameUser()) {
    return false;
  }
  // 雲端沒有這塊白板時不能往下拉取，否則會拿空的內容合併到本機。
  if (!(await syncService.pullBoardMeta(sourceId))) {
    return false;
  }

  if (!isSameUser()) {
    return false;
  }
  await syncService.pullWithConflictDetection(sourceId);

  if (!isSameUser()) {
    return false;
  }
  await imageSyncService.syncImages(sourceId, { notifyOnFailure: false });

  return isSameUser();
}

/** 回應可能在路上遺失：查得到複本就代表整筆交易已經完成。 */
async function copyExists(newId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("boards")
      .select("id")
      .eq("id", newId)
      .maybeSingle();
    return !error && Boolean(data);
  } catch (error) {
    console.warn("[duplicate] lookup:error", { newId, error });
    return false;
  }
}

/** 在資料庫建立複本，回傳缺圖數；沒有建成時回 null。 */
async function createCopy(
  { sourceId, newId, titlePrefix }: DuplicateBoardParams,
  isSameUser: IsSameUser,
): Promise<number | null> {
  try {
    const { data, error } = await supabase.rpc("duplicate_board", {
      p_source_board_id: sourceId,
      p_new_board_id: newId,
      p_title_prefix: titlePrefix,
    });
    if (!error) {
      return data ?? 0;
    }
    console.error("[duplicate] rpc:error", { sourceId, newId, error });
  } catch (error) {
    console.error("[duplicate] rpc:error", { sourceId, newId, error });
  }

  return isSameUser() && (await copyExists(newId)) ? 0 : null;
}

/** 下載複本並寫入本機白板列，讓複本一打開圖層順序就對。 */
async function downloadCopy(
  newId: string,
  isSameUser: IsSameUser,
): Promise<void> {
  try {
    await syncService.pullWithConflictDetection(newId);
    if (!isSameUser()) {
      return;
    }
    const meta = await syncService.pullBoardMeta(newId);
    const nodeCount = await NodeRepository.countForBoard(newId);
    if (!meta || !isSameUser()) {
      return;
    }
    await BoardRepository.put({
      id: newId,
      nodeOrder: meta.nodeOrder,
      nodeCount,
      updatedAt: Date.now(),
    });
  } catch (error) {
    // 複本已經在雲端，打開時會再拉取一次。
    console.warn("[duplicate] download:error", { newId, error });
  }
}

async function readCopyTitle(newId: string): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from("boards")
      .select("title")
      .eq("id", newId)
      .maybeSingle();
    return error ? null : (data?.title ?? null);
  } catch (error) {
    console.warn("[duplicate] title:error", { newId, error });
    return null;
  }
}

/**
 * 複製整塊白板：先把本機修改送上雲端，再由資料庫一次建好複本，最後下載回本機。
 * 不丟例外，結果都放在回傳值。
 *
 * 每一步開始前都確認登入者還是同一個，避免用別人的身分寫入或上傳。
 */
export async function duplicateBoard(
  params: DuplicateBoardParams,
): Promise<DuplicateOutcome> {
  if (!navigator.onLine) {
    return { status: "offline" };
  }

  const userId = currentUserId();
  if (!userId) {
    return { status: "failed" };
  }
  const isSameUser = () => currentUserId() === userId;

  try {
    if (!(await uploadSource(params, isSameUser))) {
      return { status: "failed" };
    }
  } catch (error) {
    console.error("[duplicate] upload:error", {
      sourceId: params.sourceId,
      error,
    });
    return { status: "failed" };
  }

  const missingImages = await createCopy(params, isSameUser);
  if (missingImages === null) {
    return { status: "failed" };
  }

  if (isSameUser()) {
    await downloadCopy(params.newId, isSameUser);
  }
  const title = isSameUser() ? await readCopyTitle(params.newId) : null;
  return { status: "success", title, missingImages };
}
