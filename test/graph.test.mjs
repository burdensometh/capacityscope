import assert from 'node:assert/strict';
import test from 'node:test';
import { allows, compareEnvelope, estimate } from '../dist/capacity/envelope.js';
import { Ratio } from '../dist/capacity/rational.js';
import { transferCalibration } from '../dist/evidence/transfer.js';
import { Topology } from '../dist/topology/graph.js';
import { graphRevision } from '../dist/topology/model.js';
import { schedule } from '../dist/load/schedule.js';
import { recipe } from '../dist/load/model.js';
import { graph, options } from '../scripts/scenario.mjs';

test('decimal arithmetic remains exact across a shared dependency', () => {
  assert.deepEqual(Ratio.decimal('0.1').add(Ratio.decimal('0.2')).json(),Ratio.decimal('0.3').json());
  const topology=new Topology(graphRevision(graph()));
  const input={graph:'checkout',shares:[{entry:'shop',weight:1}],offered:10,failedDomains:[],overrides:[]};
  const base=estimate(topology,input);
  assert.deepEqual(base.limiting,['cache','price']);
  assert.deepEqual(base.maxEntryRate,Ratio.whole(40).json());
  assert.equal(allows(base,40),true);
  assert.equal(allows(base,41),false);
  const cache=base.rows.find(x=>x.service==='cache');
  assert.deepEqual(cache.required,Ratio.whole(20).json());
  const affected=estimate(topology,{...input,failedDomains:['risk']});
  assert.deepEqual(affected.limiting,['cache']);
  assert.deepEqual(affected.maxEntryRate,Ratio.whole(80).json());
  assert.deepEqual(compareEnvelope(base,affected).dependencies.find(x=>x.service==='cheap').demand,Ratio.whole(10).json());
});

test('cycles through fallback and invalid foreign capacity overrides are rejected', () => {
  const invalid=graph();
  invalid.edges[0].fallback='web';
  assert.throws(()=>new Topology(graphRevision(invalid)),/acyclic/);
  assert.throws(()=>estimate(new Topology(graph()),{
    graph:'checkout',shares:[{entry:'shop',weight:1}],offered:10,failedDomains:[],
    overrides:[{instance:'absent',rate:1}],
  }),/unknown capacity override/);
});

test('local offered limits and request schedule preserve total and mix', () => {
  const pace=[{rate:5,durationMs:600},{rate:10,durationMs:300}];
  const rows=schedule(pace,[{entry:'alpha',weight:2},{entry:'beta',weight:1}]);
  assert.deepEqual(rows.map(x=>x.scheduled),[0,200,400,600,700,800]);
  assert.equal(rows.filter(r=>r.entry==='alpha').length,4);
  assert.throws(()=>recipe(options({pace:[{rate:200,durationMs:20000}]})),/budget/);
});

test('calibration is a bound estimate override, and unobserved classes retain their fields', () => {
  const topology=new Topology(graphRevision(graph()));
  const req={graph:'checkout',shares:[{entry:'shop',weight:1}],offered:10,failedDomains:[],overrides:[]};
  assert.throws(()=>estimate(topology,req,[],{graphHash:'new',observations:[],evidence:'old'}),/different graph/);
  const output=estimate(topology,req,[],{
    graphHash:topology.hash,evidence:'sufficient',observations:[{edge:'quote',class:'interactive',calls:3,parents:2}],
  });
  assert.deepEqual(output.rows.find(x=>x.service==='price').required,Ratio.whole(15).json());
  assert.equal(output.calibration,'sufficient');
});

