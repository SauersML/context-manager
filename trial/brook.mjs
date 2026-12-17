// A plan that is carried from request to request instead of being searched for.
//
// The plan is a row of entries, oldest first, whose runs of messages lie side by side: a summary, or raw messages.
// Between changes a request is the last one plus what's new. A change keeps the plan up to a seam and takes the ideal
// plan from there on. The ideal plan is read off the topmost summaries: open the dearest first until the room is used.
//
// A summary v costs detail when it stands for its parts, less the older it is, and it saves tokens:
//   price(v) = d(v) * age(v)^-alpha,   d(v) = (levels lost * weight of the messages) / (tokens of the parts - tokens of v).
// d is fixed when v is written. A part that is dearer than what stands over it would never be shown by itself; v then takes that
// part's own parts, so d falls on every way down, and since a part is never younger than its whole, so does the price.
// A pin is a price too: a summary deeper than a pin allows is never worth showing (d infinite), one a pin names is never opened,
// and a message pinned raw stands beside the summary over it and counts with it.

/** An entry of a row: messages first..last, shown as `node` (open: raw, else its summary), or raw without a summary yet. */
const closed = (node) => ({ first: node.first, last: node.last, node, open: false, tokens: node.tokens + node.beside });
const opened = (node) => ({ first: node.first, last: node.last, node, open: true, tokens: node.raw });

/** The entry of `row` that holds message `seq`. */
function at(row, seq) {
  let low = 0, high = row.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (row[middle].first <= seq) low = middle; else high = middle - 1;
  }
  return low;
}

/** Largest price first; of two alike, the younger. */
class Heap {
  items = [];
  static before(a, b) { return a.price > b.price || (a.price === b.price && a.node.last > b.node.last); }
  push(item) {
    const { items } = this;
    let k = items.length;
    for (let up; k > 0 && Heap.before(item, items[up = (k - 1) >> 1]); k = up) items[k] = items[up];
    items[k] = item;
  }
  pop() {
    const { items } = this, first = items[0], item = items.pop();
    if (items.length) {
      let k = 0;
      for (let down; (down = 2 * k + 1) < items.length; k = down) {
        if (down + 1 < items.length && Heap.before(items[down + 1], items[down])) down++;
        if (!Heap.before(items[down], item)) break;
        items[k] = items[down];
      }
      items[k] = item;
    }
    return first;
  }
}

export class Brook {
  /**
   * wall: the most a request may hold. slack: the share of it a change clears. least: the least share of the slack a change
   * must clear. raw(first, last) and weight(first, last): tokens of a run of messages, and the same weighted by salience.
   */
  constructor({ wall, slack = 0.15, least = 0.25, alpha = 0.7, raw, weight }) {
    Object.assign(this, { wall, goal: wall * (1 - slack), least: least * slack * wall, alpha, raw, weight });
    this.top = [];        // everything folded as far as it goes
    this.plan = [];       // what is sent
    this.size = 0;        // tokens of the plan
    this.messages = 0;
    this.marks = [];      // provider's marks inside the plan: { seq, offset }, the prefix before message seq
    this.epoch = 0;
    this.pins = [];       // { first, last, level } holds a run at a level (0: raw), { first, last, most } no deeper than it; no overlaps
    this.touched = Infinity;  // the oldest message whose place in the plan a pin or an edit has changed
    this.work = 0;        // entries touched, for counting
  }

  message(tokens) {
    const seq = this.messages++;
    for (const row of [this.top, this.plan]) {
      const last = row.at(-1);
      if (last && !last.node) { last.last = seq; last.tokens += tokens; }
      else row.push({ first: seq, last: seq, node: null, open: true, tokens });
    }
    this.size += tokens;
    this.work++;
  }

