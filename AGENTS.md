# AGENTS.md — userbase

> Dokument przekazania projektu. Jeśli wracasz do tego repo po przerwie (lub przejmuje
> je inny agent), **przeczytaj tę stronę w całości** — zawiera stan faktyczny, nie plany.

## 1. Co to jest

Wewnętrzna baza pracowników i ich dostępów dla działu IT piekarni. Zastępuje pięć
niezależnych systemów (chipy, Axel, bClient, dostęp zdalny, monitoring) jednym
miejscem z szyfrowaniem, pełnym audytem i archiwum.

**Użytkownicy:** wyłącznie dział IT — twardy limit **5 aktywnych kont**.
**Role:** `admin` (wszystko), `operator` (edycja danych, bez administracji kontami),
`audytor` (tylko odczyt + audyt i eksport).

Dokument projektowy z uzasadnieniami:
[`docs/superpowers/specs/2026-11-25-userbase-design.md`](docs/superpowers/specs/2026-11-25-userbase-design.md).
Sekcja 19 tego dokumentu opisuje stan implementacji i znalezione defekty.

## 2. Stack

| Element | Wersja | Uwagi |
| --- | --- | --- |
| Next.js | 16.4.6 | App Router, Turbopack, `output: "standalone"` |
| React | 19.3.0 | `"use client"` tylko tam, gdzie potrzebna interaktywność |
| TypeScript | 5.x | `strict: true` |
| Tailwind CSS | 4.3.3 | przez `@tailwindcss/turbopack`, style w `src/styles/design.css` |
| SQLite | better-sqlite3 13.2.0 | **synchroniczny** — patrz pułapki w §10 |
| Argon2id | `@node-rs/argon2` 2.x | prebuild, bez kompilacji w obrazie |
| Testy | Vitest 5 (jednostkowe/integracyjne) + Playwright 1.65 (E2E) | |
| Runtime | Node 24 (bookworm-slim), obraz trzyetapowy | użytkownik `userbase` (uid 10001) |

Projekt jest ESM (`"type": "module"`). Skrypty operacyjne w `scripts/` są **CJS**
(`.cjs`), bo działają bez etapu budowania.

## 3. Szybki start (lokalnie)

```bash
npm ci

# Klucz główny (KEK) — 32 bajty base64. Bez niego aplikacja nie odszyfruje sekretów.
export USERBASE_KEK=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")
export USERBASE_DB_PATH=./data/userbase.db

node scripts/db-init.cjs        # migracje + konto admina (hasło w logu, wymuszona zmiana)
npm run dev                     # http://localhost:3000
```

W trybie deweloperskim cookie nie ma flagi `Secure` (HTTP). W produkcji `COOKIE_SECURE=1`
jest ustawiane przez `docker-compose.yml`.

## 4. Polecenia

| Polecenie | Co robi |
| --- | --- |
| `npm run dev` | Serwer deweloperski |
| `npm run build` | Build produkcyjny (standalone) |
| `npm start` | Uruchomienie zbudowanej aplikacji |
| `npm test` | Testy Vitest (265 testów) |
| `npm run e2e` | Playwright (90 testów: 80 funkcjonalnych + 10 wizualnych) — **wymaga `npm run build`** |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint (0 błędów i 0 ostrzeżeń); kontrola ścisła: `npm run lint -- --max-warnings 0` |
| `npm run db:init` | Migracje + bootstrap admina |
| `npm run backup` | Kopia zapasowa (`VACUUM INTO` + AES-256-GCM) |
| `npm run restore <plik>` | Odtworzenie kopii |
| `npm run restore:check [katalog-lub-kopia]` | Próba odtworzenia najnowszej kopii do prywatnego katalogu tymczasowego; domyślnie `USERBASE_BACKUP_DIR` |
| `npm run key:rotate-kek` | Rotacja klucza głównego (przepakowuje DEK-i) |
| `npm run cli -- <polecenie>` | Operacje administracyjne: `status`, `audit:verify`, `user:list`, `user:add`, `user:reset`, `worker:purge <id> --yes`, `units:import <plik.csv>`, `rekey:dek` |

