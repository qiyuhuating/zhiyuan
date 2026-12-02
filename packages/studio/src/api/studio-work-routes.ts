import { CreativeEpisodeStore, WorkProfileSchema, commitAtomicFileSet, createAdoptWorkRevisionTool, createBuiltInWorkProfileRegistry, executeExplicitCapabilityTool, loadWorkManifest, safeChildPath, workDirectory } from "@actalk/inkos-core";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { ApiError } from "./errors.js";
import type { Hono } from "hono";


export function registerWorkRoutes(app:Hono,root:string) {

  // --- Books ---

  app.get("/api/v1/works/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const work = await loadWorkManifest(root, id);
      const episodes = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
      try {
        return c.json({
          work,
          episodes: episodes.listEpisodes({ workId: id, limit: 50 }),
        });
      } finally {
        episodes.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return c.json({ error: error instanceof Error ? error.message : String(error) }, code === "ENOENT" ? 404 : 400);
    }
  });

  app.get("/api/v1/works/:id/artifacts", async (c) => {
    const id = c.req.param("id");
    try {
      const work = await loadWorkManifest(root, id);
      return c.json({ workId: id, artifacts: work.artifacts });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return c.json({ error: error instanceof Error ? error.message : String(error) }, code === "ENOENT" ? 404 : 400);
    }
  });

  app.get("/api/v1/works/:id/artifacts/:artifactId/revisions/:revisionId", async (c) => {
    const id = c.req.param("id");
    try {
      const work = await loadWorkManifest(root, id);
      const artifact = work.artifacts.find((candidate) => candidate.id === c.req.param("artifactId"));
      const revision = artifact?.revisions.find((candidate) => candidate.id === c.req.param("revisionId"));
      if (!artifact || !revision) return c.json({ error: "Artifact revision not found" }, 404);
      const bytes = await readFile(safeChildPath(workDirectory(root, id), revision.snapshotPath ?? revision.path));
      if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== revision.checksum) throw new ApiError(409, "ARTIFACT_SNAPSHOT_UNAVAILABLE", "Revision content does not match its recorded checksum");
      const textLike = revision.contentType.startsWith("text/")
        || revision.contentType === "application/json";
      return c.json({
        workId: id,
        artifactId: artifact.id,
        revision,
        ...(textLike
          ? { content: bytes.toString("utf-8") }
          : { dataUrl: `data:${revision.contentType};base64,${bytes.toString("base64")}` }),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return c.json({ error: error instanceof Error ? error.message : String(error) }, code === "ENOENT" ? 404 : 400);
    }
  });

  app.post("/api/v1/works/:id/artifacts/:artifactId/revisions/:revisionId/adopt", async (c) => {
    const workId = c.req.param("id");
    const work = await loadWorkManifest(root, workId);
    const body = await c.req.json<{ expectedCurrentRevisionId: string | null }>();
    const action = await executeExplicitCapabilityTool({ projectRoot: root, workId,
      binding: { capabilityId: "workspace", actionId: "adopt_work_revision", profileId: work.profileId, risk: "recoverable-write" },
      tool: createAdoptWorkRevisionTool(root, workId),
      parameters: { artifactId: c.req.param("artifactId"), revisionId: c.req.param("revisionId"), expectedCurrentRevisionId: body.expectedCurrentRevisionId },
    });
    return c.json({ action });
  });

  app.get("/api/v1/episodes/:id", async (c) => {
    const store = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
    try { return c.json({ episode: store.requireEpisode(c.req.param("id")), events: store.listEvents(c.req.param("id")) }); }
    finally { store.close(); }
  });
}

export function registerProfileRoutes(app:Hono,root:string) {

  app.get("/api/v1/profiles", async (c) => c.json({ profiles: createBuiltInWorkProfileRegistry(root).list() }));
  app.post("/api/v1/profiles", async (c) => {
    const profile = WorkProfileSchema.parse(await c.req.json());
    if (createBuiltInWorkProfileRegistry(root).get(profile.id)) throw new ApiError(409, "PROFILE_EXISTS", "Choose a new profile ID");
    await commitAtomicFileSet({ rootDir: root, writes: [{ relativePath: `.inkos/profiles/${profile.id}.json`, content: JSON.stringify(profile, null, 2) }] });
    return c.json({ profile }, 201);
  });

  app.put("/api/v1/profiles/:id", async (c) => {
    const profile = WorkProfileSchema.parse(await c.req.json());
    if (profile.id !== c.req.param("id")) throw new ApiError(400, "PROFILE_ID_MISMATCH", "Profile identity cannot change");
    await commitAtomicFileSet({ rootDir: root, writes: [{ relativePath: `.inkos/profiles/${profile.id}.json`, content: JSON.stringify(profile, null, 2) }] });
    return c.json({ profile });
  });

  app.get("/api/v1/episodes", async (c) => {
    const episodes = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
    try {
      const rawLimit = Number(c.req.query("limit") ?? "100");
      const status = c.req.query("status")?.trim();
      return c.json({
        episodes: episodes.listEpisodes({
          ...(c.req.query("workId")?.trim() ? { workId: c.req.query("workId")!.trim() } : {}),
          ...(c.req.query("profileId")?.trim() ? { profileId: c.req.query("profileId")!.trim() } : {}),
          ...(status ? { status: status as "running" | "completed" | "failed" | "cancelled" } : {}),
          limit: Number.isFinite(rawLimit) ? rawLimit : 100,
        }),
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    } finally {
      episodes.close();
    }
  });
}
