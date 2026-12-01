'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./errors');
const { setRef } = require('./logger');
const { formatDuration } = require('./format');

const PIN_RE = /^\d{4}$/;
const PIN_SPACE = 10_000;

/**
 * Single-use 4-digit PINs that stand in for a set ID. A PIN maps to one set,
 * works once, and lapses after a few minutes. Only 10,000 PINs exist, so
 * redeeming is rate-limited per client IP and globally: with the defaults an
 * attacker gets at most 20 wrong guesses per 10 minutes, whatever their IP
 * count, i.e. a 0.2% chance of hitting one live PIN before it lapses.
 *
 * PINs live in memory only: a restart drops them (the set and its link survive).
 */
class PinStore {
  constructor(config, log) {
    this.config = config;
    this.log = log;
    /** @type {Map<string, {pin: string, setId: string, createdAt: number, expiresAt: number, usedAt: number|null}>} */
    this.pins = new Map();
    this.failuresByIp = new Map(); // ip -> [failure timestamps]
    this.failures = [];            // all failure timestamps
  }

  /** Drop lapsed PINs and old failure records. */
  prune(now = Date.now()) {
    for (const [pin, rec] of this.pins) {
      if (rec.expiresAt <= now) this.pins.delete(pin);
    }
    const since = now - this.config.pinFailWindowSeconds * 1000;
    this.failures = this.failures.filter((t) => t > since);
    for (const [ip, list] of this.failuresByIp) {
      const kept = list.filter((t) => t > since);
      if (kept.length) this.failuresByIp.set(ip, kept); else this.failuresByIp.delete(ip);
    }
  }

  /** PINs of one set (unused and recently used), oldest first. */
  forSet(setId, now = Date.now()) {
    this.prune(now);
    return [...this.pins.values()].filter((r) => r.setId === setId).sort((a, b) => a.createdAt - b.createdAt);
  }

  create(set) {
    const now = Date.now();
    const unused = this.forSet(set.id, now).filter((r) => !r.usedAt);
    if (unused.length >= this.config.maxPinsPerSet) {
      throw new HttpError(409, 'PIN_LIMIT_REACHED',
        `This file set already has ${unused.length} unused PINs. Use or cancel one first.`);
    }
    if (this.pins.size >= PIN_SPACE / 10) {
      throw new HttpError(503, 'PINS_EXHAUSTED', 'Too many PINs are in use right now. Please share the link instead.');
    }
    let pin;
    do pin = String(crypto.randomInt(0, PIN_SPACE)).padStart(4, '0'); while (this.pins.has(pin));
    const rec = {
      pin, setId: set.id, createdAt: now, usedAt: null,
      expiresAt: Math.min(set.expiresAt, now + this.config.pinTtlSeconds * 1000),
    };
    this.pins.set(pin, rec);
    this.log.info('pin created', { set: setRef(set.id), expiresAt: new Date(rec.expiresAt).toISOString() });
    return rec;
  }

  revoke(set, pin) {
    const rec = PIN_RE.test(pin) ? this.pins.get(pin) : undefined;
    if (!rec || rec.setId !== set.id) throw new HttpError(404, 'PIN_NOT_FOUND', 'PIN not found.');
    this.pins.delete(pin);
  }

  dropSet(setId) {
    for (const [pin, rec] of this.pins) if (rec.setId === setId) this.pins.delete(pin);
  }

  tooManyFailures(waitMs) {
    const seconds = Math.max(1, Math.ceil(waitMs / 1000));
    return new HttpError(429, 'TOO_MANY_ATTEMPTS',
      `Too many wrong PINs. Try again in about ${formatDuration(seconds)}, or open the share link instead.`,
      { 'Retry-After': String(seconds) });
  }

  /**
   * Exchange a PIN for its set ID. `isLive(setId)` says whether the set still exists.
   * Returns the set ID; the PIN is used up.
   */
  redeem(rawPin, ip, isLive) {
    const now = Date.now();
    this.prune(now);
    const windowMs = this.config.pinFailWindowSeconds * 1000;
    const ipFailures = this.failuresByIp.get(ip) ?? [];
    if (ipFailures.length >= this.config.pinMaxFailuresPerIp) {
      throw this.tooManyFailures(ipFailures[0] + windowMs - now);
    }
    if (this.failures.length >= this.config.pinMaxFailuresGlobal) {
      throw this.tooManyFailures(this.failures[0] + windowMs - now);
    }

    const pin = typeof rawPin === 'string' ? rawPin.trim() : '';
    const rec = PIN_RE.test(pin) ? this.pins.get(pin) : undefined;
    if (!rec || rec.usedAt || !isLive(rec.setId)) {
      ipFailures.push(now);
      this.failuresByIp.set(ip, ipFailures);
      this.failures.push(now);
      if (this.failures.length === this.config.pinMaxFailuresGlobal) {
        this.log.warn('pin redemption paused: global wrong-PIN limit reached', { failures: this.failures.length });
      }
      // Same answer for unknown, used, lapsed and malformed PINs: no oracle.
      throw new HttpError(404, 'PIN_NOT_FOUND', 'That PIN is wrong, already used, or has expired.');
    }
    rec.usedAt = now;
    this.log.info('pin redeemed', { set: setRef(rec.setId) });
    return rec.setId;
  }
}

function pinView(rec, now = Date.now()) {
  return {
    pin: rec.pin,
    createdAt: new Date(rec.createdAt).toISOString(),
    expiresAt: new Date(rec.expiresAt).toISOString(),
    remainingSeconds: Math.max(0, Math.floor((rec.expiresAt - now) / 1000)),
    used: Boolean(rec.usedAt),
    usedAt: rec.usedAt ? new Date(rec.usedAt).toISOString() : null,
  };
}

module.exports = { PinStore, pinView };
