const DARK_QUERY = "(prefers-color-scheme: dark)";

export type Theme = "dark" | "light";

/** Applies data-theme on <html>. Accent follows the CDN default (omit data-accent). */
function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  delete document.documentElement.dataset.accent;
  // theme-color needs no update: index.html declares one per color scheme. The
  // iOS status bar style has no media variant, so it is set here.
  const iosStatusBar = document.querySelector<HTMLMetaElement>(
    'meta[name="apple-mobile-web-app-status-bar-style"]',
  );
  if (iosStatusBar) {
    iosStatusBar.content = theme === "dark" ? "black-translucent" : "default";
  }
}

/** Follows the system color scheme, including changes while the page is open. */
export function initTheme(): void {
  const system = window.matchMedia(DARK_QUERY);
  const follow = () => applyTheme(system.matches ? "dark" : "light");
  system.addEventListener("change", follow);
  follow();
}

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}
