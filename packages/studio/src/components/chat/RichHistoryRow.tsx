import { lazy, Suspense, memo } from "react";
import type { MessagePart } from "../../store/chat/types";
import { Reasoning, ReasoningTrigger, ReasoningContent } from "../ai-elements/reasoning";
import { ChatMessage } from "./ChatMessage";
import type { HistoryRowProps } from "./ChatHistoryRow";

const ToolExecutionSteps = lazy(() => import("./ToolExecutionSteps").then(m => ({ default: m.ToolExecutionSteps })));

export const RichHistoryRow = memo(function RichHistoryRow({msg,theme,onProposedAction,onRejectProposedAction,onOpenFilmStudio,onSelectNarrativeBranch,onRecheckNarrativeForecast}:HistoryRowProps) {
  return <div>
                {msg.role === "user" ? (
                  /* User message */
                  <ChatMessage role="user" kind={msg.kind} content={msg.content} timestamp={msg.timestamp} theme={theme} />
                ) : msg.parts && msg.parts.length > 0 ? (
                  /* Assistant message — parts-based rendering (chronological) */
                  /* Merge consecutive utility tool parts into one group */
                  <>
                    {(() => {
                      type RenderItem =
                        | { kind: "thinking"; pi: number; part: Extract<MessagePart, { type: "thinking" }> }
                        | { kind: "text"; pi: number; part: Extract<MessagePart, { type: "text" }> }
                        | { kind: "tools"; parts: Array<Extract<MessagePart, { type: "tool" }>>; startIdx: number };

                      const items: RenderItem[] = [];
                      for (let pi = 0; pi < msg.parts!.length; pi++) {
                        const part = msg.parts![pi];
                        if (part.type === "thinking") {
                          items.push({ kind: "thinking", pi, part });
                        } else if (part.type === "text") {
                          items.push({ kind: "text", pi, part });
                        } else if (part.type === "tool") {
                          // Merge consecutive tool parts into one group
                          const last = items[items.length - 1];
                          if (last?.kind === "tools") {
                            last.parts.push(part);
                          } else {
                            items.push({ kind: "tools", parts: [part], startIdx: pi });
                          }
                        }
                      }

                      return items.map((item) => {
                        if (item.kind === "thinking") {
                          return (
                            <div key={`t-${item.pi}`} className="mb-2">
                              <Reasoning defaultOpen={false} isStreaming={item.part.streaming}>
                                <ReasoningTrigger />
                                <ReasoningContent>{item.part.content}</ReasoningContent>
                              </Reasoning>
                            </div>
                          );
                        }
                        if (item.kind === "tools") {
                          return (
                            <Suspense key={`x-${item.startIdx}`} fallback={<div role="status" className="text-xs text-muted-foreground">{item.parts.map(p => p.execution.tool).join(", ")}</div>}>
                              <ToolExecutionSteps
                                executions={item.parts.map(p => p.execution)}
                                onProposedAction={onProposedAction}
                                onRejectProposedAction={onRejectProposedAction}
                                onOpenFilmStudio={onOpenFilmStudio}
                                onSelectNarrativeBranch={onSelectNarrativeBranch}
                                onRecheckNarrativeForecast={onRecheckNarrativeForecast}
                              />
                            </Suspense>
                          );
                        }
                        if (item.kind === "text" && item.part.content) {
                          return (
                            <ChatMessage
                              key={`c-${item.pi}`}
                              role="assistant"
                              kind={msg.kind}
                              content={item.part.content}
                              timestamp={msg.timestamp}
                              theme={theme}
                            />
                          );
                        }
                        return null;
                      });
                    })()}
                  </>
                ) : (
                  /* Assistant message — fallback (no parts, e.g. error messages) */
                  <ChatMessage
                    role={msg.role}
                    kind={msg.kind}
                    content={msg.content}
                    timestamp={msg.timestamp}
                    theme={theme}
                  />
                )}
  </div>;
});
