import { describe, expect, it } from 'vitest';
import {
  clearHoldToken,
  formatCurrency,
  getHoldToken,
  getOrCreateUserId,
  saveHoldToken,
  switchDemoUser,
  type StorageLike,
} from '../src/lib/identity.js';

function createMemoryStorage(): StorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

describe('identity helpers', () => {
  it('generates a user_<id> identifier and persists it across calls', () => {
    const storage = createMemoryStorage();
    const first = getOrCreateUserId(storage);
    const second = getOrCreateUserId(storage);

    expect(first).toMatch(/^user_[a-zA-Z0-9-]+$/);
    expect(second).toBe(first);
  });

  it('switches demo user to a distinct persisted id', () => {
    const storage = createMemoryStorage();
    const original = getOrCreateUserId(storage);
    const switched = switchDemoUser(storage);

    expect(switched).toMatch(/^user_[a-zA-Z0-9-]+$/);
    expect(switched).not.toBe(original);
    expect(getOrCreateUserId(storage)).toBe(switched);
  });

  it('scopes saved hold tokens by userId, ignores expired entries, and clears cleanly', () => {
    const storage = createMemoryStorage();
    const seatId = 'seat-101';
    const futureExpiry = new Date(Date.now() + 5 * 60_000).toISOString();
    const pastExpiry = new Date(Date.now() - 10_000).toISOString();

    saveHoldToken(
      seatId,
      { userId: 'user_alpha', holdToken: 'tok-alpha', expiresAt: futureExpiry },
      storage,
    );

    expect(getHoldToken(seatId, 'user_alpha', storage)).toEqual({
      holdToken: 'tok-alpha',
      expiresAt: futureExpiry,
    });
    expect(getHoldToken(seatId, 'user_beta', storage)).toBeNull();

    saveHoldToken(
      'seat-expired',
      { userId: 'user_alpha', holdToken: 'tok-old', expiresAt: pastExpiry },
      storage,
    );
    expect(getHoldToken('seat-expired', 'user_alpha', storage)).toBeNull();

    storage.setItem('seatlock:hold:seat-corrupt', '{bad json');
    expect(getHoldToken('seat-corrupt', 'user_alpha', storage)).toBeNull();

    clearHoldToken(seatId, storage);
    expect(getHoldToken(seatId, 'user_alpha', storage)).toBeNull();
  });

  it('formats cents as USD currency strings', () => {
    expect(formatCurrency(4900)).toBe('$49.00');
    expect(formatCurrency(0)).toBe('$0.00');
    expect(formatCurrency(12550)).toBe('$125.50');
  });
});
