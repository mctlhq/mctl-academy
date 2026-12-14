import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentTheme, initTheme } from "./theme";

function fakeSystemScheme(dark: boolean) {
  const listeners: (() => void)[] = [];
  const query = {
    matches: dark,
    addEventListener: (_: string, listener: () => void) => void listeners.push(listener),
  };
  vi.stubGlobal("matchMedia", (media: string) => {
    expect(media).toBe("(prefers-color-scheme: dark)");
    return query;
  });
  return (next: boolean) => {
    query.matches = next;
    listeners.forEach((listener) => listener());
  };
}

const statusBar = () =>
  document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]')?.content;

describe("initTheme", () => {
  beforeEach(() => {
    document.head.innerHTML = `<meta name="apple-mobile-web-app-status-bar-style" content="default" />`;
  });

  afterEach(() => {
    document.head.innerHTML = "";
    delete document.documentElement.dataset.theme;
    vi.unstubAllGlobals();
  });

  it("follows the system scheme, live", () => {
    const setSystemDark = fakeSystemScheme(true);
    initTheme();
    expect(currentTheme()).toBe("dark");
    expect(statusBar()).toBe("black-translucent");

    setSystemDark(false);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(statusBar()).toBe("default");

    setSystemDark(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("ignores a choice stored by the removed theme switch", () => {
    vi.stubGlobal("localStorage", { getItem: () => "light", setItem: () => {} });
    fakeSystemScheme(true);
    initTheme();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});
