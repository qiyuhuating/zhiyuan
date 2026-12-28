import { PipelineRunner, confirmedCapabilityBinding, createBookFoundationTool, createBuiltInWorkProfileRegistry, createConnectChoiceTool, createContinuationImportTool, createDraftStructureTool, createFanficBookTool, createGenerateCoverTool, createImitationBookTool, createInteractiveFilmCreationTool, createPlayStartTool, createRemoveNodeTool, createScriptCreationTool, createShortFictionRunTool, createSkillRegistry, createSpinoffBookTool, createStoryboardCreationTool, createTranslationCreateTool, createWriteChaptersTool, executeExplicitCapabilityTool, filmLLMDepsFromClient, loadAvailableAgentSkills, mergeActivatedSkillGuidance, resolveProfileSkillActivations, type ActionPayload, type ActionResult, type ConfirmedCapabilityBinding, type PlayMode, type RequestedIntent } from "@actalk/inkos-core";
import { ApiError } from "./errors.js";
import { broadcast } from "./studio-event-bus.js";
import { pick, type StudioLanguage } from "./studio-language.js";
import { ConfirmedActionExecutionError, requirePayloadText, toolResultText, type CollectedToolExec } from "./studio-action-results.js";
import { resolveToolLabel } from "./studio-tool-labels.js";

