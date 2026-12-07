/**
 * Trwałe limity prób we wspólnej bazie SQLite. Okno liczymy od pierwszej próby.
 * Hash klucza ogranicza utrwalanie jawnych loginów i adresów IP.
 */
import { createHash } from "node:crypto";
import type { Db } from "@/db";

type Bucket = { count: number; reset_at: number };

export type RateLimitResult = { allowed: boolean; remaining: number; retryAfterSeconds: number };

function keyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function rateLimit(
  db: Db,
  key: string,
  limit: number,
  windowMs: number,
  nowMs = Date.now(),
): RateLimitResult {
  if (
    !Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER ||
    !Number.isSafeInteger(windowMs) || windowMs < 1 ||
    !Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(nowMs + windowMs)
  ) {
    throw new RangeError("Nieprawidłowe parametry limitu prób");
  }

  // Blokada zapisu obejmuje sprzątanie i zwiększenie licznika także między procesami.
  const bucket = db.transaction(() => {
    pruneRateLimits(db, nowMs);
    return db.prepare(
      `INSERT INTO rate_limit_buckets (key_hash, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(key_hash) DO UPDATE SET count = MIN(rate_limit_buckets.count + 1, ?)
       RETURNING count, reset_at`,
    ).get(keyHash(key), nowMs + windowMs, limit + 1) as Bucket;
  }).immediate();

  const allowed = bucket.count <= limit;
  return {
    allowed,
    remaining: Math.max(0, limit - bucket.count),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((bucket.reset_at - nowMs) / 1000)),
  };
}

export function resetRateLimit(db: Db, key: string): void {
  db.prepare("DELETE FROM rate_limit_buckets WHERE key_hash = ?").run(keyHash(key));
}

/** Testy: czyszczenie stanu wyłącznie we wskazanej bazie. */
export function clearRateLimits(db: Db): void {
  db.prepare("DELETE FROM rate_limit_buckets").run();
}

export function pruneRateLimits(db: Db, nowMs = Date.now()): void {
  db.prepare("DELETE FROM rate_limit_buckets WHERE reset_at <= ?").run(nowMs);
}

export const LIMITS = {
  login: { limit: 10, windowMs: 5 * 60 * 1000 },
  loginPerAccount: { limit: 5, windowMs: 15 * 60 * 1000 },
  totp: { limit: 10, windowMs: 5 * 60 * 1000 },
  reveal: { limit: 30, windowMs: 5 * 60 * 1000 },
  general: { limit: 300, windowMs: 60 * 1000 },
} as const;
