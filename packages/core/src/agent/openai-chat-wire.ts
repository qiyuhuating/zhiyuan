import { getSystemMessageText, type Context } from "@earendil-works/pi-ai";
import { certifiedAuditMessage } from "../harness/audit-message-projection.js";

type Message = Context["messages"][number];
type WireMessage = Record<string, unknown>;

function projectMessage(message:Message):WireMessage|undefined {
  if(message.role==="system"){
    const content=getSystemMessageText(message);
    return content?{role:"system",content}:undefined;
  }
  if(message.role==="user")return {role:"user",content:openAIUserContent(message.content)};
  if(message.role==="assistant"){
    let text="",reasoning="";
    const toolCalls:WireMessage[]=[];
    for(const part of message.content){
      if(part.type==="text")text+=part.text;
      else if(part.type==="thinking")reasoning+=part.thinking;
      else if(part.type==="toolCall")toolCalls.push({id:part.id,type:"function",function:{name:part.name,arguments:JSON.stringify(part.arguments)}});
    }
    return {role:"assistant",content:text||null,...(reasoning?{reasoning_content:reasoning}:{}),...(toolCalls.length?{tool_calls:toolCalls}:{})};
  }
  let text="",seen=false;
  for(const part of message.content){
    if(part.type!=="text")continue;
    if(seen)text+="\n";
    text+=part.text;seen=true;
  }
  return {role:"tool",tool_call_id:message.toolCallId,name:message.toolName,content:text};
}

function openAIUserContent(content:Extract<Message,{role:"user"}>["content"]):unknown {
  if(typeof content==="string")return content;
  if(content.every(part=>part.type==="text")){
    let text="";
    for(let i=0;i<content.length;i++){
      if(i)text+="\n";
      text+=(content[i] as {text:string}).text;
    }
    return text;
  }
  return content.map(part=>part.type==="image"
    ?{type:"image_url",image_url:{url:`data:${part.mimeType};base64,${part.data}`}}
    :{type:"text",text:part.text??""});
}

/** Mutable hooks receive ordinary independent payload objects. */
export function toOpenAIChatMessages(context:Context):WireMessage[]{
  const messages:WireMessage[]=[];
  if(context.systemPrompt?.trim())messages.push({role:"system",content:context.systemPrompt});
  for(const message of context.messages){
    const wire=projectMessage(message);
    if(wire)messages.push(wire);
  }
  return messages;
}

// Host-certified projections are frozen and bounded by the owning session.
// Weak keys make the cache disappear when a projection is released.
const wireFrames=new WeakMap<Message,string|null>();

function encodeMessage(message:Message):string|null {
  const certified=certifiedAuditMessage(message)!==undefined;
  if(certified){
    const cached=wireFrames.get(message);
    if(cached!==undefined)return cached;
  }
  const projected=projectMessage(message);
  const encoded=projected?JSON.stringify(projected):null;
  if(certified&&(encoded===null||encoded.length<=256*1024))wireFrames.set(message,encoded);
  return encoded;
}

/** Serialize the actual request with exact property order. Reuse only frozen,
 * certified message fragments; mutable or third-party values are re-encoded. */
export function encodeOpenAIChatRequest(payload:Record<string,unknown>,context:Context):string {
  const frames:string[]=[];
  if(context.systemPrompt?.trim())frames.push(JSON.stringify({role:"system",content:context.systemPrompt}));
  for(const message of context.messages){
    const frame=encodeMessage(message);
    if(frame!==null)frames.push(frame);
  }
  const fields:string[]=[];
  for(const key of Object.keys(payload)){
    const value=key==="messages"?"["+frames.join(",")+"]":JSON.stringify(payload[key]);
    if(value!==undefined)fields.push(JSON.stringify(key)+":"+value);
  }
  return "{"+fields.join(",")+"}";
}
