/** Wspólna obsługa uploadu .xlsx i .csv dla podglądu i importu. */
import { NextResponse } from "next/server";
import { HttpError, requireEdit, requireUser } from "@/lib/auth/context";
import { appendAudit } from "@/lib/audit/log";
import {
  commitImport, IMPORT_COLUMNS, ImportValidationError, parseCsv, parseWorkbook, previewImport,
  type ImportMapping, type ParsedSheet,
} from "@/lib/domain/import";
import { handleApiError } from "@/lib/api";

const MAX_BYTES = 10 * 1024 * 1024;

export type Upload = {
  fileName: string;
  buffer: Buffer;
  sheetName?: string;
  mapping: ImportMapping | null;
  unitResolution: Record<string, number> | undefined;
  createMissingUnits: boolean;
  onlyValid: boolean;
};

function readObject(form: FormData, key: string): Record<string, unknown> | null {
  const raw = form.get(key);
  if (raw === null || raw === "") return null;
  if (typeof raw !== "string") throw new ImportValidationError(`Nieprawidłowa opcja: ${key}`);
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Zwracamy bezpieczny komunikat bez zawartości przesłanego JSON-a.
  }
  throw new ImportValidationError(`Nieprawidłowa opcja: ${key}`);
}

export async function readUpload(request: Request): Promise<Upload> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new ImportValidationError("Nieprawidłowy format przesłanego formularza");
  }
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Brak pliku", "validation");
  if (file.size > MAX_BYTES) throw new HttpError(400, "Plik jest za duży (limit 10 MB)", "validation");
  if (!file.size) throw new ImportValidationError("Plik jest pusty");
  if (!/\.(xlsx|csv)$/i.test(file.name)) {
    throw new HttpError(400, "Dozwolone są wyłącznie pliki .xlsx lub .csv", "validation");
  }

  const mappingObject = readObject(form, "mapping");
  if (mappingObject && Object.values(mappingObject).some((value) => !IMPORT_COLUMNS.some((column) => column.key === value))) {
    throw new ImportValidationError("Nieprawidłowe mapowanie kolumn");
  }
  const mapping = mappingObject as ImportMapping | null;
  const unitResolutionObject = readObject(form, "unitResolution");
  const unitResolution: Record<string, number> | undefined = unitResolutionObject ? Object.fromEntries(
    Object.entries(unitResolutionObject).filter(([, value]) => value !== "").map(([name, value]) => {
      // Formularz select wysyła tekst; API przyjmuje również identyfikator liczbowy.
      if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) {
        throw new ImportValidationError("Nieprawidłowy identyfikator jednostki");
      }
      const id = Number(value);
      if (!Number.isSafeInteger(id) || id <= 0) throw new ImportValidationError("Nieprawidłowy identyfikator jednostki");
      return [name, id];
    }),
  ) : undefined;
  const sheetName = form.get("sheetName");
  if (sheetName !== null && (typeof sheetName !== "string" || !sheetName || sheetName.length > 31)) {
    throw new ImportValidationError("Nieprawidłowy wybór arkusza");
  }
  if (file.name.toLowerCase().endsWith(".csv") && sheetName !== null) {
    throw new ImportValidationError("Plik CSV nie zawiera arkuszy do wyboru");
  }

  return {
    fileName: file.name,
    buffer: Buffer.from(await file.arrayBuffer()),
    sheetName: typeof sheetName === "string" ? sheetName : undefined,
    mapping,
    unitResolution,
    createMissingUnits: form.get("createMissingUnits") === "1",
    onlyValid: form.get("onlyValid") !== "0",
  };
}

async function parseUpload(upload: Upload): Promise<ParsedSheet> {
  return upload.fileName.toLowerCase().endsWith(".csv")
    ? parseCsv(upload.buffer)
    : parseWorkbook(upload.buffer, upload.sheetName);
}

function importError(error: unknown): NextResponse {
  return handleApiError(error instanceof ImportValidationError ? new HttpError(400, error.message, "validation") : error);
}

export async function handlePreview(request: Request): Promise<NextResponse> {
  try {
    const ctx = await requireUser({ write: true });
    requireEdit(ctx);
    const upload = await readUpload(request);
    const sheet = await parseUpload(upload);
    if (sheet.sheetNames && !sheet.sheetName) {
      return NextResponse.json({ phase: "sheets", sheetNames: sheet.sheetNames });
    }
    const preview = previewImport(ctx.db, sheet, {
      mapping: upload.mapping ?? {},
      unitResolution: upload.unitResolution,
      createMissingUnits: upload.createMissingUnits,
    });
    appendAudit(ctx.db, {
      action: "import.previewed",
      actor: { userId: ctx.user.id, name: ctx.user.display_name, ip: ctx.ip },
      summary: `Podgląd importu „${upload.fileName}": ${preview.summary.total} wierszy`,
      details: { fileName: upload.fileName, sheetName: sheet.sheetName ?? null, summary: preview.summary },
    });
    return NextResponse.json({
      phase: "preview",
      sheet: { name: sheet.sheetName, columns: sheet.columns, rowCount: sheet.rows.length },
      preview,
    });
  } catch (error) {
    return importError(error);
  }
}

export async function handleCommit(request: Request): Promise<NextResponse> {
  try {
    const ctx = await requireUser({ write: true });
    requireEdit(ctx);
    const upload = await readUpload(request);
    const sheet = await parseUpload(upload);
    if (sheet.sheetNames && !sheet.sheetName) throw new ImportValidationError("Wybierz arkusz do importu");
    const mapped = Object.values(upload.mapping ?? {});
    if (!mapped.includes("fullName") && (!mapped.includes("firstName") || !mapped.includes("lastName"))) {
      throw new ImportValidationError("Wskaż kolumny imienia i nazwiska");
    }
    const result = commitImport(
      ctx.db,
      sheet,
      {
        mapping: upload.mapping ?? {},
        unitResolution: upload.unitResolution,
        createMissingUnits: upload.createMissingUnits,
      },
      { userId: ctx.user.id, name: ctx.user.display_name, ip: ctx.ip },
      { onlyValid: upload.onlyValid, fileName: upload.fileName },
    );
    return NextResponse.json({ phase: "commit", result });
  } catch (error) {
    return importError(error);
  }
}
