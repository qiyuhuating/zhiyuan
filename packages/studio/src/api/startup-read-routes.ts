import type { Hono } from "hono";
import { StateManager, LibraryProgressProjection } from "@actalk/inkos-core/state/manager";
import { listWorkManifests } from "@actalk/inkos-core/harness/work-store";
import { listBookSessions } from "@actalk/inkos-core/interaction/book-session-store";
import { loadStoryGraph } from "@actalk/inkos-core/interactive-film/graph-store";
import type { loadProjectConfigSnapshot } from "@actalk/inkos-core/utils/config-loader";
import { ApiError } from "./errors.js";
import { registerServiceRead } from "./service-read.js";

interface StudioBookListSummary {
  readonly id: string;
  readonly title: string;
  readonly genre: string;
  readonly status: string;
  readonly chaptersWritten: number;
  readonly [key: string]: unknown;
}

export async function loadStudioBookListSummary(
  state: StateManager,
  bookId: string,
  projection?: LibraryProgressProjection,
): Promise<StudioBookListSummary> {
  const book = await state.loadBookConfig(bookId);
  const chaptersWritten = projection
    ? await projection.read(state.bookDir(bookId))
    : await state.getNextChapterNumber(bookId) - 1;
  return { ...book, chaptersWritten };
}


/** The same readers serve standalone Studio and the lightweight desktop host. */
export function registerStartupReadRoutes(app: Hono, root: string, readProject: () => ReturnType<typeof loadProjectConfigSnapshot>): void {
  const state = new StateManager(root);
  app.get("/api/v1/project", async c => {
    try {
      const { config, languageExplicit } = await readProject();
      return c.json({name:config.name,language:config.language,languageExplicit,model:config.llm.model,provider:config.llm.provider,baseUrl:config.llm.baseUrl,stream:config.llm.stream,temperature:config.llm.temperature});
    } catch (error) {
      throw new ApiError(500,"PROJECT_CONFIG_INVALID",`Failed to load inkos.json: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  type Works = Awaited<ReturnType<typeof listWorkManifests>>;
  const summarizeWorks = (works: Works) => ({
    works: works.map(work => ({ ...work, artifactCount: work.artifacts.length })),
  });
  const summarizeBooks = async (works: Works) => {
    const projection = await LibraryProgressProjection.open(root);
    const entries = await Promise.all(works.filter(work => work.profileId === "longform-novel").map(async ({id}) => {
      try {
        return { book: await loadStudioBookListSummary(state, id, projection) };
      } catch (error) {
        // A canonical Work can exist before its book foundation is written.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { incompleteWorkId: id };
        throw error;
      }
    }));
    await projection.persist();
    return {
      books: entries.flatMap(entry => entry.book ? [entry.book] : []),
      incompleteWorkIds: entries.flatMap(entry => entry.incompleteWorkId ? [entry.incompleteWorkId] : []),
    };
  };
  const summarizeFilms = async (works: Works) => {
    const films: Array<{ projectId: string; title: string }> = [];
    for (const work of works) {
      if (work.profileId !== "interactive-film") continue;
      try {
        const graph = await loadStoryGraph(root, work.id);
        if (graph) films.push({ projectId: work.id, title: graph.title || work.title });
      } catch { /* skip dirs without valid story-graph */ }
    }
    films.sort((a,b) => a.title.localeCompare(b.title, "zh"));
    return { films };
  };
  app.get("/api/v1/works", async c => {
    const profileId = c.req.query("profileId")?.trim() || undefined;
    return c.json(summarizeWorks(await listWorkManifests(root, profileId)));
  });
  app.get("/api/v1/books", async c => c.json(await summarizeBooks(await listWorkManifests(root, "longform-novel"))));
  app.get("/api/v1/interactive-films", async c => c.json(await summarizeFilms(await listWorkManifests(root, "interactive-film"))));
  // The three initial library readers share one authoritative scan. Individual
  // routes remain available for refresh and partial failure recovery.
  app.get("/api/v1/startup-library", async c => {
    const works = await listWorkManifests(root);
    const [books, films] = await Promise.all([summarizeBooks(works), summarizeFilms(works)]);
    return c.json({ books, works: summarizeWorks(works), films });
  });

  app.get("/api/v1/sessions", async (c) => {
    const bookId = c.req.query("bookId");
    const sessions = await listBookSessions(root, c.req.query("all") === "1" ? undefined : bookId === undefined ? null : bookId === "null" ? null : bookId);
    return c.json({ sessions });
  });

  registerServiceRead(app, root);
}
