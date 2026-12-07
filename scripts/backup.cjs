#!/usr/bin/env node
/**
 * Kopia zapasowa bazy: spójny snapshot SQLite (VACUUM INTO) + opcjonalne szyfrowanie.
 *
 *   USERBASE_KEK=... node scripts/backup.cjs [katalog]
 *   USERBASE_BACKUP_KEY=...       ← osobny klucz do szyfrowania kopii (zalecane)
 *   USERBASE_BACKUP_KEY_FILE=...  ← albo ścieżka do pliku z kluczem (Docker secrets)
 *
 * Bez USERBASE_BACKUP_KEY kopia jest nieszyfrowana (ale i tak bezużyteczna bez KEK,
 * bo sekrety w środku są zaszyfrowane kluczem danych). Szyfrowanie całego pliku chroni
 * dodatkowo metadane: nazwiska, loginy, strukturę firmy.
 *
 * Kolejność ma znaczenie: najpierw weryfikacja kopii, potem uznanie jej za gotową.
 * Plik jawny (przed szyfrowaniem) żyje wyłącznie w katalogu tymczasowym usuwanym
 * w `finally`, a nieudana kopia nieszyfrowana jest kasowana — w katalogu kopii nie
 * może zostać plik, którego nikt nie sprawdził.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const lib = require("./lib.cjs");

/** Retencja: co najmniej 1, bo 0 (albo literówka w zmiennej) usuwałoby świeżą kopię. */
function keepCount() {
  const raw = Number(process.env.USERBASE_BACKUP_KEEP || 14);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 14;
}

const KEEP_BACKUPS = keepCount();

/** Weryfikuje bazę pod podaną ścieżką i loguje wynik. Rzuca `ScriptError`, gdy plik jest zły. */
function verify(file, label) {
  let result;
  try {
    result = lib.verifyDatabaseFile(file);
  } catch (error) {
    lib.abort(`${label} nie przeszła weryfikacji: ${error.message}`);
  }
  lib.ok(`${label}: integralność OK, audyt OK (${result.chain.checked} wpisów), DEK v${result.keyVersion}`);
}

/**
 * Spójny snapshot bazy. `VACUUM INTO` produkuje bazę w jednym pliku, bez WAL-a,
 * więc wynik jest kompletny sam w sobie (sprawdzone: plik nie ma sidecara `-wal`
 * i zawiera wiersze, które przed snapshotem żyły jeszcze w WAL-u aplikacji).
 * Nie blokuje zapisów aplikacji.
 */
function writeSnapshot(targetPath) {
  const db = lib.openDb();
  try {
    db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

async function backup(targetDir) {
  process.umask(0o077);
  fs.mkdirSync(targetDir, { recursive: true });

  if (!fs.existsSync(lib.dbPath())) lib.abort(`Baza nie istnieje: ${lib.dbPath()}`);

  // Plik docelowy pojawi się dopiero po weryfikacji. linkSync tworzy nazwę atomowo
  // i odmawia nadpisania istniejącej kopii (rename na POSIX mógłby ją zastąpić).
  const baseName = `userbase-${lib.stamp()}`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "userbase-backup-"));
  let publishDir;
  try {
    const backupKey = lib.loadBackupKey();
    const rawPath = path.join(workDir, "snapshot.db");
    writeSnapshot(rawPath);
    verify(rawPath, "Snapshot");

    // Staging na tym samym wolumenie jest wymagany przez atomowy hard link.
    // Katalog 0700 chroni też metadane nieszyfrowanej kopii przed publikacją.
    publishDir = fs.mkdtempSync(path.join(targetDir, ".userbase-publish-"));
    fs.chmodSync(publishDir, 0o700);
    const staged = path.join(publishDir, "pending");
    const extension = backupKey ? ".db.enc" : ".db";
    if (backupKey) {
      await lib.encryptFile(rawPath, staged, backupKey);
      const roundTrip = path.join(workDir, "round-trip.db");
      lib.decryptFile(staged, roundTrip, backupKey);
      verify(roundTrip, "Kopia zaszyfrowana");
    } else {
      fs.copyFileSync(rawPath, staged, fs.constants.COPYFILE_EXCL);
      verify(staged, "Snapshot do publikacji");
      lib.info("USERBASE_BACKUP_KEY nie ustawiony — kopia bez szyfrowania pliku");
    }
    let outputPath;
    for (;;) {
      const name = lib.uniqueBase(targetDir, baseName, [".db", ".db.enc"]);
      outputPath = path.join(targetDir, name + extension);
      try {
        fs.linkSync(staged, outputPath);
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    if (backupKey) lib.ok(`Zaszyfrowano AES-256-GCM: ${outputPath}`);

    // Retencja: zostaw N najnowszych. Sortowanie po znaczniku czasu rosnąco,
    // a przy remisie po numerze sufiksu (`-2` przed `-10`).
    const files = fs
      .readdirSync(targetDir)
      .filter((f) => f.startsWith("userbase-") && (f.endsWith(".db") || f.endsWith(".db.enc")))
      .sort((a, b) => {
        const [aBase, aSuffix] = splitSuffix(a);
        const [bBase, bSuffix] = splitSuffix(b);
        return aBase === bBase ? aSuffix - bSuffix : aBase < bBase ? -1 : 1;
      })
      .reverse();
    for (const stale of files.slice(KEEP_BACKUPS)) {
      fs.unlinkSync(path.join(targetDir, stale));
      lib.info(`Usunięto starą kopię: ${stale}`);
    }

    const size = fs.statSync(outputPath).size;
    console.log(`\nGotowe: ${outputPath} (${(size / 1024).toFixed(0)} kB)\n`);
  } finally {
    try {
      if (publishDir) fs.rmSync(publishDir, { recursive: true, force: true });
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

/**
 * Rozbija `userbase-2026-01-01T00-00-00-000Z-2.db.enc` na bazę i numer porządkowy.
 * Bez tego `…-10` sortowałoby się przed `…-9` przy porównywaniu napisów.
 */
function splitSuffix(fileName) {
  const match = /^(.*?)(?:-(\d+))?\.db(?:\.enc)?$/.exec(fileName);
  if (!match) return [fileName, 1];
  return [match[1], match[2] ? Number(match[2]) : 1];
}

async function main() {
  const targetDir = path.resolve(
    process.argv[2] || process.env.USERBASE_BACKUP_DIR || path.join(process.cwd(), "backups"),
  );
  try {
    await backup(targetDir);
  } catch (error) {
    lib.exitWith(error);
  }
}

main().catch((error) => lib.fail(error.stack || error.message));
