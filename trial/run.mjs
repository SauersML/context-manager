// bun trial/run.mjs both <messages> <requests>     today's planner and the carried plan on the same made-up conversation
// bun trial/run.mjs brook <messages> <requests>    the carried plan alone: time and memory
// bun trial/run.mjs dropin <messages> <requests>   the stateless solver behind today's interface: the same plans? how long?
// bun trial/run.mjs life <messages>                the carried plan from the first message on, a request after every handful
// Settings by environment: PACE (new messages per request, times), COLD (share of requests that find the provider's cache gone),
// OLD (size of the first three quarters of the messages; the later ones have 0.8), SLACK, LEAST, MINUTES, SEED, WALL, TAIL (the recent window), and for today's planner REWRITE (rewriteLambda) and EPSILON.
import { readFileSync, writeFileSync } from 'node:fs';
import { Brook } from './brook.mjs';
import { makeWorld, tell } from './world.mjs';

const [mode, size, count = '200'] = process.argv.slice(2), env = (name, usual) => Number(process.env[name] ?? usual);
const messages = Number(size), requests = Number(count);
const WALL = env('WALL', 860_000), TAIL = env('TAIL', 160_000), READ = 0.1, WRITE = 2, ALPHA = 0.7, PACE = env('PACE', 1), COLD = env('COLD', 0), MINUTES = env('MINUTES', 30);
const collect = () => { if (globalThis.Bun) Bun.gc(true); else globalThis.gc?.(); };
const mb = (bytes) => Math.round(bytes / 1e6), rss = () => process.memoryUsage().rss;
const resetPeak = () => { try { writeFileSync('/proc/self/clear_refs', '5'); } catch {} };
const peak = () => { try { return Number(/VmHWM:\s+(\d+)/.exec(readFileSync('/proc/self/status', 'utf8'))[1]) * 1024; } catch { return rss(); } };
const quantile = (list, q) => { const sorted = [...list].sort((a, b) => a - b); return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0; };
const most = (list) => list.reduce((a, b) => (b > a ? b : a), 0);
const round = (x, digits = 0) => Number(x.toFixed(digits));
const slack = env('SLACK', 0.15), least = env('LEAST', 0.25);

const brookFor = (world) => new Brook({ wall: WALL, slack, least, alpha: ALPHA, raw: world.raw, weight: world.weight });
/** Rendered pieces: a raw message is its number, a summary its id. */
const pieces = (planner, world) => {
  const keys = [], tokens = [], starts = new Map();
  for (const entry of planner.plan) {
    starts.set(entry.first, keys.length);
    if (entry.node && !entry.open) { keys.push(entry.node.id); tokens.push(entry.tokens); }
    else for (let seq = entry.first; seq <= entry.last; seq++) { keys.push(seq); tokens.push(world.tokens[seq]); }
  }
  return { keys, tokens, marks: [...planner.marks.map((mark) => starts.get(mark.seq)), keys.length] };
};

