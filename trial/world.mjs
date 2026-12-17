// A made-up conversation, the same for every planner: message sizes, salience, first-level summaries over about 3,000 tokens,
// merges of six that land six requests later, a few merges that never land. Every size and share in it is drawn at random.
// Nothing in here depends on what a planner decides.

export function makeWorld({ messages, more = 0, head = 33, tail = 160_000, gaps = 4, scale = 0.8, old = 0.8, pace = 1, seed = 20261217, span = messages }) {
  let state = seed;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const sized = (median, mean) => median * Math.exp(Math.sqrt(2 * Math.log(mean / median)) * normal());

  const room = messages + more + 1_000;
  const tokens = new Uint16Array(room), salience = new Uint8Array(room);      // salience in fifths
  const rawTo = new Float64Array(room + 1), weightTo = new Float64Array(room + 1), under = new Int32Array(room).fill(-1);
  const calls = new Uint8Array(room), ids = [];
  const nodes = [], slots = [[], []], pending = [];
  const failed = new Set(Array.from({ length: gaps }, (_, k) => Math.round((k + 0.5) * span / 61 / Math.max(1, gaps))));
  let count = 0, covered = head, tailAt = 0, turn = [], news = [];

  const append = () => {
    if (!turn.length) {
      turn.push([sized(100, 300), 5, 0]);
      for (let k = Math.floor(Math.log(1 - random()) / Math.log(1 - 1 / 5)); k > 0; k--) turn.push([sized(50, 120), 1, 1], [sized(350, 750), 1, 0]);
      turn.push([sized(900, 1_200), 5, 0]);
      turn.reverse();
    }
    const [size, weight, call] = turn.pop(), n = count++;
    tokens[n] = Math.min(12_000, Math.max(8, Math.round(size * (n < 0.75 * span ? old : scale))));
    salience[n] = weight; calls[n] = call;
    rawTo[n + 1] = rawTo[n] + tokens[n]; weightTo[n + 1] = weightTo[n] + tokens[n] * weight / 5;
    ids.push(`${(n * 2654435761 % 4294967296).toString(16).padStart(8, '0')}-4c1d-4e5f-9a7b-${String(n).padStart(12, '0')}`);
    news.push(tokens[n]);
  };
  const put = (level, kids, first, last) => {
    const place = (slots[level] ??= []).length;
    const node = { id: `L${level}-${place}`, level, first, last, kids, parent: null,
      tokens: Math.min(6_000, Math.max(200, Math.round(1_200 * Math.exp(0.55 * normal())))) };
    slots[level].push(node); nodes.push(node); news.push(node);
    if (kids) for (const kid of kids) kid.parent = node;
    return node;
  };
  const merge = (now) => {
    for (let level = 1; level < 9; level++) {
      const above = (slots[level + 1] ??= []);
      while (slots[level] && slots[level].length >= 6 * (above.length + 1)) {
        const kids = slots[level].slice(6 * above.length, 6 * above.length + 6);
        if (kids.includes(null) || (level === 1 && failed.has(above.length))) { above.push(null); continue; }
        if (now >= 0) {
          const place = `${level}:${above.length}`;
          let wait = pending.find((p) => p.place === place);
          if (!wait) pending.push(wait = { place, due: now + 6 });
          if (wait.due > now) break;
          pending.splice(pending.indexOf(wait), 1);
        }
        put(level + 1, kids, kids[0].first, kids[5].last);
      }
    }
  };
  const compress = (now) => {
    while (rawTo[count] - rawTo[tailAt] > tail) tailAt++;
    tailAt = Math.max(tailAt, Math.min(head, count));
    for (;;) {
      let size = 0;
      for (let sum = 0; covered + size < tailAt && (sum < 3_000 || size < 4 || calls[covered + size - 1]); size++) sum += tokens[covered + size];
      if (covered + size >= tailAt) break;
      under.fill(slots[1].length, covered, covered + size);
      put(1, null, covered, covered + size - 1);
      covered += size;
    }
    merge(now);
  };
  let now = 0;
  const take = () => { const list = news; news = []; return list; };
  for (let n = 1; n <= messages; n++) { append(); if (n % 10_000 === 0 || n === messages) compress(-1); }

  return {
    ids, tokens, salience, under, nodes, slots, head,
    get count() { return count; }, get tailAt() { return tailAt; },
    raw: (first, last) => rawTo[last + 1] - rawTo[first],
    weight: (first, last) => weightTo[last + 1] - weightTo[first],
    /** What the beginning brought: numbers are messages, objects summaries. Hand it to a planner once. */
    first: take,
    /** The next request's news. */
    next() {
      now++;
      for (let k = Math.round(pace * Math.min(40, Math.max(1, Math.round(4 * Math.exp(0.92 * normal()))))); k > 0; k--) append();
      compress(now);
      return take();
    },
    random,
  };
}

export const tell = (planner, news) => { for (const item of news) if (typeof item === 'number') planner.message(item); else planner.summary(item); };
