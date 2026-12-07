#!/usr/bin/env node
/**
 * Okresowa próba odtworzenia: node scripts/restore-check.cjs [katalog-lub-kopia]
 * Domyślnie USERBASE_BACKUP_DIR (albo ./backups). Nigdy nie otwiera bazy aplikacji.
 * Liczniki porównujemy ze snapshotem, a nie ze zmieniającą się bazą produkcyjną.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const lib = require("./lib.cjs");

const BACKUP_NAME = /^userbase-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z)(?:-(\d+))?\.db(?:\.enc)?$/;

function selectBackup(input) {
  const stat = fs.lstatSync(input);
  if (stat.isSymbolicLink()) lib.abort("Nie przyjmujemy dowiązania jako kopii");
  if (!stat.isDirectory()) return input;
  const candidates = fs.readdirSync(input, { withFileTypes: true })
    .filter((entry) => entry.isFile() && BACKUP_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => {
      const [, aStamp, aSuffix = "1"] = BACKUP_NAME.exec(a);
      const [, bStamp, bSuffix = "1"] = BACKUP_NAME.exec(b);
      return aStamp.localeCompare(bStamp) || Number(aSuffix) - Number(bSuffix) || a.localeCompare(b);
    });
  if (!candidates.length) lib.abort("Brak kopii do testu odtworzenia");
  return path.join(input, candidates.at(-1));
}

/**
 * Czytamy przez jeden deskryptor bez podążania za dowiązaniem; zmiana nazwy lub
 * retencja podczas odczytu nie podmieni nam pliku. SQLite dotyka wyłącznie kopii.
 * Node 24: https://nodejs.org/docs/latest-v24.x/api/fs.html#file-system-flags
 */
function freezeInput(source, target) {
  const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) lib.abort("Wejście musi być zwykłym plikiem kopii");
    if (fs.existsSync(lib.dbPath())) {
      const live = fs.statSync(lib.dbPath());
      if (live.dev === before.dev && live.ino === before.ino) lib.abort("Nie wolno testować żywej bazy aplikacji jako kopii");
    }
    if (["-wal", "-shm"].some((suffix) => fs.existsSync(source + suffix))) {
      lib.abort("Kopia musi być samodzielnym snapshotem bez plików WAL/SHM");
    }
    const output = fs.openSync(target, "wx", 0o600);
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      let position = 0;
      while (position < before.size) {
        const bytes = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size - position), position);
        if (!bytes) lib.abort("Kopia zmieniła się podczas odczytu");
        let written = 0;
        while (written < bytes) written += fs.writeSync(output, buffer, written, bytes - written);
        position += bytes;
      }
    } finally {
      fs.closeSync(output);
    }
    const after = fs.fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      lib.abort("Kopia zmieniła się podczas odczytu");
    }
  } finally {
    fs.closeSync(fd);
  }
}

function inspectSnapshot(file) {
  const verified = lib.verifyDatabaseFile(file);
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    // integrity_check nie sprawdza FK; oba warunki są potrzebne dla pełnej weryfikacji.
    // https://sqlite.org/pragma.html#pragma_integrity_check
    db.pragma("trusted_schema = OFF");
    if (db.pragma("foreign_key_check").length) throw new Error("Niespójne klucze obce");
    const kek = lib.loadKek();
    const keys = new Map();
    for (const row of db.prepare("SELECT version, wrapped_dek FROM crypto_keys").iterate()) {
      const dek = lib.parseKey(lib.decryptWithKey(row.wrapped_dek, kek, `${lib.DEK_AAD}:${row.version}`), "DEK");
      keys.set(row.version, dek);
    }
    const keyFor = (version) => {
      const key = keys.get(version);
      if (!key) throw new Error("Brak wymaganej wersji DEK");
      return key;
    };
    let secrets = 0;
    for (const field of db.prepare(`
      SELECT f.access_id, f.field_key, f.value_enc, f.key_version, a.worker_id
      FROM access_fields f JOIN accesses a ON a.id = f.access_id WHERE f.value_enc IS NOT NULL
    `).iterate()) {
      lib.decryptWithKey(field.value_enc, keyFor(field.key_version ?? 1), `access:${field.worker_id}:${field.access_id}:${field.field_key}`);
      secrets += 1;
    }
    const secretVersion = db.prepare("SELECT key_version FROM app_user_secrets WHERE user_id = ? AND kind = ?");
    for (const user of db.prepare("SELECT id, totp_secret_enc, recovery_codes_enc FROM app_users").iterate()) {
      for (const [kind, value] of [["totp", user.totp_secret_enc], ["recovery", user.recovery_codes_enc]]) {
        if (value === null) continue;
        const version = secretVersion.get(user.id, kind)?.key_version ?? verified.keyVersion;
        lib.decryptWithKey(value, keyFor(version), `app_user:${user.id}:${kind}`);
        secrets += 1;
      }
    }
    const counts = {};
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const { name } of tables) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      counts[name] = db.prepare(`SELECT COUNT(*) AS count FROM ${quoted}`).get().count;
    }
    return { counts, schema: db.pragma("user_version", { simple: true }), secrets, keyVersion: verified.keyVersion, keys: keys.size };
  } finally {
    db.close();
  }
}

