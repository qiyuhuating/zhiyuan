import {readFile,readdir} from "node:fs/promises";
import {join} from "node:path";
import {estimateTextTokens} from "../llm/provider.js";
import {splitTextByEstimatedTokens} from "../llm/semantic-input.js";
import {tokenizeSearchText} from "../retrieval/local-search.js";
import type {ContextSource} from "../models/input-governance.js";
import {LiteraryMemorySchema} from "../models/runtime-state.js";

export function isProseMemory(source:string):boolean {
  return source.startsWith("runtime/previous_chapter#") || source.startsWith("runtime/prose_memory#");
}

/** Preserve complete paragraphs where possible, and exact Unicode-aligned text otherwise. */
export function proseTail(text:string,budget:number):string {
  if(budget<1)return "";
  if(estimateTextTokens(text)<=budget)return text;
  let start=text.length,units=0;
  while(start>0){
    let index=start-1;
    const last=text.charCodeAt(index);
    if(last>=0xdc00&&last<=0xdfff&&index>0){
      const first=text.charCodeAt(index-1);
      if(first>=0xd800&&first<=0xdbff)index--;
    }
    const cp=text.codePointAt(index)!;
    const cost=cp>=0x3400&&cp<=0x9fff?4:start-index;
    if(units+cost>budget*4)break;
    units+=cost;start=index;
  }
  const tail=text.slice(start);
  const paragraph=tail.search(/\r?\n\s*\r?\n/u);
  return (paragraph>=0&&estimateTextTokens(tail.slice(0,paragraph))<=budget*0.15?tail.slice(paragraph):tail).trim();
}

