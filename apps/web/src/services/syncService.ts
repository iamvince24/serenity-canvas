import type { Board } from "@/types/board";
import type { CanvasNode, Edge, FileRecord, Group } from "@/types/canvas";
import { supabase } from "@/lib/supabase";
import { useAuthStore } from "@/stores/authStore";
import {
  flushCanvasPersistence,
  setSyncGuard,
  useCanvasStore,
} from "@/stores/canvasStore";
import {
  BoardRepository,
  EdgeRepository,
  FileRepository,
  GroupRepository,
  NodeRepository,
  type PushedVersion,
} from "@/db/repositories";
import { changeTracker, type DirtyRecord } from "@/db/changeTracker";
import { readPendingChanges, runLocalWrite } from "@/db/localWriteLock";
import { createMutex } from "@/lib/createMutex";
import {
  differsOnlyByMeasuredHeight,
  sanitizeNodeOrder,
} from "@/stores/storeHelpers";
import {
  normalizeTimestamp,
  toIsoTimestamp,
  toDbNode,
  fromDbNode,
  toDbEdge,
  fromDbEdge,
  toDbFile,
  fromDbFile,
} from "@/shared/serializers";

const BATCH_SIZE = 500;
/** 用 id 篩選時 id 會放進網址；超過約 200 個 UUID 會被伺服器以網址過長拒絕。 */
const ID_FILTER_BATCH_SIZE = 100;
/** 成員達到這個數量的群組，巢狀查詢的結果可能已經被伺服器截斷。 */
const LARGE_GROUP_SIZE = 500;
/** 相隔這段時間以內的刪除視為同一次操作，共用一個刪除時間。 */
const DELETION_BATCH_SPAN_MS = 1_000;
type BoardListRow = {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
};

type RemoteBundle = {
  nodes: CanvasNode[];
  edges: Edge[];
  groups: Group[];
  files: FileRecord[];
  boardMeta: {
    nodeOrder: string[];
    updatedAt: number;
  } | null;
};

type ConflictResult = {
  remoteWins: number;
  localWins: number;
};

function mapById<T extends { id: string }>(items: T[]): Record<string, T> {
  return Object.fromEntries(items.map((item) => [item.id, item]));
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") {
      return message;
    }
  }
  return "";
}

function isMissingRelationError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  if (!message) {
    return false;
  }

  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("could not find a relationship") ||
    message.includes("schema cache")
  );
}

function hasColumnError(error: unknown, column: string): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes(column.toLowerCase()) && message.includes("column");
}

function hasPermissionError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes("permission") || message.includes("policy");
}

function hasSelectPolicyError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes("select") && hasPermissionError(error);
}

function groupByEntityType(
  changes: DirtyRecord[],
): Record<string, DirtyRecord[]> {
  const grouped: Record<string, DirtyRecord[]> = {};
  for (const change of changes) {
    if (!grouped[change.entityType]) {
      grouped[change.entityType] = [];
    }
    grouped[change.entityType].push(change);
  }
  return grouped;
}

function getUpdatedAt(entity: { updatedAt?: number }): number {
  return typeof entity.updatedAt === "number" ? entity.updatedAt : 0;
}

function mergeEntitiesWithDeletionAware<
  T extends { id: string; updatedAt?: number },
>(local: T[], remote: T[], pendingIds: PendingIds): T[] {
  const localMap = new Map(local.map((item) => [item.id, item]));
  const merged: T[] = [];

  for (const remoteItem of remote) {
    // 本地刪除還沒推上去，不能因為遠端還在就把它帶回來。
    if (pendingIds.deletes.has(remoteItem.id)) {
      continue;
    }
    const localItem = localMap.get(remoteItem.id);
    if (!localItem || getUpdatedAt(remoteItem) >= getUpdatedAt(localItem)) {
      merged.push(remoteItem);
    } else {
      merged.push(localItem);
    }
    localMap.delete(remoteItem.id);
  }

  for (const [id, localItem] of localMap) {
    if (pendingIds.upserts.has(id)) {
      merged.push(localItem);
    }
  }

  return merged;
}

/**
 * 依刪除時間分批：離線時相隔很久的刪除不能共用同一個時間，
 * 否則較早刪除的卡片會壓過別的裝置在那之後的修改。
 */
function groupByDeletionTime(changes: DirtyRecord[]): DirtyRecord[][] {
  const batches: DirtyRecord[][] = [];
  const sorted = [...changes].sort((a, b) => a.dirtyAt - b.dirtyAt);
  for (const change of sorted) {
    const batch = batches.at(-1);
    if (
      batch &&
      batch.length < ID_FILTER_BATCH_SIZE &&
      change.dirtyAt - batch[0].dirtyAt <= DELETION_BATCH_SPAN_MS
    ) {
      batch.push(change);
    } else {
      batches.push([change]);
    }
  }
  return batches;
}

function toPushedVersions(
  rows: Record<string, unknown>[],
  pushedAtById: Map<string, number | undefined>,
): PushedVersion[] {
  return rows
    .filter((row) => row.id && row.updated_at)
    .map((row) => {
      const id = String(row.id);
      return {
        id,
        pushedAt: pushedAtById.get(id),
        serverAt: normalizeTimestamp(row.updated_at),
      };
    });
}

type PendingIds = { upserts: Set<string>; deletes: Set<string> };

function pendingIdsOf(
  changes: DirtyRecord[],
  entityType: DirtyRecord["entityType"],
): PendingIds {
  const idsWith = (action: DirtyRecord["action"]) =>
    new Set(
      changes
        .filter(
          (change) =>
            change.entityType === entityType && change.action === action,
        )
        .map((change) => change.entityId),
    );
  return { upserts: idsWith("upsert"), deletes: idsWith("delete") };
}

