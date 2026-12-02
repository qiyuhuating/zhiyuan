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
const wireFrames=new WeakMap<Message,Buffer|null>();

function encodeMessage(message:Message):Buffer|null {
  const certified=certifiedAuditMessage(message)!==undefined;
  if(certified){
    const cached=wireFrames.get(message);
    if(cached!==undefined)return cached;
  }
  const projected=projectMessage(message);
  const encoded=projected?Buffer.from(JSON.stringify(projected),"utf8"):null;
  if(certified&&(encoded===null||encoded.byteLength<=256*1024))wireFrames.set(message,encoded);
  return encoded;
}

/** Serialize the actual request with exact property order. Reuse only frozen,
 * certified message fragments; mutable or third-party values are re-encoded. */
export function encodeOpenAIChatRequest(payload:Record<string,unknown>,context:Context):Buffer<ArrayBuffer> {
  const chunks:(Buffer|string)[]=[];
  let bytes=0;
  const append=(chunk:Buffer|string)=>{
    chunks.push(chunk);bytes+=typeof chunk==="string"?Buffer.byteLength(chunk):chunk.byteLength;
  };
  append("{");
  let first=true;
  for(const key of Object.keys(payload)){
    if(key!=="messages"){
      const value=JSON.stringify(payload[key]);
      if(value===undefined)continue;
      append((first?"":",")+JSON.stringify(key)+":"+value);
    }else{
      append((first?"":",")+JSON.stringify(key)+":[");
      let firstMessage=true;
      const frame=(data:Buffer)=>{
        if(!firstMessage)append(",");
        append(data);firstMessage=false;
      };
      if(context.systemPrompt?.trim())frame(Buffer.from(JSON.stringify({role:"system",content:context.systemPrompt})));
      for(const message of context.messages){
        const data=encodeMessage(message);
        if(data!==null)frame(data);
      }
      append("]");
    }
    first=false;
  }
  append("}");
  const body=Buffer.allocUnsafe(bytes);
  let offset=0;
  for(const chunk of chunks){
    offset+=typeof chunk==="string"?body.write(chunk,offset,"utf8"):chunk.copy(body,offset);
  }
  if(offset!==bytes)throw new Error("OpenAI request encoding length mismatch");
  return body;
}
