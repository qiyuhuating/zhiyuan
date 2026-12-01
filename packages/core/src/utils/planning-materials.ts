import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const emptyControlDocuments=new Set([
  "# 作者意图\n\n（在这里描述这本书的长期创作方向。）",
  "# Author Intent\n\n(Describe the long-horizon vision for this book here.)",
  "# 当前聚焦\n\n## 当前重点\n\n（描述接下来 1-3 章最需要优先推进的内容。）",
  "# Current Focus\n\n## Active Focus\n\n(Describe what the next 1-3 chapters should prioritize.)",
]);

/** An untouched form is not author direction. Never strip a partially filled document. */
export function actualAuthorDirection(text:string):string{
  const value=text.replace(/\r\n/g,"\n").trim();
  return emptyControlDocuments.has(value)?"":text.trim();
}

export interface PlanningSeedMaterials {
  readonly authorIntent: string;
  readonly currentFocus: string;
  readonly brief: string;
  readonly previousEndingExcerpt?: string;
}

async function readFileOrDefault(path: string): Promise<string> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export async function readPreviousEndingExcerpt(
  bookDir: string,
  chapterNumber: number,
): Promise<string | undefined> {
  const previousChapter = chapterNumber - 1;
  if (previousChapter < 1) {
    return undefined;
  }

  const chaptersDir = join(bookDir, "chapters");
  const padded = String(previousChapter).padStart(4, "0");
  try {
    const files = await readdir(chaptersDir);
    const match = files.find((file) => file.startsWith(padded) && file.endsWith(".md"));
    if (!match) {
      return undefined;
    }
    const markdown = await readFile(join(chaptersDir, match), "utf-8");
    const body = markdown
      .split("\n")
      .slice(1)
      .join("\n")
      .trim();
    if (!body) {
      return undefined;
    }
    return body;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function loadPlanningSeedMaterials(params: {
  readonly bookDir: string;
  readonly chapterNumber: number;
}): Promise<PlanningSeedMaterials> {
  const storyDir = join(params.bookDir, "story");
  const sourcePaths = {
    authorIntent: join(storyDir, "author_intent.md"),
    currentFocus: join(storyDir, "current_focus.md"),
    brief: join(storyDir, "brief.md"),
  } as const;
  const [
    authorIntent,
    currentFocus,
    previousEndingExcerpt,
    brief,
  ] = await Promise.all([
    readFileOrDefault(sourcePaths.authorIntent),
    readFileOrDefault(sourcePaths.currentFocus),
    readPreviousEndingExcerpt(params.bookDir, params.chapterNumber),
    readFileOrDefault(sourcePaths.brief),
  ]);

  return {
    authorIntent:actualAuthorDirection(authorIntent),
    currentFocus:actualAuthorDirection(currentFocus),
    brief,
    previousEndingExcerpt,
  };
}