function check(input) {
  // Umask obejmuje także pliki tworzone przez istniejący restore w procesie potomnym.
  process.umask(0o077);
  const source = selectBackup(input);
  // mkdtemp na POSIX tworzy prywatny katalog; chmod jawnie utrwala wymóg 0700.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "userbase-restore-check-"));
  fs.chmodSync(workDir, 0o700);
  try {
    const frozen = path.join(workDir, source.endsWith(".enc") ? "input.db.enc" : "snapshot.db");
    freezeInput(source, frozen);
    const snapshot = path.join(workDir, "snapshot.db");
    if (source.endsWith(".enc")) {
      const key = lib.loadBackupKey();
      if (!key) lib.abort("Brak klucza kopii zapasowej");
      try {
        lib.decryptFile(frozen, snapshot, key);
      } catch {
        lib.abort("Nie udało się odszyfrować kopii — zły klucz albo plik uszkodzony");
      }
    }
    let before;
    try {
      before = inspectSnapshot(snapshot);
    } catch {
      // Nie wypisujemy treści wyjątków SQLite/JSON: mogą zawierać dane z kopii.
      lib.abort("Weryfikacja snapshotu nieudana: integralność, audyt, klucze lub sekrety");
    }
    const restored = path.join(workDir, "restored.db");
    // Stały skrypt, bez powłoki; ścieżka docelowa nigdy nie pochodzi ze środowiska.
    // https://nodejs.org/docs/latest-v24.x/api/child_process.html#child_processspawnsynccommand-args-options
    const result = spawnSync(process.execPath, [path.join(__dirname, "restore.cjs"), snapshot], {
      env: { ...process.env, USERBASE_DB_PATH: restored, TMPDIR: workDir, TMP: workDir, TEMP: workDir },
      encoding: "utf8",
      timeout: 300000,
      maxBuffer: 1024 * 1024,
      shell: false,
    });
    if (result.error || result.status !== 0) lib.abort("Próba restore.cjs nieudana");
    let after;
    try {
      after = inspectSnapshot(restored);
    } catch {
      lib.abort("Weryfikacja odtworzonej bazy nieudana");
    }
    if (JSON.stringify(before) !== JSON.stringify(after)) lib.abort("Liczniki snapshotu i odtworzonej bazy są różne");
    const label = BACKUP_NAME.test(path.basename(source)) ? path.basename(source) : "wskazany plik";
    console.log(`Test odtworzenia OK: ${label}; integralność, FK, audyt, wszystkie DEK (${after.keys}) OK`);
    console.log(`Schemat v${after.schema}; porównano liczniki ${Object.keys(after.counts).length} tabel; Sekrety sprawdzone: ${after.secrets}`);
    console.log(JSON.stringify({ workers: after.counts.workers, accesses: after.counts.accesses, app_users: after.counts.app_users, audit_events: after.counts.audit_events }));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

try {
  if (process.argv.length > 3) lib.abort("Użycie: node scripts/restore-check.cjs [katalog-lub-kopia]");
  check(path.resolve(process.argv[2] || process.env.USERBASE_BACKUP_DIR || path.join(process.cwd(), "backups")));
} catch (error) {
  const message = error instanceof lib.ScriptError ? error.message : "Błąd odczytu lub sprzątania plików testu";
  console.error(`Test odtworzenia nieudany: ${message}`);
  process.exitCode = 1;
}
