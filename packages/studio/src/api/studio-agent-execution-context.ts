import type { ActionPayload,ActionSource,RequestedIntent,PlayMode,SessionKind,StateManager,PipelineRunner,ResolvedModel,ProjectConfig,AgentSessionAttachment } from "@actalk/inkos-core";
import type { createLLMClient,loadBookSession } from "@actalk/inkos-core";
import type { StudioLanguage } from "./studio-language.js";
import type { CollectedToolExec } from "./studio-action-results.js";
import type { StudioSessionRuntime } from "./studio-session-runtime.js";
import type { resolveConfiguredServiceEntry } from "./studio-service-config.js";

type Session=NonNullable<Awaited<ReturnType<typeof loadBookSession>>>;
interface ExecutionSession {
  current:Session;
  publishExecutionTarget:(session:Session)=>void;
  publishTitleFromSnapshot:()=>void;
  refreshBookSessionFromTranscript:()=>Promise<void>;
}
interface StudioExecution {
  root:string;
  state:StateManager;
  instruction:string;
  agentBookId:string|null;
  streamSessionId:string;
  sessionKind:SessionKind;
  model:ResolvedModel["model"];
  agentApiKey:string|undefined;
  pipelineClient:ReturnType<typeof createLLMClient>;
  pipeline:PipelineRunner;
  surfaceLanguage:StudioLanguage;
  actionPayload:ActionPayload|undefined;
  requestedSkills:string[];
  disabledSkills:string[];
  playMode:PlayMode|undefined;
  session:ExecutionSession;
  sessionRuntime:StudioSessionRuntime;
}
export interface ConfirmedStudioExecution extends StudioExecution {
  confirmedIntent:RequestedIntent;
  confirmedTaskId:string;
  sourceRequestId:string|undefined;
  configuredEntry:Awaited<ReturnType<typeof resolveConfiguredServiceEntry>>|undefined;
  reqService:string|undefined;
  config:ProjectConfig;
  reqModel:string|undefined;
}
export interface ChatStudioExecution extends StudioExecution {
  chatRequest:ReturnType<StudioSessionRuntime["chatRequests"]["get"]>;
  profileId:string;
  workId:string|null;
  actionSource:ActionSource;
  requestedIntent:RequestedIntent|undefined;
  executionMode:"chat"|"plan";
  attachments:AgentSessionAttachment[];
  collectedToolExecs:CollectedToolExec[];
  language:StudioLanguage;
  activeBookId:string|undefined;
}