/** What the provider and the one who remembers get to see of a row of requests. */
class Ledger {
  before = null; requests = 0; changes = 0; warmChanges = 0; cold = 0; total = 0; hit = 0; marked = 0; again = []; depth = []; loss = []; sizes = []; ages = {};
  constructor(world, nodes) { this.world = world; this.nodes = nodes; }
  add(now, cold, weigh) {
    const { world } = this, total = now.tokens.reduce((a, b) => a + b, 0), last = this.before;
    this.before = now;
    if (weigh) this.weigh(now);
    if (!last) return null;
    let same = 0, offset = 0, marked = 0;
    const stops = new Set(last.marks);
    while (same < last.keys.length && same < now.keys.length && last.keys[same] === now.keys[same]) { offset += now.tokens[same++]; if (stops.has(same)) marked = offset; }
    const changed = same < last.keys.length;
    this.requests++; this.total += total; this.sizes.push(total);
    if (cold) this.cold++; else { this.hit += offset; this.marked += marked; }
    if (changed) {
      this.changes++;
      if (!cold) { this.warmChanges++; this.again.push(total - marked); }
      const key = last.keys[same], first = typeof key === 'number' ? key : this.nodes.get(key).first;
      this.depth.push(world.raw(first, world.count - 1));
    }
    return changed ? { from: offset, total } : null;
  }
  /** Loss of detail by today's own measure, and the mean level by age in raw tokens. */
  weigh({ keys }) {
    const { world } = this, newest = world.count - 1, ages = this.ages;
    let loss = 0;
    for (const key of keys) {
      const node = typeof key === 'number' ? null : this.nodes.get(key), first = node ? node.first : key, last = node ? node.last : key, level = node ? node.level : 0;
      if (node) for (let seq = first; seq <= last; seq++) loss += level * world.tokens[seq] * Math.max(1, world.salience[seq]) / 5 * (newest - seq + 1) ** -ALPHA;
      const back = world.raw(last, newest), raw = world.raw(first, last), band = back < 3e5 ? '<0.3M' : back < 1e6 ? '0.3-1M' : back < 1e7 ? '1-10M' : back < 1e8 ? '10-100M' : '>100M';
      const place = (ages[band] ??= [0, 0]); place[0] += raw * level; place[1] += raw;
    }
    this.loss.push(loss);
  }
  report(fresh) {
    const warm = this.requests - this.cold, mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
    const cost = (hit) => READ * hit + WRITE * (this.total - hit);
    return {
      requests: this.requests, changes: this.changes, whileWarm: this.warmChanges, cold: this.cold, newTokens: fresh, newTokensPerChange: round(fresh / Math.max(1, this.changes)),
      meanSize: round(this.total / this.requests), largest: most(this.sizes),
      costPerRequest: round(cost(this.marked) / this.requests), costPerRequestIfEveryPlaceWereMarked: round(cost(this.hit) / this.requests),
      writtenPerNewToken: round((this.total - this.marked) / Math.max(1, fresh), 2), writtenAtAChange: round(mean(this.again)), warm,
      changeReachesBack: [0.25, 0.5, 0.75, 1].map((q) => round(quantile(this.depth, q))), loss: round(mean(this.loss)),
      meanLevelByAge: Object.fromEntries(Object.entries(this.ages).map(([band, [a, b]]) => [band, round(a / b, 2)])),
    };
  }
}
const times = (list) => ({ median: round(quantile(list, 0.5), 3), p90: round(quantile(list, 0.9), 3), worst: round(most(list), 3), mean: round(list.reduce((a, b) => a + b, 0) / Math.max(1, list.length), 3) });
const began = performance.now(), late = () => performance.now() - began > MINUTES * 60_000;
const fresh = (news) => news.reduce((sum, item) => sum + (typeof item === 'number' ? item : 0), 0);

if (mode === 'life') {
  const world = makeWorld({ messages: 0, gaps: env('GAPS', 4), old: env('OLD', 0.8), tail: TAIL, more: messages + 1_000, span: messages, pace: PACE, seed: env('SEED', 20261217) });
  const planner = brookFor(world), nodes = new Map(), stops = [1e4, 5e4, 1e5, 2.8e5, 5e5, 1e6].filter((n) => n <= messages);
  let ledger = new Ledger(world, nodes), told = [], asked = [], changed = [], incoming = 0, n = 0, work = 0, seen = 0;
  tell(planner, world.first());
  while (world.count < messages && !late()) {
    const news = world.next(); n++; incoming += fresh(news);
    for (const item of news) if (typeof item !== 'number') nodes.set(item.id, item);
    const t0 = performance.now(); tell(planner, news);
    const t1 = performance.now(), change = planner.request();
    const t2 = performance.now(); told.push(t1 - t0); (change ? changed : asked).push(t2 - t1);
    ledger.add(pieces(planner, world), false, change && n % 5 === 0);
    if (change) planner.check();
    if (world.count >= stops[0]) {
      stops.shift(); planner.check();
      const saved = planner.save();
      const other = brookFor(world); other.top = planner.top; other.messages = planner.messages; other.epoch = planner.epoch;
      const t3 = performance.now(); other.open(); const t4 = performance.now();
      planner.epoch = other.epoch;
      console.log('LIFE', JSON.stringify({ messages: world.count, summaries: world.nodes.length, entries: planner.plan.length, topmost: planner.top.length, savedBytes: saved.length,
        newsMs: times(told), appendMs: times(asked), changeMs: times(changed), fromNothingMs: round(t4 - t3, 3), workPerMessage: round((planner.work - work) / (world.count - seen), 1), ...ledger.report(incoming) }));
      ledger = new Ledger(world, nodes); told = []; asked = []; changed = []; incoming = 0; work = planner.work; seen = world.count;
    }
  }
  process.exit(0);
}

