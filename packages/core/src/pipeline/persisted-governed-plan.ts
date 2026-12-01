import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { z } from "zod";
import type { PlanChapterOutput } from "../agents/planner.js";
import {
  ChapterIntentSchema,
  ChapterMemoSchema,
  type ChapterIntent,
} from "../models/input-governance.js";

/**
 * The typed JSON cache is authoritative. The sibling intent Markdown is only
 * a human-readable projection and is never parsed back into runtime state.
 */

const PersistedPlanSchema = z.object({
  version: z.literal(2),
  intent: ChapterIntentSchema,
  memo: ChapterMemoSchema,
  plannerInputs: z.array(z.string()),
});

function planPath(bookDir: string, chapterNumber: number): string {
  const runtimeDir = join(bookDir, "story", "runtime");
  const padded = String(chapterNumber).padStart(4, "0");
  return join(runtimeDir, `chapter-${padded}.plan.json`);
}

function intentPath(bookDir: string, chapterNumber: number): string {
  const runtimeDir = join(bookDir, "story", "runtime");
  const padded = String(chapterNumber).padStart(4, "0");
  return join(runtimeDir, `chapter-${padded}.intent.md`);
}

export async function savePersistedPlan(
  bookDir: string,
  plan: PlanChapterOutput,
): Promise<void> {
  const value = PersistedPlanSchema.parse({
    version: 2,
    intent: plan.intent,
    memo: plan.memo,
    plannerInputs: plan.plannerInputs,
  });
  await writeFile(planPath(bookDir, plan.memo.chapter), `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

/** Create a resumable chapter intent without making a model invent a plan. */
export async function createDiscoveryPlan(input:{
  bookDir:string;chapterNumber:number;language:"zh"|"en";instruction?:string;
}):Promise<PlanChapterOutput>{
  const {bookDir,chapterNumber,language}=input;
  const goal=input.instruction?.trim()||(language==="en"?"Continue the story in its own voice.":"沿着作品自身的声音继续创作。");
  const intent=ChapterIntentSchema.parse({chapter:chapterNumber,goal});
  const memo=ChapterMemoSchema.parse({chapter:chapterNumber,goal,
    body:language==="en"?"Discover the chapter through the people and existing story.":"从人物与已有故事中自由发现本章。",threadRefs:[],mode:"discovery"});
  const runtimePath=intentPath(bookDir,chapterNumber);
  const intentMarkdown=(language==="en"?"# Open creative intent":"# 探索式创作意图")+"\n\n"+goal;
  await mkdir(join(bookDir,"story","runtime"),{recursive:true});
  await writeFile(runtimePath,intentMarkdown,"utf8");
  const plan={intent,memo,intentMarkdown,plannerInputs:[],runtimePath};
  await savePersistedPlan(bookDir,plan);
  return plan;
}

export async function loadPersistedPlan(
  bookDir: string,
  chapterNumber: number,
): Promise<PlanChapterOutput | null> {
  let raw: string;
  try {
    raw = await readFile(planPath(bookDir, chapterNumber), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  const persisted: z.infer<typeof PersistedPlanSchema> = PersistedPlanSchema.parse(JSON.parse(raw));
  if (persisted.memo.chapter !== chapterNumber || persisted.intent.chapter !== chapterNumber) {
    throw new Error(`Persisted plan chapter identity does not match chapter ${chapterNumber}.`);
  }

  let intentMarkdown = persisted.memo.body;
  try {
    intentMarkdown = await readFile(intentPath(bookDir, chapterNumber), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  return {
    intent: persisted.intent,
    memo: persisted.memo,
    intentMarkdown,
    plannerInputs: persisted.plannerInputs,
    runtimePath: intentPath(bookDir, chapterNumber),
  };
}

export function relativeToBookDir(bookDir: string, absolutePath: string): string {
  return relative(bookDir, absolutePath).replaceAll("\\", "/");
}