test('calibration transfer adopts only edges with unchanged identity, class, endpoint and contract', () => {
  const source=new Topology(graphRevision(graph()));
  const measured={
    graphHash:source.hash,evidence:'sealed',
    observations:[
      {edge:'quote',class:'interactive',calls:3,parents:2},
      {edge:'catalog',class:'interactive',calls:3,parents:2},
      {edge:'catalog-cache',class:'interactive',calls:3,parents:2},
    ],
  };
  const revised=graph();
  revised.revision=2;
  revised.edges=revised.edges.flatMap(row=>{
    if(row.id==='catalog-cache') return [];
    if(row.id==='catalog') return [{...row,coefficient:'0.25'}];
    if(row.id==='price-cache') return [{...row,class:'batch'}];
    return [row];
  });
  const target=new Topology(graphRevision(revised));
  const moved=transferCalibration(source,target,measured,{run:'pressed',stage:'standalone/1',estimate:'old-envelope'});
  const byEdge=Object.fromEntries(moved.report.edges.map(row=>[row.edge,row]));
  assert.deepEqual(byEdge['quote'],{edge:'quote',class:'interactive',adopted:true,coefficientSource:'measured',reason:null,calls:3,parents:2});
  assert.equal(byEdge['catalog'].reason,'contract-changed');
  assert.equal(byEdge['catalog'].coefficientSource,'declared');
  assert.equal(byEdge['price-cache'].reason,'class-changed');
  assert.deepEqual(moved.report.dropped,[{edge:'catalog-cache',class:'interactive',calls:3,parents:2,reason:'edge-removed'}]);
  assert.deepEqual(moved.calibration,{graphHash:target.hash,evidence:'sealed',observations:[{edge:'quote',class:'interactive',calls:3,parents:2}]});
  assert.deepEqual(moved.report.source,{run:'pressed',stage:'standalone/1',graph:'checkout',revision:1,graphHash:source.hash,evidence:'sealed',estimate:'old-envelope'});
  assert.deepEqual(moved.report.target,{graph:'checkout',revision:2,graphHash:target.hash});
  const req={graph:'checkout',revision:2,shares:[{entry:'shop',weight:1}],offered:10,failedDomains:[],overrides:[]};
  const output=estimate(target,req,[],moved.calibration);
  assert.deepEqual(output.rows.find(x=>x.service==='price').required,Ratio.whole(15).json());
  assert.deepEqual(output.rows.find(x=>x.service==='catalog').required,Ratio.decimal('2.5').json());
  assert.equal(output.calibration,'sealed');
});

test('calibration transfer reports moved endpoints, new edges and uncovered old edges', () => {
  const source=new Topology(graphRevision(graph()));
  const measured={
    graphHash:source.hash,evidence:'sealed',
    observations:[
      {edge:'quote',class:'interactive',calls:2,parents:2},
      {edge:'catalog',class:'interactive',calls:2,parents:2},
    ],
  };
  const revised=graph();
  revised.revision=2;
  revised.edges=revised.edges.map(row=>row.id==='catalog'?{...row,to:'cheap'}:row);
  revised.edges.push({id:'web-cache',from:'web',to:'cache',class:'interactive',coefficient:'1',fallback:null});
  const target=new Topology(graphRevision(revised));
  const moved=transferCalibration(source,target,measured,{run:'pressed',stage:'standalone/1',estimate:'old-envelope'});
  const byEdge=Object.fromEntries(moved.report.edges.map(row=>[row.edge,row]));
  assert.equal(byEdge['quote'].adopted,true);
  assert.equal(byEdge['catalog'].reason,'endpoint-changed');
  assert.equal(byEdge['web-cache'].reason,'edge-added');
  assert.equal(byEdge['price-cache'].reason,'not-covered');
  assert.equal(byEdge['catalog-cache'].reason,'not-covered');
  assert.deepEqual(moved.report.dropped,[]);
  assert.deepEqual(moved.calibration.observations,[{edge:'quote',class:'interactive',calls:2,parents:2}]);
});

test('calibration transfer refuses foreign graphs, the same revision and unknown observations', () => {
  const source=new Topology(graphRevision(graph()));
  const measured={graphHash:source.hash,evidence:'sealed',observations:[{edge:'quote',class:'interactive',calls:2,parents:2}]};
  const provenance={run:'pressed',stage:'standalone/1',estimate:'old-envelope'};
  const foreign=new Topology(graphRevision({...graph(),id:'orders',revision:1}));
  assert.throws(()=>transferCalibration(source,foreign,measured,provenance),/different graph/);
  assert.throws(()=>transferCalibration(source,source,measured,provenance),/revised graph/);
  const alien={graphHash:source.hash,evidence:'sealed',observations:[{edge:'absent',class:'interactive',calls:1,parents:1}]};
  const revised=new Topology(graphRevision({...graph(),revision:2}));
  assert.throws(()=>transferCalibration(source,revised,alien,provenance),/lacks a source edge/);
  const stale={...measured,graphHash:revised.hash};
  assert.throws(()=>transferCalibration(source,revised,stale,provenance),/different graph/);
});