**Kolejność weryfikacji przed uznaniem pracy za skończoną:**
`npm run typecheck` → `npm test` → `npm run build` → `npm run e2e` → `npm run lint`.

## 5. Architektura

```
src/
  app/                     # App Router: strony + route handlery API
    api/…                  # wszystkie endpointy (force-dynamic, brak cache)
    (strony: /, /login, /pracownicy/[id], /import, /audyt, /administracja, /konto)
  components/              # komponenty klienckie ("use client")
  db/
    index.ts               # połączenie + migracje (PRAGMA user_version)
    keys.ts                # zarządzanie wersjami kluczy (crypto_keys)
    migrations/*.sql       # 001–005: schemat, kategorie, reauth, format chipa, rate limit
  lib/
    api.ts                 # mapowanie błędów → odpowiedzi HTTP
    auth/                  # context (requireUser/requireEdit/requireAdmin), sesje, TOTP, rate limit
    audit/                 # chain (hash), log (zapis/odczyt), labels (etykiety PL)
    crypto/                # envelope (AES-256-GCM), password (Argon2id), password-gen, totp
    domain/                # workers, org, import, types — logika biznesowa
    import-handler.ts      # upload .xlsx/.csv, wybór arkusza, walidacja preview/commit
scripts/                   # db-init, backup, restore, rotate-kek, deploy-init, cli (CJS)
e2e/                       # Playwright: seed.mjs, server.mjs (TLS), fixtures, helpers, *.spec.ts
tests/                     # Vitest: unit + integracyjne (API na prawdziwej bazie w pamięci/pliku)
deploy/                    # Caddyfile, .env.example, secrets/ (klucze poza repo)
```

### Przepływ żądania

1. `src/proxy.ts` generuje dla każdej strony nonce CSP, przekazuje je w nagłówku
   `Content-Security-Policy` i request header `x-nonce`; Next.js automatycznie dodaje
   nonce do skryptów renderowanych po stronie serwera.
2. `next.config.ts` dokłada pozostałe nagłówki bezpieczeństwa (HSTS,
   `X-Frame-Options` i pozostałe).
3. Route handler woła `requireUser({ write: true })` z `src/lib/auth/context.ts`.
4. `requireUser` czyta cookie `ub_session`, haszuje token SHA-256 i szuka sesji;
   odrzuca sesje wygasłe (idle 30 min / absolute 12 h) i `pending_2fa`.
5. Dla żądań zapisu `requireUser({ write: true })` weryfikuje hash nagłówka
   `X-CSRF-Token` względem `sessions.csrf_hash`; klient odczytuje token z `ub_csrf`.
6. Logika domenowa w `src/lib/domain/*` działa na `better-sqlite3` **synchronicznie**.
7. Każda zmiana dopisuje `appendAudit(...)` — najlepiej w tej samej transakcji.

### Import pracowników

- `.xlsx`: jeden arkusz jest wybierany automatycznie; przy wielu pierwsze wywołanie
  preview zwraca `{ phase: "sheets", sheetNames }`. Kolejne żądania multipart
  (preview i commit) muszą przekazywać wybrane `sheetName`.
- `.csv`: UTF-8/BOM, automatyczny przecinek lub średnik, cytowanie i pola wielowierszowe;
  wartości pozostają tekstem. `sheetName` przy CSV jest błędem walidacji.
- Limity: 10 MB, 5000 wierszy danych, 100 kolumn, 32767 znaków komórki; bez cichego
  obcinania. Wadliwe pliki, mapowanie, JSON i jednostki zwracają 400.
- Podgląd uwzględnia duplikaty w pliku, a `onlyValid=false` wycofuje całość po błędzie.
  Parser zachowuje numery wierszy źródłowych. ExcelJS wczytuje cały XLSX do pamięci
  przed kontrolą limitów arkusza — limit uploadu nie jest limitem rozpakowanego XML.

## 6. Model bezpieczeństwa