  /** node: { id, level, first, last, tokens, kids }, kids null for a first-level summary. */
  summary(node) {
    if (node.level === 1) {
      this.price(node);
      this.carve(this.top, node, closed(node));
      this.carve(this.plan, node, opened(node));
      return;
    }
    this.price(node);
    const from = at(this.top, node.first), kids = node.kids.length;
    for (let k = 0; k < kids; k++) if (this.top[from + k]?.node !== node.kids[k]) throw new Error(`${node.id}: its parts don't lie side by side`);
    this.top.splice(from, kids, closed(node));
  }

  /** What `node` costs and saves in place of its parts. */
  price(node) {
    let bound = Infinity, held = false;
    node.beside = 0;
    for (const pin of this.pins) {
      if (pin.last < node.first || pin.first > node.last) continue;
      if (pin.level === 0) node.beside += this.raw(Math.max(pin.first, node.first), Math.min(pin.last, node.last));
      else { bound = Math.min(bound, pin.level ?? pin.most); if (pin.level === node.level) held = true; }
    }
    const barred = node.barred = node.level > bound;
    node.shut = held && !barred;
    if (node.level === 1) {
      node.raw = this.raw(node.first, node.last);
      node.weight = this.weight(node.first, node.last);
      for (const pin of this.pins) if (pin.level === 0 && pin.last >= node.first && pin.first <= node.last) node.weight -= this.weight(Math.max(pin.first, node.first), Math.min(pin.last, node.last));
      node.parts = null;
      node.apart = node.raw;
      node.d = !barred && node.raw > node.tokens + node.beside ? node.weight / (node.raw - node.tokens - node.beside) : Infinity;
      if (node.shut) node.d = 0;
      return;
    }
    node.weight = node.kids.reduce((sum, kid) => sum + kid.weight, 0);
    let parts = node.kids.map(closed);
    for (;;) {
      node.apart = parts.reduce((sum, part) => sum + part.tokens, 0);
      const lost = parts.reduce((sum, part) => sum + (node.level - (part.open ? 0 : part.node.level)) * part.node.weight, 0);
      node.d = !barred && node.apart > node.tokens + node.beside ? lost / (node.apart - node.tokens - node.beside) : Infinity;
      this.work += parts.length;
      // The dearest alone, then look again: taking its parts makes `node` dearer, and the next one may then be cheap enough to stay.
      let dearest = -1;
      parts.forEach((part, k) => { if (!part.open && part.node.d >= node.d && (dearest < 0 || part.node.d > parts[dearest].node.d)) dearest = k; });
      if (dearest < 0) break;
      const { node: part } = parts[dearest];
      parts.splice(dearest, 1, ...(part.parts ?? [opened(part)]));
    }
    node.parts = parts;
    if (node.shut) node.d = 0;
  }

  /** Pins as they are from now on, or an edit or another salience in first..last: price the summaries above anew, oldest place noted. */
  pin(pins) {
    const old = this.pins;
    this.pins = pins;
    for (const pin of [...old.filter((pin) => !pins.includes(pin)), ...pins.filter((pin) => !old.includes(pin))]) this.touch(pin.first, pin.last);
  }
  touch(first, last) {
    const again = (node) => {
      if (node.last < first || node.first > last) return;
      if (node.kids) for (const kid of node.kids) again(kid);
      this.price(node);
    };
    for (let k = at(this.top, first); k < this.top.length && this.top[k].first <= last; k++) {
      const entry = this.top[k];
      if (entry.node) { again(entry.node); this.top[k] = closed(entry.node); }
      else entry.tokens = this.raw(entry.first, entry.last);
    }
    for (let k = at(this.plan, first); k < this.plan.length && this.plan[k].first <= last; k++) {
      const entry = this.plan[k], tokens = !entry.node || entry.open ? this.raw(entry.first, entry.last) : entry.node.tokens + entry.node.beside;
      const more = tokens - entry.tokens;
      // Marks behind an edit move with it: the next request writes them again.
      for (const mark of this.marks) if (mark.seq > entry.first) mark.offset += more;
      this.size += more;
      entry.tokens = tokens;
      const { node, open } = entry, level = node && !open ? node.level : 0;
      const held = node && this.pins.some((pin) => pin.level > 0 && pin.level !== level && pin.first <= entry.last && pin.last >= entry.first);
      if (held || level > 0 && (more !== 0 || node.barred)) this.touched = Math.min(this.touched, entry.first);
    }
  }

