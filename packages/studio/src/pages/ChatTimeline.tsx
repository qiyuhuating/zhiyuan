import { memo,useEffect,useLayoutEffect,useMemo,useRef,useState,type RefObject } from "react";
import { BotMessageSquare,Gamepad2 } from "lucide-react";
import { HistoryRow,type HistoryRowProps } from "../components/chat/ChatHistoryRow";
import { Message,MessageContent } from "../components/ai-elements/message";
import { Shimmer } from "../components/ai-elements/shimmer";
import { chatSelectors,useChatStore } from "../store/chat";
import { getChatScrollBehavior,isChatScrollNearBottom } from "./chat-page-state";
import type { ChatPageProps } from "./ChatPage";

type ScrollFrameId = number | ReturnType<typeof setTimeout>;

function requestScrollFrame(callback: () => void): ScrollFrameId {
  if (typeof globalThis.requestAnimationFrame === "function") {
    return globalThis.requestAnimationFrame(callback);
  }
  return globalThis.setTimeout(callback, 16);
}

function cancelScrollFrame(id: ScrollFrameId): void {
  if (typeof id === "number" && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(id);
    return;
  }
  globalThis.clearTimeout(id);
}

type Props = Omit<HistoryRowProps,"msg"> & {
  activeSessionId:string|null;
  mode:ChatPageProps["mode"];
  loading:boolean;
  isZh:boolean;
  needsPlayModeChoice:boolean;
  sceneText?:string;
  emptyGuidance:string;
  worldPanelInsetClass:string;
  autoScrollPinnedRef:RefObject<boolean>;
  setSessionPlayMode:(id:string,mode:"guided"|"open")=>void;
};
export const ChatTimeline=memo(function ChatTimeline({activeSessionId,mode,loading,isZh,needsPlayModeChoice,sceneText,emptyGuidance,worldPanelInsetClass,autoScrollPinnedRef,setSessionPlayMode,theme,onProposedAction:handleProposedAction,onRejectProposedAction:handleRejectProposedAction,onOpenFilmStudio,onSelectNarrativeBranch:handleSelectNarrativeBranch,onRecheckNarrativeForecast:handleRecheckNarrativeForecast}:Props){
  const messages=useChatStore(chatSelectors.activeMessages);
  const scrollRef=useRef<HTMLDivElement>(null);
  const scrollFrameRef=useRef<ScrollFrameId|null>(null);
  const committedWindow=useRef<{sessionId:string|null;count:number;anchor:number}>({sessionId:null,count:32,anchor:0});
  const [expandedWindow,setExpandedWindow]=useState<{sessionId:string|null;count:number;anchor:number}|null>(null);
  const appliedExpansion=useRef(expandedWindow);
  const previous=committedWindow.current;
  const historyWindow=previous.sessionId!==activeSessionId || (previous.anchor===0 && previous.count===32 && messages.length>32)
    ? {sessionId:activeSessionId,count:32,anchor:Math.max(0,messages.length-32)}
    : expandedWindow!==appliedExpansion.current && expandedWindow?.sessionId===activeSessionId
      ? expandedWindow : previous;
  const windowStart=Math.max(0,Math.min(historyWindow.anchor,messages.length-historyWindow.count));
  let firstVisibleMessage=mode==="project-chat"?windowStart:0;
  // No prefix array allocation during streaming. Retain earlier tool cards.
  for(let i=0;i<firstVisibleMessage;i++){
    const msg=messages[i]!;
    if(msg.toolExecutions?.length||msg.parts?.some(part=>part.type==="tool")){firstVisibleMessage=0;break;}
  }
  const prependAnchor=useRef<{sessionId:string|null;height:number;top:number}|null>(null);
  useLayoutEffect(()=>{
    committedWindow.current=historyWindow;
    appliedExpansion.current=expandedWindow;
  },[historyWindow,expandedWindow]);
  const loadEarlierMessages=()=>{
    const el=scrollRef.current;
    if(!el)return;
    autoScrollPinnedRef.current=false;
    prependAnchor.current={sessionId:activeSessionId,height:el.scrollHeight,top:el.scrollTop};
    const anchor=Math.max(0,firstVisibleMessage-32);
    setExpandedWindow({sessionId:activeSessionId,count:Math.max(32,messages.length-anchor),anchor});
  };
  useLayoutEffect(()=>{
    const anchor=prependAnchor.current,el=scrollRef.current;
    if(anchor&&el&&anchor.sessionId===activeSessionId){
      el.scrollTop=anchor.top+el.scrollHeight-anchor.height;
      prependAnchor.current=null;
    }
  },[firstVisibleMessage,activeSessionId]);

  // Derived: is the assistant currently streaming/thinking/executing tools?
  const isStreaming = useMemo(() => {
    const last = messages[messages.length - 1];
    if (!last || last.role !== "assistant") return false;
    return last.thinkingStreaming === true
      || !last.content
      || (last.toolExecutions?.some(t => t.status === "running" || t.status === "processing") ?? false);
  }, [messages]);

  // Auto-scroll only while the reader is already near the bottom. Streaming
  // updates use instant scroll to avoid piling up smooth-scroll animations.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    if (!autoScrollPinnedRef.current) return undefined;

    if (scrollFrameRef.current !== null) {
      cancelScrollFrame(scrollFrameRef.current);
    }

    scrollFrameRef.current = requestScrollFrame(() => {
      el.scrollTo({
        top: el.scrollHeight,
        behavior: getChatScrollBehavior(loading || isStreaming),
      });
      scrollFrameRef.current = null;
    });

    return () => {
      if (scrollFrameRef.current !== null) {
        cancelScrollFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
    };
  }, [messages, loading, isStreaming]);

  useEffect(() => {
    autoScrollPinnedRef.current = true;
  }, [activeSessionId]);

  return (<>
      {/* Message scroll area */}
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const target = event.currentTarget;
          autoScrollPinnedRef.current = isChatScrollNearBottom({
            scrollTop: target.scrollTop,
            clientHeight: target.clientHeight,
            scrollHeight: target.scrollHeight,
          });
        }}
        className={`chat-message-scroll flex-1 overflow-y-auto [scrollbar-gutter:stable] px-4 py-6 transition-[padding] duration-200 ${worldPanelInsetClass}`}
      >
        {needsPlayModeChoice ? (
          <div className="h-full flex flex-col items-center justify-center text-center select-none gap-4">
            <div className="w-14 h-14 rounded-2xl border border-dashed border-border flex items-center justify-center bg-secondary/30 opacity-40">
              <Gamepad2 size={24} className="text-muted-foreground" />
            </div>
            <p className="text-sm text-muted-foreground/70 max-w-md leading-7">
              {isZh ? "选个玩法，进去再聊你想玩的世界。" : "Pick a playstyle, then describe the world you want in chat."}
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => { if (activeSessionId) setSessionPlayMode(activeSessionId, "guided"); }}
                className="w-40 rounded-xl border border-border/50 bg-secondary/30 px-4 py-3 text-left transition-all hover:border-primary/40 hover:bg-primary/5"
              >
                <div className="text-sm font-medium text-foreground">{isZh ? "点着玩" : "Choices"}</div>
                <div className="mt-1 text-xs leading-5 text-muted-foreground">{isZh ? "GM 给选项，点着推进" : "Pick from offered actions"}</div>
              </button>
              <button
                type="button"
                onClick={() => { if (activeSessionId) setSessionPlayMode(activeSessionId, "open"); }}
                className="w-40 rounded-xl border border-border/50 bg-secondary/30 px-4 py-3 text-left transition-all hover:border-primary/40 hover:bg-primary/5"
              >
                <div className="text-sm font-medium text-foreground">{isZh ? "自由玩" : "Free"}</div>
                <div className="mt-1 text-xs leading-5 text-muted-foreground">{isZh ? "自己打字，想干嘛干嘛" : "Type anything you want"}</div>
              </button>
            </div>
          </div>
        ) : messages.length === 0 && !loading && sceneText !== undefined ? (
          <div className="max-w-3xl mx-auto whitespace-pre-wrap leading-8" data-testid="current-play-scene">
            {sceneText}
          </div>
        ) : messages.length === 0 && !loading ? (
          <div className="h-full flex flex-col items-center justify-center text-center select-none">
            <div className="w-14 h-14 rounded-2xl border border-dashed border-border flex items-center justify-center mb-4 bg-secondary/30 opacity-40">
              <BotMessageSquare size={24} className="text-muted-foreground" />
            </div>
            <p className="text-sm text-muted-foreground/70 max-w-md leading-7">
              {emptyGuidance}
            </p>
          </div>
        ) : (
          <div className="max-w-3xl mx-auto space-y-4">
            {firstVisibleMessage > 0 && (
              <button type="button" className="block mx-auto px-4 py-2 rounded-lg text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
                onClick={loadEarlierMessages}>
                {isZh ? "加载更早消息" : "Load earlier messages"} ({firstVisibleMessage})
              </button>
            )}
            {messages.slice(firstVisibleMessage).map((msg,i) => (
              <HistoryRow key={`${msg.timestamp}-${firstVisibleMessage+i}`} msg={msg} theme={theme}
                onProposedAction={handleProposedAction} onRejectProposedAction={handleRejectProposedAction}
                onOpenFilmStudio={onOpenFilmStudio} onSelectNarrativeBranch={handleSelectNarrativeBranch}
                onRecheckNarrativeForecast={handleRecheckNarrativeForecast}/>
            ))}

            {/* Loading indicator — only when loading and no streaming activity */}
            {loading && !isStreaming && (
              <Message from="assistant">
                <MessageContent>
                  <Shimmer className="text-sm" duration={1.5}>
                    {isZh ? "思考中..." : "Thinking..."}
                  </Shimmer>
                </MessageContent>
              </Message>
            )}

          </div>
        )}
      </div>

  </>);
});