- **Szyfrowanie kopertowe** — każde pole sekretne szyfrowane osobno AES-256-GCM,
  z losowym IV i DEK aktywnej wersji. DEK jest współdzielony przez pola danej wersji,
  a nie generowany dla każdego sekretu. Wersjonowane DEK-i są opakowane kluczem
  głównym (KEK) w tabeli `crypto_keys`. KEK pochodzi z `USERBASE_KEK` (base64, 32 B)
  albo `USERBASE_KEK_FILE` (Docker secrets).
  Format payloadu: `v1.<iv_b64>.<tag_b64>.<ct_b64>`; `v1` oznacza format, nie wersję DEK.
- **AAD per pole** — `access:<workerId>:<accessId>:<fieldKey>` / `app_user:<id>:totp`,
  więc podmiana zaszyfrowanej wartości między rekordami jest wykrywalna.
- **Hasła aplikacji** — Argon2id (`m=65536, t=3, p=1`).
- **2FA** — TOTP i jednorazowe kody odzyskiwania. Włączenie w „Moje konto” jest
  dobrowolne dla każdej roli; po włączeniu kod jest wymagany przy logowaniu.
  Pierwotna specyfikacja zakładała wymuszony onboarding admina/operatora, ale
  obecna implementacja go nie ma — nie traktuj opisu projektu jako działającej bramki.
- **Sesje** — token losowy, w bazie tylko SHA-256. HttpOnly, `SameSite=Lax`,
  `Secure` w produkcji. Osobny token CSRF, którego hash jest związany z sesją;
  żądanie zapisu musi przesłać go w nagłówku `X-CSRF-Token`.
- **Step-up reauth** — podejrzenie sekretu wymaga ponownego hasła w oknie 5 min
  (`sessions.reauth_at`).
- **Blokada konta** — 5 nieudanych prób → 15 min (licznik w bazie, przeżywa restart),
  plus trwały rate limit per IP (10/5 min) i per konto (5/15 min) w SQLite.
  Tabela `rate_limit_buckets` jest wspólna dla procesów korzystających z tego samego
  pliku bazy. Liczniki mają stałe okna od pierwszej próby, atomową aktualizację
  w transakcji `IMMEDIATE`, hashowane klucze i usuwanie wygasłych wpisów przy próbach.
  Limity TOTP, reauth i reveal korzystają z tego samego mechanizmu. SQLite WAL wymaga
  lokalnego systemu plików; nie jest to wsparcie klastra na wielu hostach.
- **Audyt append-only** — `SHA-256(prev_hash || canonicalJson(payload))`; triggery
  blokują `UPDATE`/`DELETE` na `audit_events`. Weryfikacja: `GET /api/audit/verify`.
- **Historia zmian** nie przechowuje wartości sekretów (redakcja) — inaczej byłaby
  drugą kopią haseł.

**Nie loguj nigdy:** wartości sekretów, haseł, sekretów TOTP, kodów odzyskiwania, KEK.

## 7. Baza danych

Migracje: `src/db/migrations/NNN_nazwa.sql`, stosowane po numerze, w transakcji,
przy pierwszym połączeniu. Wersja schematu = `PRAGMA user_version`.

| Wersja | Zakres |
| --- | --- |
| 1 | Tabele: `app_users`, `sessions`, `workers`, `org_units`, `access_categories`, `accesses`, `access_fields`, `audit_events`, `record_history`, `crypto_keys`, `app_user_secrets` |
| 2 | 7 kategorii systemowych + „inne”, z definicjami pól (JSON w `field_schema`) |
| 3 | `sessions.reauth_at` (okno step-up) |
| 4 | Format numeru chipa: zapis dziesiętny lub szesnastkowy |
| 5 | `rate_limit_buckets` — trwałe liczniki prób z indeksem czasu wygaśnięcia |

**Dodając migrację:** nowy plik z kolejnym numerem, nigdy nie edytuj istniejących
(na produkcji już je zastosowano). Migracja musi być idempotentna w granicach
transakcji — jeśli padnie, `user_version` nie zostanie podniesione.

