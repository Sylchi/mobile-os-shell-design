/**
 * Constraints learned from the stream: which types may follow a given anchor.
 *
 * The unit here is a *rule*, not a token. A rule says "after this anchor, the
 * next term is one of these N members of this type, with this precision". That
 * prunes the candidate set for lookup and prediction without adding anything to
 * the packed stream: the anchor was already decoded, so its constraint is free.
 *
 * Types come from `classifyTerm` (fixed closed sets + numeric shape). The point
 * is not to label every word; it is to find the anchors where the label is
 * nearly deterministic.
 */
import { classifyTerm } from './wiki-sets.js';

/**
 * Count, for every anchor, which types and which exact terms follow it.
 *
 * One forward pass per stream. `width` is the anchor length in terms: width 1
 * keys on the previous word, width 2 on the previous two ("on march"). A single
 * word rarely constrains the next type; the phrase does. Transitions that would
 * cross the start of a stream are skipped rather than inheriting the previous
 * document's tail.
 *
 * @param {Iterable<Iterable<string>>} streams
 * @param {{classify?: (term: string) => string, width?: number}} [options]
 * @returns {Map<string, {total: number, types: Map<string, number>, members: Map<string, Map<string, number>>}>}
 */
export function typeTransitions(streams, options) {
  const classify = (options && options.classify) || classifyTerm;
  const width = Math.max(1, Math.min(4, Math.floor((options && options.width) || 1)));
  const minAnchorCount = Math.max(0, Math.floor((options && options.minAnchorCount) || 0));
  const maxMembers = Math.max(1, Math.floor((options && options.maxMembers) || 512));

  const anchorAt = (stream, i) => {
    if (width === 1) return stream[i - 1];
    let anchor = stream[i - width];
    for (let k = i - width + 1; k < i; k += 1) anchor += ' ' + stream[k];
    return anchor;
  };

  // Two passes when a frequency floor is given. A 12k-article slice produces
  // ~1.3M distinct two-word anchors; materialising a member set for each one
  // exhausts the heap. The first pass only counts strings, the second keeps
  // members for the anchors that can still become a rule.
  let keep = null;
  if (minAnchorCount > 1) {
    const counts = new Map();
    for (const stream of streams) {
      for (let i = width; i < stream.length; i += 1) {
        const anchor = anchorAt(stream, i);
        counts.set(anchor, (counts.get(anchor) || 0) + 1);
      }
    }
    keep = new Set();
    for (const [anchor, count] of counts) {
      if (count >= minAnchorCount) keep.add(anchor);
    }
  }

  const out = new Map();
  for (const stream of streams) {
    for (let i = width; i < stream.length; i += 1) {
      const anchor = anchorAt(stream, i);
      if (keep && !keep.has(anchor)) continue;
      const term = stream[i];
      let entry = out.get(anchor);
      if (!entry) {
        entry = { total: 0, types: new Map(), members: new Map() };
        out.set(anchor, entry);
      }
      const type = classify(term);
      entry.total += 1;
      entry.types.set(type, (entry.types.get(type) || 0) + 1);
      let bucket = entry.members.get(type);
      if (!bucket) {
        bucket = new Set();
        entry.members.set(type, bucket);
      }
      if (bucket.size < maxMembers) bucket.add(term);
    }
  }
  return out;
}

/**
 * Turn raw transitions into rules that actually constrain.
 *
 * `minCount` is the Rule Principle: a boundary seen once is a note, not a rule.
 * `minPrecision` and `minLift` reject anchors whose dominant type is only the
 * corpus-wide baseline (every word is "mostly a word", which constrains
 * nothing). `branch` is the number of distinct members seen in that bucket: the
 * real size of the surviving candidate set.
 *
 * @param {Map<string, {total: number, types: Map<string, number>, members: Map<string, Map<string, number>>}>} transitions
 * @param {{minCount?: number, minPrecision?: number, minLift?: number, baseline?: Map<string, number>}} [options]
 * @returns {Array<{anchor: string, type: string, count: number, total: number, precision: number, lift: number, branch: number}>}
 */
export function deriveRules(transitions, options) {
  const minCount = (options && options.minCount) ?? 20;
  const minPrecision = (options && options.minPrecision) ?? 0.8;
  const minLift = (options && options.minLift) ?? 2;

  // corpus-wide type share is the null model a rule has to beat
  const baseline = new Map();
  let all = 0;
  for (const entry of transitions.values()) {
    for (const [type, count] of entry.types) {
      baseline.set(type, (baseline.get(type) || 0) + count);
      all += count;
    }
  }
  const share = new Map();
  for (const [type, count] of baseline) share.set(type, count / Math.max(all, 1));

  const rules = [];
  for (const [anchor, entry] of transitions) {
    if (entry.total < minCount) continue;
    let bestType = null;
    let bestCount = 0;
    for (const [type, count] of entry.types) {
      if (count > bestCount) {
        bestCount = count;
        bestType = type;
      }
    }
    if (!bestType) continue;
    const precision = bestCount / entry.total;
    if (precision < minPrecision) continue;
    const base = share.get(bestType) || 0;
    const lift = base > 0 ? precision / base : Infinity;
    if (lift < minLift) continue;
    const bucket = entry.members.get(bestType);
    rules.push({
      anchor,
      type: bestType,
      count: bestCount,
      total: entry.total,
      precision: Math.round(precision * 1000) / 1000,
      lift: Math.round(lift * 100) / 100,
      branch: bucket ? bucket.size : 0,
    });
  }
  rules.sort((a, b) => b.precision - a.precision || b.count - a.count || (a.anchor < b.anchor ? -1 : 1));
  return rules;
}

/**
 * How much the rules actually prune, measured against the full vocabulary.
 *
 * `medianBranch` is the typical number of candidates left after an anchor fires;
 * `vocab` is what a lookup would have had to consider without the rule.
 *
 * @param {Array<{branch: number, count: number}>} rules
 * @param {number} vocab
 */
export function pruneStats(rules, vocab) {
  if (rules.length === 0) return { rules: 0, vocab, medianBranch: 0, weightedBranch: 0, reduction: 0 };
  const branches = rules.map(rule => rule.branch).sort((a, b) => a - b);
  let weighted = 0;
  let total = 0;
  for (const rule of rules) {
    weighted += rule.branch * rule.count;
    total += rule.count;
  }
  const medianBranch = branches[branches.length >> 1];
  return {
    rules: rules.length,
    vocab,
    medianBranch,
    weightedBranch: Math.round(weighted / Math.max(total, 1)),
    reduction: Math.round((vocab / Math.max(medianBranch, 1)) * 10) / 10,
  };
}
