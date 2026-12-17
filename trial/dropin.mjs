// The carried plan behind today's interface (FoldingSolver): solve(inputs, budget) with the whole history in `inputs`, nothing kept.
// The last plan stands in the inputs as each message's currentResolution; the topmost summaries are read off the parent links.
// Its price is one walk over the history, with no search in it.
import { Brook } from './brook.mjs';

export class CarriedPlanSolver {
  name = 'carried-plan';
  /** options: Brook's slack, least and alpha; marks: [{ seq, offset }], the provider's marks in the last request; cold: they are gone;
   *  start: there is no last plan, take the ideal one. */
  constructor(options = {}) { this.options = options; }

  solve(inputs, budget) {
    const { chunks, summaries, recallPairTokens } = inputs, count = chunks.length, { marks = [], cold = false, start = false, ...rest } = this.options;
    const rawTo = new Float64Array(count + 1), weightTo = new Float64Array(count + 1), pins = [];
    const planner = new Brook({ wall: budget.totalBudget, ...rest, raw: (a, b) => rawTo[b + 1] - rawTo[a], weight: (a, b) => weightTo[b + 1] - weightTo[a] });
    const hold = (k, rule) => { const last = pins.at(-1); if (last && last.last === k - 1 && last.level === rule.level && last.most === rule.most) last.last = k; else pins.push({ first: k, last: k, ...rule }); };
    let row = [], node = null;
    const seen = new Set();
    for (let k = 0; k < count; k++) {
      const chunk = chunks[k], fixed = inputs.headChunkIds.has(chunk.id) || inputs.tailChunkIds.has(chunk.id);
      rawTo[k + 1] = rawTo[k] + chunk.rawTokens;
      weightTo[k + 1] = weightTo[k] + chunk.rawTokens * Math.min(1, Math.max(0.2, chunk.salience ?? 1));
      const id = fixed ? undefined : chunk.l1Id;
      if (id === undefined) { node = null; continue; }
      if (chunk.pinned) hold(k, { level: 0 });
      else if (chunk.lockedByAgent) hold(k, { level: chunk.currentResolution });
      else if (chunk.pinLevel) hold(k, { level: chunk.pinLevel });
      else if (chunk.pinMaxLevel) hold(k, { most: chunk.pinMaxLevel });
      if (node?.id === id) node.last = k;
      else if (seen.has(id) || !summaries.has(id)) node = null;      // its messages don't lie side by side: they stay raw
      else { seen.add(id); row.push(node = { id, level: 1, first: k, last: k, kids: null, tokens: recallPairTokens?.get(id) ?? summaries.get(id).tokens }); }
    }
    planner.messages = count;
    planner.pins = pins;
    for (const first of row) planner.price(first);

    // Level by level: neighbours with the same parent become its parts, the rest is topmost.
    const top = [], above = new Map();
    while (row.length) {
      const next = [];
      for (let k = 0; k < row.length;) {
        const entry = summaries.get(row[k].id), parent = entry.parentId ?? entry.mergedInto, kids = [row[k++]];
        if (parent === undefined || !summaries.has(parent) || seen.has(parent)) { top.push(kids[0]); continue; }
        while (k < row.length && row[k].first === kids.at(-1).last + 1) {
          const other = summaries.get(row[k].id);
          if ((other.parentId ?? other.mergedInto) !== parent) break;
          kids.push(row[k++]);
        }
        const whole = summaries.get(parent);
        if (kids.length !== whole.sourceIds.length) { top.push(...kids); continue; }
        seen.add(parent);
        const up = { id: parent, level: whole.level, first: kids[0].first, last: kids.at(-1).last, kids, tokens: recallPairTokens?.get(parent) ?? whole.tokens };
        for (const kid of kids) above.set(kid, up);
        planner.price(up); next.push(up);
      }
      row = next;
    }
    top.sort((a, b) => a.first - b.first);
    const loose = (first, last) => ({ first, last, node: null, open: true, tokens: planner.raw(first, last) });
    const shut = (at) => ({ first: at.first, last: at.last, node: at, open: false, tokens: at.tokens + at.beside });
    let from = 0;
    for (const at of top) { if (at.first > from) planner.top.push(loose(from, at.first - 1)); planner.top.push(shut(at)); from = at.last + 1; }
    if (from < count) planner.top.push(loose(from, count - 1));

    // The last plan, read from the levels the messages come with.
    const { plan } = planner;
    const show = (at) => {
      let level = 0;
      for (let k = at.first; k <= at.last && !level; k++) if (!chunks[k].pinned) level = chunks[k].currentResolution;
      if (level === at.level) {
        plan.push(shut(at));
        const held = pins.some((pin) => pin.level > 0 && pin.level !== at.level && pin.first <= at.last && pin.last >= at.first);
        if (at.barred || held) planner.touched = Math.min(planner.touched, at.first);
      } else if (at.kids) for (const kid of at.kids) show(kid);
      else plan.push({ first: at.first, last: at.last, node: at, open: true, tokens: at.raw });
    };
    for (const entry of planner.top) if (entry.node) show(entry.node); else plan.push({ ...entry });
    planner.size = plan.reduce((sum, entry) => sum + entry.tokens, 0);
    planner.marks = marks;

    this.change = start ? (planner.open(), { seq: 0 }) : planner.request({ cold });
    this.marks = planner.marks;
    this.planner = planner;
    const levels = new Uint8Array(count);
    for (const entry of planner.plan) if (!entry.open) levels.fill(entry.node.level, entry.first, entry.last + 1);
    let frontier = null;
    return {
      get frontier() { return frontier ??= new Map(chunks.map((chunk, k) => [chunk.id, levels[k]])); },
      levelsBySequence: chunks.every((chunk, k) => chunk.sequence === k) ? levels : undefined,
      produced: [], exhausted: planner.size > budget.totalBudget,
    };
  }
}
