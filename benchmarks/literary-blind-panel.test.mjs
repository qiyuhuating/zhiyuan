import {test} from "node:test";
import assert from "node:assert/strict";
import {preparePanel,summarizePanel,validateVote} from "./literary-blind-panel.mjs";

const cases=[
  {caseId:"memory",genre:"contemporary",writerModel:"writer-1",writerFamily:"family-1",
    brief:{language:"zh",authorDirection:"写一段父女之间久别重逢的小说。"},
    baseline:"她看见父亲，想起了很多事情。",enhanced:"父亲从口袋里摸出一把掉了漆的钥匙，问她家里的门换过没有。"},
  {caseId:"wonder",genre:"fantasy",writerModel:"writer-2",writerFamily:"family-2",
    brief:{language:"en",authorDirection:"Write a scene in a city that has forgotten the moon."},
    baseline:"The city had no moon, and she was afraid.",enhanced:"The baker used a round loaf to explain the missing moon to his daughter."}
];
test("anonymous packets conceal treatments, models and case names and reverse positions",()=>{
  const {allocation,packets}=preparePanel(cases);
  assert.equal(allocation.cases.length,2);
  for(const packet of packets){
    const publicText=JSON.stringify(packet);
    for(const pair of cases)for(const secret of [pair.caseId,pair.writerModel,pair.writerFamily,'"baseline"','"enhanced"'])assert.ok(!publicText.includes(secret));
  }
  for(const item of packets[0].cases){
    const other=packets[1].cases.find(c=>c.id===item.id);
    assert.equal(other.candidates.A,item.candidates.B);
    assert.equal(other.candidates.B,item.candidates.A);
  }
  assert.equal(summarizePanel(allocation,packets,[]).status,"awaiting-independent-judgments");
});
test("combine independently declared judges and decode opposite labels; reject stale or forged evidence",()=>{
  const {allocation,packets}=preparePanel(cases);
  function report(packet,index){
    return {packetId:packet.packetId,judgeId:"reader-"+index,judgeModel:"reviewer-"+index,judgeFamily:"review-family-"+index,
      votes:packet.cases.map(item=>{
        const secret=allocation.cases.find(c=>c.id===item.id);
        const pair=cases.find(c=>c.caseId===secret.caseId);
        return {id:item.id,preferred:item.candidates.A===pair.enhanced?"A":"B",rationale:"Fixture vote; not an actual literary verdict.",evidence:[{candidate:"A",quote:item.candidates.A},{candidate:"B",quote:item.candidates.B}]};
      })};
  }
  const reports=packets.map(report);
  const result=summarizePanel(allocation,packets,reports);
  assert.deepEqual(result.groups.all,{enhanced:4,baseline:0,tie:0,insufficient:0});
  assert.equal(result.judgeFamilies,2);
  assert.equal(result.judgedCases,2);
  assert.throws(()=>summarizePanel(allocation,packets,[reports[0],reports[0]]),/Duplicate/);
  assert.throws(()=>summarizePanel(allocation,packets,[{...reports[0],judgeFamily:"family-1"}]),/independent/);
  const bad=structuredClone(reports[0]);bad.votes[0].evidence[0].quote="Invented quotation";
  assert.throws(()=>summarizePanel(allocation,packets,[bad]),/not present/);
  const stale=structuredClone(packets);stale[0].cases[0].candidates.A+=" altered";
  assert.throws(()=>summarizePanel(allocation,stale,reports),/changed/);
  assert.throws(()=>validateVote({preferred:"tie",rationale:"Cannot choose.",evidence:[]},packets[0].cases[0].candidates),/Both manuscripts/);
});
