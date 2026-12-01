import { useState, useEffect, useMemo, useRef, lazy, Suspense, memo } from "react";
import { useHashRoute } from "./hooks/use-hash-route";
import type { HashRoute } from "./hooks/use-hash-route";
import { Sidebar } from "./components/Sidebar";
import { Dashboard } from "./pages/Dashboard";
const DashboardView = memo(Dashboard);
const ServiceListPage = lazy(() => import("./pages/ServiceListPage").then(module => ({ default: module.ServiceListPage })));
const FlowView = lazy(() => import("./pages/FlowView"));
const FilmWizard = lazy(() => import("./pages/FilmWizard"));
const LanguageSelector = lazy(() => import("./pages/LanguageSelector").then(module => ({default:module.LanguageSelector})));
const BookSidebar = lazy(() => import("./components/chat/BookSidebar").then(module => ({ default: module.BookSidebar })));
const BookSidebarToggle = lazy(() => import("./components/chat/BookSidebar").then(module => ({ default: module.BookSidebarToggle })));
import { useSSE } from "./hooks/use-sse";
import { useSessionEvents } from "./hooks/use-session-events";
import { useTheme } from "./hooks/use-theme";
import { i18nForLanguage } from "./hooks/use-i18n";
import { setAppLanguage, tr } from "./lib/app-language";
import { postApi, putApi, useApi } from "./hooks/use-api";
import { useChatStore } from "./store/chat";
import { setBookCreateSessionId, setProjectChatSessionId } from "./pages/chat-page-state";
import { Sun, Moon } from "lucide-react";
import { House } from "lucide-react";

const WorkInspector = lazy(() => import("./pages/WorkInspector").then(module => ({ default: module.WorkInspector })));
// Keep chat split from the dashboard, without suspending the parent route.
// React may delay a Suspense fallback retry even after the chunk is ready.
type ChatModule = typeof import("./pages/ChatPage");
let loadedChatModule: ChatModule | undefined;
let loadingChatModule: Promise<ChatModule> | undefined;
function loadChatModule(): Promise<ChatModule> {
  return loadingChatModule ??= import("./pages/ChatPage").then(value => {
    loadedChatModule = value;
    return value;
  }, reason => {
    loadingChatModule = undefined;
    throw reason;
  });
}

function prepareChat() { void loadChatModule().catch(() => {}); }

function ChatPage(props: import("./pages/ChatPage").ChatPageProps) {
  const [module,setModule] = useState<ChatModule | undefined>(()=>loadedChatModule);
  const [error,setError] = useState<unknown>();
  useEffect(()=>{
    if(module)return;
    let live=true;
    void loadChatModule().then(value=>{if(live)setModule(value);},reason=>{if(live)setError(reason);});
    return ()=>{live=false;};
  },[module]);
  if(error)throw error;
  if(!module)return <div role="status" className="p-6 text-sm text-muted-foreground">{tr("加载中…","Loading…")}</div>;
  return <module.ChatPage {...props}/>;
}
const BookDetail = lazy(() => import("./pages/BookDetail").then(module => ({ default: module.BookDetail })));
const ChapterReader = lazy(() => import("./pages/ChapterReader").then(module => ({ default: module.ChapterReader })));
const Analytics = lazy(() => import("./pages/Analytics").then(module => ({ default: module.Analytics })));
const ServiceDetailPage = lazy(() => import("./pages/ServiceDetailPage").then(module => ({ default: module.ServiceDetailPage })));
const ProjectSettings = lazy(() => import("./pages/ProjectSettings").then(module => ({ default: module.ProjectSettings })));
const TruthFiles = lazy(() => import("./pages/TruthFiles").then(module => ({ default: module.TruthFiles })));
const DaemonControl = lazy(() => import("./pages/DaemonControl").then(module => ({ default: module.DaemonControl })));
const LogViewer = lazy(() => import("./pages/LogViewer").then(module => ({ default: module.LogViewer })));
const StyleManager = lazy(() => import("./pages/StyleManager").then(module => ({ default: module.StyleManager })));
const TranslationManager = lazy(() => import("./pages/TranslationManager").then(module => ({ default: module.TranslationManager })));
const ImportManager = lazy(() => import("./pages/ImportManager").then(module => ({ default: module.ImportManager })));
const RadarView = lazy(() => import("./pages/RadarView").then(module => ({ default: module.RadarView })));
const DoctorView = lazy(() => import("./pages/DoctorView").then(module => ({ default: module.DoctorView })));
const StoryPlayer = lazy(() => import("./pages/StoryPlayer").then(module => ({ default: module.StoryPlayer })));
const StoryGraphTree = lazy(() => import("./pages/StoryGraphTree").then(module => ({ default: module.StoryGraphTree })));

