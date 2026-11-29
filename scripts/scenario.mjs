export function graph() {
  return {
    id: 'checkout',
    revision: 1,
    services: ['web', 'price', 'catalog', 'cheap', 'cache'].map(id => ({id})),
    instances: [
      {id:'web-a', service:'web', domain:'core', rate:200, cost:1},
      {id:'price-a', service:'price', domain:'risk', rate:80, cost:2},
      {id:'catalog-b', service:'catalog', domain:'core', rate:160, cost:1},
      {id:'cheap-b', service:'cheap', domain:'core', rate:100, cost:1},
      {id:'cache-b', service:'cache', domain:'core', rate:80, cost:1},
    ],
    entries: [{id:'shop', service:'web', class:'interactive'}],
    edges: [
      ['quote','web','price','1','cheap'],
      ['catalog','web','catalog','1',null],
      ['price-cache','price','cache','1',null],
      ['catalog-cache','catalog','cache','1',null],
    ].map(([id,from,to,coefficient,fallback]) => ({id,from,to,class:'interactive',coefficient,fallback})),
  };
}

// A policy-aware revision: the quote edge only switches to `cheap` when the
// primary is paused or refuses work, not when an application dependency fails.
export function policyGraph(revision = 2) {
  const value = graph();
  value.revision = revision;
  value.edges.find(row => row.id === 'quote').fallbackOn = ['paused', 'overload'];
  return value;
}

export function options(overrides={}) {
  return {
    shares: [{entry:'shop', weight:1}],
    pace: [{ rate:6, durationMs:420 }],
    concurrency: 4,
    timeoutMs: 4000,
    maxAttempts: 1,
    ...overrides,
  };
}

export function load(id='steady', overrides={}) {
  return {id, graph:'checkout', revision:1, recipe:options(), ...overrides};
}

export function drill(id='loss', overrides={}) {
  return {
    id, graph:'checkout', revision:1,
    domains:['risk'], reductionPpm:1000000, minRate:4, minSuccessPpm:1000000,
    ttlMs:10000, recipe:options(), ...overrides,
  };
}
