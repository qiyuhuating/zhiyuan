import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "../hooks/use-api";
import { useNewSSEMessages, type SSEMessage } from "../hooks/use-sse";
import { applyBookCollectionEvent, shouldRefetchBookCollections, shouldRefetchDaemonStatus } from "../hooks/use-book-activity";
import type { TFunction } from "../hooks/use-i18n";
import { getAppLanguage, tr, type AppLanguage } from "../lib/app-language";
import { setProjectChatSessionId } from "../pages/chat-page-state";
import { useChatStore } from "../store/chat";
import type { ChatRequestedIntent, ChatStore, SessionRuntime } from "../store/chat/types";
import { ConfirmDialog } from "./ConfirmDialog";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import {
  Settings,
  Terminal,
  Plus,
  MessageSquare,
  Gamepad2,
  ScrollText,
  BookPlus,
  BookCopy,
  Feather,
  Wand2,
  FileInput,
  TrendingUp,
  Stethoscope,
  Zap,
  FolderOpen,
  ChevronRight,
  Loader2,
  MoreHorizontal,
  Pencil,
  Trash2,
  GitBranch,
  Clapperboard,
  Rows3,
  Film,
  Languages,
} from "lucide-react";
import { InkosLogo } from "./InkosLogo";

const SessionRenameDialog = lazy(() => import("./SessionRenameDialog"));

// 历史记录里的会话混装多种类型（chat / short / play / book-create），用图标区分。
function SessionKindIcon({ kind, className }: { readonly kind?: string; readonly className?: string }) {
  const Icon =
    kind === "play" ? Gamepad2
    : kind === "short" ? ScrollText
    : kind === "script" ? Clapperboard
    : kind === "storyboard" ? Rows3
    : kind === "interactive-film" ? Film
    : kind === "book-create" ? BookPlus
    : MessageSquare;
  return <Icon size={13} className={className} />;
}

interface BookSummary {
  readonly id: string;
  readonly title: string;
  readonly genre: string;
  readonly status: string;
  readonly chaptersWritten: number;
}

interface Nav {
  toDashboard: () => void;
  toChat: () => void;
  prepareChat?: () => void;
  toBook: (id: string) => void;
  toBookCreate: () => void;
  toServices: () => void;
  toProjectSettings: () => void;
  toDaemon: () => void;
  toLogs: () => void;
  toStyle: () => void;
  toTranslation: () => void;
  toImport: (tab?: "chapters" | "canon" | "fanfic" | "spinoff" | "imitation") => void;
  toRadar: () => void;
  toDoctor: () => void;
  toFilmStudio: (id: string) => void;
}

type SidebarSession = Pick<SessionRuntime, "sessionId" | "title" | "sessionKind" | "isStreaming" | "isDraft"> & {
  readonly firstUserText: string;
  readonly hasMessages: boolean;
};

function createSidebarSessionSelector() {
  let source: ChatStore["sessions"] | undefined;
  let result: Record<string, SidebarSession> = {};
  return (state: ChatStore): Record<string, SidebarSession> => {
    if (source === state.sessions) return result;
    const next: Record<string, SidebarSession> = {};
    let changed = Object.keys(result).length !== Object.keys(state.sessions).length;
    for (const [id, session] of Object.entries(state.sessions)) {
      const previous = result[id];
      if (source?.[id] === session && previous) {
        next[id] = previous;
        continue;
      }
      const firstUserText = session.title ? "" : session.messages.find(message => message.role === "user")?.content?.trim() ?? "";
      const hasMessages = session.messages.length > 0;
      if (previous && previous.title === session.title && previous.sessionKind === session.sessionKind &&
          previous.isStreaming === session.isStreaming && previous.isDraft === session.isDraft &&
          previous.firstUserText === firstUserText && previous.hasMessages === hasMessages) {
        next[id] = previous;
      } else {
        changed = true;
        next[id] = {sessionId:session.sessionId,title:session.title,sessionKind:session.sessionKind,
          isStreaming:session.isStreaming,isDraft:session.isDraft,firstUserText,hasMessages};
      }
    }
    source = state.sessions;
    if (changed) result = next;
    return result;
  };
}