/**
 * 把合併結果套進畫布，但保留合併期間使用者剛做的變更（還沒寫進 IndexedDB）。
 * base 是合併開始時的畫布；與 base 不同參照的實體就是使用者動過的。
 */
function applyMergedEntities<T extends { id: string }>(
  merged: T[],
  base: Record<string, T>,
  current: Record<string, T>,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const item of merged) {
    const currentItem = current[item.id];
    if (currentItem === base[item.id]) {
      next[item.id] = item;
    } else if (currentItem) {
      next[item.id] = currentItem;
    }
  }
  for (const item of Object.values(current)) {
    if (!next[item.id] && base[item.id] !== item) {
      next[item.id] = item;
    }
  }
  return next;
}

/** 合併期間只被量過高度的卡片不算使用者動過：內容用合併結果，高度留最新量到的。 */
function applyMergedNodes(
  merged: CanvasNode[],
  base: Record<string, CanvasNode>,
  current: Record<string, CanvasNode>,
): Record<string, CanvasNode> {
  const measuredIds = new Set(
    Object.keys(current).filter((id) =>
      differsOnlyByMeasuredHeight(base[id], current[id]),
    ),
  );
  const edited = { ...current };
  for (const id of measuredIds) {
    edited[id] = base[id];
  }
  const next = applyMergedEntities(merged, base, edited);
  for (const id of measuredIds) {
    const node = next[id];
    if (node && node.heightMode !== "fixed") {
      next[id] = { ...node, height: current[id].height };
    }
  }
  return next;
}

/** 同一個版本的卡片保留這台裝置量到的高度，否則每次拉取都會跳回雲端的舊高度。 */
function keepMeasuredHeights(
  merged: CanvasNode[],
  local: CanvasNode[],
): CanvasNode[] {
  const localById = new Map(local.map((node) => [node.id, node]));
  return merged.map((node) => {
    const localNode = localById.get(node.id);
    if (
      !localNode ||
      node.heightMode === "fixed" ||
      localNode.heightMode !== node.heightMode ||
      getUpdatedAt(localNode) !== getUpdatedAt(node)
    ) {
      return node;
    }
    return { ...node, height: localNode.height };
  });
}

function detectConflicts<T extends { id: string; updatedAt?: number }>(
  local: T[],
  remote: T[],
): ConflictResult {
  const localMap = new Map(local.map((item) => [item.id, item]));
  let remoteWins = 0;
  let localWins = 0;

  for (const remoteItem of remote) {
    const localItem = localMap.get(remoteItem.id);
    if (!localItem || getUpdatedAt(localItem) === getUpdatedAt(remoteItem)) {
      continue;
    }
    if (getUpdatedAt(remoteItem) > getUpdatedAt(localItem)) {
      remoteWins += 1;
    } else {
      localWins += 1;
    }
  }

  return { remoteWins, localWins };
}

class SyncService {
  private readonly boardLocks = new Map<
    string,
    ReturnType<typeof createMutex>
  >();

  private runBoardSync<T>(boardId: string, task: () => Promise<T>): Promise<T> {
    let lock = this.boardLocks.get(boardId);
    if (!lock) {
      lock = createMutex();
      this.boardLocks.set(boardId, lock);
    }
    return lock(task);
  }

  private get userId(): string {
    const user = useAuthStore.getState().user;
    if (!user) {
      throw new Error("SyncService requires authenticated user");
    }
    return user.id;
  }

  private get client(): typeof supabase {
    return supabase;
  }

  private async batchUpsert(
    table: string,
    rows: Record<string, unknown>[],
    onConflict: string,
  ): Promise<Record<string, unknown>[]> {
    if (rows.length === 0) {
      return [];
    }

    const all: Record<string, unknown>[] = [];
    const supabaseAny = this.client as unknown as {
      from: (tableName: string) => {
        upsert: (
          payload: Record<string, unknown>[],
          options: { onConflict: string },
        ) => {
          select: (columns?: string) => Promise<{
            data: Record<string, unknown>[] | null;
            error: Error | null;
          }>;
        };
      };
    };

    for (let index = 0; index < rows.length; index += BATCH_SIZE) {
      const chunk = rows.slice(index, index + BATCH_SIZE);
      const { data, error } = await supabaseAny
        .from(table)
        .upsert(chunk, { onConflict })
        .select("*");
      if (error) {
        throw error;
      }
      if (data) {
        all.push(...data);
      }
    }

    return all;
  }

  private async batchUpsertWithoutSelect(
    table: string,
    rows: Record<string, unknown>[],
    onConflict: string,
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }

    const supabaseAny = this.client as unknown as {
      from: (tableName: string) => {
        upsert: (
          payload: Record<string, unknown>[],
          options: { onConflict: string },
        ) => Promise<{ error: Error | null }>;
      };
    };

