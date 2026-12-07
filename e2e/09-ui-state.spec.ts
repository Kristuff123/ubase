import { expect, test } from "./fixtures";
import { ACCOUNTS, login } from "./helpers";

test.describe("stan interfejsu", () => {
  test("komunikat wygasłej sesji ustępuje błędowi logowania", async ({ page }) => {
    await page.goto("/login?expired=1");
    const expired = page.getByText("Sesja wygasła — zaloguj się ponownie.");
    await expect(expired).toBeVisible();
    await page.getByLabel("Login").fill(ACCOUNTS.admin.username);
    await page.getByLabel("Hasło", { exact: true }).fill("niepoprawne-haslo");
    await page.getByRole("button", { name: "Zaloguj się" }).click();
    await expect(page.getByText("Nieprawidłowy login lub hasło")).toBeVisible();
    await expect(expired).toHaveCount(0);
  });

  test("paleta resetuje zapytanie i zaznaczenie po ponownym otwarciu", async ({ page }) => {
    await login(page, "admin");
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "Szukaj i przejdź" });
    const search = dialog.getByRole("textbox", { name: "Szukaj", exact: true });
    await expect(search).toBeFocused();
    await search.fill("konto");
    await expect(dialog.getByRole("button", { name: "Moje konto" })).toBeVisible();
    await search.press("Escape");
    await expect(dialog).toHaveCount(0);

    await page.keyboard.press("/");
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await search.press("ArrowDown");
    await search.press("ArrowUp");
    await search.press("ArrowDown");
    await search.press("Enter");
    await expect(page).toHaveURL(/\/audyt$/);
    await expect(dialog).toHaveCount(0);
  });

  test("paleta czyści wyniki po skróceniu zapytania i prowadzi do pracownika", async ({ page }) => {
    await login(page, "admin");
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "Szukaj i przejdź" });
    const search = dialog.getByRole("textbox", { name: "Szukaj", exact: true });
    const worker = dialog.getByRole("button", { name: /Zofia Żółkiewska/ });
    await search.fill("zolkiewska");
    await expect(worker).toBeVisible();
    await search.fill("z");
    await expect(worker).toHaveCount(0);
    await search.fill("zolkiewska");
    await expect(worker).toBeVisible();
    await search.press("Enter");
    await expect(page).toHaveURL(/\/pracownicy\/1$/);
    await expect(page.getByRole("heading", { name: "Zofia Żółkiewska" })).toBeVisible();
  });

  test("motyw wybrany przyciskiem przetrwa odświeżenie i daje się zmienić ponownie", async ({ page }) => {
    await login(page, "admin");
    const html = page.locator("html");
    await page.getByRole("button", { name: "Motyw jasny", exact: true }).click();
    await expect(html).toHaveAttribute("data-theme", "light");
    expect(await page.evaluate(() => localStorage.getItem("ub-theme"))).toBe("light");
    await page.reload();
    await expect(html).toHaveAttribute("data-theme", "light");
    await page.getByRole("button", { name: "Motyw ciemny", exact: true }).click();
    await expect(html).toHaveAttribute("data-theme", "dark");
    expect(await page.evaluate(() => localStorage.getItem("ub-theme"))).toBe("dark");
    await page.reload();
    await expect(html).toHaveAttribute("data-theme", "dark");
    await expect(page.getByRole("button", { name: "Motyw jasny", exact: true })).toBeVisible();
  });
});
