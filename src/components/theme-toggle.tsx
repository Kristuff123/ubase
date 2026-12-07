"use client";

/** Przełącznik motywu ciemny/jasny, zapamiętywany w localStorage. */
import { useEffect, useSyncExternalStore } from "react";

function getTheme() {
  return window.localStorage.getItem("ub-theme") === "light" ? "light" : "dark";
}

function getServerTheme() {
  return "dark" as const;
}

function subscribeTheme(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener("ub-theme-change", onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener("ub-theme-change", onChange);
  };
}

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getServerTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    window.localStorage.setItem("ub-theme", next);
    window.dispatchEvent(new Event("ub-theme-change"));
  };

  return (
    <button
      type="button"
      onClick={toggle}
      title={theme === "dark" ? "Motyw jasny" : "Motyw ciemny"}
      className="rounded p-1.5 text-[var(--ub-text-dim)] transition-colors hover:bg-[var(--ub-bg-hover)] hover:text-[var(--ub-text)]"
    >
      {theme === "dark" ? (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      ) : (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
        </svg>
      )}
    </button>
  );
}
