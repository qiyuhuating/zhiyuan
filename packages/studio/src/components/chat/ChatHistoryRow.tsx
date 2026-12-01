import { lazy, Suspense, memo } from "react";
import type { Theme } from "../../hooks/use-theme";
import type { Message as ChatRowMessage } from "../../store/chat/types";
import type { ProposedActionDetails } from "./ToolExecutionSteps";
import { ChatMessage } from "./ChatMessage";

const RichHistoryRow = lazy(() => import("./RichHistoryRow").then(m => ({ default: m.RichHistoryRow })));

export type HistoryRowProps = {
  msg: ChatRowMessage;
  theme: Theme;
  onProposedAction: (details: ProposedActionDetails) => Promise<void>;
  onRejectProposedAction: (details: ProposedActionDetails) => Promise<void>;
  onOpenFilmStudio: (id:string) => void;
  onSelectNarrativeBranch: (forecastId:string,branchId:string) => Promise<void>;
  onRecheckNarrativeForecast: (forecastId:string) => Promise<void>;
};

// Ordinary text does not load the reasoning, tool, or forecast renderers.
export const HistoryRow = memo(function HistoryRow(props: HistoryRowProps) {
  const {msg, theme} = props;
  if (msg.role === "user" || !msg.parts?.length) {
    return <div><ChatMessage role={msg.role} kind={msg.kind} content={msg.content} timestamp={msg.timestamp} theme={theme}/></div>;
  }
  if (msg.parts.every(part => part.type === "text")) {
    return <div>{msg.parts.map((part, index) => part.type === "text" && part.content
      ? <ChatMessage key={index} role="assistant" kind={msg.kind} content={part.content} timestamp={msg.timestamp} theme={theme}/>
      : null)}</div>;
  }
  return <Suspense fallback={<div role="status" className="text-sm whitespace-pre-wrap">{msg.content}</div>}><RichHistoryRow {...props}/></Suspense>;
});
