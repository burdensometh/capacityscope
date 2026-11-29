import assert from 'node:assert/strict';
import test from 'node:test';
import { allows, compareEnvelope, estimate } from '../dist/capacity/envelope.js';
import { Ratio } from '../dist/capacity/rational.js';
import { Topology } from '../dist/topology/graph.js';
import { graphRevision } from '../dist/topology/model.js';
import { schedule } from '../dist/load/schedule.js';
import { recipe } from '../dist/load/model.js';
import { evaluateTiers } from '../dist/drill/planning.js';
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

test('declared tiers are evaluated in order, and the floor counts every shared dependency visit', () => {
  const topology=new Topology(graphRevision(graph()));
  const plan={
    id:'tiered',graph:'checkout',revision:1,domains:['risk'],
    tiers:[{reductionPpm:500_000,minRate:20},{reductionPpm:1_000_000,minRate:20}],
    minSuccessPpm:1_000_000,ttlMs:10_000,recipe:recipe(options()),
  };
  const live=graph().instances.map(row=>({instance:row.id,generation:'gen-'+row.id,rate:row.rate}));
  const baseline=estimate(topology,{
    graph:'checkout',revision:1,shares:plan.recipe.shares,offered:6,failedDomains:[],overrides:[],
  },live);
  const first=evaluateTiers(topology,plan,baseline);
  assert.equal(first.selected,0);
  assert.deepEqual(first.tiers.map(row=>row.eligible),[true,true]);
  // The 50% tier leaves price at 20 effective units, which caps the aggregate
  // offered rate at 20 even though cache is untouched.
  assert.deepEqual(first.tiers[0].maxEntryRate,Ratio.whole(20).json());
  // Requesting more protection than any tier can deliver leaves nothing selected.
  const strict=evaluateTiers(topology,{...plan,tiers:[{reductionPpm:500_000,minRate:21},{reductionPpm:1_000_000,minRate:81}]},baseline);
  assert.equal(strict.selected,null);
  assert.deepEqual(strict.tiers.map(row=>row.eligible),[false,false]);
  assert.deepEqual(strict.tiers.map(row=>row.reason),['degraded-below-protected-rate','degraded-below-protected-rate']);
});
