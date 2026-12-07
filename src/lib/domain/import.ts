/**
 * Import z Excela i CSV — lista pracowników.
 *
 * Kreator: podgląd z mapowaniem kolumn → walidacja wierszy → import w transakcji.
 * Jednostki organizacyjne nie są tworzone po cichu: nieznane nazwy trafiają do
 * `unknownUnits` i wymagają decyzji w UI.
 */
import ExcelJS from "exceljs";
import type { Db } from "@/db";
import { appendAudit, type AuditActor } from "@/lib/audit/log";
import { createWorker, findDuplicateWorker } from "./workers";
import { createOrgUnit, listOrgUnits } from "./org";
import { foldDiacritics } from "@/lib/utils";
import type { ImportPreview, ImportPreviewRow } from "./types";

export const IMPORT_COLUMNS = [
  { key: "firstName", label: "Imię" },
  { key: "lastName", label: "Nazwisko" },
  { key: "fullName", label: "Imię i nazwisko" },
  { key: "position", label: "Stanowisko / rola" },
  { key: "orgUnit", label: "Sklep / zakład / jednostka" },
  { key: "email", label: "E-mail" },
  { key: "phone", label: "Telefon" },
  { key: "ignore", label: "Pomiń kolumnę" },
] as const;

export type ImportColumnKey = (typeof IMPORT_COLUMNS)[number]["key"];

export type ImportMapping = Record<string, ImportColumnKey>;

export type ParsedSheet = {
  columns: string[];
  rows: Record<string, string>[];
  rowNumbers?: number[];
  sheetNames?: string[];
  sheetName?: string;
};

const MAX_ROWS = 5000;
const MAX_COLUMNS = 100;
const MAX_CELL_LENGTH = 32767;

export class ImportValidationError extends Error {}

function checkCell(text: string): string {
  if (text.length > MAX_CELL_LENGTH) {
    throw new ImportValidationError(`Komórka przekracza limit ${MAX_CELL_LENGTH} znaków`);
  }
  return text.trim();
}

/** Każda kolumna ma osobny klucz; identyczny nagłówek nie nadpisuje danych. */
function uniqueColumns(headers: string[]): string[] {
  if (!headers.length) throw new ImportValidationError("Brak kolumn w pliku");
  if (headers.length > MAX_COLUMNS) throw new ImportValidationError(`Limit kolumn wynosi ${MAX_COLUMNS}`);
  const used = new Set<string>();
  return headers.map((header, index) => {
    const base = checkCell(header) || `Kolumna ${index + 1}`;
    let name = base;
    let suffix = 2;
    while (used.has(name)) name = `${base} (${suffix++})`;
    used.add(name);
    return name;
  });
}

/** Wiele arkuszy wymaga jawnego wyboru; pierwszy odczyt zwraca ich nazwy. */
export async function parseWorkbook(buffer: Buffer, sheetName?: string): Promise<ParsedSheet> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new ImportValidationError("Nieprawidłowy lub uszkodzony plik .xlsx");
  }
  const sheetNames = workbook.worksheets.map((sheet) => sheet.name);
  if (!sheetNames.length) throw new ImportValidationError("Plik nie zawiera żadnego arkusza");
  if (!sheetName && sheetNames.length > 1) return { columns: [], rows: [], sheetNames };
  const sheet = sheetName ? workbook.worksheets.find((item) => item.name === sheetName) : workbook.worksheets[0];
  if (!sheet) throw new ImportValidationError("Wybrany arkusz nie istnieje w pliku");
  if (sheet.rowCount > MAX_ROWS + 1) throw new ImportValidationError(`Limit danych wynosi ${MAX_ROWS} wierszy`);
  if (sheet.columnCount > MAX_COLUMNS) throw new ImportValidationError(`Limit kolumn wynosi ${MAX_COLUMNS}`);

  const headerRow = sheet.getRow(1);
  const columns = uniqueColumns(Array.from({ length: sheet.columnCount }, (_, index) => cellText(headerRow.getCell(index + 1).value)));
  const rows: Record<string, string>[] = [];
  const rowNumbers: number[] = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const entries = columns.map((column, index) => [column, checkCell(cellText(row.getCell(index + 1).value))] as const);
    if (entries.some(([, value]) => value)) {
      rows.push(Object.fromEntries(entries));
      rowNumbers.push(rowNumber);
    }
  }
  return { columns, rows, rowNumbers, sheetNames, sheetName: sheet.name };
}