## 8. API (route handlery)

| Ścieżka | Metody | Rola |
| --- | --- | --- |
| `/api/auth/login`, `/api/auth/2fa`, `/api/auth/logout`, `/api/auth/reauth`, `/api/auth/me` | POST/GET | publiczne / sesja |
| `/api/workers`, `/api/workers/[id]`, `/api/workers/[id]/[action]` | GET/POST/PATCH | operator+ |
| `/api/workers/[id]/accesses`, `/api/workers/[id]/export`, `/api/workers/[id]/history` | GET/POST/DELETE | operator+ / audytor (export) |
| `/api/accesses/[id]/reveal`, `/api/accesses/[id]/copied` | POST | operator+ (reveal z reauth) |
| `/api/import/preview`, `/api/import/commit` | POST (multipart) | operator+ |
| `/api/audit`, `/api/audit/verify`, `/api/audit/export` | GET | audytor+ |
| `/api/admin/users`, `/api/admin/users/[id]` | GET/POST/PATCH | admin |
| `/api/admin/org-units`, `/api/admin/categories/[id]` | GET/POST/PATCH | admin |
| `/api/account/password`, `/api/account/2fa` | POST/DELETE | zalogowany |
| `/api/catalog`, `/api/generator`, `/api/health` | GET | sesja / publiczne |

Wszystkie handlery zwracają błędy przez `handleApiError` z `{ error, code }`.

## 9. Konwencje kodu

- **Język:** identyfikatory po angielsku, komunikaty dla użytkownika i komentarze
  po polsku. Komentarz wyjaśnia **dlaczego**, nie „co robi linijka".
- **Typy domenowe** w `src/lib/domain/types.ts`; brak `any` w nowym kodzie.
- **Komponenty** — domyślnie serwerowe; `"use client"` tylko przy stanie/eventach.
- **Stylowanie** — klasy `ub-*` (`ub-card`, `ub-btn`, `ub-input`, `ub-chip`) i zmienne
  CSS. `--ub-accent-text` oznacza tekst akcentowy, `--ub-accent` tło przycisku;
  `--ub-btn-primary-text` dobiera jasny tekst do ciemnego bursztynu w motywie jasnym.
  `--ub-text-dim` ma kontrast ≥ 4.5:1 na pięciu podstawowych tłach obu motywów.
  Nie dodawaj nowych kolorów poza paletą w `design.css`.
- **Brak `await` w transakcjach** `better-sqlite3` — patrz §10.
- **Stan okien** — `CommandPalette` i `ReauthDialog` montują zawartość ze stanem
  wyłącznie przy otwarciu, więc zamknięcie usuwa zapytanie/hasło/błąd. Efekty służą
  do focusu, nasłuchu i żądań; reset nie wymaga `setState` w efekcie. Motyw korzysta
  z `useSyncExternalStore` dla `localStorage`, ze snapshotem `dark` dla SSR/hydratacji;
  zdarzenie `ub-theme-change` synchronizuje bieżącą kartę, `storage` pozostałe karty.
  Nie obniżaj reguły `react-hooks/set-state-in-effect` z domyślnego błędu.
- Każda nowa akcja audytu musi dostać etykietę w `src/lib/audit/labels.ts`
  (pilnuje tego `tests/audit/labels.test.ts`).

## 10. Pułapki (na tym projekcie już się zdarzyły)

1. **`better-sqlite3` jest synchroniczny.** `db.transaction(() => { ... })` nie może
   zawierać `await` — callback musi być w całości synchroniczny. Hashowanie hasła
   (Argon2) jest asynchroniczne, więc robi się je **przed** transakcją.
2. **Migracje czytają katalog dynamicznie** — Next tracer ostrzega o „tracing whole
   project". Ostrzeżenie jest znane i nieszkodliwe; nie „naprawiaj" go, zmieniając
   ścieżki na statyczne (migracje muszą być odkrywane po nazwie pliku).
