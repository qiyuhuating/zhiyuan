import { performance } from "node:perf_hooks";
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";

export type RuntimePriority = 0 | 1 | 2 | 3;
interface AdmissionJob {
  priority: RuntimePriority;
  domain: string;
  deadline: number;
  signal: AbortSignal;
  run: () => Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
  cancel: () => void;
}

const QUANTA = [8, 4, 2, 1] as const;

/** Bounded, non-preemptive admission: DRR across lanes, EDF within a lane,
 * and at most one active writer per conflict domain. */
export class RuntimeAdmissionQueue {
  private readonly lanes: AdmissionJob[][] = [[], [], [], []];
  private readonly domains = new Set<string>();
  private cursor = 0;
  private credit = 0;
  private pending = 0;
  private scheduled = false;
  private limit: number;
  private sample = performance.eventLoopUtilization();
  private sampledAt = performance.now();

  constructor(private readonly maximum: number, private readonly capacity = 256) {
    if (!Number.isSafeInteger(maximum) || maximum < 1 || !Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error("Invalid runtime admission limits");
    }
    this.limit = maximum;
  }

  async executeValue<T>(input: Omit<Pick<AdmissionJob,"priority"|"domain"|"deadline"|"signal"|"run">,"run"> & {run:()=>Promise<T>}): Promise<T> {
    let result!:T;
    await this.submit({...input,run:async()=>{result=await input.run();}});
    return result;
  }

  submit(input: Pick<AdmissionJob, "priority" | "domain" | "deadline" | "signal" | "run">): Promise<void> {
    if (input.signal.aborted) return Promise.reject(input.signal.reason);
    if (this.pending >= this.capacity) return Promise.reject(Object.assign(new Error("Runtime queue capacity exceeded"), { code: "RUNTIME_BACKPRESSURE" }));
    return new Promise((resolve, reject) => {
      const lane = this.lanes[input.priority]!;
      const job: AdmissionJob = { ...input, run:AsyncLocalStorage.bind(input.run), resolve, reject, cancel: () => {
        const index = lane.indexOf(job);
        if (index < 0) return;
        lane.splice(index, 1);
        this.pending--;
        reject(input.signal.reason);
        this.schedule();
      }};
      // Monotonic deadlines append in O(1). Insert after ties to preserve FIFO.
      if (!lane.length || lane[lane.length - 1]!.deadline <= job.deadline) {
        lane.push(job);
      } else {
        let low = 0;
        let high = lane.length - 1;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (lane[mid]!.deadline <= job.deadline) low = mid + 1;
          else high = mid;
        }
        lane.splice(low, 0, job);
      }
      this.pending++;
      input.signal.addEventListener("abort", job.cancel, { once: true });
      this.schedule();
    });
  }

  /** Additive increase / multiplicative decrease; never interrupt admitted work. */
  observePressure(utilization: number): void {
    if (utilization > 0.85) this.limit = Math.max(1, Math.floor(this.limit / 2));
    else if (utilization < 0.5) this.limit = Math.min(this.maximum, this.limit + 1);
    this.schedule();
  }

  private samplePressure(): void {
    const now = performance.now();
    if (now - this.sampledAt < 500) return;
    const current = performance.eventLoopUtilization();
    this.observePressure(performance.eventLoopUtilization(current, this.sample).utilization);
    this.sample = current;
    this.sampledAt = now;
  }

  private schedule(): void {
    if (this.scheduled || !this.pending || this.domains.size >= this.limit) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.dispatch();
    });
  }

  private next(): AdmissionJob | undefined {
    for (let visited = 0; visited < this.lanes.length; visited++) {
      const lane = this.lanes[this.cursor]!;
      if (!this.credit) this.credit = QUANTA[this.cursor]!;
      const index = lane.findIndex(job => !this.domains.has(job.domain));
      if (index >= 0) {
        const [job] = lane.splice(index, 1);
        if (--this.credit === 0) this.cursor = (this.cursor + 1) % this.lanes.length;
        this.pending--;
        return job;
      }
      this.credit = 0;
      this.cursor = (this.cursor + 1) % this.lanes.length;
    }
    return undefined;
  }

  private dispatch(): void {
    while (this.pending && this.domains.size < this.limit) {
      const job = this.next();
      if (!job) return;
      job.signal.removeEventListener("abort", job.cancel);
      if (job.signal.aborted) { job.reject(job.signal.reason); continue; }
      this.domains.add(job.domain);
      void this.execute(job);
    }
  }

  private async execute(job: AdmissionJob): Promise<void> {
    try {
      await job.run();
      job.resolve();
    } catch (error) {
      job.reject(error);
    } finally {
      this.domains.delete(job.domain);
      this.samplePressure();
      this.schedule();
    }
  }
}

// Project-scoped admission is shared by foreground tool actions, goals, and background writing.
// Pipeline internals run within their caller's admission; they must not enqueue recursively.
const projects=new Map<string,RuntimeAdmissionQueue>();
export function projectRuntimeAdmission(projectRoot:string):RuntimeAdmissionQueue {
  const key=resolve(projectRoot);
  let queue=projects.get(key);
  if(!queue) {queue=new RuntimeAdmissionQueue(4);projects.set(key,queue);}
  return queue;
}

// Model requests consume a distinct resource lane. Holding a Work admission
// while requesting a model therefore cannot deadlock on the Work queue.
const modelAdmission=new RuntimeAdmissionQueue(4,128);
let modelSequence=0;
export function admitModelCall<T>(priority:RuntimePriority,signal:AbortSignal|undefined,run:()=>Promise<T>):Promise<T> {
  return modelAdmission.executeValue({priority,domain:"model:"+ ++modelSequence,deadline:performance.now()+(priority===0?5000:60000),signal:signal??new AbortController().signal,run});
}
