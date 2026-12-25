import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  LayoutDashboard,
  MoreHorizontal,
  PanelLeftClose,
  Plus,
  Settings,
  X,
} from "lucide-react";
import type { Board } from "../../types/board";
import { cn } from "../../lib/utils";
import { filterBoardsByQuery } from "./boardSearch";
import { SIDEBAR_TRANSITION_MS } from "./sidebarTransition";
import { useAuthStore } from "../../stores/authStore";
import { getAvatarUrl, getDisplayName } from "../../lib/userMetadata";
import { useSignOut } from "../../hooks/useSignOut";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";

export interface SidebarProps {
  isOpen: boolean;
  setIsOpen: (isOpen: boolean) => void;
  boards: Board[];
  activeBoardId: string | undefined;
  onSelectBoard: (id: string) => void;
  onCreateBoard: (title: string) => void;
  onRenameBoard: (id: string, title: string) => void;
  onDeleteBoard: (id: string) => void;
  onDuplicateBoard: (id: string) => void;
  duplicatingBoardIds: string[];
}

type BoardRowProps = {
  board: Board;
  activeBoardId: string | undefined;
  canDelete: boolean;
  isDuplicating: boolean;
  onSelectBoard: (id: string) => void;
  onRenameBoard: (id: string, title: string) => void;
  onDeleteBoard: (id: string) => void;
  onDuplicateBoard: (id: string) => void;
};

