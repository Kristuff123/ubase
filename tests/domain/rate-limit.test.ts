import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTestDb, openDb, type Db } from "@/db";
import { clearRateLimits, pruneRateLimits, rateLimit, resetRateLimit } from "@/lib/auth/rate-limit";

const connections: Db[] = [];
const directories: string[] = [];

function memoryDb(): Db {
  const db = createTestDb();
  connections.push(db);
  return db;
}

afterEach(() => {
  for (const db of connections.splice(0)) if (db.open) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("trwały rate limit", () => {
  it("przyznaje dokładnie limit prób i odnawia okno bez przedłużania go odmową", () => {
    const db = memoryDb();
    expect(rateLimit(db, "login:ip:203.0.113.4", 2, 1500, 1000)).toEqual({
      allowed: true, remaining: 1, retryAfterSeconds: 0,
    });
    expect(rateLimit(db, "login:ip:203.0.113.4", 2, 1500, 1100).remaining).toBe(0);
    expect(rateLimit(db, "login:ip:203.0.113.4", 2, 1500, 1200)).toEqual({
      allowed: false, remaining: 0, retryAfterSeconds: 2,
    });
    expect(rateLimit(db, "login:ip:203.0.113.4", 2, 1500, 2499).allowed).toBe(false);
    expect(rateLimit(db, "login:ip:203.0.113.4", 2, 1500, 2500)).toEqual({
      allowed: true, remaining: 1, retryAfterSeconds: 0,
    });
  });

  it("współdzieli licznik między połączeniami i zachowuje go po ponownym otwarciu bazy", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "userbase-rate-limit-"));
    directories.push(directory);
    const file = path.join(directory, "test.db");
    const first = openDb(file);
    const second = openDb(file);
    connections.push(first, second);
    expect(rateLimit(first, "login:user:operator", 2, 5000, 1000).allowed).toBe(true);
    expect(rateLimit(second, "login:user:operator", 2, 5000, 1001).remaining).toBe(0);
    first.close();
    second.close();
    const reopened = openDb(file);
    connections.push(reopened);
    expect(rateLimit(reopened, "login:user:operator", 2, 5000, 1002).allowed).toBe(false);
    expect(rateLimit(reopened, "login:user:operator", 2, 5000, 6000).allowed).toBe(true);
  });

  it("oddziela akcje, użytkowników i niezależne bazy", () => {
    const db = memoryDb();
    const other = memoryDb();
    expect(rateLimit(db, "totp:1", 1, 1000, 100).allowed).toBe(true);
    expect(rateLimit(db, "totp:1", 1, 1000, 101).allowed).toBe(false);
    expect(rateLimit(db, "reauth:1", 1, 1000, 101).allowed).toBe(true);
    expect(rateLimit(db, "totp:2", 1, 1000, 101).allowed).toBe(true);
    expect(rateLimit(other, "totp:1", 1, 1000, 101).allowed).toBe(true);
  });

  it("nie zapisuje jawnych identyfikatorów i usuwa wygasłe liczniki podczas obsługi prób", () => {
    const db = memoryDb();
    const identifier = "login:ip:203.0.113.99";
    rateLimit(db, identifier, 1, 1000, 1000);
    rateLimit(db, "reauth:1", 1, 5000, 1001);
    const dump = JSON.stringify(db.prepare("SELECT * FROM rate_limit_buckets").all());
    expect(dump).not.toContain(identifier);
    expect(dump).not.toContain("203.0.113.99");
    expect(db.prepare("SELECT COUNT(*) AS count FROM rate_limit_buckets").get()).toEqual({ count: 2 });
    rateLimit(db, "totp:1", 1, 1000, 2000);
    expect(db.prepare("SELECT COUNT(*) AS count FROM rate_limit_buckets").get()).toEqual({ count: 2 });
    pruneRateLimits(db, 3000);
    expect(db.prepare("SELECT COUNT(*) AS count FROM rate_limit_buckets").get()).toEqual({ count: 1 });
  });

  it("resetuje wyłącznie wskazany licznik", () => {
    const db = memoryDb();
    rateLimit(db, "login:user:operator", 1, 1000, 100);
    rateLimit(db, "login:ip:203.0.113.1", 1, 1000, 100);
    resetRateLimit(db, "login:user:operator");
    expect(rateLimit(db, "login:user:operator", 1, 1000, 101).allowed).toBe(true);
    expect(rateLimit(db, "login:ip:203.0.113.1", 1, 1000, 101).allowed).toBe(false);
    clearRateLimits(db);
    expect(rateLimit(db, "login:ip:203.0.113.1", 1, 1000, 102).allowed).toBe(true);
  });

  it("odrzuca nieprawidłowe parametry zamiast omijać limit", () => {
    const db = memoryDb();
    expect(() => rateLimit(db, "test", 0, 1000, 100)).toThrow();
    expect(() => rateLimit(db, "test", 1, -1, 100)).toThrow();
    expect(() => rateLimit(db, "test", 1, 1000, Number.NaN)).toThrow();
  });
});
