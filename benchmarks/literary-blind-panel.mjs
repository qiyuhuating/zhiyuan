import {randomBytes,randomInt,createHash} from "node:crypto";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {resolve,join} from "node:path";
import {fileURLToPath} from "node:url";

const readJson=async path=>JSON.parse(await readFile(path,"utf8"));
const writeJson=(path,value)=>writeFile(path,JSON.stringify(value,null,2)+"\n",{flag:"wx"});
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const required=(value,label)=>{
  if(typeof value!=="string"||!value.trim())throw Error("Missing "+label);
  return value;
};
const labels=["A","B","tie","insufficient"];

export function preparePanel(pairs){
  if(!Array.isArray(pairs)||!pairs.length)throw Error("At least one real manuscript pair is required.");
  const privateCases=[],first=[],second=[],seen=new Set();
  for(const pair of pairs){
    const caseId=required(pair.caseId,"caseId"),genre=required(pair.genre,"genre");
    const writerModel=required(pair.writerModel,"writerModel"),writerFamily=required(pair.writerFamily,"writerFamily");
    if(seen.has(caseId+"\0"+writerModel))throw Error("Duplicate case and writer model.");
    seen.add(caseId+"\0"+writerModel);
    const baseline=required(pair.baseline,"baseline manuscript"),enhanced=required(pair.enhanced,"enhanced manuscript");
    if(!pair.brief||!["zh","en"].includes(pair.brief.language))throw Error("A common author brief with language is required.");
    const brief={genre,language:pair.brief.language,authorDirection:required(pair.brief.authorDirection,"authorDirection"),
      voiceAndCanon:pair.brief.voiceAndCanon??"",previousProse:pair.brief.previousProse??""};
    const id=randomBytes(12).toString("hex"),aIsEnhanced=randomInt(2)===1;
    privateCases.push({id,caseId,genre,writerModel,writerFamily,aIsEnhanced});
    first.push({id,brief,candidates:{A:aIsEnhanced?enhanced:baseline,B:aIsEnhanced?baseline:enhanced}});
    second.push({id,brief,candidates:{A:aIsEnhanced?baseline:enhanced,B:aIsEnhanced?enhanced:baseline}});
  }
  // Randomize pair order as well as treatment position. The reverse packet
  // lets separate readers counterbalance position without revealing treatment.
  for(let i=first.length-1;i>0;i--){const j=randomInt(i+1);[first[i],first[j]]=[first[j],first[i]];[second[i],second[j]]=[second[j],second[i]];}
  const packets=[{packetId:"panel-1",cases:first},{packetId:"panel-2",cases:second}];
  return {packets,allocation:{cases:privateCases,packetHashes:Object.fromEntries(packets.map(packet=>[packet.packetId,digest(packet)]))}};
}

