import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { PanelLeftOpen } from "lucide-react";
import { Sidebar } from "../components/layout/Sidebar";
import { useDashboardKeyboard } from "../hooks/useDashboardKeyboard";
import { removeBoardSnapshot } from "../stores/boardSnapshotStorage";
import { useDashboardStore } from "../stores/dashboardStore";
import { useSyncNoticeStore } from "../stores/syncNoticeStore";
import { CanvasPage } from "./CanvasPage";

const SIDEBAR_OPEN_STORAGE_KEY = "serenity-canvas:sidebar-open";

function DashboardSidebar({
  isOpen,
  setIsOpen,
}: {
  isOpen: boolean;
  setIsOpen: (nextIsOpen: boolean) => void;
}) {
  const { t } = useTranslation();
  const boards = useDashboardStore((state) => state.boards);
  const activeBoardId = useDashboardStore((state) => state.activeBoardId);
  const setActiveBoardId = useDashboardStore((state) => state.setActiveBoardId);
  const createBoard = useDashboardStore((state) => state.createBoard);
  const renameBoard = useDashboardStore((state) => state.renameBoard);
  const deleteBoard = useDashboardStore((state) => state.deleteBoard);
  const duplicateBoard = useDashboardStore((state) => state.duplicateBoard);
  const duplicatingBoardIds = useDashboardStore(
    (state) => state.duplicatingBoardIds,
  );
  const showWarning = useSyncNoticeStore((state) => state.showWarning);

  const handleDeleteBoard = (id: string) => {
    deleteBoard(id);
    removeBoardSnapshot(id);
  };

  const handleDuplicateBoard = async (id: string) => {
    const outcome = await duplicateBoard(id, t("sidebar.duplicateTitlePrefix"));

    if (outcome?.status === "offline") {
      showWarning(
        t("duplicateNotice.offline"),
        t("duplicateNotice.offlineTitle"),
      );
    } else if (outcome?.status === "failed") {
      showWarning(
        t("duplicateNotice.failed"),
        t("duplicateNotice.failedTitle"),
      );
    } else if (outcome?.status === "success" && outcome.missingImages > 0) {
      showWarning(
        t("duplicateNotice.missing"),
        t("duplicateNotice.missingTitle"),
      );
    }
  };

  return (
    <Sidebar
      isOpen={isOpen}
      setIsOpen={setIsOpen}
      boards={boards}
      activeBoardId={activeBoardId ?? undefined}
      onSelectBoard={setActiveBoardId}
      onCreateBoard={createBoard}
      onRenameBoard={renameBoard}
      onDeleteBoard={handleDeleteBoard}
      onDuplicateBoard={handleDuplicateBoard}
      duplicatingBoardIds={duplicatingBoardIds}
    />
  );
}

export function DashboardPage() {
  const { t } = useTranslation();
  const activeBoardId = useDashboardStore((state) => state.activeBoardId);
  const loadBoards = useDashboardStore((state) => state.loadBoards);
  const [isOpen, setIsOpen] = useState(
    () => localStorage.getItem(SIDEBAR_OPEN_STORAGE_KEY) !== "false",
  );

  useEffect(() => {
    loadBoards();
  }, [loadBoards]);

  const handleSetIsOpen = (nextIsOpen: boolean) => {
    setIsOpen(nextIsOpen);
    localStorage.setItem(SIDEBAR_OPEN_STORAGE_KEY, String(nextIsOpen));
  };

  const handleToggleSidebar = useCallback(() => {
    setIsOpen((prev) => {
      const next = !prev;
      localStorage.setItem(SIDEBAR_OPEN_STORAGE_KEY, String(next));
      return next;
    });
  }, []);

  useDashboardKeyboard({ onToggleSidebar: handleToggleSidebar });

  return (
    <div className="flex min-h-screen w-full overflow-x-hidden bg-[#FAFAF8]">
      <DashboardSidebar isOpen={isOpen} setIsOpen={handleSetIsOpen} />

      <div className="relative min-h-screen min-w-0 flex-1 overflow-hidden">
        {!isOpen ? (
          <button
            type="button"
            className="absolute top-4 left-4 z-40 flex h-9 w-9 items-center justify-center rounded-[6px] border border-[#E5E3DF] bg-[#FFFFFF] text-[#6B6B66] transition-colors duration-300 hover:bg-[#EBF0E9] hover:text-[#5E6E58]"
            onClick={() => handleSetIsOpen(true)}
            aria-label={t("dashboard.sidebar.expand")}
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
        ) : null}

        {/* 傳遞 sidebarOpen 讓 Toolbar 能跟隨側邊欄位移 */}
        {activeBoardId ? (
          <CanvasPage boardId={activeBoardId} sidebarOpen={isOpen} />
        ) : null}
      </div>
    </div>
  );
}
