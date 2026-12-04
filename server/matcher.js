'use strict';

/**
 * Waiting line for random chat. Pure logic (no sockets), so it is easy to test.
 *
 * Entry: { userId, gender, language, wantGender, wantLanguage }
 *   gender / language       -> what the user is
 *   wantGender / wantLanguage -> what the user is looking for ("any" or a value)
 */
class Matcher {
  constructor({ isBlocked = () => false, now = Date.now, recentMs = 30000 } = {}) {
    this.isBlocked = isBlocked;
    this.now = now;
    this.recentMs = recentMs;
    this.queue = [];
    this.recent = new Map(); // "a:b" -> time they last chatted
  }

  static pairKey(a, b) {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
  }

  compatible(a, b) {
    if (a.userId === b.userId) return false;
    if (a.wantGender !== 'any' && a.wantGender !== b.gender) return false;
    if (b.wantGender !== 'any' && b.wantGender !== a.gender) return false;
    if (a.wantLanguage !== 'any' && a.wantLanguage !== b.language) return false;
    if (b.wantLanguage !== 'any' && b.wantLanguage !== a.language) return false;
    const last = this.recent.get(Matcher.pairKey(a.userId, b.userId));
    if (last !== undefined && this.now() - last < this.recentMs) return false;
    if (this.isBlocked(a.userId, b.userId)) return false;
    return true;
  }

  /** Adds the user to the line, or pairs them straight away if someone fits. */
  enqueue(entry) {
    this.remove(entry.userId);
    const joinedAt = this.now();
    const me = { ...entry, joinedAt };

    const index = this.queue.findIndex((other) => this.compatible(me, other));
    if (index === -1) {
      this.queue.push(me);
      return { matched: false };
    }
    const [other] = this.queue.splice(index, 1);
    this.recent.set(Matcher.pairKey(me.userId, other.userId), this.now());
    return { matched: true, a: me, b: other };
  }

  remove(userId) {
    const before = this.queue.length;
    this.queue = this.queue.filter((e) => e.userId !== userId);
    return this.queue.length !== before;
  }

  has(userId) {
    return this.queue.some((e) => e.userId === userId);
  }

  size() {
    return this.queue.length;
  }

  /** Forget old "just chatted" records. */
  prune() {
    const cutoff = this.now() - this.recentMs;
    for (const [key, at] of this.recent) if (at < cutoff) this.recent.delete(key);
  }
}

module.exports = { Matcher };