export async function executeConfirmedProductionAction(args: {
  readonly pipeline: PipelineRunner;
  readonly root: string;
  readonly sessionId: string;
  readonly bookId: string | null;
  readonly streamSessionId: string;
  readonly instruction: string;
  readonly requestedIntent: RequestedIntent;
  readonly actionPayload?: ActionPayload;
  readonly requestedSkills?: ReadonlyArray<string>;
  readonly disabledSkills?: ReadonlyArray<string>;
  readonly playMode?: PlayMode;
  readonly language?: StudioLanguage;
  readonly taskId: string;
  readonly sourceRequestId?: string;
  readonly signal: AbortSignal;
  readonly onTaskChange: (exec: CollectedToolExec) => Promise<void>;
}): Promise<{
  readonly execution: CollectedToolExec;
  readonly actionResult: ActionResult;
  readonly binding: ConfirmedCapabilityBinding;
}> {
  const lang = args.language ?? "zh";
  const id = args.taskId;
  const actionPayload = args.actionPayload;
  const configuredSkills = await loadAvailableAgentSkills({ projectRoot: args.root });
  const skillResolution = createSkillRegistry({ skills: configuredSkills.skills }).resolveSkills({
    requestedSkills: args.requestedSkills,
    disabledSkills: args.disabledSkills,
  });
  const requestedSkillActivations = skillResolution.usedSkills.map((skill) => ({ skill, resources: [] }));
  const profileRegistry = createBuiltInWorkProfileRegistry(args.root);
  const profileSkills = (profileId: string, includeRecommended = false) => mergeActivatedSkillGuidance(
    resolveProfileSkillActivations(
      skillResolution.availableSkills,
      profileRegistry.require(profileId),
      { includeRecommended },
    ),
    requestedSkillActivations,
  );
  const namedSkills = (...skillIds: ReadonlyArray<string>) => skillIds.flatMap((id) => {
    const skill = skillResolution.availableSkills.find((candidate) => candidate.id === id);
    return skill ? [{ skill, resources: [] }] : [];
  });
  let tool: ReturnType<typeof createBookFoundationTool>
    | ReturnType<typeof createWriteChaptersTool>
    | ReturnType<typeof createShortFictionRunTool>
    | ReturnType<typeof createGenerateCoverTool>
    | ReturnType<typeof createScriptCreationTool>
    | ReturnType<typeof createStoryboardCreationTool>
    | ReturnType<typeof createInteractiveFilmCreationTool>
    | ReturnType<typeof createTranslationCreateTool>
    | ReturnType<typeof createFanficBookTool>
    | ReturnType<typeof createContinuationImportTool>
    | ReturnType<typeof createSpinoffBookTool>
    | ReturnType<typeof createImitationBookTool>
    | ReturnType<typeof createPlayStartTool>
    | ReturnType<typeof createDraftStructureTool>
    | ReturnType<typeof createConnectChoiceTool>
    | ReturnType<typeof createRemoveNodeTool>;
  let params: Record<string, unknown>;

  if (args.requestedIntent === "create_book") {
    const payload = actionPayload?.createBook;
    const title = requirePayloadText(payload?.title, pick(lang, "确认建书缺少书名，请重新生成确认卡。", "The book creation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createBookFoundationTool(args.pipeline, {
      language: lang,
      actionPayload,
      workerSkills: (worker) => worker === "architect" ? profileSkills("longform-novel") : [],
    });
    params = {
      instruction: args.instruction,
      title,
      ...(payload?.genre ? { genre: payload.genre } : {}),
      ...(payload?.platform ? { platform: payload.platform } : {}),
      ...(payload?.language ? { language: payload.language } : {}),
      ...(payload?.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload?.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "short_run") {
    const payload = actionPayload?.shortRun;
    const direction = payload?.direction?.trim() || args.instruction.trim();
    if (!direction) throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认短篇缺少方向，请重新生成确认卡。", "The short fiction confirmation is missing a direction. Regenerate the confirmation card."));
    tool = createShortFictionRunTool(args.pipeline, args.root, {
      actionPayload,
      language: lang,
      defaultSkills: profileSkills("short-fiction"),
    });
    params = {
      direction,
      ...(payload?.reference ? { reference: payload.reference } : {}),
      ...(payload?.storyId ? { storyId: payload.storyId } : {}),
      ...(payload?.chapters ? { chapters: payload.chapters } : {}),
      ...(payload?.charsPerChapter ? { charsPerChapter: payload.charsPerChapter } : {}),
      ...(payload?.cover !== undefined ? { cover: payload.cover } : {}),
    };
  } else if (args.requestedIntent === "write_next") {
    if (!args.bookId) {
      throw new ApiError(400, "BOOK_ID_REQUIRED", pick(lang, "写下一章需要先打开一本书。", "Writing the next chapter requires an active book."));
    }
    const chapterCount = actionPayload?.writeNext?.chapterCount ?? 1;
    tool = createWriteChaptersTool(args.pipeline, args.bookId, {
      language: lang,
      workerSkills: (worker) => (
        worker === "auditor" || worker === "reviser"
          ? profileSkills("longform-novel", true)
          : profileSkills("longform-novel")
      ),
    });
    params = {
      bookId: args.bookId,
      instruction: args.instruction,
      chapterCount,
    };
  } else if (args.requestedIntent === "generate_cover") {
    const payload = actionPayload?.generateCover;
    const title = requirePayloadText(payload?.title, pick(lang, "确认生成封面缺少标题，请重新生成确认卡。", "The cover generation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createGenerateCoverTool(args.root, { actionPayload });
    params = {
      title,
      ...(payload?.intro ? { intro: payload.intro } : {}),
      ...(payload?.sellingPoints ? { sellingPoints: payload.sellingPoints } : {}),
      ...(payload?.coverPrompt ? { coverPrompt: payload.coverPrompt } : {}),
      ...(payload?.outputDir ? { outputDir: payload.outputDir } : {}),
    };
  } else if (args.requestedIntent === "script_create") {
    const payload = actionPayload?.scriptCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建剧本缺少标题，请重新生成确认卡。", "The script creation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createScriptCreationTool(args.pipeline, args.root, {
      actionPayload,
      language: lang,
      defaultSkills: profileSkills("script"),
    });
    params = {
      title,
      instruction: args.instruction,
      ...(payload?.sourceKind ? { sourceKind: payload.sourceKind } : {}),
      ...(payload?.targetFormat ? { targetFormat: payload.targetFormat } : {}),
      ...(payload?.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload?.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload?.requirements ? { requirements: payload.requirements } : {}),
      ...(payload?.episodeCount ? { episodeCount: payload.episodeCount } : {}),
      ...(payload?.episodeDuration ? { episodeDuration: payload.episodeDuration } : {}),
      ...(payload?.projectId ? { projectId: payload.projectId } : {}),
    };
  } else if (args.requestedIntent === "storyboard_create") {
    const payload = actionPayload?.storyboardCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建分镜缺少标题，请重新生成确认卡。", "The storyboard creation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createStoryboardCreationTool(args.pipeline, args.root, {
      actionPayload,
      language: lang,
      defaultSkills: profileSkills("storyboard"),
    });
    params = {
      title,
      instruction: args.instruction,
      ...(payload?.sourceKind ? { sourceKind: payload.sourceKind } : {}),
      ...(payload?.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload?.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload?.requirements ? { requirements: payload.requirements } : {}),
      ...(payload?.visualStyle ? { visualStyle: payload.visualStyle } : {}),
      ...(payload?.aspectRatio ? { aspectRatio: payload.aspectRatio } : {}),
      ...(payload?.granularity ? { granularity: payload.granularity } : {}),
      ...(payload?.maxShots ? { maxShots: payload.maxShots } : {}),
      ...(payload?.projectId ? { projectId: payload.projectId } : {}),
    };
  } else if (args.requestedIntent === "interactive_film_create") {
    const payload = actionPayload?.interactiveFilmCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建互动影游缺少标题，请重新生成确认卡。", "The interactive film confirmation is missing a title. Regenerate the confirmation card."));
    tool = createInteractiveFilmCreationTool(args.pipeline, args.root, {
      actionPayload,
      language: lang,
      defaultSkills: profileSkills("interactive-film"),
    });
    params = {
      title,
      instruction: args.instruction,
      ...(payload?.sourceKind ? { sourceKind: payload.sourceKind } : {}),
      ...(payload?.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload?.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload?.requirements ? { requirements: payload.requirements } : {}),
      ...(payload?.targetAudience ? { targetAudience: payload.targetAudience } : {}),
      ...(payload?.episodeCount ? { episodeCount: payload.episodeCount } : {}),
      ...(payload?.episodeDuration ? { episodeDuration: payload.episodeDuration } : {}),
      ...(payload?.budget ? { budget: payload.budget } : {}),
      ...(payload?.referenceMode ? { referenceMode: payload.referenceMode } : {}),
      ...(payload?.projectId ? { projectId: payload.projectId } : {}),
    };
  } else if (args.requestedIntent === "translation_create") {
    const payload = actionPayload?.translationCreate;
    const filePath = payload?.filePath;
    if (!filePath && !payload?.sourceText) throw new ApiError(400, "TRANSLATION_SOURCE_REQUIRED", "Provide source text or a source file");
    const sourceLanguage = requirePayloadText(payload?.sourceLanguage, pick(lang, "确认创建翻译项目缺少源语言，请重新生成确认卡。", "The translation confirmation is missing a source language. Regenerate the confirmation card."));
    const targetLanguage = requirePayloadText(payload?.targetLanguage, pick(lang, "确认创建翻译项目缺少目标语言，请重新生成确认卡。", "The translation confirmation is missing a target language. Regenerate the confirmation card."));
    tool = createTranslationCreateTool(args.root, { actionPayload });
    params = {
      filePath, sourceText: payload?.sourceText, glossary: payload?.glossary,
      sourceLanguage,
      targetLanguage,
      ...(payload?.title ? { title: payload.title } : {}),
      ...(payload?.segmentMaxChars ? { segmentMaxChars: payload.segmentMaxChars } : {}),
    };
  } else if (args.requestedIntent === "fanfic_init") {
    const payload = actionPayload?.fanficCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建同人缺少书名，请补充后重新确认。", "The fanfiction confirmation is missing a title."));
    if (!payload?.source && !payload?.sourceText?.trim() && !payload?.sourcePath?.trim()) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "创建同人需要原作资料或上传文件。", "Fanfiction creation requires source material or an uploaded file."));
    }
    tool = createFanficBookTool(args.pipeline, args.root, {
      defaultSkills: mergeActivatedSkillGuidance(
        profileSkills("longform-novel"),
        namedSkills("inkos-story-import", "inkos-fanfic-writing"),
      ),
    });
    params = {
      ...payload,
      title,
      ...(payload.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload.sourceName ? { sourceName: payload.sourceName } : {}),
      mode: payload.mode ?? "canon",
      ...(payload.genre ? { genre: payload.genre } : {}),
      ...(payload.platform ? { platform: payload.platform } : {}),
      language: payload.language ?? lang,
      ...(payload.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "continuation_import") {
    const payload = actionPayload?.continuationImport;
    const sourcePath = requirePayloadText(payload?.sourcePath, pick(lang, "导入续写需要上传文件或章节目录。", "Continuation import requires an uploaded file or chapter directory."));
    const targetBookId = payload?.bookId ?? args.bookId ?? undefined;
    if (!targetBookId && !payload?.title?.trim()) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "导入续写需要选择已有书籍或填写新书名。", "Continuation import requires an existing book or a new title."));
    }
    tool = createContinuationImportTool(args.pipeline, args.bookId, args.root, {
      defaultSkills: mergeActivatedSkillGuidance(
        profileSkills("longform-novel"),
        namedSkills("inkos-story-import", "inkos-continuation-writing"),
      ),
    });
    params = {
      ...payload,
      ...(targetBookId ? { bookId: targetBookId } : {}),
      ...(payload?.title ? { title: payload.title } : {}),
      sourcePath,
      instruction: payload?.instruction?.trim() || args.instruction,
      ...(payload?.splitPattern ? { splitPattern: payload.splitPattern } : {}),
      ...(payload?.resumeFrom ? { resumeFrom: payload.resumeFrom } : {}),
      ...(payload?.genre ? { genre: payload.genre } : {}),
      ...(payload?.platform ? { platform: payload.platform } : {}),
      language: payload?.language ?? lang,
      ...(payload?.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload?.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "spinoff_create") {
    const payload = actionPayload?.spinoffCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建番外缺少书名。", "The side-story confirmation is missing a title."));
    const parentBookId = requirePayloadText(payload?.parentBookId ?? args.bookId ?? undefined, pick(lang, "创建番外需要指定正传书籍。", "Side-story creation requires a parent book."));
    tool = createSpinoffBookTool(args.pipeline, args.root, {
      defaultSkills: mergeActivatedSkillGuidance(
        profileSkills("longform-novel"),
        namedSkills("inkos-spinoff-writing"),
      ),
    });
    params = {
      ...payload,
      title,
      parentBookId,
      ...(payload?.direction ? { direction: payload.direction } : {}),
      ...(payload?.genre ? { genre: payload.genre } : {}),
      ...(payload?.platform ? { platform: payload.platform } : {}),
      ...(payload?.language ? { language: payload.language } : {}),
      ...(payload?.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload?.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "style_imitation") {
    const payload = actionPayload?.imitationCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建仿写缺少书名。", "The imitation confirmation is missing a title."));
    const storyIdea = requirePayloadText(payload?.storyIdea, pick(lang, "仿写需要一个原创故事方向。", "Style imitation requires an original story idea."));
    if (!payload?.source && !payload?.referenceText?.trim() && !payload?.referencePath?.trim()) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "仿写需要参考文本或上传文件。", "Style imitation requires reference text or an uploaded file."));
    }
    tool = createImitationBookTool(args.pipeline, args.root, {
      defaultSkills: mergeActivatedSkillGuidance(
        profileSkills("longform-novel"),
        namedSkills("inkos-imitation-writing"),
      ),
    });
    params = {
      ...payload,
      title,
      storyIdea,
      ...(payload.referenceText ? { referenceText: payload.referenceText } : {}),
      ...(payload.referencePath ? { referencePath: payload.referencePath } : {}),
      ...(payload.sourceName ? { sourceName: payload.sourceName } : {}),
      ...(payload.genre ? { genre: payload.genre } : {}),
      ...(payload.platform ? { platform: payload.platform } : {}),
      language: payload.language ?? lang,
      ...(payload.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "play_start") {
    const payload = actionPayload?.playStart;
    const title = requirePayloadText(payload?.title, pick(lang, "确认启动互动世界缺少标题，请重新生成确认卡。", "The interactive world start confirmation is missing a title. Regenerate the confirmation card."));
    const fallbackScene = [payload?.premise, args.instruction].filter((part): part is string => typeof part === "string" && part.trim().length > 0).join("\n\n");
    const initialScene = payload?.initialScene?.trim() || fallbackScene.trim();
    const confirmedActionPayload: ActionPayload | undefined = actionPayload
      ? {
        ...actionPayload,
        playStart: {
          ...payload,
          title,
          ...(initialScene ? { initialScene } : {}),
        },
      }
      : undefined;
    tool = createPlayStartTool(args.pipeline, args.root, args.sessionId, args.playMode, {
      actionPayload: confirmedActionPayload,
      language: lang,
      defaultSkills: profileSkills("interactive-world"),
    });
    params = {
      title,
      ...(payload?.premise ? { premise: payload.premise } : {}),
      ...(payload?.worldContract ? { worldContract: payload.worldContract } : {}),
      ...(payload?.visualContract ? { visualContract: payload.visualContract } : {}),
      ...(payload?.mode ? { mode: payload.mode } : {}),
      ...(initialScene ? { initialScene } : {}),
      ...(payload?.suggestedActions ? { suggestedActions: payload.suggestedActions } : {}),
    };
  } else if (args.requestedIntent === "draft_structure") {
    const payload = actionPayload?.draftStructure;
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    const agentCtx = args.pipeline.createAgentContext("film-authoring", projectId);
    const deps = filmLLMDepsFromClient(agentCtx.client, agentCtx.model, {
      activatedSkills: () => profileSkills("interactive-film"),
    });
    tool = createDraftStructureTool(args.root, projectId, deps, lang);
    params = {
      instruction: payload?.instruction?.trim() || args.instruction,
    };
  } else if (args.requestedIntent === "connect_choice") {
    const payload = actionPayload?.connectChoice;
    if (!payload?.node) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认连接选择缺少节点数据，请重新生成确认卡。", "The connect-choice confirmation is missing node data. Regenerate the confirmation card."));
    }
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    tool = createConnectChoiceTool(args.root, projectId);
    params = {
      node: payload.node,
    };
  } else if (args.requestedIntent === "remove_node") {
    const payload = actionPayload?.removeNode;
    if (!payload?.nodeId) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认删除节点缺少 nodeId，请重新生成确认卡。", "The remove-node confirmation is missing a nodeId. Regenerate the confirmation card."));
    }
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    tool = createRemoveNodeTool(args.root, projectId);
    params = {
      nodeId: payload.nodeId,
    };
  } else {
    throw new ApiError(400, "UNSUPPORTED_CONFIRMED_ACTION", `Unsupported confirmed action: ${args.requestedIntent}`);
  }

  const binding = confirmedCapabilityBinding(args.requestedIntent);
  if (!binding) {
    throw new ApiError(400, "UNSUPPORTED_CONFIRMED_ACTION", `Unsupported confirmed action: ${args.requestedIntent}`);
  }
  const toolName = `${binding.capabilityId}__${binding.actionId}`;
  const exec: CollectedToolExec = {
    id,
    tool: toolName,
    label: resolveToolLabel(binding.actionId, undefined, lang),
    status: "running",
    args: params,
    stages: undefined,
    startedAt: Date.now(),
  };

  await args.onTaskChange(exec);
  broadcast("tool:start", {
    sessionId: args.streamSessionId,
    id,
    tool: toolName,
    args: params,
    stages: exec.stages?.map(stage => stage.label),
    background: true,
    ...(args.sourceRequestId ? { sourceRequestId: args.sourceRequestId } : {}),
  });

  try {
    const actionResult = await executeExplicitCapabilityTool({
      projectRoot: args.root,
      binding,
      tool,
      parameters: params,
      workId: args.bookId,
      authorRequest: args.instruction,
      episodeId: `episode-${id}`,
      conversationId: args.sessionId,
      signal: args.signal,
      onUpdate: (partialResult) => {
        const progress = toolResultText(partialResult, lang);
        if (progress) exec.logs = [...(exec.logs ?? []), progress].slice(-80);
        void args.onTaskChange(exec).catch(() => undefined);
      },
    });
    exec.status = "completed";
    exec.completedAt = Date.now();
    exec.result = actionResult.content ?? actionResult.summary;
    exec.details = {
      ...(actionResult.data && typeof actionResult.data === "object"
        ? actionResult.data as Record<string, unknown>
        : { actionResult: actionResult.data ?? actionResult }),
      requestedIntent: args.requestedIntent,
    };
    exec.stages = exec.stages?.map(stage => ({ ...stage, status: "completed" as const }));
    await args.onTaskChange(exec);
    const result = {
      content: [{ type: "text", text: exec.result }],
      details: exec.details,
      isError: false,
      harnessResult: actionResult,
    };
    broadcast("tool:end", {
      sessionId: args.streamSessionId,
      id,
      tool: toolName,
      result,
      details: exec.details,
      isError: false,
    });
    return { execution: exec, actionResult, binding };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const result = { content: [{ type: "text", text: message }] };
    exec.status = "error";
    exec.completedAt = Date.now();
    exec.error = message;
    try{await args.onTaskChange(exec);}
    catch(snapshotError){process.emitWarning("Cannot save failed production task snapshot: "+String(snapshotError));}
    broadcast("tool:end", {
      sessionId: args.streamSessionId,
      id,
      tool: toolName,
      result,
      isError: true,
    });
    throw new ConfirmedActionExecutionError(message, exec, error);
  }
}
