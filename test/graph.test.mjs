import assert from 'node:assert/strict';
import test from 'node:test';
import { allows, compareEnvelope, estimate } from '../dist/capacity/envelope.js';
import { Ratio } from '../dist/capacity/rational.js';
import { Topology } from '../dist/topology/graph.js';
import { fallbackPermitted, graphRevision } from '../dist/topology/model.js';
import { schedule } from '../dist/load/schedule.js';
import { recipe } from '../dist/load/model.js';
import { graph, options, policyGraph } from '../scripts/scenario.mjs';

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

test('legacy edges keep the any-failure default while explicit policies restrict activation', () => {
  const legacy=graphRevision(graph()).edges.find(row=>row.id==='quote');
  assert.equal(legacy.fallbackOn,undefined);
  assert.equal(new Topology(graphRevision(graph())).policyAware,false);
  for (const trigger of ['paused','overload','dependency','unavailable']) {
    assert.equal(fallbackPermitted(legacy,trigger),true);
  }
  const aware=graphRevision(policyGraph()).edges.find(row=>row.id==='quote');
  assert.deepEqual(aware.fallbackOn,['paused','overload']);
  assert.equal(new Topology(graphRevision(policyGraph())).policyAware,true);
  assert.equal(fallbackPermitted(aware,'paused'),true);
  assert.equal(fallbackPermitted(aware,'overload'),true);
  assert.equal(fallbackPermitted(aware,'dependency'),false);
  assert.equal(fallbackPermitted(aware,'unavailable'),false);
});

test('fallbackOn is validated, canonicalised and only allowed with an alternate', () => {
  const noAlternate=graph();
  noAlternate.edges[1].fallbackOn=['paused'];
  assert.throws(()=>graphRevision(noAlternate),/fallbackOn requires/);
  const unknown=graph();
  unknown.edges[0].fallbackOn=['paused','timeout'];
  assert.throws(()=>graphRevision(unknown),/fallback trigger/);
  const repeated=graph();
  repeated.edges[0].fallbackOn=['paused','paused'];
  assert.throws(()=>graphRevision(repeated),/duplicate fallback trigger/);
  const unordered=graph();
  unordered.edges[0].fallbackOn=['unavailable','paused'];
  const ordered=graph();
  ordered.edges[0].fallbackOn=['paused','unavailable'];
  assert.deepEqual(graphRevision(unordered).edges[0].fallbackOn,['paused','unavailable']);
  assert.equal(graphRevision(unordered).edges[0].fallbackOn.join(),graphRevision(ordered).edges[0].fallbackOn.join());
});

test('capacity estimate only reroutes a dead primary when the edge permits the pause attribution', () => {
  const input={graph:'checkout',shares:[{entry:'shop',weight:1}],offered:10,failedDomains:['risk'],overrides:[]};
  const legacy=estimate(new Topology(graphRevision(graph())),input);
  // Legacy "any failure" policy reroutes the paused primary to the alternate.
  assert.equal(legacy.rows.find(row=>row.service==='cheap').unitDemandPerEntry.numerator,'1');
  const permit=policyGraph();
  permit.edges.find(row=>row.id==='quote').fallbackOn=['paused','overload'];
  const rerouted=estimate(new Topology(graphRevision(permit)),input);
  assert.equal(rerouted.rows.find(row=>row.service==='cheap').unitDemandPerEntry.numerator,'1');
  const blocked=policyGraph();
  blocked.edges.find(row=>row.id==='quote').fallbackOn=['dependency'];
  const stayed=estimate(new Topology(graphRevision(blocked)),input);
  assert.equal(stayed.rows.find(row=>row.service==='cheap').unitDemandPerEntry.numerator,'0');
  assert.equal(stayed.rows.find(row=>row.service==='price').unitDemandPerEntry.numerator,'1');
});