  /** Give the messages of a new first-level summary their own entry. */
  carve(row, node, entry) {
    const k = at(row, node.first), run = row[k];
    if (run.node || run.last < node.last) throw new Error(`${node.id}: its messages have a summary already`);
    const pieces = [];
    if (run.first < node.first) pieces.push({ first: run.first, last: node.first - 1, node: null, open: true, tokens: this.raw(run.first, node.first - 1) });
    pieces.push(entry);
    if (run.last > node.last) pieces.push({ first: node.last + 1, last: run.last, node: null, open: true, tokens: this.raw(node.last + 1, run.last) });
    row.splice(k, 1, ...pieces);
    this.work += pieces.length;
  }

  /** The best row of at most `room` tokens when the newest message is number `now`. */
  ideal(room, now = this.messages) {
    const epoch = ++this.epoch, heap = new Heap();
    const offer = (node) => node.shut || heap.push({ node, price: node.d === Infinity ? Infinity : node.d * Math.max(1, now - node.last) ** -this.alpha });
    let size = 0;
    for (const entry of this.top) { size += entry.tokens; if (entry.node) offer(entry.node); }
    while (heap.items.length) {
      const { node } = heap.items[0], more = node.apart - node.tokens - node.beside;
      if (more > 0 && size + more > room && node.d < Infinity) break;   // what a pin opens is opened, room or not
      heap.pop();
      size += more;
      node.opened = epoch;
      this.work++;
      if (node.parts) for (const part of node.parts) if (!part.open) offer(part.node);
    }
    const row = [];
    const show = (node) => {
      if (node.opened !== epoch) row.push(closed(node));
      else if (!node.parts) row.push(opened(node));
      else for (const part of node.parts) if (part.open) row.push(opened(part.node)); else show(part.node);
    };
    for (const entry of this.top) if (entry.node) show(entry.node); else row.push({ ...entry });
    this.work += row.length + this.top.length;
    return { row, size };
  }

  /** Common edges of two rows, from the newest to the oldest: tokens after the edge in either. */
  static *edges(old, next) {
    let i = old.length - 1, j = next.length - 1, before = 0, after = 0;
    while (i >= 0 && j >= 0) {
      const a = old[i].first, b = next[j].first;
      if (a >= b) before += old[i].tokens;
      if (b >= a) after += next[j].tokens;
      if (a === b) yield { seq: a, i, j, before, after };
      if (a >= b) i--;
      if (b >= a) j--;
    }
  }

  /** Call before each request. cold: the provider no longer has the beginning. Returns the change made, or null. */
  request({ cold = false } = {}) {
    const { touched } = this;
    if (this.size <= (cold ? this.goal : this.wall) && touched === Infinity) return null;
    const { row } = this.ideal(this.goal), total = this.size;
    let best = null, whole = null, nearest = null, most = null;
    for (const edge of Brook.edges(this.plan, row)) {
      const offset = total - edge.before, room = edge.before - edge.after;
      let marked = 0;
      for (const mark of this.marks) if (mark.offset <= offset && mark.offset > marked) marked = mark.offset;
      const change = { ...edge, offset, room, again: offset - marked + edge.after };
      whole = change;
      if (edge.seq > touched) continue;
      if (!nearest && total - room <= this.wall) nearest = change;
      if (!most || room > most.room) most = change;
      if (total - room <= this.wall - this.least && (!best || room / change.again > best.room / best.again)) best = change;
    }
    // A pin needs its place changed, whether that wins room or not: then as late as possible.
    const seam = cold ? whole : touched < Infinity && !(best?.room > 0 && total > this.wall) ? nearest ?? most ?? whole : best ?? most;
    // Folded as far as it goes and still too long: a change would only cost.
    if (!cold && touched === Infinity && seam.room <= 0) return null;
    this.touched = Infinity;
    this.plan = this.plan.slice(0, seam.i).concat(row.slice(seam.j));
    this.size = total - seam.room;
    this.work += this.plan.length;
    this.mark(seam);
    return seam;
  }

