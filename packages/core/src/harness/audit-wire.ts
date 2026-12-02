import {serialize, deserialize} from "node:v8";
import {types} from "node:util";
import {certifiedAuditMessage} from "./audit-message-projection.ts";

const PREFIX="\u0000zhiyuan:wire:";
const LIMIT_BYTES=2*1024*1024;
const LIMIT_ENTRIES=256;
const MIN_LENGTH=1024;
type Entry={id:number;value:string;bytes:number};
type WireEnvelope={payload:Record<string,unknown>;add:Array<[number,string]>};
export type AuditWireSnapshot={buffer:Uint8Array;candidates:Entry[]};

/** Immutable string values are the only cache keys. No message identity or mutable
 * context is trusted. A queued job can reference only acknowledged entries or
 * entries in its own snapshot. The dictionary is bounded for the worker lifetime. */
export class AuditWireEncoder {
  private readonly committed=new Map<string,number>();
  private nextId=0;
  private bytes=0;
  private entries=0;

  snapshot(payload:Record<string,unknown>):AuditWireSnapshot|undefined {
    const candidates=new Map<string,Entry>();
    let units=0,nodes=0,bytes=0;
    const reference=(value:string,tag:"r"|"m"):string|undefined=>{
      const existing=this.committed.get(value)??candidates.get(value)?.id;
      if(existing!==undefined)return PREFIX+tag+existing;
      const cost=value.length*2+128;
      if(this.entries+candidates.size>=LIMIT_ENTRIES||this.bytes+bytes+cost>LIMIT_BYTES)return;
      const id=++this.nextId;
      candidates.set(value,{id,value,bytes:cost});bytes+=cost;
      return PREFIX+tag+id;
    };
    const visit=(value:unknown,depth:number):unknown=>{
      if(++nodes>32768||depth>128)throw UNSUPPORTED;
      if(typeof value==="string"){
        units+=value.length;
        if(units>8*1024*1024)throw UNSUPPORTED;
        if(value.length>=MIN_LENGTH){
          const ref=reference(value,"r");
          if(ref!==undefined)return ref;
        }
        return value.startsWith(PREFIX)?PREFIX+"s"+value:value;
      }
      if(value===null||value===undefined||typeof value==="boolean"||typeof value==="number")return value;
      if(typeof value!=="object"||types.isProxy(value)||"toJSON" in value)throw UNSUPPORTED;
      const message=certifiedAuditMessage(value);
      // Short immutable messages also recur on every model call. Intern their
      // canonical JSON rather than inspecting each property again.
      if(message!==undefined&&message.length>=256){
        const ref=reference(message,"m");
        if(ref!==undefined){
          units+=message.length;
          if(units>8*1024*1024)throw UNSUPPORTED;
          return ref;
        }
      }
      const proto=Object.getPrototypeOf(value);
      if(Array.isArray(value)){
        if(proto!==Array.prototype||value.length>32768||Object.keys(value).length!==value.length)throw UNSUPPORTED;
        let result:unknown[]|undefined;
        for(let i=0;i<value.length;i++){
          const d=Object.getOwnPropertyDescriptor(value,String(i));
          if(!d?.enumerable||!("value" in d))throw UNSUPPORTED;
          const child=visit(d.value,depth+1);
          if(!result&&!Object.is(child,d.value)){
            result=new Array(value.length);
            for(let j=0;j<i;j++)result[j]=value[j];
          }
          if(result)result[i]=child;
        }
        return result??value;
      }
      if(proto!==Object.prototype)throw UNSUPPORTED;
      const keys=Object.keys(value);
      let result:Record<string,unknown>|undefined;
      for(let i=0;i<keys.length;i++){
        const key=keys[i]!;
        const d=Object.getOwnPropertyDescriptor(value,key);
        if(!d||!("value" in d))throw UNSUPPORTED;
        units+=key.length+8;
        if(units>8*1024*1024)throw UNSUPPORTED;
        const child=visit(d.value,depth+1);
        if(!result&&!Object.is(child,d.value)){
          result=Object.create(null) as Record<string,unknown>;
          for(let j=0;j<i;j++){
            const previous=keys[j]!;
            result[previous]=(value as Record<string,unknown>)[previous];
          }
        }
        if(result)result[key]=child;
      }
      return result??value;
    };
    try{
      const encoded=visit(payload,0) as Record<string,unknown>;
      const entries=[...candidates.values()];
      const buffer=serialize({payload:encoded,add:entries.map(({id,value})=>[id,value])} satisfies WireEnvelope);
      // Reserve until COMMIT or explicit rejection, so concurrent admissions cannot
      // exceed the same byte/entry budget on either side of the channel.
      this.bytes+=bytes;this.entries+=entries.length;
      return {buffer,candidates:entries};
    }catch(error){
      if(error===UNSUPPORTED)return undefined;
      throw error;
    }
  }

  /** Called only after every admitted snapshot has settled. */
  clear():void{
    this.committed.clear();this.nextId=0;this.bytes=0;this.entries=0;
  }

  settle(candidates:readonly Entry[],committed:boolean):void{
    for(const entry of candidates){
      if(committed){
        // Keep duplicate reserved IDs charged: the worker may still reference them.
        if(!this.committed.has(entry.value))this.committed.set(entry.value,entry.id);
      }else{
        this.bytes-=entry.bytes;this.entries--;
      }
    }
  }
}
const UNSUPPORTED=Symbol("non-plain audit payload");

/** Batch-local additions are visible to that batch only; rollback discards them. */
export type AuditWireValue={readonly value:string;fragmentId?:string};
export type ResolvedAuditWireValue=string|{entry:AuditWireValue;message:boolean};
export class AuditWireDecoder {
  private readonly committed=new Map<number,AuditWireValue>();

  open(buffer:Uint8Array,pending:Map<number,AuditWireValue>):Record<string,unknown>{
    const {payload,add}=deserialize(buffer) as WireEnvelope;
    for(const [id,value] of add){
      if(this.committed.has(id)||pending.has(id))throw new Error("Duplicate audit transport ID");
      pending.set(id,{value});
    }
    return payload;
  }

  resolveValue(value:string,pending:Map<number,AuditWireValue>):ResolvedAuditWireValue{
    if(!value.startsWith(PREFIX))return value;
    const tag=value[PREFIX.length],body=value.slice(PREFIX.length+1);
    if(tag==="s")return body;
    if(tag!=="r"&&tag!=="m")throw new Error("Invalid audit transport marker");
    const id=Number(body);
    const entry=pending.get(id)??this.committed.get(id);
    if(entry===undefined)throw new Error("Missing audit transport string: "+body);
    return {entry,message:tag==="m"};
  }

  resolve(value:string,pending:Map<number,AuditWireValue>):string{
    const resolved=this.resolveValue(value,pending);
    if(typeof resolved==="string")return resolved;
    if(resolved.message)throw new Error("Expected string audit reference");
    return resolved.entry.value;
  }

  clear():void{this.committed.clear();}

  acknowledge(pending:Map<number,AuditWireValue>):void{
    for(const [id,value] of pending)this.committed.set(id,value);
  }
}