const EMPTY_BOOK_SESSIONS: ReadonlyArray<SidebarSession> = [];
const SidebarBookRow = memo(function SidebarBookRow({
  book, bookSessions, isActiveBook, isExpanded, activeSessionId,
  onToggle, onOpen, onOpenSession, onCreate, onRename, onDelete,
}: {
  book: BookSummary;
  bookSessions: ReadonlyArray<SidebarSession>;
  isActiveBook: boolean;
  isExpanded: boolean;
  activeSessionId: string | null;
  language: AppLanguage;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  onOpenSession: (bookId: string, sessionId: string) => void;
  onCreate: (id: string) => void;
  onRename: (sessionId: string, label: string, title: string | null) => void;
  onDelete: (sessionId: string, label: string) => void;
}) {
  return (
    <div>
      {/* 书名行：箭头展开；标题进入该书，避免聊天区停留在上一本文稿。 */}
      <div className="group/book flex items-center">
        <button
          type="button"
          aria-label={isExpanded ? tr(`折叠 ${book.title}`, `Collapse ${book.title}`) : tr(`展开 ${book.title}`, `Expand ${book.title}`)}
          onClick={() => onToggle(book.id)}
          className="flex h-8 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 hover:bg-secondary/30 hover:text-foreground transition-colors"
        >
          <ChevronRight
            size={12}
            className={`transition-transform ${isExpanded ? "rotate-90" : ""}`}
          />
        </button>
        <button
          type="button"
          onClick={() => onOpen(book.id)}
          className={`flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pr-2 rounded-md text-[15px] leading-6 transition-colors ${
            isActiveBook ? "text-foreground font-medium" : "text-muted-foreground hover:text-foreground hover:bg-secondary/30"
          }`}
        >
          <FolderOpen size={14} className="shrink-0 text-muted-foreground/60" />
          <span className="truncate flex-1 text-left">{book.title}</span>
        </button>
      </div>

      {/* 展开后才显示 session 列表 + 新建按钮 */}
      <Collapse open={isExpanded}>
        <div className="mt-0.5">
          {bookSessions.map((session) => {
            const isActiveSession = isActiveBook && activeSessionId === session.sessionId;
            const label = getSessionLabel(session);
            return (
              <div
                key={session.sessionId}
                className={`group/session flex items-center rounded-md ${isActiveSession ? "bg-secondary/50" : "hover:bg-secondary/30"}`}
              >
                <button
                  type="button"
                  onClick={() => onOpenSession(book.id, session.sessionId)}
                  className="flex min-w-0 flex-1 items-center gap-2 pl-9 pr-2 py-1.5 text-left text-[14px] leading-5 transition-colors"
                >
                  <span className={`truncate flex-1 ${isActiveSession ? "text-foreground" : "text-muted-foreground group-hover/session:text-foreground"}`}>
                    {label}
                  </span>
                  {session.isStreaming ? (
                    <Loader2 size={12} className="shrink-0 animate-spin text-primary" />
                  ) : (
                    <span className="shrink-0 text-[11px] text-muted-foreground/40">
                      {formatRelativeTime(session.sessionId)}
                    </span>
                  )}
                </button>

                <DropdownMenu>
                  <DropdownMenuTrigger className="flex h-6 w-6 shrink-0 items-center justify-center rounded opacity-0 group-hover/session:opacity-100 text-muted-foreground hover:text-foreground transition-opacity">
                    <MoreHorizontal size={14} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="right" align="start" className="w-36">
                    <DropdownMenuItem
                      onClick={() => {
                        onRename(session.sessionId, label, session.title);
                      }}
                    >
                      <Pencil size={14} />
                      <span>{tr("改名", "Rename")}</span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => onDelete(session.sessionId, label)}
                    >
                      <Trash2 size={14} />
                      <span>{tr("删除", "Delete")}</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            );
          })}
          <button
            type="button"
            onClick={() => onCreate(book.id)}
            className="w-full flex items-center gap-2 pl-9 pr-2 py-1.5 text-[13px] text-muted-foreground/50 hover:text-foreground transition-colors"
          >
            <Plus size={12} />
            <span>{tr("新建会话", "New session")}</span>
          </button>
        </div>
      </Collapse>
    </div>
  );
});