  /** Marks go where the next seams will be: the corners of room won against tokens written again, one step ahead. */
  mark(seam) {
    const grow = Math.max(0, this.wall - this.size), mean = Math.max(1, this.raw(0, this.messages - 1) / this.messages);
    // What a first summary leaves of its messages, from those in the plan.
    let left = 1, raw = 2;
    for (const { node } of this.plan) if (node?.level === 1) { left += Math.min(node.tokens, node.raw); raw += node.raw; }
    const { row } = this.ideal(this.goal - grow * left / raw, this.messages + grow / mean);
    const edges = [...Brook.edges(this.plan, row)], marks = [];
    let from = { room: 0, again: 0 };
    while (marks.length < 3) {
      let best = null;
      for (const edge of edges) {
        const room = edge.before - edge.after - from.room, again = edge.after - from.again;
        if (room > 0 && again > 0 && (!best || room / again > best.room / best.again)) best = { room, again, edge };
      }
      if (!best) break;
      marks.push({ seq: best.edge.seq, offset: this.size - best.edge.before });
      from = { room: best.edge.before - best.edge.after, again: best.edge.after };
    }
    if (seam && !marks.some((mark) => mark.seq === seam.seq)) { if (marks.length === 3) marks.pop(); marks.push({ seq: seam.seq, offset: seam.offset }); }
    // Places left over: the end of what is folded, two thirds of it, a third.
    const folded = this.size - (this.plan.at(-1)?.tokens ?? 0);
    for (const share of [1, 2 / 3, 1 / 3]) {
      if (marks.length >= 3) break;
      let offset = 0, place = null;
      for (const entry of this.plan) { if (offset > folded * share + 1e-6) break; place = { seq: entry.first, offset }; offset += entry.tokens; }
      if (place && !marks.some((mark) => mark.seq === place.seq)) marks.push(place);
    }
    this.marks = marks.filter((mark) => mark.offset > 0).sort((a, b) => a.offset - b.offset);
  }

  /** Without any plan (first start, lost state, another branch): the ideal one. */
  open() {
    const { row, size } = this.ideal(this.goal);
    this.plan = row; this.size = size;
    this.mark(null);
  }

  /** What has to be kept with the branch. */
  save() {
    return JSON.stringify({ plan: this.plan.map((entry) => (entry.node ? [String(entry.node.id), entry.open ? 1 : 0] : [entry.first, entry.last])), marks: this.marks });
  }

  /** The plan as it was saved; find(id) gives a summary. Messages that came since are told afterwards. */
  load(text, find) {
    const { plan, marks } = JSON.parse(text);
    this.plan = plan.map(([a, b]) => { const node = find(a, b); return node ? (b ? opened(node) : closed(node)) : { first: a, last: b, node: null, open: true, tokens: this.raw(a, b) }; });
    this.marks = marks;
    this.size = this.plan.reduce((sum, entry) => sum + entry.tokens, 0);
  }

  /** Every message once, in order, and the sizes right. */
  check() {
    let next = 0, size = 0;
    for (const entry of this.plan) {
      if (entry.first !== next) throw new Error(`gap at message ${next}`);
      const tokens = !entry.node || entry.open ? this.raw(entry.first, entry.last) : entry.node.tokens + entry.node.beside;
      if (tokens !== entry.tokens) throw new Error(`wrong size at message ${next}`);
      next = entry.last + 1; size += tokens;
    }
    if (next !== this.messages) throw new Error(`the plan ends at ${next} of ${this.messages}`);
    if (Math.abs(size - this.size) > 1e-6) throw new Error(`size ${this.size}, counted ${size}`);
  }
}
