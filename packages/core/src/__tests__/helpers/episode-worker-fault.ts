import {parentPort,workerData} from "node:worker_threads";
import type {EpisodeWriteRequest,EpisodeWriteResponse} from "../../harness/episode-writer.ts";

const port=parentPort!;
if(workerData.fault==="before-transaction"){
  port.on("message",(request:EpisodeWriteRequest)=>{
    if("rows" in request)process.exit(71);
  });
}else{
  const post=port.postMessage.bind(port);
  port.postMessage=(response:EpisodeWriteResponse)=>{
    if(response.timing&&!response.error){
      if(workerData.fault==="withhold-reply")return;
      process.exit(72);
    }
    post(response);
  };
}

await import("../../harness/episode-writer-worker.ts");
