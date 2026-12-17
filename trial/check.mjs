// Small random forests, everything tried: is the ideal row really the best of its size, is there never a gap, is a change
// really "old up to the seam, ideal from there"?
import assert from 'node:assert/strict';
import { Brook } from './brook.mjs';

let state = 7;
const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const whole = (from, to) => from + Math.floor(random() * (to - from + 1));

/** A few runs that don't touch each other, each held raw, held at a level, or held no deeper than one. */
function somePins(messages) {
  const pins = [];
  for (let from = whole(0, 12); from < messages && pins.length < 4; from += whole(3, Math.max(6, messages >> 1))) {
    const last = Math.min(messages - 1, from + whole(0, 2)), kind = random();
    pins.push(kind < 0.5 ? { first: from, last, level: 0 } : kind < 0.75 ? { first: from, last, level: whole(1, 3) } : { first: from, last, most: whole(1, 2) });
    from = last;
  }
  return pins;
}

function forest(alpha, wall, live, pinned) {
  const tokens = [], weights = [], sum = (list, a, b) => { let s = 0; for (let k = a; k <= b; k++) s += list[k]; return s; };
  const planner = new Brook({ wall, alpha, slack: 0.3, raw: (a, b) => sum(tokens, a, b), weight: (a, b) => sum(weights, a, b) });
  const rows = [[], []], nodes = new Map();
  let covered = whole(0, 2), changes = 0, forced = 0, id = 0;
  const say = () => { const size = whole(5, 60); tokens.push(size); weights.push(size * (random() < 0.5 ? 0.2 : 1)); planner.message(size); };
  const total = whole(8, live ? 400 : 26);
  for (let n = 0; n < total; n++) {
    say();
    while (tokens.length - covered > 5) {
      const last = covered + whole(1, 3);
      const node = { id: ++id, level: 1, first: covered, last, kids: null, tokens: whole(5, 90) };
      nodes.set(String(node.id), node);
      planner.summary(node); rows[1].push(node); covered = last + 1;
      for (let level = 1; rows[level].length >= 3; level++) {
        const kids = rows[level].splice(0, whole(2, 3));
        const above = { id: ++id, level: level + 1, first: kids[0].first, last: kids.at(-1).last, kids, tokens: whole(5, 90) };
        nodes.set(String(above.id), above);
        planner.summary(above); (rows[level + 1] ??= []).push(above);
      }
    }
    if (live) {
      if (pinned && random() < 0.04) planner.pin(random() < 0.3 ? [] : somePins(planner.messages));
      const must = planner.touched < Infinity;
      const before = planner.plan.map((e) => `${e.first}-${e.last}-${e.open ? 'raw' : e.node.id}`), cold = random() < 0.05;
      const change = planner.request({ cold });
      planner.check();
      const after = planner.plan.map((e) => `${e.first}-${e.last}-${e.open ? 'raw' : e.node.id}`);
      for (const entry of planner.plan) assert.ok(entry.open || !entry.node.barred, 'a summary deeper than its pin allows');
      if (must) forced++;
      if (change) { changes++; assert.deepEqual(after.slice(0, change.i), before.slice(0, change.i)); }
      else assert.deepEqual(after, before);
      // Stopped and started again: the same plan, the same marks, the same size.
      const saved = planner.save(), { size } = planner;
      planner.plan = []; planner.marks = []; planner.size = 0;
      planner.load(saved, (a) => (typeof a === 'string' ? nodes.get(a) : null));
      assert.equal(planner.save(), saved); assert.equal(planner.size, size);
    }
  }
  if (pinned && !live) planner.pin(somePins(planner.messages));
  return { planner, changes, forced };
}

/** Every row the forest allows, as [tokens, loss]. */
function all(planner, node) {
  const own = [[node.tokens + node.beside, node.level * node.weight]];
  if (node.shut) return own;
  if (!node.kids) return [...(node.barred ? [] : own), [node.raw, 0]];
  let rows = [[0, 0]];
  for (const kid of node.kids) { const each = all(planner, kid); rows = rows.flatMap(([a, b]) => each.map(([c, d]) => [a + c, b + d])); }
  return [...(node.barred ? [] : own), ...rows];
}

let forests = 0, tried = 0, rowsSeen = 0;
for (let k = 0; k < 3_000; k++) {
  const { planner } = forest(0, 1e9, false, k % 2 === 1);
  let rows = [[0, 0]];
  for (const entry of planner.top) { const each = entry.node ? all(planner, entry.node) : [[entry.tokens, 0]]; rows = rows.flatMap(([a, b]) => each.map(([c, d]) => [a + c, b + d])); if (rows.length > 200_000) break; }
  if (rows.length > 200_000) continue;
  forests++; rowsSeen += rows.length;
  const least = Math.min(...rows.map(([a]) => a)), most = planner.raw(0, planner.messages - 1);
  for (let j = 0; j < 6; j++) {
    const { row, size } = planner.ideal(least + random() * (most - least));
    let next = 0, loss = 0, counted = 0;
    for (const entry of row) { assert.equal(entry.first, next); next = entry.last + 1; counted += entry.tokens; if (!entry.open) loss += entry.node.level * entry.node.weight; }
    assert.equal(next, planner.messages); assert.equal(counted, size);
    for (const [a, b] of rows) assert.ok(a > size || b >= loss - 1e-9, `a row of ${a} tokens loses ${b}, ours of ${size} loses ${loss}`);
    tried++;
  }
}
let lives = 0, changes = 0, forced = 0;
for (let k = 0; k < 2_000; k++) {
  const life = forest(0.7, 900, true, k % 2 === 1); lives++; changes += life.changes; forced += life.forced;
  const walk = (node) => { for (const part of node.parts ?? []) if (!part.open) { assert.ok(node.shut || part.node.d < node.d || node.d === Infinity && part.node.d < Infinity); walk(part.node); } };
  for (const entry of life.planner.top) if (entry.node) walk(entry.node);
}
console.log('CHECK', JSON.stringify({ forests, rowsSeen, idealRowsTried: tried, lives, changes, changesForcedByPins: forced, verdict: 'no better row of its size, no gap, no change before a seam' }));
