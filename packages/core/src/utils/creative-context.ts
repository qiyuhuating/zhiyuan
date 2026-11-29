import type { ContextSource } from "../models/input-governance.js";

type NarrativeEvent={id:string;description:string;sourceChapter:number;causes?:{eventId:string}[]};
type NarrativeEntity={name:string;sourceChapter:number;aliases?:{name:string;sourceChapter:number}[]};

/** Presentation only: settlement and audit retain the exact original governed entries. */
export function renderCreativeContext(entries: readonly ContextSource[], language:"zh"|"en"):string {
  const lines = new Set<string>();
  const zh=language==="zh";
  const events=new Map<string,NarrativeEvent>();
  for(const entry of entries){
    if(entry.source.startsWith("runtime/current_state#event-")&&entry.excerpt){
      const event=JSON.parse(entry.excerpt) as NarrativeEvent;
      events.set(event.id,event);
    }
  }
  for(const entry of entries){
    const excerpt=entry.excerpt?.trim();
    if(!excerpt||entry.source==="runtime/chapter_memo")continue;
    if(entry.source.startsWith("runtime/current_state#")){
      if(entry.source.includes("#event-")){
        const event=events.get(entry.source.slice("runtime/current_state#event-".length));
        if(event){
          const causes=event.causes?.flatMap(c=>events.get(c.eventId)?.description??[]).join(zh?"；":"; ");
          lines.add((zh?"第"+event.sourceChapter+"章：":"Ch. "+event.sourceChapter+": ")+event.description+(causes?(zh?"（起因："+causes+"）":" (causes: "+causes+")"):""));
          continue;
        }
      }
      if(entry.source.includes("#entity-")){
        const entity=JSON.parse(excerpt) as NarrativeEntity;
        const aliases=entity.aliases?.map(alias=>alias.name+(zh?"（第"+alias.sourceChapter+"章）":" (ch. "+alias.sourceChapter+")")).join(zh?"、":", ");
        lines.add(entity.name+(aliases?(zh?"，别名："+aliases:", aliases: "+aliases):""));
        continue;
      }
      const fields=new Map(excerpt.split("\n").map(line=>{const i=line.indexOf(": ");return i<0?[line,""]:[line.slice(0,i),line.slice(i+2)]}));
      if(fields.has("subject")&&fields.has("predicate")&&fields.has("object")){
        const start=fields.get("validFromChapter"),end=fields.get("validUntilChapter");
        const when=end&&end!=="current"?(zh?"第"+start+"至"+end+"章（历史）：":"Ch. "+start+"–"+end+" (historical): "):(zh?"当前：":"Current: ");
        const alias=fields.get("aliases");
        lines.add(when+fields.get("subject")+(alias?" ("+alias+")":"")+" / "+fields.get("predicate")+"： "+fields.get("object"));
        continue;
      }
    }
    if(entry.source.startsWith("runtime/referenced_hook#")){
      const i=excerpt.indexOf(" | ");
      lines.add(i>=0?excerpt.slice(i+3):excerpt);
    }else if(entry.source.startsWith("story/pending_hooks.md#")){
      const parts=excerpt.split(" | ");
      lines.add(parts.length>=4?parts.slice(3).join(" | "):excerpt);
    }else{
      lines.add(excerpt);
    }
  }
  return [...lines].join("\n\n");
}
