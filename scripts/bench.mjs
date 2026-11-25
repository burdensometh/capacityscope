import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { digest } from '../dist/inputs.js';
import { Topology } from '../dist/topology/graph.js';
import { graphRevision } from '../dist/topology/model.js';
import { BlockStore } from '../dist/store/blocks.js';
import { sweep } from '../dist/capacity/sweep.js';

function scale(variable, fallback, low, high) {
  const n = Number(process.env[variable] ?? fallback);
  assert.ok(Number.isInteger(n) && n>=low && n<=high, variable);
  return n;
}

const width = scale('BENCH_WIDTH',512,16,800);
const layers = 8;
const scenarios = scale('BENCH_SCENARIOS',120,1,120);
const stageCount = scale('BENCH_STAGES',120,1,120);
const pointsPerStage = scale('BENCH_POINTS',16667,100,25000);
const graph = { id:'large',revision:1,services:[],instances:[],entries:[{id:'start',service:'s0-0',class:'c'}], edges:[] };
for (let layer=0; layer<layers; layer++) {
  for (let column=0;column<width;column++) {
    const id='s'+layer+'-'+column;
    graph.services.push({id});
    graph.instances.push({id,service:id,domain:'d'+(column%128),rate:100,cost:1});
    if(layer===layers-1) continue;
    for(let path=0;path<(layer===0?4:3);path++) {
      graph.edges.push({id:'e'+layer+'-'+column+'-'+path,from:id,to:'s'+(layer+1)+'-'+((column+path*19)%width),
        class:'c',coefficient:'0.25',fallback:null});
    }
  }
}
const dir=await mkdtemp(join(tmpdir(),'scope-bench-'));
const out=[];
let start=performance.now();
function phase(name,work) {
  out.push({name,ms:Number((performance.now()-start).toFixed(3)),...work,heap:process.memoryUsage().heapUsed});
  start=performance.now();
}

try {
  const topo=new Topology(graphRevision(graph));
  const query={graph:'large',offered:12,shares:[{entry:'start',weight:1}],failedDomains:[],overrides:[]};
  const cases=Array.from({length:scenarios},(_,i)=>({id:'case'+i,domains:['d'+((i+1)%Math.min(width,128))],overrides:[]}));
  const result=sweep(topo,{base:query,minimumRate:10,cases});
  assert.equal(result.cases.length,scenarios);
  if(scenarios===120 && width>=128) {
    assert.ok(result.blocked.includes('case18'));
    assert.ok(!result.blocked.includes('case0'));
    assert.equal(result.cases.find(row=>row.id==='case0').rate.numerator,'100');
  }
  phase('scenario-capacity-recompute',{services:graph.services.length,edges:graph.edges.length,scenarios,hash:result.fingerprint});
  const blocks = new BlockStore(dir);
  const refs=[];
  for(let i=0;i<stageCount;i++) {
    const rows=Array.from({length:pointsPerStage},(_,ordinal)=>({
      ordinal,request:'q'+(ordinal+1),entry:'start',scheduled:ordinal,
      outcome:'drop',reason:'concurrency',attempts:[],
    }));
    refs.push(await blocks.write({fmt:1,run:'bench',stage:'phase-'+i,graphHash:topo.hash,startedAt:i,duration:pointsPerStage,complete:true,rows}));
  }
  phase('write-archive-history',{blocks:refs.length,rows:refs.length*pointsPerStage,bytes:refs.reduce((n,row)=>n+row.bytes,0)});
  let saw=0;
  for(const ref of refs) {
    const data=await blocks.read(ref);
    saw+=data.rows.length;
    assert.equal(data.rows.at(-1).ordinal,pointsPerStage-1);
  }
  assert.equal(saw,stageCount*pointsPerStage);
  phase('verified-history-scan',{rows:saw,checksum:digest(refs.map(row=>row.digest).join(''))});
  const selected=[refs[0],refs.at(-1)];
  const sampled=await Promise.all(selected.map(row=>blocks.read(row)));
  assert.equal(sampled[1].stage,'phase-'+(stageCount-1));
  phase('read-sealed-stages',{stages:sampled.length,rows:sampled.reduce((n,row)=>n+row.rows.length,0)});
  console.log(JSON.stringify(out,null,2));
} finally {
  await rm(dir,{recursive:true,force:true});
}
