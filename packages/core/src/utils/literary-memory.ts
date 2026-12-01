import {LiteraryMemorySchema,type LiteraryMemory} from "../models/runtime-state.js";
import {literalManuscriptQuote} from "./manuscript-quote.js";

/** A discretionary recollection cannot veto a draft. Retain only genuine quotes
 * from its accepted body; an unsupported memory is simply not recorded. */
export function groundedLiteraryMemory(items:readonly LiteraryMemory[]|undefined,body:string):LiteraryMemory[]|undefined{
  if(!items?.length)return undefined;
  const seen=new Set<string>(),result:LiteraryMemory[]=[];
  for(const item of items){
    const parsed=LiteraryMemorySchema.safeParse(item);
    if(!parsed.success)continue;
    const value=parsed.data;
    const quote=literalManuscriptQuote(body,value.quote);
    if(!quote||seen.has(quote))continue;
    seen.add(quote);result.push({...value,quote});
    if(result.length===4)break;
  }
  return result.length?result:undefined;
}

export const isLiteraryMemory=(source:string)=>source.startsWith("runtime/literary_memory#");