export function Sidebar({ nav, activePage, sse, t }: {
  nav: Nav;
  activePage: string;
  sse: { messages: ReadonlyArray<SSEMessage> };
  t: TFunction;
}) {
  const { data, refetch: refetchBooks, mutate: mutateBooks } = useApi<{ books: ReadonlyArray<BookSummary> }>("/books");
  const { data: filmsData, refetch: refetchFilms } = useApi<{ films: ReadonlyArray<{ projectId: string; title: string }> }>("/interactive-films");
  const { data: daemon, refetch: refetchDaemon } = useApi<{ running: boolean }>("/daemon");
  const selectSidebarSessions = useMemo(createSidebarSessionSelector, []);
  const sessions = useChatStore(selectSidebarSessions);
  const sessionIdsByBook = useChatStore((s) => s.sessionIdsByBook);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const bookDataVersion = useChatStore((s) => s.bookDataVersion);
  const loadSessionList = useChatStore((s) => s.loadSessionList);
  const loadSessionDetail = useChatStore((s) => s.loadSessionDetail);
  const activateSession = useChatStore((s) => s.activateSession);
  const createDraftSession = useChatStore((s) => s.createDraftSession);
  const renameSession = useChatStore((s) => s.renameSession);
  const deleteSession = useChatStore((s) => s.deleteSession);
  const setInput = useChatStore((s) => s.setInput);
  const [renameTarget, setRenameTarget] = useState<{ sessionId: string; currentTitle: string } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{ sessionId: string; title: string } | null>(null);
  const [expandedBooks, setExpandedBooks] = useState<Set<string>>(new Set());
  const [projectChatExpanded, setProjectChatExpanded] = useState(true);
  const [myBooksExpanded, setMyBooksExpanded] = useState(true);
  const [filmsExpanded, setFilmsExpanded] = useState(true);

  const books = data?.books ?? [];
  const films = filmsData?.films ?? [];
  const projectChatKey = "__null__";
  const projectChatSessions = useMemo(
    () =>
      (sessionIdsByBook[projectChatKey] ?? [])
        .map((sessionId) => sessions[sessionId])
        .filter((session): session is NonNullable<(typeof sessions)[string]> => {
          if (!session) return false;
          return Boolean(session.title)
            || session.hasMessages
            || session.isDraft
            || session.sessionId === activeSessionId;
        }),
    [activeSessionId, sessionIdsByBook, sessions],
  );

  useNewSSEMessages(sse.messages, (recent) => {
    if (shouldRefetchBookCollections(recent)) {
      let appliedIncrementally = false;
      mutateBooks((current) => {
        const updatedBooks = applyBookCollectionEvent(current?.books ?? [], recent);
        if (!updatedBooks) return current;
        appliedIncrementally = true;
        return { books: updatedBooks };
      });
      if (appliedIncrementally) {
        return;
      }
      refetchBooks();
    }
    if (shouldRefetchDaemonStatus(recent)) {
      refetchDaemon();
    }
  });

  // bookDataVersion 变化（外部数据信号）时才重拉当前已展开书的 session 列表；
  // 展开/折叠本身不触发请求（展开由 toggleBook 驱动，已带"首次加载"判断）。
  useEffect(() => {
    for (const bookId of expandedBooks) {
      void loadSessionList(bookId);
    }
    if (projectChatExpanded) {
      void loadSessionList(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookDataVersion, loadSessionList, projectChatExpanded]);

  const previousBookVersion=useRef(bookDataVersion);
  useEffect(() => {
    if(previousBookVersion.current===bookDataVersion) return;
    previousBookVersion.current=bookDataVersion;
    void refetchFilms();
  }, [bookDataVersion, refetchFilms]);

  useEffect(() => {
    if (activePage === "chat") {
      setProjectChatExpanded(true);
      void loadSessionList(null);
    }
  }, [activePage, loadSessionList]);

  const toggleBook = useCallback((bookId: string) => {
    const opening = !expandedBooks.has(bookId);
    setExpandedBooks(prev => {
      const next = new Set(prev);
      if (next.has(bookId)) next.delete(bookId); else next.add(bookId);
      return next;
    });
    if (opening && useChatStore.getState().sessionIdsByBook[bookId] === undefined) {
      void loadSessionList(bookId);
    }
  }, [expandedBooks, loadSessionList]);

  const openBook = useCallback((bookId: string) => {
    setInput("");
    setExpandedBooks(prev => prev.has(bookId) ? prev : new Set(prev).add(bookId));
    if (useChatStore.getState().sessionIdsByBook[bookId] === undefined) {
      void loadSessionList(bookId);
    }
    nav.toBook(bookId);
  }, [setInput, loadSessionList, nav]);

  const sessionsByBook = useMemo(
    () => Object.fromEntries([...expandedBooks].map(bookId => [
      bookId, (sessionIdsByBook[bookId] ?? []).map(id => sessions[id]).filter(Boolean),
    ])) as Record<string, SidebarSession[]>,
    [expandedBooks, sessionIdsByBook, sessions],
  );

  const openSession = useCallback((bookId: string, sessionId: string) => {
    setInput("");
    activateSession(sessionId);
    if (activePage !== `book:${bookId}`) nav.toBook(bookId);
    void loadSessionDetail(sessionId);
  }, [setInput, activateSession, activePage, nav, loadSessionDetail]);

  const handleCreateSession = useCallback((bookId: string) => {
    setExpandedBooks(prev => prev.has(bookId) ? prev : new Set(prev).add(bookId));
    setInput("");
    createDraftSession(bookId, "book");
    nav.toBook(bookId);
  }, [setInput, createDraftSession, nav]);

  const beginRename = useCallback((sessionId: string, label: string, title: string | null) => {
    setRenameTarget({sessionId, currentTitle: label});
    setRenameValue(title ?? "");
  }, []);
  const beginDelete = useCallback((sessionId: string, label: string) => {
    setDeleteTarget({sessionId, title: label});
  }, []);

  const openProjectChatSession = (sessionId: string) => {
    setInput("");
    activateSession(sessionId);
    setProjectChatSessionId(sessionId);
    if (activePage !== "chat") nav.toChat();
    void loadSessionDetail(sessionId);
  };

  const handleCreateProjectChatSession = (proposalAction?: ChatRequestedIntent) => {
    setProjectChatExpanded(true);
    const sessionId = createDraftSession(
      null,
      "chat",
      undefined,
      proposalAction ? { proposalAction } : undefined,
    );
    setProjectChatSessionId(sessionId);
    setInput("");
    nav.toChat();
  };

  const handleOpenBookCreate = () => {
    setInput("");
    nav.toBookCreate();
  };

  const launchProjectMode = (kind: "short" | "play" | "script" | "storyboard" | "interactive-film", playMode?: "guided" | "open") => {
    setProjectChatExpanded(true);
    // Play mode (分支互动 = guided / 自由互动 = open) is now decided here at the
    // launcher, not via an in-chat button.
    const sessionId = createDraftSession(null, kind, playMode);
    setProjectChatSessionId(sessionId);
    setInput("");
    nav.toChat();
  };

  const handleRenameConfirm = async () => {
    if (!renameTarget) return;
    const nextTitle = renameValue.trim();
    if (!nextTitle) return;
    await renameSession(renameTarget.sessionId, nextTitle);
    setRenameTarget(null);
    setRenameValue("");
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;
    await deleteSession(deleteTarget.sessionId);
    setDeleteTarget(null);
  };

  const activeBookPage = activePage.startsWith("book:") ? activePage : null;
  const activeBookSessionId = activeBookPage ? activeSessionId : null;
  const bookshelf = useMemo(() => (
        <div>
          <SectionHeader label={t("nav.myBooks")} expanded={myBooksExpanded} onToggle={() => setMyBooksExpanded((v) => !v)} />
          <Collapse open={myBooksExpanded}>
          <div className="space-y-0.5 pt-1">
            {books.map(book => {
              const isActiveBook = activeBookPage === `book:${book.id}`;
              const isExpanded = expandedBooks.has(book.id);
              return <SidebarBookRow key={book.id} book={book} isActiveBook={isActiveBook}
                isExpanded={isExpanded} activeSessionId={isActiveBook ? activeBookSessionId : null}
                bookSessions={isExpanded ? sessionsByBook[book.id] ?? EMPTY_BOOK_SESSIONS : EMPTY_BOOK_SESSIONS}
                language={getAppLanguage()} onToggle={toggleBook} onOpen={openBook}
                onOpenSession={openSession} onCreate={handleCreateSession}
                onRename={beginRename} onDelete={beginDelete}/>;
            })}

            {books.length === 0 && (
              <div className="px-3 py-6 text-xs text-muted-foreground/50 italic text-center">
                {t("dash.noBooks")}
              </div>
            )}
          </div>
          </Collapse>
        </div>
  ), [books, activeBookPage, activeBookSessionId, myBooksExpanded, expandedBooks, sessionsByBook, t, toggleBook, openBook, openSession, handleCreateSession, beginRename, beginDelete]);

  return (
    <aside className="w-[260px] shrink-0 border-r border-border bg-background/80 backdrop-blur-md flex flex-col h-full overflow-hidden select-none">
      {/* Logo Area */}
      <div className="px-6 py-8">
        <button
          onClick={nav.toDashboard}
          className="group flex items-center gap-3 hover:opacity-80 transition-all duration-300"
        >
          <InkosLogo className="w-11 h-11 shrink-0 group-hover:scale-105 transition-transform" />
          <div className="flex flex-col">
            <span className="font-serif text-[27px] leading-none italic font-medium">InkOS</span>
            <span className="text-[13px] uppercase tracking-[0.22em] text-muted-foreground font-bold mt-1.5">Studio</span>
          </div>
        </button>
      </div>

      {/* Main Navigation */}
      <div className="flex-1 overflow-y-auto px-4 py-2 space-y-6">
        {/* InkOS Create Section — always visible, two columns. */}
        <div>
          <div className="px-3 mb-2.5">
            <span className="text-[16px] leading-6 uppercase tracking-[0.1em] text-muted-foreground font-bold">
              {t("nav.createSection")}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1">
            <CreateItem icon={<BookPlus size={16} />} label={t("nav.createNovel")} active={activePage === "book-create"} onClick={handleOpenBookCreate} />
            <CreateItem icon={<ScrollText size={16} />} label={t("nav.createShort")} onClick={() => launchProjectMode("short")} />
            <CreateItem icon={<Clapperboard size={16} />} label={t("nav.createScript")} onClick={() => launchProjectMode("script")} />
            <CreateItem icon={<Rows3 size={16} />} label={t("nav.createStoryboard")} onClick={() => launchProjectMode("storyboard")} />
            <CreateItem icon={<Film size={16} />} label={t("nav.createInteractiveFilm")} onClick={() => launchProjectMode("interactive-film")} />
            <CreateItem icon={<Feather size={16} />} label={t("nav.createFanfic")} onClick={() => handleCreateProjectChatSession("fanfic_init")} />
            <CreateItem icon={<BookCopy size={16} />} label={t("nav.createSpinoff")} onClick={() => handleCreateProjectChatSession("spinoff_create")} />
            <CreateItem icon={<Wand2 size={16} />} label={t("nav.createImitation")} onClick={() => handleCreateProjectChatSession("style_imitation")} />
            <CreateItem icon={<FileInput size={16} />} label={t("nav.createContinuation")} onClick={() => handleCreateProjectChatSession("continuation_import")} />
            <CreateItem icon={<Languages size={16} />} label={t("nav.createTranslation")} onClick={() => handleCreateProjectChatSession("translation_create")} />
            <CreateItem icon={<GitBranch size={16} />} label={t("nav.createBranching")} onClick={() => launchProjectMode("play", "guided")} />
            <CreateItem icon={<Gamepad2 size={16} />} label={t("nav.createFree")} onClick={() => launchProjectMode("play", "open")} />
          </div>
        </div>

        {bookshelf}

        {/* 互动影游 Section */}
        <div data-testid="film-projects-section">
          <SectionHeader label={t("nav.createInteractiveFilm")} expanded={filmsExpanded} onToggle={() => setFilmsExpanded((v) => !v)} />
          <Collapse open={filmsExpanded}>
            <div className="space-y-0.5 pt-1">
              {films.map((film) => (
                <button
                  key={film.projectId}
                  type="button"
                  data-testid={`film-project-${film.projectId}`}
                  onClick={() => nav.toFilmStudio(film.projectId)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 rounded-lg text-left hover:bg-secondary/30 transition-colors"
                >
                  <Film size={14} className="shrink-0 text-muted-foreground" />
                  <span className="truncate text-[15px] text-foreground">{film.title}</span>
                </button>
              ))}
              {films.length === 0 && (
                <div className="px-3 py-6 text-xs text-muted-foreground/50 italic text-center">
                  {tr("还没有互动影游项目", "No interactive film projects yet")}
                </div>
              )}
            </div>
          </Collapse>
        </div>

        {/* Sessions Section */}
        <div>
          <SectionHeader
            label={t("nav.history")}
            expanded={projectChatExpanded}
            onToggle={() => {
              const next = !projectChatExpanded;
              setProjectChatExpanded(next);
              if (next) {
                nav.toChat();
                if (sessionIdsByBook[projectChatKey] === undefined) {
                  void loadSessionList(null);
                }
              }
            }}
          />
          <div className="space-y-1">
            <div>
              <Collapse open={projectChatExpanded}>
                <div className="pt-1">
                  {projectChatSessions.map((session) => {
                    const isActiveSession = activePage === "chat" && activeSessionId === session.sessionId;
                    const label = getSessionLabel(session);
                    return (
                      <div
                        key={session.sessionId}
                        className={`group/session flex items-center rounded-md ${isActiveSession ? "bg-secondary/50" : "hover:bg-secondary/30"}`}
                      >
                        <button
                          type="button"
                          onPointerEnter={nav.prepareChat}
                          onFocus={nav.prepareChat}
                          onClick={() => openProjectChatSession(session.sessionId)}
                          className="flex min-w-0 flex-1 items-center gap-2 pl-2 pr-2 py-1.5 text-left text-[14px] leading-5 transition-colors"
                        >
                          <SessionKindIcon
                            kind={session.sessionKind}
                            className={`shrink-0 ${isActiveSession ? "text-foreground" : "text-muted-foreground/60 group-hover/session:text-foreground"}`}
                          />
                          <span className={`truncate flex-1 ${isActiveSession ? "text-foreground" : "text-muted-foreground group-hover/session:text-foreground"}`}>
                            {label}
                          </span>
                          {session.isStreaming ? (
                            <Loader2 size={12} className="shrink-0 animate-spin text-primary" />
                          ) : (
                            <span className="shrink-0 text-[11px] text-muted-foreground/40">
                              {formatRelativeTime(session.sessionId)}
                            </span>
                          )}
                        </button>

                        <DropdownMenu>
                          <DropdownMenuTrigger className="flex h-6 w-6 shrink-0 items-center justify-center rounded opacity-0 group-hover/session:opacity-100 text-muted-foreground hover:text-foreground transition-opacity">
                            <MoreHorizontal size={14} />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent side="right" align="start" className="w-36">
                            <DropdownMenuItem
                              onClick={() => {
                                setRenameTarget({ sessionId: session.sessionId, currentTitle: label });
                                setRenameValue(session.title ?? "");
                              }}
                            >
                              <Pencil size={14} />
                              <span>{tr("改名", "Rename")}</span>
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              onClick={() => setDeleteTarget({ sessionId: session.sessionId, title: label })}
                            >
                              <Trash2 size={14} />
                              <span>{tr("删除", "Delete")}</span>
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => handleCreateProjectChatSession()}
                    className="w-full flex items-center gap-2 pl-2 pr-2 py-1.5 text-[13px] text-muted-foreground/50 hover:text-foreground transition-colors"
                  >
                    <Plus size={12} />
                    <span>{tr("新建会话", "New session")}</span>
                  </button>
                </div>
              </Collapse>
            </div>
          </div>
        </div>

        {/* System Section */}
        <div>
          <div className="px-3 mb-3">
            <span className="text-[11px] uppercase tracking-widest text-muted-foreground font-bold">
              {t("nav.system")}
            </span>
          </div>
          <div className="space-y-1">
            <SidebarItem
              label={t("nav.config")}
              icon={<Settings size={16} />}
              active={activePage === "services"}
              onClick={nav.toServices}
            />
            <SidebarItem
              label={t("nav.projectSettings")}
              icon={<Settings size={16} />}
              active={activePage === "project-settings"}
              onClick={nav.toProjectSettings}
            />
            <SidebarItem
              label={t("nav.daemon")}
              icon={<Zap size={16} />}
              active={activePage === "daemon"}
              onClick={nav.toDaemon}
              badge={daemon?.running ? t("nav.running") : undefined}
              badgeColor={daemon?.running ? "bg-emerald-500/10 text-emerald-500" : "bg-muted text-muted-foreground"}
            />
            <SidebarItem
              label={t("nav.logs")}
              icon={<Terminal size={16} />}
              active={activePage === "logs"}
              onClick={nav.toLogs}
            />
          </div>
        </div>

        {/* Tools Section */}
        <div>
          <div className="px-3 mb-3">
            <span className="text-[11px] uppercase tracking-widest text-muted-foreground font-bold">
              {t("nav.tools")}
            </span>
          </div>
          <div className="space-y-1">
            <SidebarItem
              label={t("nav.translation")}
              icon={<Languages size={16} />}
              active={activePage === "translation"}
              onClick={nav.toTranslation}
            />
            <SidebarItem
              label={t("nav.style")}
              icon={<Wand2 size={16} />}
              active={activePage === "style"}
              onClick={nav.toStyle}
            />
            <SidebarItem
              label={t("nav.import")}
              icon={<FileInput size={16} />}
              active={activePage === "import"}
              onClick={() => nav.toImport()}
            />
            <SidebarItem
              label={t("nav.radar")}
              icon={<TrendingUp size={16} />}
              active={activePage === "radar"}
              onClick={nav.toRadar}
            />
            <SidebarItem
              label={t("nav.doctor")}
              icon={<Stethoscope size={16} />}
              active={activePage === "doctor"}
              onClick={nav.toDoctor}
            />
          </div>
        </div>
      </div>

      {/* Footer / Status Area — only show when agent is online */}
      {daemon?.running && (
        <div className="p-4 border-t border-border bg-secondary/40">
          <div className="flex items-center gap-3 px-3 py-2 rounded-lg bg-card border border-border shadow-sm">
            <div className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            <span className="text-[11px] font-semibold text-foreground/80 uppercase tracking-wider">
              {t("nav.agentOnline")}
            </span>
          </div>
        </div>
      )}

      {renameTarget && <Suspense fallback={null}>
        <SessionRenameDialog value={renameValue} onChange={setRenameValue}
          onCancel={() => {setRenameTarget(null);setRenameValue("");}}
          onConfirm={() => void handleRenameConfirm()} />
      </Suspense>}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={tr("删除会话", "Delete Session")}
        message={tr(
          `确认删除“${deleteTarget?.title ?? ""}”吗？该操作只删除这条会话，不影响书籍内容。`,
          `Delete "${deleteTarget?.title ?? ""}"? This only removes the session; the book content is not affected.`,
        )}
        confirmLabel={tr("删除", "Delete")}
        cancelLabel={tr("取消", "Cancel")}
        variant="danger"
        onConfirm={() => void handleDeleteConfirm()}
        onCancel={() => setDeleteTarget(null)}
      />
    </aside>
  );
}

function getSessionLabel(session: SidebarSession): string {
  if (session.title) return session.title;
  // 后端会在第一条用户消息发送时立即把消息内容持久化为占位标题。
  // 这里处理的是"已有消息但标题还没同步回来"的短暂中间态（乐观显示）。
  const firstUserMsg = session.firstUserText;
  if (firstUserMsg) {
    const oneLine = firstUserMsg.replace(/\s+/g, " ");
    return oneLine;
  }
  return tr("新会话", "New session");
}

function formatRelativeTime(sessionId: string): string {
  const rawTs = Number(sessionId.split("-")[0]);
  if (!Number.isFinite(rawTs)) return "";
  const diff = Date.now() - rawTs;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return tr("刚刚", "just now");
  if (minutes < 60) return tr(`${minutes} 分钟`, `${minutes}m`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tr(`${hours} 小时`, `${hours}h`);
  const days = Math.floor(hours / 24);
  if (days < 30) return tr(`${days} 天`, `${days}d`);
  const months = Math.floor(days / 30);
  return tr(`${months} 个月`, `${months}mo`);
}

// Smooth collapse via grid-template-rows 0fr→1fr (content-height-agnostic, no JS measuring).
function Collapse({ open, children }: { open: boolean; children: React.ReactNode }) {
  return (
    <div className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
      <div className="overflow-hidden">{children}</div>
    </div>
  );
}

function SectionHeader({ label, expanded, onToggle }: {
  label: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="group flex w-full items-center gap-1.5 px-3 py-2 text-left"
    >
      <span className="flex-1 text-[16px] leading-6 uppercase tracking-[0.1em] text-muted-foreground font-bold group-hover:text-foreground transition-colors">
        {label}
      </span>
      <ChevronRight
        size={15}
        className={`text-muted-foreground/50 transition-transform duration-200 ${expanded ? "rotate-90" : ""}`}
      />
    </button>
  );
}

function CreateItem({ icon, label, active, onClick }: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-2.5 text-left text-[16px] leading-6 transition-all ${
        active
          ? "border border-border bg-secondary text-foreground font-medium shadow-sm"
          : "text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
      }`}
    >
      <span className={`shrink-0 ${active ? "text-primary" : ""}`}>{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

function SidebarItem({ label, icon, active, onClick, badge, badgeColor }: {
  label: string;
  icon: React.ReactNode;
  active: boolean;
  onClick: () => void;
  badge?: string;
  badgeColor?: string;
}) {
  return (
    <button
      onClick={onClick}
      className={`w-full group flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-all duration-200 ${
        active
          ? "bg-secondary text-foreground font-medium shadow-sm border border-border"
          : "text-foreground font-medium hover:text-foreground hover:bg-secondary/50"
      }`}
    >
      <span className={`transition-colors ${active ? "text-primary" : "text-muted-foreground group-hover:text-foreground"}`}>
        {icon}
      </span>
      <span className="flex-1 text-left">{label}</span>
      {badge && (
        <span className={`text-[9px] px-1.5 py-0.5 rounded-full font-bold uppercase tracking-tight ${badgeColor}`}>
          {badge}
        </span>
      )}
    </button>
  );
}