3. **Cookie `Secure` + HTTP = brak ciasteczka.** Chromium odrzuca `Secure` cookies po
   HTTP nawet na `127.0.0.1`. Dlatego E2E terminuje TLS (`e2e/server.mjs`).
4. **`playwright` `selectOption` nie przyjmuje regeksów** — tylko dokładne wartości
   lub `{ label: "..." }` z literałem.
5. **`getByRole(...name)` dopasowuje podciągi bez `exact: true`** — główne źródło
   błędów strict mode. Zawężaj do konkretnego kontenera (`.ub-card`, `tbody tr`).
6. **`browser.newContext()` nie dziedziczy nagłówków** z konfiguracji testu — nowy
   kontekst trafia do wspólnego koszyka rate limitu. Używaj `newClientContext()`.
7. **Testy E2E dzielą jedną bazę i działają na jednym workerze.** Test, który zmienia
   stan (wyłącza konto, zmienia hasło, włącza 2FA), **musi** go przywrócić — inaczej
   kaskadowo psuje kolejne testy. Wzorce: `restoreAccounts()`, dedykowane konta
   (`blokada`), własne konteksty z osobnym IP.
8. **Nagłówki HTTP to ByteString (0–255).** Polskich znaków nie da się wstawić do
   nagłówka — `contentDisposition()` w `src/lib/http.ts` używa ASCII `filename`
   + RFC 5987 `filename*`.
9. **React nie renderuje obiektów.** `errors: {rowNumber, message}[]` renderowane jako
   `{message}` wywala całą stronę na 500 (zdarzyło się przy imporcie — patrz §12).

10. **Szerokość strony nie wykrywa przewijania wewnątrz karty.** Długie nazwisko
    rozszerza tabelę z `table-auto`, nawet jeśli rodzic ma `overflow-x-auto` i strona
    mieści się w ekranie. Lista pracowników używa `table-fixed` poniżej `sm`, osobnej
    szerokości kolumny dostępów i skracania nazwy; regresja mierzy kartę, nie tylko root.

11. **`process.exit()` nie uruchamia bloków `finally`.** Sprawdzone eksperymentem.
    Skrypt, który kończy proces przez `lib.fail()` wewnątrz `try`, **nie posprząta**
    katalogu tymczasowego — a w `restore.cjs` ten katalog zawiera odszyfrowaną bazę
    ze wszystkimi sekretami. Dlatego oczekiwane błędy rzucamy (`lib.abort()` →
    `ScriptError`) i obsługujemy je w jednym `catch` na końcu `main`. `lib.fail()`
    zostaje tylko dla błędów, po których nie ma czego sprzątać.

12. **Znacznik czasu w nazwach plików kopii musi mieć milisekundy.** Wersja z sekundami
    (`slice(0, 19)`) powodowała, że druga kopia w tej samej sekundzie nadpisywała
    pierwszą — cicha utrata kopii. Dodatkowo `VACUUM INTO` odmawia zapisu do
    istniejącego pliku, więc kolizja dawała albo błąd, albo (przy szyfrowaniu) ciche
    nadpisanie. `lib.uniqueBase()` dokłada `-2`, `-3`… i sprawdza oba warianty końcówki
    (`.db` i `.db.enc`) naraz.

13. **`VACUUM INTO` daje plik kompletny — bez `-wal`.** Sprawdzone: snapshot nie ma
    sidecara, a wiersze, które przed kopią żyły w WAL-u aplikacji, są w środku.
    Nie trzeba (i nie wolno) dociągać `-wal`/`-shm` do kopii; kopiowanie samego `.db`
    **po** `VACUUM INTO` jest poprawne.

14. **Czysty build Dockera wymaga toolchainu.** `npm ci` dla `better-sqlite3` 13.2.0
    uruchamia `node-gyp`; nie zakładaj dostępności prebuilda. Etap `deps` instaluje
    `python3`, `make` i `g++`; oddzielny etap runtime dostaje gotowe moduły i nie zawiera
    tych narzędzi. Sam lokalny `next build` na istniejącym `node_modules` tego nie sprawdza.