export function validateVote(vote,candidates){
  if(!labels.includes(vote.preferred))throw Error("Invalid anonymous preference.");
  required(vote.rationale,"rationale");
  if(!Array.isArray(vote.evidence)||vote.evidence.length>8)throw Error("Invalid evidence.");
  const seen=new Set();
  for(const evidence of vote.evidence){
    if(!["A","B"].includes(evidence.candidate)||typeof evidence.quote!=="string"||!evidence.quote.trim()||!candidates[evidence.candidate].includes(evidence.quote))
      throw Error("A cited passage is not present in the anonymous manuscript.");
    seen.add(evidence.candidate);
  }
  if(vote.preferred!=="insufficient"&&seen.size!==2)throw Error("Both manuscripts need source evidence.");
}
export function summarizePanel(allocation,packets,reports){
  const cases=new Map(allocation.cases.map(item=>[item.id,item]));
  const packetMap=new Map(packets.map(packet=>{
    if(allocation.packetHashes[packet.packetId]!==digest(packet))throw Error("Blind packet has changed.");
    return [packet.packetId,new Map(packet.cases.map(item=>[item.id,item]))];
  }));
  const seen=new Set(),votes=[],judges=new Set();
  for(const report of reports){
    const packet=packetMap.get(report.packetId);
    if(!packet)throw Error("Unknown packet.");
    const judgeId=required(report.judgeId,"judgeId"),judgeModel=required(report.judgeModel,"judgeModel"),judgeFamily=required(report.judgeFamily,"judgeFamily");
    for(const vote of report.votes){
      const item=cases.get(vote.id),publicCase=packet.get(vote.id);
      if(!item||!publicCase)throw Error("Unknown case.");
      if(judgeFamily.trim().toLowerCase()===item.writerFamily.trim().toLowerCase()||judgeModel===item.writerModel)throw Error("Judge must be independent of the writer.");
      const key=judgeModel+"\0"+vote.id;
      if(seen.has(key))throw Error("Duplicate verdict from the same judge model.");
      seen.add(key);validateVote(vote,publicCase.candidates);
      const aIsEnhanced=report.packetId==="panel-1"?item.aIsEnhanced:!item.aIsEnhanced;
      const preference=vote.preferred==="A"?(aIsEnhanced?"enhanced":"baseline"):
        vote.preferred==="B"?(aIsEnhanced?"baseline":"enhanced"):vote.preferred;
      votes.push({caseId:item.caseId,genre:item.genre,writerModel:item.writerModel,judgeId,judgeModel,judgeFamily,preference,rationale:vote.rationale,evidence:vote.evidence,packetId:report.packetId,id:vote.id});
      judges.add(judgeFamily.trim().toLowerCase());
    }
  }
  const groups=Object.create(null);
  const tally=key=>groups[key]??=( {enhanced:0,baseline:0,tie:0,insufficient:0} );
  for(const vote of votes){
    for(const group of ["all","genre:"+vote.genre,"writer:"+vote.writerModel,"judge:"+vote.judgeModel])tally(group)[vote.preference]++;
  }
  return {caseCount:cases.size,judgedCases:new Set(votes.map(v=>v.id)).size,judgeFamilies:judges.size,
    status:votes.length?"partial-or-complete":"awaiting-independent-judgments",groups,votes};
}
async function main(){
  const [command,...args]=process.argv.slice(2);
  if(command==="prepare"&&args.length===2){
    const pairs=await readJson(args[0]),directory=resolve(args[1]);
    const {packets,allocation}=preparePanel(pairs);
    await mkdir(directory,{recursive:false});
    for(const packet of packets)await writeJson(join(directory,packet.packetId+".json"),packet);
    await writeJson(join(directory,"allocation-private.json"),allocation);
    console.log(JSON.stringify({cases:allocation.cases.length,packets:packets.length,status:"awaiting-independent-judgments"}));
  }else if(command==="judge"&&args.length===3){
    // Explicitly invoked model operation; does not read the allocation file.
    const packet=await readJson(args[0]),config=await readJson(args[1]);
    const model=required(config.model,"model"),judgeId=required(config.judgeId,"judgeId"),family=required(config.family,"family");
    const keyEnv=required(config.apiKeyEnv,"apiKeyEnv"),apiKey=required(process.env[keyEnv],"configured API key");
    const {createLLMClient}=await import("../packages/core/dist/llm/provider.js");
    const {LiteraryBlindAuditor}=await import("../packages/core/dist/agents/literary-editor.js");
    const client=createLLMClient({service:"custom",provider:"openai",configSource:"studio",model,apiKey,
      baseUrl:required(config.baseUrl,"baseUrl"),apiFormat:"chat",stream:false,thinkingBudget:0});
    const judge=new LiteraryBlindAuditor({client,model});
    const votes=[];
    for(const item of packet.cases){
      const verdict=await judge.compareAnonymous(item.candidates,item.brief);
      validateVote(verdict,item.candidates);
      votes.push({id:item.id,...verdict});
    }
    await writeJson(args[2],{packetId:packet.packetId,judgeId,judgeModel:model,judgeFamily:family,votes});
  }else if(command==="report"&&args.length>=1){
    const directory=resolve(args[0]);
    const allocation=await readJson(join(directory,"allocation-private.json"));
    const packets=await Promise.all(["panel-1","panel-2"].map(id=>readJson(join(directory,id+".json"))));
    const reports=await Promise.all(args.slice(1).map(readJson));
    console.log(JSON.stringify(summarizePanel(allocation,packets,reports),null,2));
  }else throw Error("Usage: node benchmarks/literary-blind-panel.mjs prepare pairs.json new-dir | judge packet.json judge-config.json new-verdict.json | report panel-dir [verdict.json ...]");
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(fileURLToPath(import.meta.url)))await main();
