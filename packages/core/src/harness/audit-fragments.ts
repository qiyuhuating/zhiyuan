import { hash } from "node:crypto";
import type { AuditWireValue, ResolvedAuditWireValue } from "./audit-wire.ts";

const PREFIX="\u0000zhiyuan:audit:";
const MIN_LENGTH=4096;
const CACHE_BYTES=8*1024*1024;
const CACHE_ENTRIES=512;
export type AuditFragment={id:string;json?:string};
export type EncodedAudit={json:string;fragments?:AuditFragment[]};
type Candidate={value:string;id:string;bytes:number;cache:boolean};

/** Immutable string values, not mutable message objects, are cache keys.
 * IDs hash the exact JSON string encoding, including lone surrogates. */
export class AuditFragments {
  private readonly committed=new Map<string,{id:string;bytes:number}>();
  private bytes=0;

  encode(payload:Record<string,unknown>,resolveString?:(value:string)=>ResolvedAuditWireValue):EncodedAudit&{candidates:Candidate[];wireAddresses:Map<AuditWireValue,string>}{
    let escaped=false;
    const fragments=new Map<string,AuditFragment>();
    const candidates=new Map<string,Candidate>();
    const wireAddresses=new Map<AuditWireValue,string>();
    const json=JSON.stringify(payload,(_key,input:unknown)=>{
      if(typeof input!=="string")return input;
      const resolved=resolveString?resolveString(input):input;
      const entry=typeof resolved==="string"?undefined:resolved.entry;
      const isMessage=typeof resolved!=="string"&&resolved.message;
      const value=typeof resolved==="string"?resolved:resolved.entry.value;
      const tag=isMessage?"m":"r";
      if(!isMessage&&value.length<MIN_LENGTH){
        if(!value.startsWith(PREFIX))return value;
        escaped=true;return PREFIX+"s"+value;
      }
      const address=entry?.fragmentId;
      if(address!==undefined){
        if(!fragments.has(address))fragments.set(address,{id:address});
        return PREFIX+tag+address;
      }
      const hit=this.committed.get(value);
      if(hit){
        this.committed.delete(value);this.committed.set(value,hit);
        if(!fragments.has(hit.id))fragments.set(hit.id,{id:hit.id});
        if(entry)wireAddresses.set(entry,hit.id);
        return PREFIX+tag+hit.id;
      }
      const pending=candidates.get(value);
      if(pending){
        if(entry)wireAddresses.set(entry,pending.id);
        else pending.cache=true;
        return PREFIX+tag+pending.id;
      }
      const encoded=JSON.stringify(value);
      const id=hash("sha256",encoded);
      fragments.set(id,{id,json:encoded});
      candidates.set(value,{value,id,bytes:value.length*2+128,cache:!entry});
      if(entry)wireAddresses.set(entry,id);
      return PREFIX+tag+id;
    });
    return {json,...(escaped||fragments.size?{fragments:[...fragments.values()]}:{}),candidates:[...candidates.values()],wireAddresses};
  }

  clear():void{this.committed.clear();this.bytes=0;}

  /** Only a successful transaction may establish a reusable durable reference. */
  acknowledge(candidates:readonly Candidate[]):void{
    for(const {value,id,bytes,cache} of candidates){
      if(!cache||bytes>CACHE_BYTES||this.committed.has(value))continue;
      while(this.committed.size>=CACHE_ENTRIES||this.bytes+bytes>CACHE_BYTES){
        const first=this.committed.keys().next().value!;
        this.bytes-=this.committed.get(first)!.bytes;this.committed.delete(first);
      }
      this.committed.set(value,{id,bytes});this.bytes+=bytes;
    }
  }
}

export function verifyAuditFragment(id:string,raw:string):string{
  if(hash("sha256",raw)!==id)throw new Error("Audit fragment integrity mismatch.");
  const text=JSON.parse(raw) as unknown;
  if(typeof text!=="string")throw new Error("Invalid audit fragment payload.");
  return text;
}

export function decodeAudit(json:string,lookup:(id:string)=>string):Record<string,unknown>{
  const decoded=new Map<string,string>();
  return JSON.parse(json,(_key,value:unknown)=>{
    if(typeof value!=="string"||!value.startsWith(PREFIX))return value;
    const tag=value.slice(PREFIX.length, PREFIX.length+1),body=value.slice(PREFIX.length+1);
    if(tag==="s")return body;
    if((tag!=="r"&&tag!=="m")||!(/^[a-f0-9]{64}$/).test(body))throw new Error("Invalid audit fragment reference.");
    let text=decoded.get(body);
    if(text===undefined){
      text=lookup(body);
      decoded.set(body,text);
    }
    return tag==="m"?JSON.parse(text):text;
  });
}
