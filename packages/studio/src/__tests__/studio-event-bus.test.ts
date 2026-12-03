import {Hono} from "hono";
import {afterEach,expect,it,vi} from "vitest";
import {broadcast,registerStudioEvents} from "../api/studio-event-bus.js";

afterEach(()=>vi.restoreAllMocks());

const decoder=new TextDecoder();
const bytes=(value:Uint8Array|undefined)=>decoder.decode(value);
async function open(app:Hono){
  const response=await app.request("/api/v1/events");
  const reader=response.body!.getReader();
  expect(bytes((await reader.read()).value)).toContain("event: ping");
  return reader;
}

it.each([
  {label:"event count",count:150,padding:"small"},
  {label:"buffered bytes",count:24,padding:"字".repeat(12000)},
])("disconnects a stalled subscriber by $label without dropping a healthy stream",async({count,padding})=>{
  const app=new Hono();
  registerStudioEvents(app);
  const slow=await open(app);
  const fast=await open(app);
  try{
    for(let seq=0;seq<count;seq++){
      broadcast("fixture:ordered",{seq,padding});
      const frame=await fast.read();
      expect(frame.done).toBe(false);
      expect(bytes(frame.value)).toContain('"seq":'+seq+',');
    }
    let closed=false;
    // One frame may already have crossed into the HTTP response buffer.
    for(let i=0;i<4;i++){
      if((await slow.read()).done){closed=true;break;}
    }
    expect(closed).toBe(true);
    broadcast("fixture:still-open",{ok:true});
    expect(bytes((await fast.read()).value)).toContain('"ok":true');
  }finally{await Promise.all([slow.cancel(),fast.cancel()]);}
});

it("serializes fan-out once and keeps a malformed event from failing the producer",async()=>{
  const app=new Hono();
  registerStudioEvents(app);
  const one=await open(app),two=await open(app);
  const warning=vi.spyOn(process,"emitWarning").mockImplementation(()=>{});
  try{
    const payload={toJSON:vi.fn(()=>({fixture:true}))};
    broadcast("fixture:event",payload);
    expect(bytes((await one.read()).value)).toContain('"fixture":true');
    expect(bytes((await two.read()).value)).toContain('"fixture":true');
    expect(payload.toJSON).toHaveBeenCalledTimes(1);
    const invalid:Record<string,unknown>={};
    invalid.cycle=invalid;
    expect(()=>broadcast("fixture:invalid",invalid)).not.toThrow();
    expect(warning).toHaveBeenCalled();
  }finally{await Promise.all([one.cancel(),two.cancel()]);}
});
