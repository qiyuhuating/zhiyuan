import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { Static, TSchema } from "@sinclair/typebox";

/** Application tool parameters are inferred from the workspace's TypeBox schemas. */
export type SchemaTool<S extends TSchema, D = any> = Omit<AgentTool<S, D>, "prepareArguments" | "execute"> & {
  prepareArguments?: (args: unknown) => Static<S>;
  execute: (id: string, args: Static<S>, signal?: AbortSignal, update?: AgentToolUpdateCallback<D>) => Promise<AgentToolResult<D>>;
};
