# Sekrety wdrożenia

Ten katalog zawiera klucze kryptograficzne. **Nigdy nie commituj ich do repozytorium.**

## Pliki

| Plik | Przeznaczenie |
|------|---------------|
| `kek` | Klucz główny (KEK) — 32 bajty w base64. Bez niego nie można odszyfrować sekretów; metadane SQLite pozostają jawne. |
| `backup_key` | Klucz szyfrowania kopii zapasowych — 32 bajty w base64. |

## Generowanie

Z katalogu głównego repozytorium:

```bash
node scripts/deploy-init.cjs
```

Skrypt tworzy brakujące klucze z uprawnieniami `0600` i pomija istniejące pliki.
Nie generuj nowych kluczy przez przekierowanie `>` na istniejące pliki — nadpisanie
KEK odcina dostęp do dotychczasowych sekretów. Rotację wykonuj dedykowanym
`npm run key:rotate-kek`, z kopią dotychczasowego klucza w sejfie.

## Przechowywanie

Oba klucze trafiają do sejfu (1Password, Bitwarden, Vault) **poza serwerem**.
Kopia zapasowa bez klucza `backup_key` jest bezużyteczna — klucz musi być
dostępny nawet w scenariuszu „serwer spłonął”.

**Utrata `kek` = utrata wszystkich haseł w bazie.** Hasła kont aplikacji
są hashowane Argon2id (nieodwracalne), ale sekrety dostępów są szyfrowane
AES-256-GCM kluczem danych opakowanym przez KEK.
