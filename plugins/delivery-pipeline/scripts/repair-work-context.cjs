'use strict';

function currentRepairInventory(inventory, { activity = {} } = {}) {
  const closed = new Set(inventory.filter(item => item.kind === 'thread' && item.resolved).map(item => item.id));
  const decisive = new Map();
  for (const item of inventory) {
    if (item.kind !== 'review' || !item.author || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(item.state)) continue;
    const at = Date.parse(activity[item.id]);
    const previous = decisive.get(item.author);
    if (Number.isFinite(at) && (!previous || at > previous.at)) decisive.set(item.author, { id: item.id, at });
  }
  return inventory.filter(item => {
    if (item.kind === 'pr-body' || closed.has(item.id) || closed.has(item.thread_id)) return false;
    if (!['comment', 'review'].includes(item.kind)) return true;
    if (!item.body.trim() && !(item.kind === 'review' && item.state === 'CHANGES_REQUESTED')) return false;
    const latest = decisive.get(item.author);
    if (item.kind === 'review') {
      if (['APPROVED', 'DISMISSED', 'PENDING'].includes(item.state)) return false;
      if (item.state === 'CHANGES_REQUESTED') return !latest || latest.id === item.id || !activity[item.id] || Date.parse(activity[item.id]) >= latest.at;
    }
    return true;
  });
}

function repairWorkContext(subject, history = null) {
  const source = subject.feedback.inventory;
  const ids = new Set(subject.actionable_feedback.inventory_ids);
  const inventory = source.filter(item => ids.has(item.id)).map(item => {
    const { body_sha256, author_id, ...work } = item;
    return work;
  });
  const hypotheses = new Set();
  const prior_attempts = [];
  for (const attempt of subject.prior_attempts) {
    if (history) {
      const previous = history.find(item => item.attempt.dispatch_id === attempt.dispatch_id)?.attempt;
      const original = previous?.subject;
      const priorIds = original?.actionable_feedback?.inventory_ids
        || original?.actionable_feedback?.inventory?.map(item => item.id)
        || (original && !original.actionable_feedback ? original.feedback?.inventory?.map(item => item.id) : undefined)
        || previous?.feedback_ids || [];
      const sameSignature = typeof original?.signature === 'string' && original.signature === subject.signature;
      if (!priorIds.some(id => ids.has(id)) && !sameSignature) continue;
    }
    if (!attempt.hypothesis || hypotheses.has(attempt.hypothesis)) continue;
    hypotheses.add(attempt.hypothesis);
    prior_attempts.push({ hypothesis: attempt.hypothesis, outcome: attempt.outcome });
  }
  return { pr: subject.pr, head: subject.live.headRefOid, feedback: { inventory }, prior_attempts };
}

function claudeRepairFeedback(feedback) {
  if (!feedback || Array.isArray(feedback)) return feedback;
  const { threads, bot_comments, current_reviews, reviews } = feedback;
  return { pr: feedback.pr,
    threads,
    ...(bot_comments ? { bot_comments } : {}),
    ...(current_reviews || reviews ? { current_reviews: current_reviews || reviews } : {}) };
}

module.exports = { currentRepairInventory, repairWorkContext, claudeRepairFeedback };