/** Wykrywa separator tylko w nagłówku, poza cytowanymi polami. */
function csvDelimiter(text: string): string {
  let quoted = false;
  let commas = 0;
  let semicolons = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') index += 1;
      else quoted = !quoted;
    } else if (!quoted) {
      if (char === "\r" || char === "\n") break;
      if (char === ",") commas += 1;
      if (char === ";") semicolons += 1;
    }
  }
  return semicolons > commas ? ";" : ",";
}

/**
 * Rygorystyczny CSV: bez konwersji telefonów na liczby i bez obcinania danych.
 * Własny mały automat pozwala odrzucić przekroczenie limitu już podczas odczytu;
 * czytnik CSV w używanym ExcelJS najpierw buduje cały arkusz w pamięci.
 */
export function parseCsv(buffer: Buffer): ParsedSheet {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new ImportValidationError("Plik CSV musi mieć kodowanie UTF-8");
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
    throw new ImportValidationError("Nieprawidłowe znaki sterujące w pliku CSV");
  }
  if (!text.trim()) throw new ImportValidationError("Brak danych w pliku CSV");
  const delimiter = csvDelimiter(text);
  let state: "start" | "plain" | "quoted" | "closed" = "start";
  let field = "";
  let record: string[] = [];
  let columns: string[] | undefined;
  let recordCount = 0;
  let line = 1;
  let recordLine = 1;
  const rows: Record<string, string>[] = [];
  const rowNumbers: number[] = [];
  const invalid = () => new ImportValidationError(`Nieprawidłowy format CSV, wiersz ${line}`);
  const finishField = () => {
    record.push(checkCell(field));
    if (record.length > MAX_COLUMNS) throw new ImportValidationError(`Limit kolumn wynosi ${MAX_COLUMNS}`);
    field = "";
    state = "start";
  };
  const finishRecord = () => {
    finishField();
    recordCount += 1;
    if (recordCount > MAX_ROWS + 1) throw new ImportValidationError(`Limit danych wynosi ${MAX_ROWS} wierszy`);
    if (!columns) columns = uniqueColumns(record);
    else if (record.length !== 1 || record[0] !== "") {
      if (record.length !== columns.length) throw new ImportValidationError(`Wiersz ${recordLine}: liczba pól CSV różni się od nagłówka`);
      if (record.some(Boolean)) {
        rows.push(Object.fromEntries(columns.map((column, index) => [column, record[index]])));
        rowNumbers.push(recordLine);
      }
    }
    record = [];
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (state === "quoted") {
      if (char === '"') {
        if (text[index + 1] === '"') { field += '"'; index += 1; }
        else state = "closed";
      } else {
        field += char;
        if (char === "\n" || (char === "\r" && text[index + 1] !== "\n")) line += 1;
      }
    } else if (char === delimiter) finishField();
    else if (char === "\r" || char === "\n") {
      finishRecord();
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      line += 1;
      recordLine = line;
    } else if (char === '"' && state === "start") state = "quoted";
    else {
      if (char === '"' || state === "closed") throw invalid();
      state = "plain";
      field += char;
    }
    if (field.length > MAX_CELL_LENGTH) throw new ImportValidationError(`Komórka przekracza limit ${MAX_CELL_LENGTH} znaków`);
  }
  if (state === "quoted") throw invalid();
  if (field || record.length || state === "closed") finishRecord();
  if (!columns) throw new ImportValidationError("Brak nagłówków w pliku CSV");
  return { columns, rows, rowNumbers };
}

function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    const rich = value as { richText?: { text: string }[]; text?: string; result?: unknown; formula?: string };
    if (Array.isArray(rich.richText)) return rich.richText.map((r) => r.text).join("");
    if (typeof rich.text === "string") return rich.text;
    if (rich.result !== undefined) return String(rich.result);
    if (rich.formula) return "";
  }
  return String(value);
}

/** Heurystyka: dopasowanie nagłówków do pól na podstawie nazw. */
export function suggestMapping(columns: string[]): ImportMapping {
  const mapping: ImportMapping = Object.fromEntries(columns.map((column) => [column, "ignore"]));
  for (const column of columns) {
    const normalized = foldDiacritics(column);
    if (/^(imie|imię)$|^first.?name$/.test(normalized)) mapping[column] = "firstName";
    else if (/^(nazwisko)$|^last.?name$/.test(normalized)) mapping[column] = "lastName";
    else if (/imie i nazwisko|nazwisko i imie|full.?name|pracownik/.test(normalized)) mapping[column] = "fullName";
    else if (/stanowisko|rola|position|funkcja/.test(normalized)) mapping[column] = "position";
    else if (/sklep|zaklad|lokalizacja|jednostka|store|region|oddzial/.test(normalized)) mapping[column] = "orgUnit";
    else if (/mail|e-?mail/.test(normalized)) mapping[column] = "email";
    else if (/telefon|phone|komorka|tel/.test(normalized)) mapping[column] = "phone";
    else if (/login|user|konto/.test(normalized)) mapping[column] = "ignore";
    else mapping[column] = "ignore";
  }
  return mapping;
}