export type { HashRoute as Route } from "./hooks/use-hash-route";

export function deriveActiveBookId(route: HashRoute): string | undefined {
  if ("bookId" in route) return route.bookId;
  return undefined;
}

export function isBookCreateChatRoute(route: HashRoute): boolean {
  return route.page === "book-create";
}

export function deriveStartupGate(input: {
  readonly ready: boolean;
  readonly projectError: string | null;
}): "ready" | "loading" | "error" {
  if (input.ready) return "ready";
  return input.projectError ? "error" : "loading";
}

const NATIVE_HANDOFF_KEY = "zhiyuan.native-handoff";
interface NativeHandoff { sessionId: string; draft: string }
function readNativeHandoff(): NativeHandoff | null {
  const raw = sessionStorage.getItem(NATIVE_HANDOFF_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return typeof value?.sessionId === "string" && typeof value.draft === "string" ? value : null;
  } catch { return null; }
}

export function App() {
  const { route, setRoute } = useHashRoute();
  const sse = useSSE();
  const { theme, setTheme } = useTheme();
  const { data: project, error: projectError, refetch: refetchProject } = useApi<{ language: string; languageExplicit: boolean }>("/project");
  const { t, lang: currentLang } = useMemo(() => i18nForLanguage(project?.language), [project?.language]);
  const [languageSelected, setLanguageSelected] = useState(false);
  const showLanguageSelector = Boolean(project && !project.languageExplicit && !languageSelected);
  const ready = project !== null;
  const [visitedDashboard, setVisitedDashboard] = useState(route.page === "dashboard");
  if (route.page === "dashboard" && !visitedDashboard) setVisitedDashboard(true);
  const dashboardVisible = route.page === "dashboard";
  const dashboardWasVisible = useRef(false);
  useEffect(() => {
    if (!ready || showLanguageSelector || !dashboardVisible) return;
    if (!dashboardWasVisible.current) {
      dashboardWasVisible.current = true;
      return;
    }
    // Refresh after the retained library has had a chance to paint.
    let timer: number | undefined;
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(() => window.dispatchEvent(new Event("zhiyuan:dashboard-revalidate")), 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [dashboardVisible, ready, showLanguageSelector]);
  const [nativeHandoff, setNativeHandoff] = useState(readNativeHandoff);
  const [nativeError, setNativeError] = useState(false);

  const isDark = theme === "dark";

  // 全局语言同步：app-language 是模块级单例，供用不了 hook 的代码（lib 纯函数、
  // store slice）读取。这里在渲染期同步赋值，让子组件在同一次渲染里调用 tr() 时
  // 就读到正确语言（只用 effect 的话，effect 要等本次渲染提交后才执行，本次渲染
  // 里的 tr() 会读到旧语言）。赋值是幂等的模块变量写入，StrictMode 重复渲染无影
  // 响；下面的 effect 在语言加载完成和切换时再设置一次，保证提交后的值也正确。
  setAppLanguage(currentLang);
  useEffect(() => {
    setAppLanguage(currentLang);
  }, [currentLang]);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDark);
  }, [isDark]);

  useEffect(() => {
    if (!nativeHandoff || !ready || showLanguageSelector || nativeError) return;
    let active = true;
    void (async () => {
      const store = useChatStore.getState();
      if (!await store.loadSessionDetail(nativeHandoff.sessionId)) throw Error("Session not available");
      if (!active) return;
      const session = useChatStore.getState().sessions[nativeHandoff.sessionId];
      if (!session) throw Error("Session not available");
      let target: HashRoute;
      if (session.sessionKind === "work" && session.workId && session.profileId) {
        target = {page:"work-chat",workId:session.workId,profileId:session.profileId};
      } else if (session.sessionKind === "interactive-film-authoring" && session.bookId) {
        target = {page:"film-author",projectId:session.bookId};
      } else if (session.bookId) {
        target = {page:"book",bookId:session.bookId};
      } else if (session.sessionKind === "book-create") {
        setBookCreateSessionId(nativeHandoff.sessionId);
        target = {page:"book-create"};
      } else if (!session.sessionKind || session.sessionKind === "chat") {
        setProjectChatSessionId(nativeHandoff.sessionId);
        target = {page:"chat"};
      } else {
        throw Error("This session requires its dedicated Studio surface");
      }
      store.activateSession(nativeHandoff.sessionId);
      store.setInput(nativeHandoff.draft);
      setRoute(target);
      sessionStorage.removeItem(NATIVE_HANDOFF_KEY);
      setNativeHandoff(null);
    })().catch(() => { if (active) setNativeError(true); });
    return () => { active = false; };
  }, [nativeHandoff, ready, showLanguageSelector, nativeError, setRoute]);

  // Keep the fast round23 preload while isolating session updates from the shell.
  useEffect(() => {
    if (!ready || showLanguageSelector || route.page !== "dashboard" || loadedChatModule) return;
    if (typeof window.requestIdleCallback !== "function") return;
    const idle = window.requestIdleCallback(prepareChat);
    return () => window.cancelIdleCallback(idle);
  }, [ready, showLanguageSelector, route.page]);

  useSessionEvents(sse, route, setRoute);

  const nav = useMemo(() => ({
    toDashboard: () => setRoute({ page: "dashboard" }),
    prepareChat,
    toChat: () => { prepareChat(); setRoute({ page: "chat" }); },
    toBook: (bookId: string) => setRoute({ page: "book", bookId }),
    toBookSettings: (bookId: string) => setRoute({ page: "book-settings", bookId }),
    toBookCreate: () => setRoute({ page: "book-create" }),
    toWork: (workId: string) => setRoute({ page: "work", workId }),
    toWorkChat: (workId: string, profileId: string) => setRoute({ page: "work-chat", workId, profileId }),
    toChapter: (bookId: string, chapterNumber: number) =>
      setRoute({ page: "chapter", bookId, chapterNumber }),
    toAnalytics: (bookId: string) => setRoute({ page: "analytics", bookId }),
    toServices: () => setRoute({ page: "services" }),
    toProjectSettings: () => setRoute({ page: "project-settings" }),
    toServiceDetail: (id: string) => setRoute({ page: "service-detail", serviceId: id }),
    toTruth: (bookId: string) => setRoute({ page: "truth", bookId }),
    toDaemon: () => setRoute({ page: "daemon" }),
    toLogs: () => setRoute({ page: "logs" }),
    toStyle: () => setRoute({ page: "style" }),
    toTranslation: () => setRoute({ page: "translation" }),
    toImport: (tab?: "chapters" | "canon" | "fanfic" | "spinoff" | "imitation") => setRoute({ page: "import", ...(tab ? { tab } : {}) }),
    toRadar: () => setRoute({ page: "radar" }),
    toDoctor: () => setRoute({ page: "doctor" }),
    toPlay: (projectId: string) => setRoute({ page: "play", projectId }),
    toFilm: (projectId: string) => setRoute({ page: "film", projectId }),
    toFlow: (projectId: string) => setRoute({ page: "flow", projectId }),
    toFilmAuthor: (projectId: string) => setRoute({ page: "film-author", projectId }),
    toFilmStudio: (projectId: string) => setRoute({ page: "film-studio", projectId }),
  }), [setRoute]);

  const activeBookId = deriveActiveBookId(route);
  const activePage =
    activeBookId
      ? `book:${activeBookId}`
      : route.page === "service-detail"
        ? "services"
        : route.page;

  const startupGate = deriveStartupGate({ ready, projectError });

  if (startupGate === "error") {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-destructive/30 bg-destructive/5 p-6 space-y-4">
          <div>
            <h1 className="text-lg font-semibold text-destructive">无法加载项目配置 / Failed to load project config</h1>
            <p className="mt-2 text-sm text-muted-foreground break-all">{projectError}</p>
          </div>
          {/* 项目配置没加载出来，语言未知，所以这屏中英双语并排展示。 */}
          <p className="text-sm text-muted-foreground">
            请检查项目根目录下的 inkos.json 是否存在且为合法 JSON，然后重试。
            <br />
            Check that inkos.json in the project root exists and is valid JSON, then retry.
          </p>
          <button
            type="button"
            onClick={() => refetchProject()}
            className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
          >
            重试 / Retry
          </button>
        </div>
      </div>
    );
  }

  if (startupGate === "loading") {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="w-12 h-12 border-4 border-primary/20 border-t-primary rounded-full animate-spin" />
      </div>
    );
  }

  if (showLanguageSelector) {
    return (
      <Suspense fallback={<div role="status" className="min-h-screen bg-background"/>}>
      <LanguageSelector
        onSelect={async (lang) => {
          await postApi("/project/language", { language: lang });
          setLanguageSelected(true);
          refetchProject();
        }}
      />
      </Suspense>
    );
  }

  if (nativeHandoff) {
    return (
      <div className="min-h-screen bg-background text-foreground flex items-center justify-center p-6">
        <div className="max-w-lg w-full space-y-4">
          <p role="status">{nativeError ? tr("无法恢复原生会话，草稿仍保留在此。","Could not restore the native session. Your draft is preserved below.") : tr("正在打开会话…","Opening session…")}</p>
          {nativeError && <>
            <textarea aria-label={tr("未发送的草稿","Unsent draft")} className="w-full min-h-40 rounded-lg border p-3 bg-background" readOnly value={nativeHandoff.draft}/>
            <button type="button" onClick={() => setNativeError(false)}>{tr("重试","Retry")}</button>
            <button type="button" className="ml-4" onClick={() => {
              sessionStorage.removeItem(NATIVE_HANDOFF_KEY);
              setNativeHandoff(null);
              setRoute({page:"dashboard"});
            }}>{tr("放弃交接并返回首页","Discard handoff and return home")}</button>
          </>}
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen bg-background text-foreground flex overflow-hidden font-sans">
      {/* Left Sidebar */}
      <Sidebar nav={nav} activePage={activePage} sse={sse} t={t} />

      {/* Center Content */}
      <div className="flex-1 flex flex-col min-w-0 bg-background/30 backdrop-blur-sm">
        {/* Header Strip */}
        <header className="h-14 shrink-0 flex items-center justify-between px-8 border-b border-border/40">
          <div className="flex items-center gap-2">
             <button
               onClick={nav.toDashboard}
               className="inline-flex items-center gap-2 rounded-lg border border-border/50 bg-card/70 px-3.5 py-2 text-[17px] font-semibold text-foreground hover:bg-secondary/50 transition-colors"
             >
               <House size={18} />
               <span>{t("bread.home")}</span>
               <span className="text-muted-foreground/70">/</span>
               <span className="font-serif">InkOS Studio</span>
             </button>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex gap-0.5 bg-muted/50 rounded-lg p-0.5">
              <button
                onClick={async () => {
                  await putApi("/project", { language: "zh" });
                  refetchProject();
                }}
                className={`px-2.5 py-1 text-[16px] font-medium rounded-md ${currentLang === "zh" ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}
              >
                中
              </button>
              <button
                onClick={async () => {
                  await putApi("/project", { language: "en" });
                  refetchProject();
                }}
                className={`px-2.5 py-1 text-[16px] font-medium rounded-md ${currentLang === "en" ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}
              >
                EN
              </button>
            </div>

            <button
              onClick={() => setTheme(isDark ? "light" : "dark")}
              className="text-muted-foreground hover:text-foreground transition-colors"
            >
              {isDark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
          </div>
        </header>

        {/* Main Content Area */}
        <main className="flex-1 relative overflow-y-auto scroll-smooth">
          <Suspense fallback={<div role="status" className="p-6 text-sm text-muted-foreground">{tr("加载中…", "Loading…")}</div>}>
          {visitedDashboard && (
            <div hidden={!dashboardVisible} className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16">
              <DashboardView nav={nav} sse={sse} theme={theme} t={t} />
            </div>
          )}
          {route.page === "work" && (
            <div className="mx-auto w-full max-w-5xl px-6 py-12 md:px-12 lg:py-16 fade-in">
              <WorkInspector workId={route.workId} onBack={nav.toDashboard} onChat={nav.toWorkChat} />
            </div>
          )}
          {route.page === "work-chat" && (
            <div className="absolute inset-0 flex min-w-0">
              <ChatPage
                activeWorkId={route.workId}
                workProfileId={route.profileId}
                mode="work"
                nav={nav}
                theme={theme}
                t={t}
                sse={sse}
              />
            </div>
          )}
          {isBookCreateChatRoute(route) && (
            <div className="absolute inset-0 flex min-w-0">
              <ChatPage
                mode="book-create"
                nav={nav}
                theme={theme}
                t={t}
                sse={sse}
              />
            </div>
          )}
          {route.page === "chat" && (
            <div className="absolute inset-0 flex min-w-0">
              <ChatPage
                mode="project-chat"
                nav={nav}
                theme={theme}
                t={t}
                sse={sse}
              />
            </div>
          )}
          {route.page === "book" && (
            <div className="absolute inset-0 flex min-w-0">
              <ChatPage
                activeBookId={route.bookId}
                mode="book"
                nav={nav}
                theme={theme}
                t={t}
                sse={sse}
              />
              <BookSidebar bookId={route.bookId} theme={theme} t={t} sse={sse} />
              <BookSidebarToggle bookId={route.bookId} theme={theme} t={t} sse={sse} />
            </div>
          )}
          {route.page === "book-settings" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <BookDetail bookId={route.bookId} nav={nav} theme={theme} t={t} sse={sse} />
            </div>
          )}
          {route.page === "chapter" && (
            <div className="mx-auto w-full max-w-[1400px] px-4 py-12 sm:px-6 lg:px-10 lg:py-16 2xl:px-12 fade-in">
              <ChapterReader bookId={route.bookId} chapterNumber={route.chapterNumber} nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "analytics" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <Analytics bookId={route.bookId} nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "services" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <ServiceListPage nav={nav} />
            </div>
          )}
          {route.page === "project-settings" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <ProjectSettings nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "service-detail" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <ServiceDetailPage serviceId={route.serviceId} nav={nav} />
            </div>
          )}
          {route.page === "truth" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <TruthFiles bookId={route.bookId} nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "daemon" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <DaemonControl nav={nav} theme={theme} t={t} sse={sse} />
            </div>
          )}
          {route.page === "logs" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <LogViewer nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "style" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <StyleManager nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "translation" && (
            <div className="max-w-6xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <TranslationManager nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "import" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <ImportManager nav={nav} theme={theme} t={t} initialTab={route.tab} />
            </div>
          )}
          {route.page === "radar" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <RadarView nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "doctor" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <DoctorView nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "play" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <StoryPlayer projectId={route.projectId} nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "film" && (
            <div className="max-w-4xl mx-auto px-6 py-12 md:px-12 lg:py-16 fade-in">
              <StoryGraphTree projectId={route.projectId} nav={nav} theme={theme} t={t} />
            </div>
          )}
          {route.page === "film-author" && (
            <div className="absolute inset-0 flex min-w-0">
              <ChatPage
                activeBookId={route.projectId}
                mode="interactive-film-authoring"
                nav={nav}
                theme={theme}
                t={t}
                sse={sse}
              />
            </div>
          )}
          {route.page === "film-studio" && (
            <Suspense fallback={<div className="p-6 text-sm">{tr("加载创作向导…", "Loading creation wizard…")}</div>}>
              <FilmWizard projectId={route.projectId} nav={nav} theme={theme} t={t} sse={sse} />
            </Suspense>
          )}
          {route.page === "flow" && (
            <Suspense fallback={<div className="p-6 text-sm">{tr("加载流程图…", "Loading flow view…")}</div>}>
              <FlowView projectId={route.projectId} nav={nav} theme={theme} t={t} />
            </Suspense>
          )}
          </Suspense>
        </main>
      </div>
    </div>
  );
}
