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

// Two logical dependencies (cache and vault) are served by one group of
// physical workers declared as a shared pool `edge`.
export function pooledGraph() {
  return {
    id: 'checkout',
    revision: 1,
    services: ['web', 'price', 'cache', 'vault'].map(id => ({id})),
    instances: [
      {id:'web-a', service:'web', domain:'core', rate:200, cost:1},
      {id:'web-b', service:'web', domain:'spare', rate:200, cost:1},
      {id:'price-a', service:'price', domain:'risk', rate:40, cost:1},
      {id:'cache-b', service:'cache', domain:'core', rate:4, cost:1},
      {id:'vault-c', service:'vault', domain:'core', rate:6, cost:1},
    ],
    entries: [{id:'shop', service:'web', class:'interactive'}],
    edges: [
      ['quote','web','price','1',null],
      ['price-cache','price','cache','0.3',null],
      ['price-vault','price','vault','0.2',null],
    ].map(([id,from,to,coefficient,fallback]) => ({id,from,to,class:'interactive',coefficient,fallback})),
    pools: [{id:'edge', services:['cache','vault']}],
  };
}

export function pooledDrill(id='pooled', overrides={}) {
  return {
    id, graph:'checkout', revision:1,
    domains:['spare'], reductionPpm:1000000, minRate:8, minSuccessPpm:1000000,
    ttlMs:10000, recipe:options(), ...overrides,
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