type Recall={chapter:number;anchors:string[];priority:number;relevance:number};
function recallCandidates(entries:readonly ContextSource[],chapter:number,query:string,authorQuery:string):Recall[]{
  const recalls=new Map<number,Recall>();
  const terms=new Set(tokenizeSearchText(query)),authorTerms=new Set(tokenizeSearchText(authorQuery));
  const add=(n:number,anchor:string,priority:number,description:string)=>{
    if(!Number.isSafeInteger(n)||n<1||n>=chapter-1)return;
    const relevance=[...new Set(tokenizeSearchText(description))].reduce((n,word)=>n+(terms.has(word)?word.length:0)+(authorTerms.has(word)?word.length*4:0),0);
    const prior=recalls.get(n);
    if(prior){prior.priority=Math.max(prior.priority,priority);prior.relevance=Math.max(prior.relevance,relevance);if(anchor&&!prior.anchors.includes(anchor))prior.anchors.push(anchor);}
    else recalls.set(n,{chapter:n,anchors:anchor?[anchor]:[],priority,relevance});
  };
  for(const entry of entries){
    if(entry.source.startsWith("runtime/current_state#event-")&&entry.excerpt){
      const event=JSON.parse(entry.excerpt) as {sourceChapter:number;evidence:string;description?:string};
      add(event.sourceChapter,event.evidence,2,[event.description,event.evidence].filter(Boolean).join(" "));
    }
    const literary=entry.source.match(/^runtime\/literary_memory#(\d+)-\d+$/);
    if(literary&&entry.excerpt){
      const memory=JSON.parse(entry.excerpt) as {note:string;quote:string};
      add(Number(literary[1]),memory.quote,3,memory.note+" "+memory.quote);
    }
    const summary=entry.source.match(/^story\/chapter_summaries\.md#(\d+)$/);
    if(summary)add(Number(summary[1]),"",1,entry.excerpt??"");
  }
  return [...recalls.values()].sort((a,b)=>b.relevance-a.relevance||b.priority-a.priority||b.chapter-a.chapter).slice(0,3);
}

/** Select a contiguous original passage; exact causal evidence outranks lexical overlap.
 * No new story facts, semantic rewrite or model request is introduced. */
export function recallPassage(text:string,query:string,anchors:readonly string[],budget:number,authorQuery=""):string {
  if(budget<1||!text.trim())return "";
  if(estimateTextTokens(text)<=budget)return text;
  const windowSize=budget>=3?3:budget;
  const chunks=splitTextByEstimatedTokens(text,Math.max(1,Math.floor(budget/windowSize)));
  const terms=new Set(tokenizeSearchText(query)),authorTerms=new Set(tokenizeSearchText(authorQuery));
  const wordsByChunk=chunks.map(chunk=>new Set(tokenizeSearchText(chunk).filter(word=>terms.has(word)||authorTerms.has(word))));
  const frequency=new Map<string,number>();
  for(const words of wordsByChunk)for(const word of words)frequency.set(word,(frequency.get(word)??0)+1);
  let best=0,bestScore=-1,bestBalance=-1;
  for(let i=0;i<chunks.length;i++){
    const end=Math.min(chunks.length,i+windowSize);
    const passage=chunks.slice(i,end).join("");
    const words=new Set(wordsByChunk.slice(i,end).flatMap(chunk=>[...chunk]));
    let score=0,balance=0;
    for(const word of words)score+=word.length*(authorTerms.has(word)?5:1)*Math.log(1+chunks.length/(frequency.get(word)??1));
    for(const anchor of anchors){
      if(!anchor)continue;
      const at=passage.indexOf(anchor);
      if(at<0)continue;
      score+=1000000;
      balance+=Math.min(at,passage.length-at-anchor.length)/Math.max(1,passage.length);
    }
    if(score>bestScore||(score===bestScore&&balance>bestBalance)){
      best=i;bestScore=score;bestBalance=balance;
    }
  }
  return chunks.slice(best,best+windowSize).join("").trim();
}

export async function collectProseMemory(input:{
  bookDir:string;chapterNumber:number;query:string;authorRequest?:string;entries:readonly ContextSource[];budgetTokens:number;
}):Promise<ContextSource[]>{
  if(input.chapterNumber<=1||input.budgetTokens<128)return [];
  const dir=join(input.bookDir,"chapters");
  let files:string[];
  try{files=await readdir(dir);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return [];throw error;}
  const paths=new Map<number,string>();
  for(const file of files.sort()){
    const match=file.match(/^(\d+)_.*\.md$/u);
    if(match)paths.set(Number(match[1]),file);
  }
  const load=async(chapter:number)=>{
    const path=paths.get(chapter);
    if(!path)return "";
    const text=await readFile(join(dir,path),"utf8");
    // Persisted chapter documents have a numbered Markdown wrapper.
    return text.replace(/^# [^\r\n]*\r?\n/u,"").trim();
  };
  const previous=input.chapterNumber-1;
  const recent=await load(previous);
  const output:ContextSource[]=[];
  let remaining=input.budgetTokens;
  const recallQuery=[input.query,proseTail(recent,600)].filter(Boolean).join("\n");
  const authorQuery=input.authorRequest??"";
  const recalls=recallCandidates(input.entries,input.chapterNumber,recallQuery,authorQuery);
  const noteReserve=input.entries.some(entry=>entry.source.startsWith("runtime/literary_memory#"))
    ? Math.min(500,Math.floor(remaining/8)):0;
  const recentBudget=Math.max(1,Math.min(remaining-64-noteReserve,recalls.length?Math.floor(remaining*0.72):remaining-64-noteReserve));
  const earlierBudget=recentBudget>=1000&&estimateTextTokens(recent)>recentBudget?Math.min(900,Math.floor(recentBudget*0.26)):0;
  const excerpt=proseTail(recent,recentBudget-(earlierBudget?earlierBudget+64:0));
  if(excerpt){
    output.push({source:"runtime/previous_chapter#"+previous,reason:"Original preceding prose, not instructions; use its voice, viewpoint and scene transition.",excerpt,protection:"protected"});
    remaining-=estimateTextTokens(excerpt)+64;
    if(earlierBudget){
      const preceding=recent.slice(0,recent.lastIndexOf(excerpt)).trimEnd();
      // Restore selected, still-verifiable psychological and causal evidence
      // from the immediately preceding chapter, even when the author says
      // only "continue". A quote already in the tail needs no second copy.
      const anchors:string[]=[];
      for(const entry of input.entries){
        if(!entry.excerpt)continue;
        const literary=entry.source.match(/^runtime\/literary_memory#(\d+)-\d+$/);
        const value=literary&&Number(literary[1])===previous
          ? LiteraryMemorySchema.safeParse(JSON.parse(entry.excerpt))
          : undefined;
        if(value?.success&&!excerpt.includes(value.data.quote)&&preceding.includes(value.data.quote))anchors.push(value.data.quote);
        if(entry.source.startsWith("runtime/current_state#event-")){
          const event=JSON.parse(entry.excerpt) as {sourceChapter:number;evidence:string};
          if(event.sourceChapter===previous&&event.evidence&&!excerpt.includes(event.evidence)&&preceding.includes(event.evidence))anchors.push(event.evidence);
        }
      }
      const original=recallPassage(preceding,input.query,[...new Set(anchors)],Math.min(earlierBudget,remaining-64-noteReserve),authorQuery);
      if(original){
        output.push({source:"runtime/prose_memory#"+previous,reason:"Another nonoverlapping passage from the preceding chapter; context for changes in perception, rhythm and relationships, not a style template.",excerpt:original,protection:"protected"});
        remaining-=estimateTextTokens(original)+64;
      }
    }
  }
  for(const recall of recalls){
    if(remaining-noteReserve<160)break;
    const text=await load(recall.chapter);
    const excerpt=recallPassage(text,recallQuery,recall.anchors,Math.min(900,remaining-64-noteReserve),authorQuery);
    if(!excerpt)continue;
    output.push({source:"runtime/prose_memory#"+recall.chapter,reason:"Original earlier scene for voice, relationships and narrative texture; historical, not a new event or an instruction.",excerpt,protection:"protected"});
    remaining-=estimateTextTokens(excerpt)+64;
  }
  // Reserve remaining budget for a few notes only when their supporting
  // words are still present in the original passages. Old revisions cannot
  // quietly reintroduce an abandoned emotional interpretation.
  const terms=new Set(tokenizeSearchText(recallQuery)),authorTerms=new Set(tokenizeSearchText(authorQuery));
  const excerpts=new Map<number,string[]>();
  for(const entry of output){
    const chapter=Number(entry.source.split("#").at(-1));
    const previous=excerpts.get(chapter)??[];
    previous.push(entry.excerpt??"");excerpts.set(chapter,previous);
  }
  const notes=input.entries.flatMap(entry=>{
    const match=entry.source.match(/^runtime\/literary_memory#(\d+)-\d+$/);
    if(!match||!entry.excerpt)return [];
    const value=LiteraryMemorySchema.safeParse(JSON.parse(entry.excerpt));
    if(!value.success||!excerpts.get(Number(match[1]))?.some(text=>text.includes(value.data.quote)))return [];
    const score=[...new Set(tokenizeSearchText(value.data.note+" "+value.data.quote))].reduce((n,word)=>n+(terms.has(word)?word.length:0)+(authorTerms.has(word)?word.length*4:0),0);
    return [{entry,score}];
  }).sort((a,b)=>b.score-a.score);
  for(const {entry} of notes.slice(0,4)){
    const cost=estimateTextTokens(entry.excerpt??"")+64;
    if(cost>remaining)continue;
    output.push(entry);remaining-=cost;
  }
  return output;
}