## 11. Testy

### Vitest (`tests/`)

- `tests/setup.ts` przygotowuje tymczasową bazę i klucz KEK dla każdego pliku.
- Integracyjne testy API wołają handlery bezpośrednio (bez serwera HTTP).
- Nowa funkcja = nowy test; poprawka błędu = test regresyjny.
- `tests/ops/backup-restore.test.ts` — testy skryptów operacyjnych. Uruchamiają
  `scripts/*.cjs` jako **osobne procesy** (`spawnSync`), bo tak działają na produkcji:
  własny `process.env`, własne `process.exit()`, własne pliki tymczasowe. Importowanie
  ich do procesu Vitest fałszywałoby obraz. Każdy test ma własny katalog tymczasowy
  i losowane klucze. Zakres: round-trip z odszyfrowaniem sekretu, kopie w tej samej
  milisekundzie, retencja, zły klucz backupu, zły KEK, uszkodzony plik, brak wycieku
  jawnych danych do `.enc` i do katalogu tymczasowego.

### Playwright (`e2e/`)

- `e2e/seed.mjs` — deterministyczny seed: 5 kont, jednostki (3 regiony, 6 zakładów,
  2 sklepy, biuro), 1 pracownik z dostępem i sekretem `tajne-haslo-axel-123`.
- `e2e/server.mjs` — kopiuje `.next/static` do standalone i stawia TLS (porty 3443/3444).
- `e2e/fixtures.ts` — unikalny `x-e2e-client-ip` per test (izolacja rate limitu).
- `e2e/helpers.ts` — `login`, `loginWithTotp`, `apiLogin`, `buildXlsx`, `unique`,
  `restoreAccounts`, `newClientContext`.
- `e2e/09-ui-state.spec.ts` — komunikat wygasłej sesji, reset i obsługa palety
  klawiaturą, czyszczenie wyników wyszukiwania oraz zmiana motywu z odświeżeniem.
  `e2e/03-workers.spec.ts` sprawdza też czyszczenie hasła/błędu po zamknięciu reauth
  przyciskiem i klawiszem Escape.
- `e2e/99-visual.spec.ts` — 10 widoków, syntetyczne dane demonstracyjne dodawane przez API;
  zrzuty w `e2e/.visual/` (ignorowane). Uruchom osobno przez
  `npx playwright test e2e/99-visual.spec.ts`, aby nie pokazywać danych z testów funkcjonalnych.
  Testy mierzą kontrast awatara (≥ 4.5:1), szerokość strony i osobno mobilnej karty tabeli
  z długim nazwiskiem. Zielony test nie zastępuje obejrzenia zrzutów.
- `e2e/01-smoke.spec.ts` weryfikuje również nonce CSP: nonce jest unikalny dla
  odpowiedzi i zgodny z nonce skryptów renderowanych przez Next.
- Uruchamiaj `npm run build` przed `npm run e2e` — testy idą przeciw buildowi.
- GitHub Actions (`.github/workflows/ci.yml`) uruchamia na push i pull request
  kolejno: `npm run typecheck`, `npm test`, `npm run build`, Playwright Chromium
  z zależnościami systemowymi, `npm run e2e` i `npm run lint`. Dopiero po przejściu
  tych kontroli osobny job buduje obraz Docker. Workflow ma tylko uprawnienie
  `contents: read`; testowe sekrety są deterministyczne i lokalne dla E2E.

## 12. Znalezione defekty (nie powtarzaj tych błędów)

