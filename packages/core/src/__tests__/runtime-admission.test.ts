import {AsyncLocalStorage} from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { RuntimeAdmissionQueue, projectRuntimeAdmission, type RuntimePriority } from "../pipeline/runtime-admission.js";

const signal = new AbortController().signal;
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return {promise,resolve}; }
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe("runtime admission", () => {
  it("uses EDF within a priority and allocates bounded service to background lanes", async () => {
    const queue = new RuntimeAdmissionQueue(1);
    const order: string[] = [];
    const submit = (priority: RuntimePriority, domain: string, deadline: number) =>
      queue.submit({priority, domain, deadline, signal, run: async () => { order.push(domain); }});
    const jobs = [submit(3,"maintenance",0), ...Array.from({length:10},(_,i)=>submit(0,"interactive-"+i,10-i)), submit(2,"writing",0)];
    await Promise.all(jobs);
    expect(order.slice(0,8)).toEqual(Array.from({length:8},(_,i)=>"interactive-"+(9-i)));
    expect(order.slice(8,10)).toEqual(["writing","maintenance"]);
    expect(order.slice(10)).toEqual(["interactive-1","interactive-0"]);
  });

  it("serializes conflict domains and cancels queued work without consuming capacity", async () => {
    const queue = new RuntimeAdmissionQueue(2, 3), gate = deferred();
    const running: string[] = [];
    const controller = new AbortController();
    const first = queue.submit({priority:2,domain:"book",deadline:0,signal,run:async()=>{running.push("first");await gate.promise;}});
    const second = queue.submit({priority:2,domain:"book",deadline:1,signal,run:async()=>{running.push("second");}});
    const cancelled = queue.submit({priority:3,domain:"book",deadline:2,signal:controller.signal,run:async()=>{running.push("cancelled");}});
    const rejection = expect(cancelled).rejects.toMatchObject({name:"AbortError"});
    controller.abort();
    const independent = queue.submit({priority:2,domain:"other",deadline:0,signal,run:async()=>{running.push("independent");}});
    await independent;
    await rejection;
    expect(running).toEqual(["first","independent"]);
    gate.resolve();
    await Promise.all([first,second]);
    expect(running).toEqual(["first","independent","second"]);
  });

  it("reduces admission under pressure and recovers capacity gradually", async () => {
    const queue = new RuntimeAdmissionQueue(4), gate = deferred();
    let started = 0;
    queue.observePressure(0.95);
    const jobs = Array.from({length:4},(_,i)=>queue.submit({priority:2,domain:String(i),deadline:0,signal,run:async()=>{started++;await gate.promise;}}));
    await tick();
    expect(started).toBe(2);
    queue.observePressure(0.1);
    await tick();
    expect(started).toBe(3);
    gate.resolve();
    await Promise.all(jobs);
    expect(started).toBe(4);
  });
});

it("shares project admission and returns typed action results across foreground and background callers",async()=>{
  const root="/runtime-shared-fixture",first=projectRuntimeAdmission(root),second=projectRuntimeAdmission(root);
  expect(first).toBe(second);
  const gate=deferred(),order:string[]=[];
  const background=first.submit({priority:2,domain:"work:novel",deadline:0,signal,run:async()=>{order.push("background");await gate.promise;}});
  await tick();
  const foreground=second.executeValue({priority:1,domain:"work:novel",deadline:1,signal,run:async()=>{order.push("foreground");return 42;}});
  const independent=second.executeValue({priority:1,domain:"read:independent",deadline:1,signal,run:async()=>{order.push("read");return "evidence";}});
  expect(await independent).toBe("evidence");
  expect(order).toEqual(["background","read"]);
  gate.resolve();
  expect(await foreground).toBe(42);
  await background;
  expect(order).toEqual(["background","read","foreground"]);
});

it("keeps caller execution context isolated across queued model and Work jobs",async()=>{
  const queue=new RuntimeAdmissionQueue(1);
  const context=new AsyncLocalStorage<string>(),gate=deferred();
  const first=context.run("first",()=>queue.executeValue({priority:1,domain:"a",deadline:0,signal,run:async()=>{await gate.promise;return context.getStore();}}));
  const second=context.run("second",()=>queue.executeValue({priority:1,domain:"b",deadline:0,signal,run:async()=>context.getStore()}));
  gate.resolve();
  expect(await Promise.all([first,second])).toEqual(["first","second"]);
});
