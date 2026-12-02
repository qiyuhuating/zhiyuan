import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { EventStream, createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { expect, it } from "vitest";
import { estimateTextTokens, estimatePiContextTokens, estimatePiMessageTokens } from "../llm/provider.js";

const model: Model<"openai-completions"> = {
  id:"fixture", name:"fixture", api:"openai-completions", provider:"openai", baseUrl:"http://localhost",
  reasoning:false, input:["text"], contextWindow:131072, maxTokens:1024,
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
};
function assistant(content:AssistantMessage["content"], stopReason:AssistantMessage["stopReason"]):AssistantMessage {
  return {role:"assistant",content,api:model.api,provider:model.provider,model:model.id,stopReason,timestamp:1,
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
}
function fixtureStream() {
  let calls=0;
  return () => {
    const stream=createAssistantMessageEventStream();
    const message=++calls===1
      ? assistant([{type:"toolCall",id:"call-1",name:"probe",arguments:{}}],"toolUse")
      : assistant([{type:"text",text:"done"}],"stop");
    stream.push({type:"start",partial:message});
    stream.push({type:"done",reason:message.stopReason as "toolUse"|"stop",message});
    return stream;
  };
}
it("preserves FIFO order across burst compaction, a waiting consumer, and final result",async()=>{
  const stream=new EventStream<number>(value=>value===4097,value=>value);
  const iterator=stream[Symbol.asyncIterator]();
  const waiting=iterator.next();
  stream.push(0);
  expect(await waiting).toEqual({value:0,done:false});
  for(let i=1;i<=4096;i++)stream.push(i);
  for(let i=1;i<=2048;i++)expect((await iterator.next()).value).toBe(i);
  stream.push(4097);
  stream.push(4098);
  for(let i=2049;i<=4097;i++)expect((await iterator.next()).value).toBe(i);
  expect((await iterator.next()).done).toBe(true);
  expect(await stream.result()).toBe(4097);
});

it("keeps streamed tool progress settled before final results, and surfaces listener failure",async()=>{
  const progress:number[]=[];
  const tool:AgentTool= {
    name:"probe",label:"Probe",description:"fixture",parameters:Type.Object({}),
    execute:async (_id,_args,_signal,update)=>{
      for(let i=0;i<64;i++){
        update?.({content:[{type:"text",text:String(i)}],details:i});
        await Promise.resolve();
      }
      return {content:[{type:"text",text:"complete"}],details:null};
    },
  };
  const agent=new Agent({initialState:{model,tools:[tool]},streamFn:fixtureStream()});
  agent.subscribe(async event=>{
    if(event.type==="tool_execution_update"){
      await Promise.resolve();
      progress.push(event.partialResult.details as number);
    }
    if(event.type==="tool_execution_end")expect(progress).toEqual(Array.from({length:64},(_,i)=>i));
  });
  await agent.prompt("probe");
  expect(agent.state.messages.map(m=>m.role)).toEqual(["system","user","assistant","toolResult","assistant"]);
  expect(agent.state.errorMessage).toBeUndefined();
  const failing=new Agent({initialState:{model,tools:[tool]},streamFn:fixtureStream(),toolExecution:"sequential"});
  failing.subscribe(async event=>{
    if(event.type==="tool_execution_update" && event.partialResult.details===3)throw new Error("listener failure");
  });
  await failing.prompt("probe");
  await failing.waitForIdle();
  expect(failing.state.errorMessage).toBe("listener failure");
  expect(failing.state.isStreaming).toBe(false);
});

it("preserves text estimates through cache eviction and includes Pi 1.7 system sections",()=>{
  const reference=(text:string)=>Math.ceil((text.match(/[\u3400-\u9fff]/g)?.length??0)*0.75+text.length/4);
  const strings=["","ascii","中文","a中😀\ud800", "a中😀\ud800".repeat(128), "中\u3400\u9fff\ua000a".repeat(30000)];
  for(let i=0;i<3;i++)for(const value of strings)expect(estimateTextTokens(value)).toBe(reference(value));
  for(let i=0;i<600;i++){
    const value=i+"a中😀".repeat(128);
    expect(estimateTextTokens(value)).toBe(reference(value));
  }
  for(const value of strings)expect(estimateTextTokens(value)).toBe(reference(value));
  const user={role:"user" as const,content:"正文".repeat(300),timestamp:1};
  expect(estimatePiContextTokens({messages:[user]})).toBe(estimatePiMessageTokens(user));
  const system={role:"system" as const,content:"base",sections:{memory:"保留因果".repeat(100),removed:null},timestamp:0};
  expect(estimatePiContextTokens({messages:[system,user]})).toBe(
    estimateTextTokens("system")+reference(system.content+"\n\n"+system.sections.memory)+estimatePiMessageTokens(user),
  );
});