function splitFullName(value: string): { firstName: string; lastName: string } {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: "", lastName: "" };
  if (parts.length === 1) return { firstName: parts[0], lastName: "" };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

export type ImportOptions = {
  mapping: ImportMapping;
  /** Nazwy jednostek z pliku → id istniejącej jednostki. */
  unitResolution?: Record<string, number>;
  /** Czy tworzyć nowe jednostki (typ sklep) dla nieznanych nazw. */
  createMissingUnits?: boolean;
};

/** Podgląd importu — bez zapisu do bazy. */
export function previewImport(db: Db, sheet: ParsedSheet, options: ImportOptions): ImportPreview {
  const units = listOrgUnits(db);
  const unitByName = new Map<string, number>();
  const unitIds = new Set(units.map((unit) => unit.id));
  for (const unit of units) unitByName.set(foldDiacritics(unit.name), unit.id);
  for (const id of Object.values(options.unitResolution ?? {})) {
    if (!unitIds.has(id)) throw new ImportValidationError("Wybrana jednostka nie istnieje");
  }
  const mappedFields = new Set<ImportColumnKey>();
  for (const [column, key] of Object.entries(options.mapping)) {
    if (!sheet.columns.includes(column) || !IMPORT_COLUMNS.some((item) => item.key === key)) {
      throw new ImportValidationError("Nieprawidłowe mapowanie kolumn");
    }
    if (key !== "ignore") {
      if (mappedFields.has(key)) throw new ImportValidationError("Jedno pole może być przypisane tylko do jednej kolumny");
      mappedFields.add(key);
    }
  }

  const seenWorkers = new Set<string>();
  const unknownUnits = new Set<string>();
  const rows: ImportPreviewRow[] = [];
  // Wiersze, które commit faktycznie zapisze przy onlyValid=true: bez błędów
  // i z rozpoznaną jednostką. Wiersz „uwaga" bez jednostki jest pomijany.
  let importable = 0;

  sheet.rows.forEach((raw, index) => {
    const values: Record<string, string> = {};
    for (const [column, key] of Object.entries(options.mapping)) {
      if (key === "ignore") continue;
      values[key] = raw[column] ?? "";
    }

    let firstName = values.firstName?.trim() ?? "";
    let lastName = values.lastName?.trim() ?? "";
    if (values.fullName && (!firstName || !lastName)) {
      const split = splitFullName(values.fullName);
      firstName = firstName || split.firstName;
      lastName = lastName || split.lastName;
    }

    const orgUnitName = values.orgUnit?.trim() || null;
    const messages: string[] = [];
    let status: ImportPreviewRow["status"] = "ok";

    if (!firstName) {
      messages.push("Brak imienia");
      status = "error";
    }
    if (!lastName) {
      messages.push("Brak nazwiska");
      status = "error";
    }

    let orgUnitId: number | null = null;
    if (orgUnitName) {
      const folded = foldDiacritics(orgUnitName);
      const resolved = (options.unitResolution && Object.hasOwn(options.unitResolution, orgUnitName)
        ? options.unitResolution[orgUnitName] : undefined) ?? unitByName.get(folded) ?? null;
      if (resolved) {
        orgUnitId = resolved;
      } else {
        unknownUnits.add(orgUnitName);
        messages.push(`Nieznana jednostka: ${orgUnitName}`);
        if (status === "ok") status = "warning";
      }
    } else {
      messages.push("Brak jednostki");
      if (status === "ok") status = "warning";
    }

    const willHaveUnit = orgUnitId !== null || (orgUnitName !== null && options.createMissingUnits === true);
    // SQLite NOCASE składa wyłącznie ASCII; zachowujemy tę samą regułę w pliku.
    const asciiLower = (value: string) => value.replace(/[A-Z]/g, (char) => char.toLowerCase());
    const identity = JSON.stringify([
      asciiLower(firstName), asciiLower(lastName),
      orgUnitId ?? (orgUnitName ? foldDiacritics(orgUnitName) : null),
    ]);
    if (status !== "error") {
      if (seenWorkers.has(identity) || (orgUnitId !== null && findDuplicateWorker(db, { firstName, lastName, orgUnitId }))) {
        messages.push("Pracownik już istnieje w tej jednostce lub powtarza się w pliku");
        status = "duplicate";
      } else if (willHaveUnit) seenWorkers.add(identity);
    }

    const email = values.email?.trim() || null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      messages.push("Nieprawidłowy adres e-mail");
      if (status === "ok") status = "warning";
    }

    // Liczy się to, co zrobi commit: status inny niż błąd/duplikat ORAZ jednostka
    // (rozpoznana albo do utworzenia, gdy createMissingUnits jest włączone).
    if (status !== "error" && status !== "duplicate" && willHaveUnit) {
      importable += 1;
    }

    rows.push({
      rowNumber: sheet.rowNumbers?.[index] ?? index + 2,
      values: raw,
      status,
      messages,
      normalized: {
        firstName,
        lastName,
        position: values.position?.trim() || null,
        email,
        phone: values.phone?.trim() || null,
        orgUnitName,
      },
    });
  });

  const summary = {
    total: rows.length,
    ok: rows.filter((r) => r.status === "ok").length,
    duplicate: rows.filter((r) => r.status === "duplicate").length,
    error: rows.filter((r) => r.status === "error").length,
    warning: rows.filter((r) => r.status === "warning").length,
  };

  return {
    columns: sheet.columns,
    suggestedMapping: suggestMapping(sheet.columns),
    rows,
    unknownUnits: [...unknownUnits],
    summary,
    importable,
  };
}

