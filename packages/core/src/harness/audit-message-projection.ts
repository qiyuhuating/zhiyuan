import {types} from "node:util";

// Only snapshots created by the owning host can use the identity fast path.
const certified=new WeakMap<object,string>();
export function certifiedAuditMessage(value:object):string|undefined{return certified.get(value);}
const UNSUPPORTED=Symbol("non-plain message");

/** Mutable producer graphs keep isolated snapshots. Fresh host-owned graphs can
 * instead transfer ownership and be frozen in place after successful validation. */
export class AuditMessageProjection {
  private snapshots=new WeakMap<object,{snapshot:object;bytes:number}>();
  private bytes=0;
  private entries=0;

  /** At the completed-turn boundary, retain only projections whose sources
   * remain in the Agent window. No strong references or GC callbacks are needed. */
  retain(messages:readonly object[]):void{
    if(!this.entries)return;
    const next=new WeakMap<object,{snapshot:object;bytes:number}>();
    let bytes=0,entries=0;
    for(const source of messages){
      const previous=this.snapshots.get(source);
      if(!previous||next.has(source))continue;
      next.set(source,previous);bytes+=previous.bytes;entries++;
    }
    this.snapshots=next;this.bytes=bytes;this.entries=entries;
  }

  invalidate(message:object):void{
    const previous=this.snapshots.get(message);
    if(previous){this.bytes-=previous.bytes;this.entries--;this.snapshots.delete(message);}
  }

  project<T extends object>(message:T):T{return this.prepare(message,false);}

  /** The caller transfers an exclusively owned JSON graph. Never use for
   * Pi tool results, externally delivered events, or caller-provided objects. */
  adopt<T extends object>(message:T):T{return this.prepare(message,true);}

  private prepare<T extends object>(message:T,owned:boolean):T {
    const previous=this.snapshots.get(message);
    if(previous)return previous.snapshot as T;
    if(certified.has(message))return message;
    if(this.entries>=256||this.bytes>=2*1024*1024)return message;
    let units=0,nodes=0;
    const freezeAfterValidation:object[]=[];
    const visit=(value:unknown,depth:number):unknown=>{
      if(++nodes>8192||depth>64)throw UNSUPPORTED;
      if(typeof value==="string"){
        units+=value.length;
        if(units>256*1024)throw UNSUPPORTED;
        return value;
      }
      if(value===null||value===undefined||typeof value==="number"||typeof value==="boolean")return value;
      if(typeof value!=="object"||types.isProxy(value)||"toJSON" in value)throw UNSUPPORTED;
      const proto=Object.getPrototypeOf(value);
      if(Array.isArray(value)){
        if(proto!==Array.prototype||value.length>8192||Object.keys(value).length!==value.length)throw UNSUPPORTED;
        const result=owned?value:new Array(value.length);
        for(let i=0;i<value.length;i++){
          const d=Object.getOwnPropertyDescriptor(value,String(i));
          if(!d?.enumerable||!("value" in d))throw UNSUPPORTED;
          const child=visit(d.value,depth+1);
          if(!owned)result[i]=child;
        }
        if(owned){freezeAfterValidation.push(value);return value;}
        return Object.freeze(result);
      }
      if(proto!==Object.prototype)throw UNSUPPORTED;
      const result=owned?value:{};
      for(const key of Object.keys(value)){
        const d=Object.getOwnPropertyDescriptor(value,key);
        if(!d||!("value" in d))throw UNSUPPORTED;
        units+=key.length;
        if(units>256*1024)throw UNSUPPORTED;
        const child=visit(d.value,depth+1);
        if(!owned)Object.defineProperty(result,key,{value:child,enumerable:true,writable:false,configurable:false});
      }
      if(owned){freezeAfterValidation.push(value);return value;}
      return Object.freeze(result);
    };
    try{
      const snapshot=visit(message,0) as T;
      const json=JSON.stringify(snapshot);
      const bytes=json.length*2+nodes*64+128;
      if(this.bytes+bytes>2*1024*1024)return message;
      // Do not partially freeze an unsupported graph.
      for(const object of freezeAfterValidation)Object.freeze(object);
      certified.set(snapshot,json);
      this.snapshots.set(message,{snapshot,bytes});
      this.bytes+=bytes;this.entries++;
      return snapshot;
    }catch(error){
      if(error===UNSUPPORTED)return message;
      throw error;
    }
  }
}