    for (let index = 0; index < rows.length; index += BATCH_SIZE) {
      const chunk = rows.slice(index, index + BATCH_SIZE);
      const { error } = await supabaseAny.from(table).upsert(chunk, {
        onConflict,
      });
      if (error) {
        throw error;
      }
    }
  }

  async pullBoardList(): Promise<Board[]> {
    const { data, error } = await this.client
      .from("boards")
      .select("id, title, created_at, updated_at")
      .eq("user_id", this.userId)
      .order("updated_at", { ascending: false });
    if (error) {
      throw error;
    }

    return (data ?? []).map((row: BoardListRow) => ({
      id: row.id,
      title: row.title,
      createdAt: normalizeTimestamp(row.created_at),
      updatedAt: normalizeTimestamp(row.updated_at),
      nodeCount: 0,
    }));
  }

  async pushBoard(board: Board, nodeOrder: string[]): Promise<void> {
    const { error } = await this.client.from("boards").upsert({
      id: board.id,
      user_id: this.userId,
      title: board.title,
      node_order: nodeOrder,
      updated_at: toIsoTimestamp(board.updatedAt),
    });
    if (error) {
      throw error;
    }
  }

  /** nodeOrder 變更專用。不帶 title，避免蓋掉他裝置或 MCP 已改的名稱。 */
  private async pushBoardNodeOrder(
    boardId: string,
    nodeOrder: string[],
    updatedAt: number,
  ): Promise<void> {
    const { error } = await this.client
      .from("boards")
      .update({
        node_order: nodeOrder,
        updated_at: toIsoTimestamp(updatedAt),
      })
      .eq("id", boardId);
    if (error) {
      throw error;
    }
  }

  async renameBoardRemote(boardId: string, title: string): Promise<void> {
    const { error } = await this.client
      .from("boards")
      .update({
        title,
        updated_at: new Date().toISOString(),
      })
      .eq("id", boardId);
    if (error) {
      throw error;
    }
  }

  async deleteBoard(boardId: string): Promise<void> {
    const { error } = await this.client
      .from("boards")
      .delete()
      .eq("id", boardId);
    if (error) {
      throw error;
    }
  }

  async pushNodes(boardId: string, nodes: CanvasNode[]): Promise<void> {
    const rows = nodes.map((node) => ({
      ...toDbNode(boardId, node, this.userId),
      deleted_at: null,
    }));
    const data = await this.batchUpsert("nodes", rows, "id");
    const pushedAtById = new Map(
      nodes.map((node) => [node.id, node.updatedAt]),
    );
    const pushed = toPushedVersions(data, pushedAtById);
    await NodeRepository.acknowledgePush(pushed);
    await changeTracker.acknowledgePush(boardId, "node", pushed);
  }

  async pushEdges(boardId: string, edges: Edge[]): Promise<void> {
    const rows = edges.map((edge) => ({
      ...toDbEdge(boardId, edge, this.userId),
      deleted_at: null,
    }));
    const data = await this.batchUpsert("edges", rows, "id");
    const pushedAtById = new Map(
      edges.map((edge) => [edge.id, edge.updatedAt]),
    );
    const pushed = toPushedVersions(data, pushedAtById);
    await EdgeRepository.acknowledgePush(pushed);
    await changeTracker.acknowledgePush(boardId, "edge", pushed);
  }

  async pushGroups(boardId: string, groups: Group[]): Promise<void> {
    const supabaseAny = this.client as unknown as {
      from: (tableName: string) => {
        upsert: (
          payload: Record<string, unknown>[],
          options: { onConflict: string },
        ) => Promise<{ error: Error | null }>;
      };
      rpc: (
        fnName: string,
        args: Record<string, unknown>,
      ) => Promise<{ error: Error | null }>;
    };

    if (groups.length > 0) {
      const { error } = await supabaseAny.from("groups").upsert(
        groups.map((group) => ({
          id: group.id,
          board_id: boardId,
          user_id: this.userId,
          label: group.label,
          color: group.color,
          updated_at: toIsoTimestamp(Date.now()),
        })),
        { onConflict: "id" },
      );
      if (error && !isMissingRelationError(error)) {
        throw error;
      }

      const unseenIds = await this.pullUnseenMembers(boardId, groups);
      const members = groups.flatMap((group) =>
        [
          ...new Set([...group.nodeIds, ...(unseenIds.get(group.id) ?? [])]),
        ].map((nodeId) => ({
          group_id: group.id,
          node_id: nodeId,
        })),
      );
      const rpcResult = await supabaseAny.rpc("sync_group_members", {
        p_group_ids: groups.map((group) => group.id),
        p_members: members,
      });
      if (rpcResult.error && !isMissingRelationError(rpcResult.error)) {
        throw rpcResult.error;
      }
    }
  }

  /**
   * 找出各群組在雲端還有、但這台裝置沒有的卡片。
   * 推送會把成員整批換掉；本機沒有的卡片（別的裝置剛加入，或刪除後因對方較晚改過而留下）
   * 不是使用者移出群組，要一起帶上。本機有卡片但不在群組裡，才是移出。
   */
  private async pullUnseenMembers(
    boardId: string,
    groups: Group[],
  ): Promise<Map<string, string[]>> {
    const localGroups = new Map(groups.map((group) => [group.id, group]));
    const candidates = (await this.pullGroups(boardId)).flatMap((group) => {
      const localIds = new Set(localGroups.get(group.id)?.nodeIds);
      return localGroups.has(group.id)
        ? group.nodeIds
            .filter((nodeId) => !localIds.has(nodeId))
            .map((nodeId) => ({ groupId: group.id, nodeId }))
        : [];
    });
    const candidateIds = [...new Set(candidates.map(({ nodeId }) => nodeId))];
    if (candidateIds.length === 0) {
      return new Map();
    }

    const localNodes = await NodeRepository.getByIds(boardId, candidateIds);
    const missingIds = candidateIds.filter((_, index) => !localNodes[index]);
    const deletedIds = await this.pullDeletedNodeIds(missingIds);
    const unseen = new Set(missingIds.filter((id) => !deletedIds.has(id)));

    const result = new Map<string, string[]>();
    for (const { groupId, nodeId } of candidates) {
      if (unseen.has(nodeId)) {
        result.set(groupId, [...(result.get(groupId) ?? []), nodeId]);
      }
    }
    return result;
  }

  /** 這些卡片裡，哪些在雲端已經刪除。 */
  private async pullDeletedNodeIds(ids: string[]): Promise<Set<string>> {
    const rows = await this.selectByIds("nodes", "id, deleted_at", ids);
    return new Set(
      rows.filter((row) => row.deleted_at != null).map((row) => String(row.id)),
    );
  }

  async pushFiles(boardId: string, files: FileRecord[]): Promise<void> {
    if (files.length === 0) {
      return;
    }

    const rows = files.map((file) => ({
      ...toDbFile(boardId, file),
      deleted_at: null,
    }));
    try {
      await this.batchUpsertWithoutSelect("files", rows, "id");
    } catch (error) {
      if (isMissingRelationError(error)) {
        return;
      }
      if (hasSelectPolicyError(error)) {
        await this.batchUpsertWithoutSelect("files", rows, "id");
        return;
      }
      throw error;
    }
  }

  /**
   * 讀取符合條件的所有資料列。
   * 伺服器限制單次回傳的列數（Supabase 預設 1000），超過的部分會直接被截掉而不報錯；
   * 合併時沒收到的卡片會被當成已刪除，所以要用 key 往後讀到完。
   */
  private async selectAllRows(
    table: string,
    columns: string,
    filter: { column: string; value: string },
    key = "id",
  ): Promise<
    | { data: Record<string, unknown>[]; error: null }
    | { data: null; error: Error }
  > {
    type Page = PromiseLike<{
      data: Record<string, unknown>[] | null;
      error: Error | null;
      count: number | null;
    }>;
    type Filtered = {
      gt: (column: string, value: unknown) => Filtered;
      order: (column: string) => Page;
    };
    const supabaseAny = this.client as unknown as {
      from: (tableName: string) => {
        select: (
          columns: string,
          options: { count: "exact" },
        ) => { eq: (column: string, value: unknown) => Filtered };
      };
    };

    const rows: Record<string, unknown>[] = [];
    for (;;) {
      const query = supabaseAny
        .from(table)
        .select(columns, { count: "exact" })
        .eq(filter.column, filter.value);
      const lastRow = rows.at(-1);
      const { data, error, count } = await (
        lastRow ? query.gt(key, lastRow[key]) : query
      ).order(key);
      if (error) {
        return { data: null, error };
      }

      const page = data ?? [];
      rows.push(...page);
      // count 是這次查詢條件下還剩的總列數，收到的不少於它就是讀完了。
      if (page.length === 0 || (count !== null && page.length >= count)) {
        return { data: rows, error: null };
      }
    }
  }

  /** 巢狀查詢的成員同樣會被截斷，成員很多的群組要單獨讀。 */
  private async pullGroupNodeIds(groupId: string): Promise<string[]> {
    const { data, error } = await this.selectAllRows(
      "group_members",
      "node_id",
      { column: "group_id", value: groupId },
      "node_id",
    );
    if (error) {
      throw error;
    }
    return data.map((member) => String(member.node_id));
  }

  async pullNodes(boardId: string): Promise<CanvasNode[]> {
    const { data, error } = await this.selectAllRows("nodes", "*", {
      column: "board_id",
      value: boardId,
    });
    if (error) {
      throw error;
    }

    return data
      .filter((row) => row.deleted_at == null)
      .map((row) => fromDbNode(row))
      .filter((node): node is CanvasNode => Boolean(node));
  }

  async pullEdges(boardId: string): Promise<Edge[]> {
    const { data, error } = await this.selectAllRows("edges", "*", {
      column: "board_id",
      value: boardId,
    });
    if (error) {
      throw error;
    }

    return data
      .filter((row) => row.deleted_at == null)
      .map((row) => fromDbEdge(row));
  }

  async pullGroups(boardId: string): Promise<Group[]> {
    const nested = await this.selectAllRows(
      "groups",
      "id,label,color,group_members(node_id)",
      { column: "board_id", value: boardId },
    );
    if (!nested.error) {
      return Promise.all(
        nested.data.map(async (group) => {
          const members = Array.isArray(group.group_members)
            ? (group.group_members as { node_id: string }[])
            : [];
          return {
            id: String(group.id),
            label: String(group.label ?? ""),
            color: (group.color ?? null) as Group["color"],
            nodeIds:
              members.length < LARGE_GROUP_SIZE
                ? members.map((member) => member.node_id)
                : await this.pullGroupNodeIds(String(group.id)),
          };
        }),
      );
    }

    if (!isMissingRelationError(nested.error)) {
      throw nested.error;
    }

    const plain = await this.selectAllRows("groups", "*", {
      column: "board_id",
      value: boardId,
    });
    if (plain.error) {
      if (isMissingRelationError(plain.error)) {
        return [];
      }
      throw plain.error;
    }
    return plain.data.map((group) => ({
      id: String(group.id),
      label: String(group.label ?? ""),
      color: (group.color ?? null) as Group["color"],
      nodeIds: Array.isArray(group.node_ids)
        ? group.node_ids.map((nodeId) => String(nodeId))
        : [],
    }));
  }

  async pullFiles(boardId: string): Promise<FileRecord[]> {
    const { data, error } = await this.selectAllRows("files", "*", {
      column: "board_id",
      value: boardId,
    });
    if (error) {
      if (isMissingRelationError(error)) {
        return [];
      }
      throw error;
    }

    return data
      .filter((row) => row.deleted_at == null)
      .map((row) => fromDbFile(row));
  }

  async pullBoardMeta(
    boardId: string,
  ): Promise<{ nodeOrder: string[]; updatedAt: number } | null> {
    const { data, error } = await this.client
      .from("boards")
      .select("node_order, updated_at")
      .eq("id", boardId)
      .single();
    if (error || !data) {
      return null;
    }

    const nodeOrder = Array.isArray(data.node_order)
      ? data.node_order.map((item: unknown) => String(item))
      : [];
    return {
      nodeOrder,
      updatedAt: normalizeTimestamp(data.updated_at),
    };
  }

  async pullFromRemote(boardId: string): Promise<RemoteBundle> {
    const [nodes, edges, groups, files, boardMeta] = await Promise.all([
      this.pullNodes(boardId),
      this.pullEdges(boardId),
      this.pullGroups(boardId),
      this.pullFiles(boardId),
      this.pullBoardMeta(boardId),
    ]);
    console.info("[sync] pull:remote-count", {
      boardId,
      nodes: nodes.length,
      edges: edges.length,
      groups: groups.length,
      files: files.length,
      hasBoardMeta: Boolean(boardMeta),
    });
    return { nodes, edges, groups, files, boardMeta };
  }

  /**
   * 排除遠端在本地編輯之後才刪除的實體：以較晚的操作為準。
   * 其餘的推送時會清掉 deleted_at，刪除後復原的卡片才會回到雲端。
   */
  private async dropDeletedAfterEdit(
    table: string,
    changes: DirtyRecord[],
  ): Promise<DirtyRecord[]> {
    const remoteById = await this.pullVersions(table, changes);
    return changes.filter((change) => {
      const deletedAt = remoteById.get(change.entityId)?.deletedAt;
      return deletedAt === undefined || change.dirtyAt > deletedAt;
    });
  }

  /**
   * 排除別的裝置在本地刪除之後又改過的實體：以較晚的操作為準，留下對方的修改。
   * 雲端的 updated_at 是伺服器收到的時間，本地自己推的版本也可能比刪除時間晚，
   * 所以要先確認雲端的版本比刪除當下所知的新，才比時間。
   */
  private async dropEditedAfterDelete(
    table: string,
    changes: DirtyRecord[],
  ): Promise<DirtyRecord[]> {
    const remoteById = await this.pullVersions(table, changes);
    return changes.filter((change) => {
      const remote = remoteById.get(change.entityId);
      return (
        !remote ||
        remote.deletedAt !== undefined ||
        remote.updatedAt <= (change.baseUpdatedAt ?? 0) ||
        remote.updatedAt <= change.dirtyAt
      );
    });
  }

  /** 查詢這些實體目前在雲端的修改和刪除時間。 */
  private async pullVersions(
    table: string,
    changes: DirtyRecord[],
  ): Promise<Map<string, { updatedAt: number; deletedAt?: number }>> {
    const rows = await this.selectByIds(
      table,
      "id, updated_at, deleted_at",
      changes.map((change) => change.entityId),
    );
    return new Map(
      rows.map((row) => [
        String(row.id),
        {
          updatedAt: normalizeTimestamp(row.updated_at),
          deletedAt:
            typeof row.deleted_at === "string"
              ? normalizeTimestamp(row.deleted_at)
              : undefined,
        },
      ]),
    );
  }

  /** 分批用 id 查詢；資料表不存在時視為沒有資料。 */
  private async selectByIds(
    table: string,
    columns: string,
    ids: string[],
    idColumn = "id",
  ): Promise<Record<string, unknown>[]> {
    const supabaseAny = this.client as unknown as {
      from: (tableName: string) => {
        select: (columns: string) => {
          in: (
            column: string,
            values: string[],
          ) => Promise<{
            data: Record<string, unknown>[] | null;
            error: Error | null;
          }>;
        };
      };
    };

    const rows: Record<string, unknown>[] = [];
    for (let index = 0; index < ids.length; index += ID_FILTER_BATCH_SIZE) {
      const { data, error } = await supabaseAny
        .from(table)
        .select(columns)
        .in(idColumn, ids.slice(index, index + ID_FILTER_BATCH_SIZE));
      if (error) {
        if (isMissingRelationError(error)) {
          return [];
        }
        throw error;
      }
      rows.push(...(data ?? []));
    }
    return rows;
  }

  /**
   * 留下來的卡片可能還在用的圖片檔不刪。
   * 清空畫布會連圖片檔一起刪，但別的裝置較晚改過的卡片會留下。
   */
  private async dropFilesInUse(
    changes: DirtyRecord[],
    keptNodeIds: string[],
  ): Promise<DirtyRecord[]> {
    if (changes.length === 0 || keptNodeIds.length === 0) {
      return changes;
    }

    const [nodes, files] = await Promise.all([
      this.selectByIds("nodes", "id, content", keptNodeIds),
      this.selectByIds(
        "files",
        "id, asset_id",
        changes.map((change) => change.entityId),
      ),
    ]);
    const usedAssetIds = new Set(
      nodes.map(
        (node) => (node.content as { asset_id?: unknown } | null)?.asset_id,
      ),
    );
    const usedFileIds = new Set(
      files
        .filter((file) => usedAssetIds.has(file.asset_id))
        .map((file) => String(file.id)),
    );
    return changes.filter((change) => !usedFileIds.has(change.entityId));
  }

  private async softDeleteRemote(
    table: string,
    changes: DirtyRecord[],
  ): Promise<void> {
    const supabaseAny = this.client as unknown as {
      from: (tableName: string) => {
        update: (payload: Record<string, unknown>) => {
          in: (
            column: string,
            values: string[],
          ) => Promise<{ error: Error | null }>;
        };
      };
    };

    for (const batch of groupByDeletionTime(changes)) {
      // 記刪除當下的時間，不是推送的時間；之後的復原才會比刪除晚。
      const deletedAt = toIsoTimestamp(
        Math.max(...batch.map((change) => change.dirtyAt)),
      );
      const softDelete = await supabaseAny
        .from(table)
        .update({ deleted_at: deletedAt })
        .in(
          "id",
          batch.map((change) => change.entityId),
        );
      if (!softDelete.error) {
        continue;
      }

      if (hasColumnError(softDelete.error, "deleted_at")) {
        throw new Error(
          `[sync] ${table}.deleted_at column is missing. Soft delete is required; please run the latest Supabase migration.`,
        );
      }

      throw softDelete.error;
    }
  }

  private async mergeToLocal(
    boardId: string,
    remote: RemoteBundle,
  ): Promise<void> {
    // base 與 flush 必須在同一個同步區段取得：base 之前的編輯都會寫入 IDB，
    // 之後的編輯則由 applyMergedEntities 保留在畫布上。
    const base = useCanvasStore.getState();
    await flushCanvasPersistence();

    await runLocalWrite(async () => {
      const [pendingChanges, localNodes, localEdges, localFiles] =
        await Promise.all([
          changeTracker.getPendingChanges(boardId),
          NodeRepository.getAllForBoard(boardId),
          EdgeRepository.getAllForBoard(boardId),
          FileRepository.getAllForBoard(boardId),
        ]);
      const hasPending = (entityType: DirtyRecord["entityType"]) =>
        pendingChanges.some((change) => change.entityType === entityType);

      const mergedNodes = keepMeasuredHeights(
        mergeEntitiesWithDeletionAware(
          localNodes,
          remote.nodes,
          pendingIdsOf(pendingChanges, "node"),
        ),
        localNodes,
      );
      const mergedEdges = mergeEntitiesWithDeletionAware(
        localEdges,
        remote.edges,
        pendingIdsOf(pendingChanges, "edge"),
      );
      const mergedFiles = mergeEntitiesWithDeletionAware(
        localFiles,
        remote.files,
        pendingIdsOf(pendingChanges, "file"),
      );
      // 群組沒有時間戳可比；有還沒推送的變更時整批保留本地版本。
      const keepLocalGroups = hasPending("group");

      await NodeRepository.replaceAllForBoard(boardId, mergedNodes);
      await EdgeRepository.replaceAllForBoard(boardId, mergedEdges);
      await FileRepository.replaceAllForBoard(boardId, mergedFiles);
      if (!keepLocalGroups) {
        await GroupRepository.replaceAllForBoard(boardId, remote.groups);
      }

      console.info("[sync] merge:local-count", {
        boardId,
        nodes: mergedNodes.length,
        edges: mergedEdges.length,
        groups: remote.groups.length,
        files: mergedFiles.length,
      });

      // 合併期間切換過白板時，畫布內容由 initFromDB 負責。
      if (
        base.currentBoardId !== boardId ||
        useCanvasStore.getState().currentBoardId !== boardId
      ) {
        return;
      }

      // 啟用同步防護，讓 persistMiddleware 的 subscriber 跳過這次 setState。
      // 上方的 IDB 寫入才是資料來源；若讓 persistMiddleware 重寫並標記 dirty，
      // 會產生幽靈 push flags，導致覆蓋遠端的編輯。
      setSyncGuard(true);
      try {
        useCanvasStore.setState((state) => {
          const nodes = applyMergedNodes(mergedNodes, base.nodes, state.nodes);
          const edges = applyMergedEntities(
            mergedEdges,
            base.edges,
            state.edges,
          );
          const groups =
            keepLocalGroups || state.groups !== base.groups
              ? state.groups
              : mapById(remote.groups);
          const keepLocalOrder =
            hasPending("board") || state.nodeOrder !== base.nodeOrder;
          return {
            nodes,
            edges,
            files: applyMergedEntities(mergedFiles, base.files, state.files),
            groups,
            nodeOrder: sanitizeNodeOrder(
              remote.boardMeta && !keepLocalOrder
                ? remote.boardMeta.nodeOrder
                : state.nodeOrder,
              nodes,
            ),
            selectedNodeIds: state.selectedNodeIds.filter((id) => nodes[id]),
            selectedEdgeIds: state.selectedEdgeIds.filter((id) => edges[id]),
            selectedGroupIds: state.selectedGroupIds.filter((id) => groups[id]),
          };
        });
      } finally {
        setSyncGuard(false);
      }
    });
  }

  /** 推送指定的 dirty 變更。會等同一塊白板進行中的同步結束。 */
  async pushPendingChanges(
    boardId: string,
    changes: DirtyRecord[],
  ): Promise<void> {
    await this.runBoardSync(boardId, async () => {
      // 排隊期間這些變更可能已經推送，或被更新的編輯取代，只推仍然有效的。
      const current = new Map(
        (await readPendingChanges(boardId)).map((change) => [
          change.pk,
          change.dirtyAt,
        ]),
      );
      await this.pushChanges(
        boardId,
        changes.filter((change) => current.get(change.pk) === change.dirtyAt),
      );
    });
  }

  private async pushChanges(
    boardId: string,
    changes: DirtyRecord[],
  ): Promise<void> {
    if (changes.length === 0) {
      console.info("[sync] push:skip-no-changes", { boardId });
      return;
    }

    const grouped = groupByEntityType(changes);
    console.info("[sync] push:grouped", {
      boardId,
      node: grouped.node?.length ?? 0,
      edge: grouped.edge?.length ?? 0,
      group: grouped.group?.length ?? 0,
      file: grouped.file?.length ?? 0,
      board: grouped.board?.length ?? 0,
    });

    const keptNodeIds = new Set<string>();
    if (grouped.node) {
      const upserts = await this.dropDeletedAfterEdit(
        "nodes",
        grouped.node.filter((change) => change.action === "upsert"),
      );
      const requestedDeletes = grouped.node.filter(
        (change) => change.action === "delete",
      );
      const deletes = await this.dropEditedAfterDelete(
        "nodes",
        requestedDeletes,
      );
      for (const change of requestedDeletes) {
        if (!deletes.includes(change)) {
          keptNodeIds.add(change.entityId);
        }
      }

      if (upserts.length > 0) {
        const nodes = await NodeRepository.getByIds(
          boardId,
          upserts.map((change) => change.entityId),
        );
        await this.pushNodes(
          boardId,
          nodes.filter((node): node is CanvasNode => Boolean(node)),
        );
      }
      if (deletes.length > 0) {
        await this.softDeleteRemote("nodes", deletes);
      }
    }

    if (grouped.edge) {
      const upserts = await this.dropDeletedAfterEdit(
        "edges",
        grouped.edge.filter((change) => change.action === "upsert"),
      );
      const requestedDeletes = grouped.edge.filter(
        (change) => change.action === "delete",
      );
      // 隨卡片一起刪掉的連線跟著卡片走：兩端都留下才留，否則會變成懸空的連線。
      const deletes = [
        ...requestedDeletes.filter((change) =>
          change.deletedWith?.some((nodeId) => !keptNodeIds.has(nodeId)),
        ),
        ...(await this.dropEditedAfterDelete(
          "edges",
          requestedDeletes.filter((change) => !change.deletedWith),
        )),
      ];

      if (upserts.length > 0) {
        const edges = (
          await EdgeRepository.getByIds(
            boardId,
            upserts.map((change) => change.entityId),
          )
        ).filter((edge): edge is Edge => Boolean(edge));
        // 端點卡片已經在別的裝置刪掉的連線不推，否則會留下懸空的連線。
        const deletedNodeIds = await this.pullDeletedNodeIds([
          ...new Set(edges.flatMap((edge) => [edge.fromNode, edge.toNode])),
        ]);
        await this.pushEdges(
          boardId,
          edges.filter(
            (edge) =>
              !deletedNodeIds.has(edge.fromNode) &&
              !deletedNodeIds.has(edge.toNode),
          ),
        );
      }
      if (deletes.length > 0) {
        await this.softDeleteRemote("edges", deletes);
      }
    }

    if (grouped.group) {
      await this.pushGroups(
        boardId,
        await GroupRepository.getAllForBoard(boardId),
      );
    }

    if (grouped.file) {
      const upserts = await this.dropDeletedAfterEdit(
        "files",
        grouped.file.filter((change) => change.action === "upsert"),
      );
      const deletes = await this.dropFilesInUse(
        grouped.file.filter((change) => change.action === "delete"),
        [...keptNodeIds],
      );

      if (upserts.length > 0) {
        const files = await FileRepository.getByIds(
          boardId,
          upserts.map((change) => change.entityId),
        );
        await this.pushFiles(
          boardId,
          files.filter((file): file is FileRecord => Boolean(file)),
        );
      }
      if (deletes.length > 0) {
        await this.softDeleteRemote("files", deletes);
      }
    }

    if (grouped.board) {
      // 用這個 boardId 的 IDB nodeOrder，不用當前 canvas。切板後 in-flight push 不能把 B 的順序寫進 A。
      const stored = await BoardRepository.getById(boardId);
      if (!stored) {
        console.error("略過 board push：IDB 沒有這個白板", { boardId });
      } else {
        await this.pushBoardNodeOrder(
          boardId,
          stored.nodeOrder,
          stored.updatedAt,
        );
      }
    }

    this.maybeRevalidateBoard(boardId);
  }

  private maybeRevalidateBoard(boardId: string): void {
    void (async () => {
      const { data: board } = await this.client
        .from("boards")
        .select("share_id, share_mode")
        .eq("id", boardId)
        .maybeSingle();
      if (!board || board.share_mode !== "public" || !board.share_id) return;

      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token;
      if (!token) return;

      await fetch("/api/revalidate-share", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ shareId: board.share_id }),
      });
    })().catch((err) =>
      console.warn("[sync] revalidate failed", { boardId, error: err }),
    );
  }

  async maybeRepublishAssets(boardId: string): Promise<void> {
    const { data: board } = await this.client
      .from("boards")
      .select("share_id, share_mode")
      .eq("id", boardId)
      .maybeSingle();
    if (!board || board.share_mode !== "public" || !board.share_id) return;

    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    if (!token) return;

    const res = await fetch("/api/share-publish-assets", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ boardId }),
    });

    if (res.ok) {
      await fetch("/api/revalidate-share", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ shareId: board.share_id }),
      });
    }
  }

  /**
   * 過濾掉過時的 upsert dirty flags。
   * 只保留本地 updatedAt 嚴格大於遠端的變更；delete / board / group 一律保留。
   */
  private async discardStaleUpserts(
    boardId: string,
    changes: DirtyRecord[],
    remote: RemoteBundle,
  ): Promise<DirtyRecord[]> {
    const remoteNodeTs = new Map(
      remote.nodes.map((n) => [n.id, getUpdatedAt(n)]),
    );
    const remoteEdgeTs = new Map(
      remote.edges.map((e) => [e.id, getUpdatedAt(e)]),
    );
    const remoteFileTs = new Map(
      remote.files.map((f) => [f.id, getUpdatedAt(f)]),
    );

    const nodeUpsertIds = changes
      .filter((c) => c.entityType === "node" && c.action === "upsert")
      .map((c) => c.entityId);
    const edgeUpsertIds = changes
      .filter((c) => c.entityType === "edge" && c.action === "upsert")
      .map((c) => c.entityId);
    const fileUpsertIds = changes
      .filter((c) => c.entityType === "file" && c.action === "upsert")
      .map((c) => c.entityId);

    const [localNodes, localEdges, localFiles] = await Promise.all([
      nodeUpsertIds.length > 0
        ? NodeRepository.getByIds(boardId, nodeUpsertIds)
        : Promise.resolve([]),
      edgeUpsertIds.length > 0
        ? EdgeRepository.getByIds(boardId, edgeUpsertIds)
        : Promise.resolve([]),
      fileUpsertIds.length > 0
        ? FileRepository.getByIds(boardId, fileUpsertIds)
        : Promise.resolve([]),
    ]);

    const localNodeTs = new Map<string, number>();
    localNodes.forEach((n, i) => {
      if (n) localNodeTs.set(nodeUpsertIds[i], getUpdatedAt(n));
    });
    const localEdgeTs = new Map<string, number>();
    localEdges.forEach((e, i) => {
      if (e) localEdgeTs.set(edgeUpsertIds[i], getUpdatedAt(e));
    });
    const localFileTs = new Map<string, number>();
    localFiles.forEach((f, i) => {
      if (f) localFileTs.set(fileUpsertIds[i], getUpdatedAt(f));
    });

    const result: DirtyRecord[] = [];
    let discardCount = 0;

    for (const change of changes) {
      if (
        change.action === "delete" ||
        change.entityType === "board" ||
        change.entityType === "group"
      ) {
        result.push(change);
        continue;
      }

      let remoteT: number | undefined;
      let localT: number | undefined;

      if (change.entityType === "node") {
        remoteT = remoteNodeTs.get(change.entityId);
        localT = localNodeTs.get(change.entityId);
      } else if (change.entityType === "edge") {
        remoteT = remoteEdgeTs.get(change.entityId);
        localT = localEdgeTs.get(change.entityId);
      } else if (change.entityType === "file") {
        remoteT = remoteFileTs.get(change.entityId);
        localT = localFileTs.get(change.entityId);
      }

      // 遠端沒有此實體 → 本地新建的，一定要推
      if (remoteT === undefined) {
        result.push(change);
        continue;
      }

      // 本地找不到 → 可能已刪除，跳過
      if (localT === undefined) {
        discardCount++;
        continue;
      }

      // 只在本地嚴格較新時才推送
      if (localT > remoteT) {
        result.push(change);
      } else {
        discardCount++;
      }
    }

    if (discardCount > 0) {
      console.info("[sync] discardStaleUpserts", {
        boardId,
        discarded: discardCount,
        kept: result.length,
      });
    }

    return result;
  }

  /**
   * 拉取遠端資料、推送本地變更，再合併回本地。
   * 整段與同一塊白板的其他推送互斥：拉取之後才推上去的資料不在這份快照裡，
   * 拿它合併會把剛推送的卡片從本地移除。
   */
  async pullWithConflictDetection(boardId: string): Promise<void> {
    await this.runBoardSync(boardId, () => this.pullAndMerge(boardId));
  }

  private async pullAndMerge(boardId: string): Promise<void> {
    // 先刷新 persistMiddleware 尚未落地的寫入，確保使用者的真實編輯
    // 已寫入 IDB 並產生 dirty flags，才開始讀取 pending changes。
    await flushCanvasPersistence();

    // 先拉取遠端資料，再根據時間戳判斷哪些本地變更值得推送。
    // 避免過時的 dirty flags 盲目覆蓋遠端較新的資料。
    let remote = await this.pullFromRemote(boardId);

    if (await changeTracker.hasPendingChanges(boardId)) {
      const changes = await readPendingChanges(boardId);
      const validChanges = await this.discardStaleUpserts(
        boardId,
        changes,
        remote,
      );
      if (validChanges.length > 0) {
        await this.pushChanges(boardId, validChanges);
      }
      await changeTracker.clearChanges(boardId, changes);
      if (validChanges.length > 0) {
        // 先前的快照沒有剛推上去的內容，重新拉取才能拿來合併。
        remote = await this.pullFromRemote(boardId);
      }
    }

    const [localNodes, localEdges, localFiles] = await Promise.all([
      NodeRepository.getAllForBoard(boardId),
      EdgeRepository.getAllForBoard(boardId),
      FileRepository.getAllForBoard(boardId),
    ]);

    const nodeConflicts = detectConflicts(localNodes, remote.nodes);
    const edgeConflicts = detectConflicts(localEdges, remote.edges);
    const fileConflicts = detectConflicts(localFiles, remote.files);

    await this.mergeToLocal(boardId, remote);

    const totalRemoteWins =
      nodeConflicts.remoteWins +
      edgeConflicts.remoteWins +
      fileConflicts.remoteWins;
    const totalLocalWins =
      nodeConflicts.localWins +
      edgeConflicts.localWins +
      fileConflicts.localWins;
    if (totalRemoteWins > 0 || totalLocalWins > 0) {
      console.info(
        `[sync] merged with conflicts: remote=${totalRemoteWins}, local=${totalLocalWins}`,
      );
    }
  }

  async fullSync(boardId: string): Promise<void> {
    await this.pullWithConflictDetection(boardId);
  }
}

export const syncService = new SyncService();
