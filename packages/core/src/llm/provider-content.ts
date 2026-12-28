

function extractOpenAITextPart(value: any): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => typeof item?.text === "string" ? item.text : typeof item?.content === "string" ? item.content : "")
      .join("");
  }
  return "";
}

export function extractChatContent(json: any): string {
  const message = json?.choices?.[0]?.message;
  return extractOpenAITextPart(message?.content);
}

export function extractChatReasoningContent(json: any): string {
  return extractOpenAITextPart(json?.choices?.[0]?.message?.reasoning_content)
    || extractOpenAITextPart(json?.choices?.[0]?.message?.reasoning_details);
}

export function extractChatDeltaContent(json: any): string {
  return extractOpenAITextPart(json?.choices?.[0]?.delta?.content);
}

export function extractChatDeltaReasoningContent(json: any): string {
  const delta = json?.choices?.[0]?.delta;
  // MiniMax reasoning_split 模式下流式 thinking 走 delta.reasoning_details
  //（[{ text: "..." }] 数组）；其它服务走 delta.reasoning_content。
  return extractOpenAITextPart(delta?.reasoning_content)
    || extractOpenAITextPart(delta?.reasoning_details);
}

export function extractResponsesContent(json: any): string {
  const output = Array.isArray(json?.output) ? json.output : [];
  return output
    .flatMap((item: any) => Array.isArray(item?.content) ? item.content : [])
    .map((part: any) => {
      if (typeof part?.text === "string") return part.text;
      if (typeof part?.content === "string") return part.content;
      if (typeof part?.output_text === "string") return part.output_text;
      return "";
    })
    .join("");
}

export function extractAnthropicContent(json: any): string {
  const content = Array.isArray(json?.content) ? json.content : [];
  return content
    .map((part: any) => typeof part?.text === "string" ? part.text : "")
    .join("");
}