function BoardRow({
  board,
  activeBoardId,
  canDelete,
  isDuplicating,
  onSelectBoard,
  onRenameBoard,
  onDeleteBoard,
  onDuplicateBoard,
}: BoardRowProps) {
  const { t } = useTranslation();
  const isActive = board.id === activeBoardId;
  const rowRef = useRef<HTMLDivElement>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState(board.title);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isEditing) {
      return;
    }

    const rafId = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [isEditing]);

  useEffect(() => {
    if (!isMenuOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }

      const isInsideRow = rowRef.current?.contains(target) ?? false;
      const isInsideMenu = target.closest(
        `[data-board-menu-content="${board.id}"]`,
      );
      if (!isInsideRow && !isInsideMenu) {
        setIsMenuOpen(false);
      }
    };

    window.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [board.id, isMenuOpen]);

  const handleSelect = () => {
    onSelectBoard(board.id);
  };

  const confirmRename = () => {
    const nextTitle = draftTitle.trim();
    setIsEditing(false);
    setDraftTitle(board.title);

    if (nextTitle.length === 0 || nextTitle === board.title) {
      return;
    }

    onRenameBoard(board.id, nextTitle);
  };

  const cancelRename = () => {
    setIsEditing(false);
    setDraftTitle(board.title);
  };

  return (
    <>
      <div
        ref={rowRef}
        role="button"
        tabIndex={0}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        onContextMenu={(event) => {
          event.preventDefault();
          setIsMenuOpen(true);
        }}
        onClick={handleSelect}
        onKeyDown={(event) => {
          // Keys bubbling up from the menu button or menu items are theirs.
          if (event.target !== event.currentTarget) {
            return;
          }
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            handleSelect();
          }
        }}
        className={cn(
          "group flex items-center gap-2 rounded-[6px] border px-3 py-2 text-[14px] transition-all duration-300 ease-[cubic-bezier(0.4,0,0.2,1)]",
          isActive
            ? "border-[#E5E3DF] bg-[#FFFFFF] text-[#1C1C1A] shadow-[0_1px_3px_rgba(0,0,0,0.02)]"
            : "border-transparent bg-transparent text-[#6B6B66] hover:bg-[#EBF0E9] hover:text-[#5E6E58]",
        )}
      >
        <LayoutDashboard
          className={cn("h-4 w-4 shrink-0", isActive ? "text-[#8B9D83]" : "")}
        />

        {isEditing ? (
          <input
            ref={inputRef}
            value={draftTitle}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => setDraftTitle(event.target.value)}
            onBlur={confirmRename}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                event.preventDefault();
                confirmRename();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                cancelRename();
              }
            }}
            className="h-6 min-w-0 flex-1 rounded border border-[#E5E3DF] bg-[#FFFFFF] px-2 text-[14px] text-[#1C1C1A] outline-none"
            aria-label={t("sidebar.renameLabel", { title: board.title })}
          />
        ) : (
          <>
            <span className="min-w-0 flex-1 truncate">{board.title}</span>
            <span className="shrink-0 text-[11px] tabular-nums text-[#A3A29D]">
              {isDuplicating ? t("sidebar.duplicating") : board.nodeCount}
            </span>
          </>
        )}

        <DropdownMenu
          open={isMenuOpen}
          onOpenChange={setIsMenuOpen}
          modal={false}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("sidebar.boardMenu", { title: board.title })}
              onClick={(event) => event.stopPropagation()}
              className={cn(
                "flex h-6 w-6 items-center justify-center rounded-[6px] text-[#6B6B66] transition-opacity duration-200 hover:bg-[#EBF0E9] hover:text-[#5E6E58]",
                isHovered || isMenuOpen ? "opacity-100" : "opacity-0",
              )}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>

          <DropdownMenuContent
            align="end"
            sideOffset={8}
            className="w-36 border-[#E5E3DF] bg-[#FFFFFF]"
            onClick={(event) => event.stopPropagation()}
            onInteractOutside={() => setIsMenuOpen(false)}
            onEscapeKeyDown={() => setIsMenuOpen(false)}
            data-board-menu-content={board.id}
          >
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                setIsMenuOpen(false);
                setDraftTitle(board.title);
                setIsEditing(true);
              }}
            >
              {t("sidebar.rename")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={isDuplicating}
              onSelect={(event) => {
                event.preventDefault();
                setIsMenuOpen(false);
                onDuplicateBoard(board.id);
              }}
            >
              {t("sidebar.duplicate")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!canDelete || isDuplicating}
              className="text-[#B8635A] focus:text-[#B8635A]"
              onSelect={(event) => {
                event.preventDefault();
                if (!canDelete || isDuplicating) {
                  return;
                }

                setIsDeleteDialogOpen(true);
              }}
            >
              {t("sidebar.delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <AlertDialog
        open={isDeleteDialogOpen}
        onOpenChange={(open) => setIsDeleteDialogOpen(open)}
      >
        <AlertDialogContent className="border-[#E5E3DF] bg-[#FFFFFF]">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("sidebar.deleteDialog.title")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("sidebar.deleteDialog.description", { title: board.title })}
            </AlertDialogDescription>
          </AlertDialogHeader>

          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("sidebar.deleteDialog.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-[#B8635A] hover:bg-[#A65850]"
              onClick={() => onDeleteBoard(board.id)}
            >
              {t("sidebar.deleteDialog.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function Sidebar({
  isOpen,
  setIsOpen,
  boards,
  activeBoardId,
  onSelectBoard,
  onCreateBoard,
  onRenameBoard,
  onDeleteBoard,
  onDuplicateBoard,
  duplicatingBoardIds,
}: SidebarProps) {
  const { t } = useTranslation();
  const { isSigningOut, handleSignOut } = useSignOut();
  const user = useAuthStore((s) => s.user);
  const avatarUrl = user ? getAvatarUrl(user) : null;
  const displayName = user ? getDisplayName(user) : null;
  const userInitial = displayName?.[0]?.toUpperCase() ?? "E";
  const [query, setQuery] = useState("");
  const [isComposing, setIsComposing] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const filteredBoards = filterBoardsByQuery(boards, query, { isComposing });
  const hasNoResults = boards.length > 0 && filteredBoards.length === 0;

  const clearSearch = () => {
    setQuery("");
    setIsComposing(false);
  };

  return (
    <>
      {/* Mobile overlay backdrop */}
      {isOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/20 md:hidden"
          onClick={() => setIsOpen(false)}
          aria-hidden
        />
      )}
      <aside
        className={cn(
          "shrink-0 overflow-hidden transition-all ease-[cubic-bezier(0.16,1,0.3,1)]",
          // Mobile: overlay mode (fixed); Desktop: push mode (relative)
          "fixed inset-y-0 left-0 z-40 md:relative md:inset-auto md:z-auto md:h-screen",
          isOpen
            ? "w-64 border-r border-[#E5E3DF] opacity-100"
            : "w-0 border-r-0 opacity-0 pointer-events-none md:pointer-events-auto",
        )}
        style={{ transitionDuration: `${SIDEBAR_TRANSITION_MS}ms` }}
        aria-hidden={!isOpen}
      >
        <div className="relative flex h-full w-64 flex-col bg-[#FAFAF8]">
          <div className="pointer-events-none absolute inset-0 bg-[#F3F2EF] opacity-40" />

          <div className="relative z-10 flex h-full flex-col">
            <header className="flex h-14 items-center justify-between border-b border-[#F0EEEA] px-4">
              <div className="flex items-center gap-2">
                {avatarUrl ? (
                  <img
                    src={avatarUrl}
                    alt={t("sidebar.avatar.alt", { name: displayName })}
                    className="h-5 w-5 rounded-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div
                    className="flex h-5 w-5 items-center justify-center rounded-full bg-[#8B9D83] text-[12px] font-bold text-white"
                    style={{ fontFamily: "var(--font-serif)" }}
                  >
                    {userInitial}
                  </div>
                )}
                <span className="truncate text-[14px] font-medium text-[#1C1C1A]">
                  {displayName ?? t("sidebar.workspace")}
                </span>
              </div>

              <button
                type="button"
                className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[#6B6B66] transition-colors duration-300 hover:bg-[#EBF0E9] hover:text-[#5E6E58]"
                onClick={() => setIsOpen(false)}
                aria-label={t("sidebar.collapse")}
              >
                <PanelLeftClose className="h-4 w-4" />
              </button>
            </header>

            <div className="px-2 pt-3">
              <div className="mb-2 flex items-center justify-between px-2">
                <p className="text-[12px] tracking-wider text-[#A3A29D] uppercase">
                  {t("sidebar.boards")}
                </p>
                <button
                  type="button"
                  className="flex h-6 w-6 items-center justify-center rounded-[6px] text-[#6B6B66] transition-colors duration-300 hover:bg-[#EBF0E9] hover:text-[#5E6E58]"
                  aria-label={t("sidebar.createBoard")}
                  onClick={() => {
                    clearSearch();
                    onCreateBoard(t("sidebar.defaultBoardTitle"));
                  }}
                >
                  <Plus className="h-4 w-4" />
                </button>
              </div>

              <div className="relative mb-2">
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onCompositionStart={() => setIsComposing(true)}
                  onCompositionEnd={() => setIsComposing(false)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") {
                      return;
                    }

                    // Keep the canvas window listener from deselecting.
                    event.stopPropagation();
                    // While composing, Escape belongs to the input method.
                    if (!event.nativeEvent.isComposing && !isComposing) {
                      clearSearch();
                    }
                  }}
                  aria-label={t("sidebar.search.placeholder")}
                  placeholder={t("sidebar.search.placeholder")}
                  className="h-8 w-full rounded-[6px] border border-[#E5E3DF] bg-[#FFFFFF] pr-8 pl-3 text-[14px] text-[#1C1C1A] outline-none placeholder:text-[#A3A29D] focus:border-[#8B9D83]"
                />
                {query !== "" && (
                  <button
                    type="button"
                    className="absolute top-1 right-1 flex h-6 w-6 items-center justify-center rounded-[6px] text-[#6B6B66] transition-colors duration-300 hover:bg-[#EBF0E9] hover:text-[#5E6E58]"
                    aria-label={t("sidebar.search.clear")}
                    onClick={() => {
                      clearSearch();
                      searchInputRef.current?.focus();
                    }}
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-2 pb-3">
              <div role="status">
                {hasNoResults && (
                  <p className="px-3 py-2 text-[14px] text-[#A3A29D]">
                    {t("sidebar.search.noResults")}
                  </p>
                )}
              </div>
              {!hasNoResults && (
                <ul className="space-y-1">
                  {filteredBoards.map((board) => (
                    <li key={board.id}>
                      <BoardRow
                        board={board}
                        activeBoardId={activeBoardId}
                        canDelete={boards.length > 1}
                        isDuplicating={duplicatingBoardIds.includes(board.id)}
                        onSelectBoard={onSelectBoard}
                        onRenameBoard={onRenameBoard}
                        onDeleteBoard={onDeleteBoard}
                        onDuplicateBoard={onDuplicateBoard}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <footer className="border-t border-[#F0EEEA] p-2">
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t("sidebar.settings")}
                    className="flex w-full items-center gap-2 rounded-[6px] border border-transparent px-3 py-2 text-[14px] text-[#6B6B66] transition-all duration-300 ease-[cubic-bezier(0.4,0,0.2,1)] hover:bg-[#EBF0E9] hover:text-[#5E6E58]"
                  >
                    <Settings className="h-4 w-4" />
                    <span>{t("sidebar.settings")}</span>
                  </button>
                </DropdownMenuTrigger>

                <DropdownMenuContent
                  align="start"
                  side="top"
                  className="w-40 border-[#E5E3DF] bg-[#FFFFFF]"
                >
                  <DropdownMenuItem
                    disabled={isSigningOut}
                    className="justify-center text-[#B8635A] focus:text-[#B8635A]"
                    onSelect={(event) => {
                      event.preventDefault();
                      handleSignOut();
                    }}
                  >
                    {isSigningOut
                      ? t("header.button.signingOut")
                      : t("header.button.signOut")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </footer>
          </div>
        </div>
      </aside>
    </>
  );
}