| Defekt | Objaw | Przyczyna |
| --- | --- | --- |
| Blokada konta z hasłem startowym | 403 `Nieprawidłowy token CSRF` na zawsze | formularz zmiany hasła nie wysyłał `X-CSRF-Token` |
| Fałszywy licznik importu | przycisk pokazywał inną liczbę niż baza | licznik z `summary.ok` zamiast serwerowego `importable` |
| Biały ekran po imporcie | strona 500 **po** udanym imporcie | `errors` typowane jako `string[]`, serwer zwraca obiekty |
| Surowy slug w audycie | `backup.created` zamiast „Kopia zapasowa" | brak 7 etykiet |
| Brak resetu 2FA | osoba bez telefonu odcięta na stałe | brak endpointu i przycisku |
| Kopie nadpisywały się w tej samej sekundzie | z 3 kopii zostawała 1, bez żadnego błędu | znacznik czasu do sekund, brak unikalizacji nazwy |
| Kopie szyfrowane nigdy nie były weryfikowane | `backup` raportował sukces, ale plik `.enc` nie był sprawdzony | weryfikacja tylko w gałęzi bez szyfrowania — czyli nigdy na produkcji |
| Odszyfrowana baza zostawała po nieudanym restore | jawny plik z sekretami obok kopii | `lib.fail()` → `process.exit()` pomija `finally` |

## 13. Wdrożenie

```bash
cp deploy/.env.example deploy/.env       # ustaw USERBASE_HOST
node scripts/deploy-init.cjs             # generuje deploy/secrets/{kek,backup_key}
docker compose --env-file deploy/.env up -d --build
docker compose --env-file deploy/.env exec app node scripts/db-init.cjs
```

- `app` — Next standalone, port 3000 tylko na `127.0.0.1` (ruchu nie wystawiamy wprost).
- `backup` — ten sam obraz, kopia co 6 h, retencja `USERBASE_BACKUP_KEEP` (domyślnie 14).
- `restore-check` — ten sam obraz, bez dostępu do wolumenu `/data` i bez sieci. Przy
  starcie i potem co `USERBASE_RESTORE_CHECK_INTERVAL` (domyślnie 604800 s = 7 dni)
  odtwarza najnowszą kopię do prywatnego katalogu tymczasowego i porównuje liczniki.
  Wolumen kopii jest montowany tylko do odczytu. Po błędzie ponawia po godzinie
  i przechodzi w stan `unhealthy` — wymaga monitorowania `docker compose ps`/logów.
