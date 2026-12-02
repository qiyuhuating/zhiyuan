import { commitAtomicFileSet, loadAvailableAgentSkills, parseAgentSkillDocument } from "@actalk/inkos-core";
import { ApiError } from "./errors.js";
import { access, lstat, readFile, readdir, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { MAX_SKILL_IMPORT_FILE_BYTES, importStudioSkillFolder, loadStudioSkills, normalizeSkillImportFiles, normalizeStudioSkillId, projectSkillDir, projectSkillPath, toStudioSkill } from "./studio-skill-files.js";
import type { Hono } from "hono";


export function registerSkillRoutes(app:Hono,root:string) {

  // --- Project info ---

  app.get("/api/v1/skills", async (c) => {
    const result = await loadStudioSkills(root);
    return c.json(result);
  });

  app.get("/api/v1/skills/:skillId/documents", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    const available = await loadAvailableAgentSkills({ projectRoot: root });
    const skill = new Map(available.skills.map(skill => [skill.id, skill])).get(id);
    if (!skill?.baseDir) throw new ApiError(404, "SKILL_NOT_FOUND", "Skill documents unavailable");
    const documents: Array<{ path: string; content: string }> = [];
    const visit = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await visit(path);
        else if (entry.isFile() && [".md", ".txt"].some(extension => entry.name.endsWith(extension))) {
          if ((await stat(path)).size > MAX_SKILL_IMPORT_FILE_BYTES) throw new ApiError(413, "SKILL_FILE_TOO_LARGE", "Skill file exceeds editor limit");
          documents.push({ path: relative(skill.baseDir!, path).replaceAll("\\", "/"), content: await readFile(path, "utf8") });
        }
      }
    };
    await visit(skill.baseDir);
    return c.json({ id, documents });
  });

  app.put("/api/v1/skills/:skillId/documents", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    const body = await c.req.json<{ documents: Array<{ path: string; content: string }> }>();
    const { files } = normalizeSkillImportFiles(body.documents.map(document => ({
      path: document.path, dataUrl: `data:text/plain;base64,${Buffer.from(document.content, "utf8").toString("base64")}`,
    })));
    const manifest = files.find(file => file.path === "SKILL.md");
    if (!manifest) throw new ApiError(400, "INVALID_SKILL_MANIFEST", "SKILL.md must be at the folder root");
    const parsed = parseAgentSkillDocument(manifest.buffer.toString("utf8"), { skillPath: projectSkillPath(root, id), source: "project" });
    if (parsed.id !== id) throw new ApiError(400, "SKILL_ID_MISMATCH", "Skill identity cannot change");
    for (const file of files) {
      let parent = projectSkillDir(root, id);
      for (const part of ["", ...file.path.split("/")]) {
        if (part) parent = join(parent, part);
        try { if ((await lstat(parent)).isSymbolicLink()) throw new ApiError(400, "INVALID_SKILL_PATH", "Skill editor cannot follow symlinks"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    }
    await commitAtomicFileSet({ rootDir: root, writes: files.map(file => ({
      relativePath: relative(root, join(projectSkillDir(root, id), file.path)), content: file.buffer,
    })) });
    return c.json({ id, saved: files.map(file => file.path) });
  });

  app.post("/api/v1/skills/import", async (c) => {
    const payload = await c.req.json().catch(() => {
      throw new ApiError(400, "INVALID_SKILL_IMPORT", "Skill import payload must be JSON");
    });
    const skill = await importStudioSkillFolder(root, payload);
    return c.json({ skill: toStudioSkill(skill, root, new Set([skill.id])) });
  });

  app.delete("/api/v1/skills/:skillId", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    try {
      await access(projectSkillPath(root, id));
    } catch {
      throw new ApiError(404, "SKILL_NOT_FOUND", `Project skill not found: ${id}`);
    }
    await rm(projectSkillDir(root, id), { recursive: true, force: true });
    return c.json({ ok: true });
  });
}