export type ImportResult = {
  created: number;
  skipped: number;
  errors: { rowNumber: number; message: string }[];
};

/**
 * Wykonuje import. `onlyValid` = pomiń wiersze z błędami zamiast przerywać całość.
 */
export function commitImport(
  db: Db,
  sheet: ParsedSheet,
  options: ImportOptions,
  actor: AuditActor,
  flags: { onlyValid: boolean; fileName: string },
): ImportResult {
  const preview = previewImport(db, sheet, options);
  const result: ImportResult = { created: 0, skipped: 0, errors: [] };

  const units = listOrgUnits(db);
  const unitByName = new Map<string, number>();
  for (const unit of units) unitByName.set(foldDiacritics(unit.name), unit.id);

  const run = db.transaction(() => {
    for (const row of preview.rows) {
      if (row.status === "error" && !flags.onlyValid) {
        throw new ImportValidationError(`Wiersz ${row.rowNumber}: ${row.messages.join("; ")}`);
      }
      if (row.status === "error" || row.status === "duplicate") {
        result.skipped += 1;
        if (row.status === "error") {
          result.errors.push({ rowNumber: row.rowNumber, message: row.messages.join("; ") });
        }
        continue;
      }
      if (!row.normalized) {
        result.skipped += 1;
        continue;
      }
      let orgUnitId: number | null = null;
      if (row.normalized.orgUnitName) {
        orgUnitId =
          (options.unitResolution && Object.hasOwn(options.unitResolution, row.normalized.orgUnitName)
            ? options.unitResolution[row.normalized.orgUnitName] : undefined) ??
          unitByName.get(foldDiacritics(row.normalized.orgUnitName)) ??
          null;
        if (!orgUnitId && options.createMissingUnits) {
          const created = createOrgUnit(db, {
            type: "sklep",
            name: row.normalized.orgUnitName,
            actor,
          });
          orgUnitId = created.id;
          unitByName.set(foldDiacritics(created.name), created.id);
        }
      }
      if (!orgUnitId) {
        result.skipped += 1;
        result.errors.push({ rowNumber: row.rowNumber, message: "Nieprzypisana jednostka" });
        if (!flags.onlyValid) throw new ImportValidationError(`Wiersz ${row.rowNumber}: nieprzypisana jednostka`);
        continue;
      }

      createWorker(
        db,
        {
          firstName: row.normalized.firstName,
          lastName: row.normalized.lastName,
          position: row.normalized.position,
          orgUnitId,
          email: row.normalized.email,
          phone: row.normalized.phone,
        },
        actor,
      );
      result.created += 1;
    }

    appendAudit(db, {
      action: "import.committed",
      actor,
      summary: `Import z pliku „${flags.fileName}": dodano ${result.created}, pominięto ${result.skipped}`,
      details: { fileName: flags.fileName, created: result.created, skipped: result.skipped },
    });
  });

  run();
  return result;
}