- `caddy` — reverse proxy z automatycznym TLS (Let's Encrypt), porty 80/443.

**Sekrety** leżą w plikach (`deploy/secrets/`), nie w zmiennych środowiskowych —
nie trafiają do `docker inspect` ani historii powłoki. `deploy/secrets/.gitignore`
blokuje ich commitowanie.

**Odtworzenie po awarii:** `npm run restore -- <plik>`. Restore weryfikuje po kolei:
odszyfrowanie kluczem backupowym → `PRAGMA integrity_check` → łańcuch audytu →
odszyfrowanie DEK bieżącym KEK. Jeśli którykolwiek krok padnie, nie nadpisuje bazy.
Kopia zaszyfrowana jest odszyfrowywana do katalogu tymczasowego usuwanego **także przy
błędzie** — odszyfrowana baza zawiera wszystkie sekrety i nie może zostać na dysku.

**Kopie są weryfikowane przy tworzeniu** — także zaszyfrowane (odszyfrowanie do
katalogu tymczasowego i pełna weryfikacja). Publikacja następuje dopiero po
weryfikacji: plik powstaje w prywatnym katalogu staging na tym samym wolumenie,
a do nazwy docelowej trafia atomowym `linkSync` (kolizja nazwy → kolejny sufiks,
bez nadpisywania). Dzięki temu checker nie zobaczy częściowo zapisanego `.enc`.
Log `backup` musi zawierać
`Kopia zaszyfrowana: integralność OK, audyt OK (N wpisów), DEK vX`. Nazwy plików mają
znacznik z milisekundami i sufiks `-2`, `-3` przy kolizji — dwie kopie w tej samej
sekundzie nie nadpisują się (wcześniej tak było: druga kopia cicho zastępowała pierwszą).

**Zweryfikowane w praktyce (2026-11-25):** `db:init` → `backup` → `restore` → `rekey:dek`
na czystej bazie; restore potwierdził integralność SQLite, łańcuch audytu i DEK,
a po rotacji łańcuch pozostał poprawny. `docker compose config` zwraca 0.
Cykl backup → restore jest **zautomatyzowany** w `tests/ops/backup-restore.test.ts`
(28 testów: round-trip z sekretem, kopie w tej samej milisekundzie, retencja,
zły klucz backupu, zły KEK, uszkodzony plik, brak wycieku jawnych danych,
atomowa publikacja oraz okresowy `restore-check` z pełnym odszyfrowaniem
wszystkich sekretów i porównaniem liczników).

`restore-check` nigdy nie otwiera bazy aplikacji: sprawdza, czy wskazany plik nie
jest tym samym inode, odrzuca dowiązania symboliczne i sidecary `-wal`/`-shm`,
kopiuje wejście przez jeden deskryptor z `O_NOFOLLOW`, pracuje w katalogu `0700`
z umask `077`, a `restore.cjs` uruchamia z `USERBASE_DB_PATH` wskazującym wyłącznie
plik tymczasowy. Odtworzona baza jest ponownie weryfikowana (integralność, klucze
obce, łańcuch audytu, wszystkie wersje DEK i wszystkie szyfrogramy), a schemat
i liczniki tabel są porównywane ze snapshotem. Katalog tymczasowy jest usuwany
w `finally`, także po błędzie; logi nie zawierają treści wyjątków z kopii.

**Ograniczenia:** jeśli retencja usunie wybraną kopię tuż przed otwarciem, próba
zakończy się bezpiecznym błędem i zostanie ponowiona po godzinie. Publikacja wymaga
systemu plików obsługującego hard linki. Brak zewnętrznych alertów — trzeba
monitorować healthcheck usługi.

## 14. Stan bieżący i następne kroki

**v1 jest kompletne:** 265 testów jednostkowych/integracyjnych, 80 funkcjonalnych E2E
+ 10 wizualnych, `tsc --noEmit` bez błędów, `next build` przechodzi, ESLint 0 błędów
i 0 ostrzeżeń (także z `--max-warnings 0`). Weryfikacja 2026-12-07 potwierdziła te wyniki oraz
`docker compose config` i build obrazu. W izolowanym kontenerze (bez sieci,
rootfs tylko do odczytu, dane wyłącznie w `/tmp`) sprawdzono `db-init` → `backup` →
`restore-check` oraz odpowiedź `/api/health`; runtime działa z UID 10001 i bez toolchainu.

W v1.1 (2026-12-04) domknięto wcześniejsze zaległości:

1. **Rate limit trwały** — liczniki przeniesione z pamięci procesu do SQLite
   (migracja 005), wspólne dla procesów używających tego samego pliku bazy.
2. **Import CSV i wielu arkuszy** — CSV UTF-8 z automatycznym separatorem oraz jawny
   wybór jednego arkusza XLSX; limity danych zgłaszane jako błąd zamiast obcinania.
3. **Stronicowanie audytu** — pełny dostęp do starszych zdarzeń, globalne wyszukiwanie
   i eksport całego filtrowanego zbioru.
4. **Okresowy test odtworzenia** — usługa `restore-check` w Compose plus atomowa
   publikacja zweryfikowanych kopii.

Pozostałe ograniczenia środowiskowe i architektoniczne opisuje §19.7 specyfikacji.
Nadal nierozwiązane (poza zakresem v1): replikacja/klaster na wielu hostach,
wsparcie LDAP/SSO, portal pracownika.

## 15. Zasady pracy nad tym projektem

- **Najpierw test, potem kod** — dla każdej zmiany produktowej.
- **Nie osłabiaj testów**, żeby uzyskać zielony wynik. Jeśli test jest zły, popraw test
  i wyjaśnij dlaczego w komentarzu.
- **Nie deklaruj sukcesu bez uruchomienia** poleceń z §4.
- **Aktualizuj ten plik**, gdy zmienia się architektura, zależności, procedury,
  schemat bazy albo pojawiają się nowe pułapki.
- **Nie commituj sekretów** i nie wypisuj ich w logach.