const world = makeWorld({ messages, gaps: env('GAPS', 4), old: env('OLD', 0.8), tail: TAIL, more: Math.ceil(requests * 41 * PACE), pace: PACE, seed: env('SEED', 20261217) });
let start = world.first();
const nodes = new Map(world.nodes.map((node) => [node.id, node]));
let planner = brookFor(world);
const load = performance.now(); tell(planner, start); start = null;
const opening = performance.now(); planner.open(); const openMs = performance.now() - opening, loadMs = opening - load;
planner.check();
const mine = new Ledger(world, nodes), told = [], asked = [], changed = [];
mine.add(pieces(planner, world), false, true);
let incoming = 0, coldState = 4_242;
const chance = () => ((coldState = (Math.imul(coldState, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const every = messages > 100_000 ? 10 : 3;
const mineNext = (news, cold, n) => {
  const t0 = performance.now(); tell(planner, news);
  const t1 = performance.now(), change = planner.request({ cold });
  const t2 = performance.now(); told.push(t1 - t0); (change ? changed : asked).push(t2 - t1);
  if (change) planner.check();
  mine.add(pieces(planner, world), cold, n % every === 0);
};
const mineReport = () => ({ who: 'carried plan', messages: world.count, summaries: world.nodes.length, entries: planner.plan.length, topmost: planner.top.length,
  loadWholeHistoryMs: round(loadMs), fromNothingMs: round(openMs, 3), newsMs: times(told), appendMs: times(asked), changeMs: times(changed), savedBytes: planner.save().length, ...mine.report(incoming) });

if (mode === 'brook') {
  for (let n = 1; n <= requests && !late(); n++) { const news = world.next(); incoming += fresh(news); for (const item of news) if (typeof item !== 'number') nodes.set(item.id, item); mineNext(news, chance() < COLD, n); }
  const report = mineReport(), pinned = [], pins = [];
  for (let k = 0; k < 100; k++) {
    const seq = 100 + Math.floor(chance() * (world.tailAt - 200));
    if (pins.some((pin) => pin.first === seq)) continue;
    pins.push({ first: seq, last: seq, level: 0 });
    const t0 = performance.now(); planner.pin([...pins]); planner.request(); pinned.push(performance.now() - t0);
    planner.check();
  }
  report.pinMs = times(pinned);
  // The planner's own memory: what goes away with it. The parts lists hang on the summaries and are counted by themselves.
  collect(); const withIt = process.memoryUsage().heapUsed; planner = null; collect(); const without = process.memoryUsage().heapUsed;
  for (const node of world.nodes) node.parts = null; collect();
  console.log('RESULT', JSON.stringify({ ...report, plannerKB: round((withIt - without) / 1e3), partsKB: round((without - process.memoryUsage().heapUsed) / 1e3), rssMB: mb(rss()) }));
  process.exit(0);
}

/** What a planner is handed at a request, as the strategy builds it. */
const summaries = new Map(), recall = new Map();
const know = (node) => {
  const messageIds = node.kids ? node.kids.map((kid) => kid.id) : world.ids.slice(node.first, node.last + 1);
  summaries.set(node.id, { id: node.id, level: node.level, content: '', tokens: 1_500, sourceLevel: node.level - 1, sourceIds: messageIds,
    sourceRange: { first: world.ids[node.first], last: world.ids[node.last] }, created: 0 });
  recall.set(node.id, node.tokens);
  if (node.kids) for (const kid of node.kids) summaries.set(kid.id, { ...summaries.get(kid.id), parentId: node.id });
};
for (const node of world.nodes) know(node);
const handOver = (levelOf) => {
  const total = world.count, edge = world.tailAt, { head } = world, chunks = new Array(total);
  for (let k = 0; k < total; k++) {
    const fixed = k < head || k >= edge;
    chunks[k] = { id: world.ids[k], sequence: k, rawTokens: world.tokens[k], currentResolution: levelOf(k), lockedByAgent: false,
      pinned: fixed, l1Id: world.under[k] < 0 ? undefined : world.slots[1][world.under[k]].id, salience: fixed ? undefined : world.salience[k] / 5 };
  }
  return { chunks, summaries: new Map(summaries), recallPairTokens: new Map(recall), headTokens: world.raw(0, head - 1), tailTokens: world.raw(edge, total - 1),
    headChunkIds: new Set(world.ids.slice(0, head)), tailChunkIds: new Set(world.ids.slice(edge)) };
};

if (mode === 'dropin') {
  const { CarriedPlanSolver } = await import('./dropin.mjs'), { Picker } = await import(new URL('../src/adaptive/picker.ts', import.meta.url).href);
  const describe = (row) => row.map((entry) => `${entry.first}-${entry.last}-${entry.node && !entry.open ? entry.node.id : 'raw'}`).join(' ');
  const solveMs = [], pickMs = []; let marks = [], levels = null, same = 0, asked = 0, extraMB = 0;
  for (let n = 0; n <= requests && !late(); n++) {
    const cold = chance() < COLD;
    if (n) { const news = world.next(); incoming += fresh(news); for (const item of news) if (typeof item !== 'number') { nodes.set(item.id, item); know(item); } mineNext(news, cold, n); }
    const inputs = handOver((k) => levels?.[k] ?? 0), solver = new CarriedPlanSolver({ slack, least, alpha: ALPHA, marks, cold, start: n === 0 });
    const inner = solver.solve.bind(solver); let ms = 0;
    solver.solve = (...given) => { const t = performance.now(), solution = inner(...given); ms = performance.now() - t; return solution; };
    const base = rss(); resetPeak();
    const t0 = performance.now(), result = new Picker(solver).run(inputs, { totalBudget: WALL, targetBudget: WALL * 0.875, slack: 0.125 });
    pickMs.push(performance.now() - t0); solveMs.push(ms); extraMB = Math.max(extraMB, mb(peak() - base));
    if (result.unrealizable || result.finalTokens !== solver.planner.size) throw new Error(`the picker counts ${result.finalTokens}, the solver ${solver.planner.size}, unrealizable ${result.unrealizable}`);
    // Raw messages lie together in the one and by summaries in the other: compare what is shown.
    asked++;
    const a = pieces(planner, world).keys.join(' '), b = pieces(solver.planner, world).keys.join(' ');
    if (a === b) same++; else if (asked - same < 4) console.log('DIFFERS', n, planner.size, solver.planner.size, describe(planner.plan).slice(0, 300), '|', describe(solver.planner.plan).slice(0, 300));
    marks = solver.marks; levels = result.levelsBySequence;
  }
  console.log('RESULT', JSON.stringify({ who: 'stateless solver', messages: world.count, summaries: world.nodes.length, requests: asked, samePlanAsCarried: same, changes: mine.changes, solveMs: times(solveMs), withPickersOwnWalkMs: times(pickMs), extraMB }));
  process.exit(0);
}

// Today's planner, driven as a host drives it: each plan is accepted and is the next one's presentation; the marks
// sit where placeCacheMarkers puts them for kv-unified (a third, two thirds and the end of what isn't the recent window, and the end).
const [{ Picker }, { KvUnifiedStrategy }, { SummaryTree }, { renderLayout }] =
  await Promise.all(['picker', 'strategies/kv-unified', 'summary-tree', 'render-offsets'].map((file) => import(new URL(`../src/adaptive/${file}.ts`, import.meta.url).href)));
const policy = {
  alpha: ALPHA, budgetLowRatio: 0.6, budgetHighRatio: 0.85, budgetUnderLambda: 1_000, budgetOverLambda: 4_000,
  cacheLambda: 1, cacheScale: 100_000, cacheReadPrice: READ, cacheWritePrice: WRITE,
  continuityLambda: 1, continuityScale: 100_000, continuityRecencyHalfLifeTokens: 100_000, continuityRecencyFloor: 0.2,
  continuityStableHalfLife: 16, continuityStableFloor: 0.25, ageBandSteps: 4, ...(process.env.REWRITE ? { rewriteLambda: Number(process.env.REWRITE) } : {}),
};
const AGE = 300, theirs = new Ledger(world, nodes), solveMs = [], kinds = {}, reuse = {}, extra = [], shared = [];
let presentation, cache;
const theirsNext = (n) => {
  const edge = world.tailAt, { head } = world, inputs = handOver((k) => presentation?.leaves.get(world.ids[k])?.level ?? 0), { chunks } = inputs;
  const strategy = new KvUnifiedStrategy({
    policy, adoptEpsilon: env('EPSILON', 3_000), tokenBucketSize: 50_000, continuityBucketSize: 50_000, fidelityBucketSize: 100_000, labelCeiling: 100_000,
    treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false, hysteresisCertificate: true, requireExplicitPolicy: true,
    continuityMultiplier: 1, reuse, latentDemand: { mergeThreshold: 6, fallbackRecallTokens: 2_020, maxCandidates: 16, mode: 'joint' },
    ...(presentation ? { presentation } : {}), ...(cache ? { cache } : {}), currentImmutablePrefixHash: 'prefix',
  });
  const base = rss(); resetPeak();
  const t0 = performance.now(), result = new Picker(strategy).run(inputs, { totalBudget: WALL, targetBudget: WALL * 0.875, slack: 0.125 }), ms = performance.now() - t0;
  extra.push(peak() - base);
  const currentSeq = (presentation?.currentSeq ?? AGE) + 1, ordered = reuse.forest.orderedLeaves(), leaves = new Map();
  for (const chunk of chunks) {
    const level = result.levelAt(chunk.sequence, chunk.id), leaf = ordered[chunk.sequence], repHash = leaf.repHashes[leaf.availableLevels.indexOf(level)], before = presentation?.leaves.get(chunk.id);
    leaves.set(chunk.id, before && before.repHash === repHash && before.level === level ? before : { repHash, level, lastChangedSeq: n < 1 ? currentSeq - AGE : currentSeq });
  }
  const last = strategy.lastResult;
  const layout = renderLayout(inputs, new SummaryTree(inputs), result.finalResolutions);
  const keys = [], tokens = [], units = layout.units, history = units.findIndex((unit) => unit.key === world.ids[edge]), stops = [];
  const middle = history < 0 ? units.length : history, room = history < 0 ? layout.totalTokens : units[history].offset;
  for (const share of [1 / 3, 2 / 3]) { let best = 1; for (let k = 1; k <= middle; k++) if (Math.abs((units[k]?.offset ?? layout.totalTokens) - room * share) < Math.abs((units[best]?.offset ?? layout.totalTokens) - room * share)) best = k; stops.push(best); }
  stops.push(middle, units.length);
  const place = [];
  units.forEach((unit, k) => {
    place[k] = keys.length;
    if (unit.kind === 'head') for (let seq = 0; seq < head; seq++) { keys.push(seq); tokens.push(world.tokens[seq]); }
    else { keys.push(unit.kind === 'recall' ? unit.key : Number(unit.key.slice(-12))); tokens.push(unit.tokens); }
  });
  place[units.length] = keys.length;
  presentation = { currentSeq, leaves };
  cache = { immutablePrefixHash: 'prefix', layout, markers: [...new Set(stops)].map((unitIndex) => ({ unitIndex, offset: units[unitIndex]?.offset ?? layout.totalTokens })) };
  return { ms, score: last.selected?.score, kind: n < 1 ? 'first' : last.certificate ? 'proved' : result.moves > 0 ? 'moved' : 'searched', shown: { keys, tokens, marks: stops.map((k) => place[k]) } };
};
/** Tokens of ours that stand in theirs too, and how far both begin alike. */
const compare = (a, b) => {
  const has = new Set(b.keys); let common = 0, total = 0, begin = 0, k = 0;
  a.keys.forEach((key, i) => { total += a.tokens[i]; if (has.has(key)) common += a.tokens[i]; });
  while (k < a.keys.length && a.keys[k] === b.keys[k]) begin += a.tokens[k++];
  return { common: common / total, begin };
};

const firstBase = rss(); resetPeak();
const first = theirsNext(0);
const firstPeak = peak() - firstBase; extra.length = 0;
theirs.add(first.shown, false, true);
console.log('FIRST', JSON.stringify({ messages: world.count, ms: round(first.ms), peakMB: mb(firstPeak), rssMB: mb(rss()), ...compare(mine.before, first.shown) }));
for (let n = 1; n <= requests && !late(); n++) {
  const news = world.next(), cold = chance() < COLD; incoming += fresh(news);
  for (const item of news) if (typeof item !== 'number') { nodes.set(item.id, item); know(item); }
  mineNext(news, cold, n);
  const step = theirsNext(n), change = theirs.add(step.shown, cold, n % every === 0);
  solveMs.push(step.ms); (kinds[step.kind] ??= []).push(step.ms); shared.push(compare(mine.before, step.shown));
  if (step.kind !== 'proved' || n % 50 === 0) console.log('STEP', n, step.kind, round(step.ms), 'ms, size', theirs.sizes.at(-1), change ? `changed from ${change.from}` : 'same beginning', '| carried plan', mine.sizes.at(-1), 'changes', mine.changes);
}
console.log('RESULT', JSON.stringify({ who: 'today', messages: world.count, summaries: world.nodes.length, ms: times(solveMs), byKind: Object.fromEntries(Object.entries(kinds).map(([kind, list]) => [kind, { times: list.length, ...times(list) }])),
  peakDuringSolveMB: mb(Math.max(...extra)), rssMB: mb(rss()), ...theirs.report(incoming) }));
console.log('RESULT', JSON.stringify(mineReport()));
console.log('COMPARED', JSON.stringify({ tokensOfOursAlsoInTheirs: round(shared.reduce((a, b) => a + b.common, 0) / shared.length, 3), sameBeginningTokens: round(shared.reduce((a, b) => a + b.begin, 0) / shared.length) }));
