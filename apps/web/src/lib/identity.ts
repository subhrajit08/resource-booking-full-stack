export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface HoldTokenRecord {
  holdToken: string;
  expiresAt: string;
}

interface StoredHoldPayload extends HoldTokenRecord {
  userId: string;
}

export const USER_ID_STORAGE_KEY = 'seatlock:user-id';
export const HOLD_STORAGE_PREFIX = 'seatlock:hold:';
export const USER_CHANGED_EVENT = 'seatlock:user-changed';

function getBrowserStorage(): StorageLike | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function generateUserId(): string {
  const randomPart =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12).padEnd(8, '0');
  return `user_${randomPart}`;
}

function holdKey(seatId: string): string {
  return `${HOLD_STORAGE_PREFIX}${seatId}`;
}

function safeGetItem(storage: StorageLike, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(storage: StorageLike, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore storage quota or private browsing errors so demo navigation keeps working.
  }
}

function safeRemoveItem(storage: StorageLike, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

/** Returns the persisted demo user ID or creates and stores a new `user_<id>` value. */
export function getOrCreateUserId(storage?: StorageLike): string {
  const resolved = storage ?? getBrowserStorage();
  if (!resolved) {
    return generateUserId();
  }

  const existing = safeGetItem(resolved, USER_ID_STORAGE_KEY);
  if (existing && existing.trim().length > 0) {
    return existing;
  }

  const nextId = generateUserId();
  safeSetItem(resolved, USER_ID_STORAGE_KEY, nextId);
  return nextId;
}

/** Generates a distinct demo user ID, persists it, and returns the new value. */
export function switchDemoUser(storage?: StorageLike): string {
  const resolved = storage ?? getBrowserStorage();
  const current = resolved ? safeGetItem(resolved, USER_ID_STORAGE_KEY) : null;

  let nextId = generateUserId();
  while (nextId === current) {
    nextId = generateUserId();
  }

  if (resolved) {
    safeSetItem(resolved, USER_ID_STORAGE_KEY, nextId);
  }
  return nextId;
}

/** Stores a seat hold token scoped to its owning demo user and expiry timestamp. */
export function saveHoldToken(
  seatId: string,
  hold: { userId: string; holdToken: string; expiresAt: string },
  storage?: StorageLike,
): void {
  const resolved = storage ?? getBrowserStorage();
  if (!resolved) {
    return;
  }

  const payload: StoredHoldPayload = {
    userId: hold.userId,
    holdToken: hold.holdToken,
    expiresAt: hold.expiresAt,
  };
  safeSetItem(resolved, holdKey(seatId), JSON.stringify(payload));
}

/** Returns an unexpired hold token if it belongs to `userId`, otherwise `null`. */
export function getHoldToken(
  seatId: string,
  userId: string,
  storage?: StorageLike,
): HoldTokenRecord | null {
  const resolved = storage ?? getBrowserStorage();
  if (!resolved) {
    return null;
  }

  const key = holdKey(seatId);
  const raw = safeGetItem(resolved, key);
  if (!raw) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    safeRemoveItem(resolved, key);
    return null;
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as Partial<StoredHoldPayload>).userId !== 'string' ||
    typeof (parsed as Partial<StoredHoldPayload>).holdToken !== 'string' ||
    typeof (parsed as Partial<StoredHoldPayload>).expiresAt !== 'string'
  ) {
    safeRemoveItem(resolved, key);
    return null;
  }

  const record = parsed as StoredHoldPayload;
  const expiresAtMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    safeRemoveItem(resolved, key);
    return null;
  }

  // Keep the entry intact when another demo user queries the same seat.
  if (record.userId !== userId) {
    return null;
  }

  return {
    holdToken: record.holdToken,
    expiresAt: record.expiresAt,
  };
}

/** Removes any stored hold token for the specified seat. */
export function clearHoldToken(seatId: string, storage?: StorageLike): void {
  const resolved = storage ?? getBrowserStorage();
  if (!resolved) {
    return;
  }
  safeRemoveItem(resolved, holdKey(seatId));
}

const usdFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
});

/** Formats an integer amount in cents as a USD currency string (e.g. `4900` -> `"$49.00"`). */
export function formatCurrency(cents: number): string {
  return usdFormatter.format(cents / 100);
}

/** Broadcasts a same-tab demo user change so active views react without reloading. */
export function notifyUserChanged(userId: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<{ userId: string }>(USER_CHANGED_EVENT, {
      detail: { userId },
    }),
  );
}
