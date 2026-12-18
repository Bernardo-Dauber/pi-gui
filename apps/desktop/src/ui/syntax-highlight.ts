import { LRUCache } from "lru-cache";
import { useSyncExternalStore } from "react";
import type { HighlighterCore, ThemeRegistration } from "shiki/core";
import type { SyntaxThemeId } from "../../contracts/theme";

/*
 * Code colours come from the active preset's VS Code theme file, the same file
 * its seed was taken from. Themes without a shiki bundle (Tokyo Night light,
 * Nord light, Dracula's Alucard) are shipped in ./syntax-themes.
 */

interface SyntaxAssets {
  readonly createHighlighterCore: typeof import("shiki/core").createHighlighterCore;
  readonly createOnigurumaEngine: typeof import("shiki/engine/oniguruma").createOnigurumaEngine;
  readonly wasm: typeof import("shiki/wasm");
  readonly themes: Readonly<Record<SyntaxThemeId, ThemeRegistration>>;
  readonly languages: NonNullable<
    Parameters<typeof import("shiki/core").createHighlighterCore>[0]["langs"]
  >;
}

let syntaxAssetsPromise: Promise<SyntaxAssets> | null = null;
let syntaxThemesPromise: Promise<Readonly<Record<SyntaxThemeId, ThemeRegistration>>> | null = null;
let syntaxThemes: Readonly<Record<SyntaxThemeId, ThemeRegistration>> | null = null;

export function loadSyntaxThemes(): Promise<Readonly<Record<SyntaxThemeId, ThemeRegistration>>> {
  if (!syntaxThemesPromise) {
    syntaxThemesPromise = Promise.all([
      import("@shikijs/themes/github-light-default"),
      import("@shikijs/themes/github-dark-default"),
      import("@shikijs/themes/catppuccin-latte"),
      import("@shikijs/themes/catppuccin-mocha"),
      import("@shikijs/themes/tokyo-night"),
      import("@shikijs/themes/nord"),
      import("@shikijs/themes/dracula"),
      import("@shikijs/themes/gruvbox-light-medium"),
      import("@shikijs/themes/gruvbox-dark-medium"),
      import("@shikijs/themes/light-plus"),
      import("@shikijs/themes/dark-plus"),
      import("./syntax-themes/tokyo-night-light.json", { with: { type: "json" } }),
      import("./syntax-themes/nord-light.json", { with: { type: "json" } }),
      import("./syntax-themes/dracula-light.json", { with: { type: "json" } }),
    ]).then(
      ([
        githubLightDefault,
        githubDarkDefault,
        catppuccinLatte,
        catppuccinMocha,
        tokyoNight,
        nord,
        dracula,
        gruvboxLightMedium,
        gruvboxDarkMedium,
        lightPlus,
        darkPlus,
        tokyoNightLight,
        nordLight,
        draculaLight,
      ]) => ({
        "github-light-default": githubLightDefault.default,
        "github-dark-default": githubDarkDefault.default,
        "catppuccin-latte": catppuccinLatte.default,
        "catppuccin-mocha": catppuccinMocha.default,
        "tokyo-night-light": tokyoNightLight.default as ThemeRegistration,
        "tokyo-night": tokyoNight.default,
        "nord-light": nordLight.default as ThemeRegistration,
        nord: nord.default,
        "dracula-light": draculaLight.default as ThemeRegistration,
        dracula: dracula.default,
        "gruvbox-light-medium": gruvboxLightMedium.default,
        "gruvbox-dark-medium": gruvboxDarkMedium.default,
        "light-plus": lightPlus.default,
        "dark-plus": darkPlus.default,
      }),
    );
  }
  return syntaxThemesPromise;
}

function loadSyntaxAssets(): Promise<SyntaxAssets> {
  if (!syntaxAssetsPromise) {
    syntaxAssetsPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/oniguruma"),
      import("shiki/wasm"),
      import("@shikijs/langs/typescript"),
      import("@shikijs/langs/tsx"),
      import("@shikijs/langs/javascript"),
      import("@shikijs/langs/json"),
      import("@shikijs/langs/python"),
      import("@shikijs/langs/bash"),
      loadSyntaxThemes(),
    ]).then(([core, oniguruma, wasm, typescript, tsx, javascript, json, python, bash, themes]) => ({
      createHighlighterCore: core.createHighlighterCore,
      createOnigurumaEngine: oniguruma.createOnigurumaEngine,
      wasm,
      languages: [
        typescript.default,
        tsx.default,
        javascript.default,
        json.default,
        python.default,
        bash.default,
      ],
      themes,
    }));
  }
  return syntaxAssetsPromise;
}

// Oniguruma (VS Code's regex engine, as wasm) tokenises several times faster
// than shiki's JavaScript engine. It loads on first use; code renders plain until
// it is ready, then each grammar is compiled while idle so the first diff avoids
// paying for grammar compilation.
let highlighter: HighlighterCore | null = null;
const readyListeners = new Set<() => void>();
let highlighterReadyPromise: Promise<void> | null = null;

export function loadHighlighter(): Promise<void> {
  if (!highlighterReadyPromise) {
    highlighterReadyPromise = loadSyntaxAssets()
      .then(async (assets) => {
        const created = await assets.createHighlighterCore({
          themes: Object.values(assets.themes),
          langs: assets.languages,
          engine: assets.createOnigurumaEngine(Promise.resolve(assets.wasm)),
        });
        syntaxThemes = assets.themes;
        highlighter = created;
        for (const listener of readyListeners) listener();
        warmGrammars(created);
      })
      .catch((error: unknown) => {
        console.error("[renderer] syntax highlighter failed to load", error);
      });
  }
  return highlighterReadyPromise;
}

/** Re-renders the caller once the highlighter has loaded. */
export function useHighlighterReady(): boolean {
  void loadHighlighter().catch((error: unknown) => {
    console.error("[renderer] syntax highlighter failed to load", error);
  });
  return useSyncExternalStore(
    (listener) => {
      readyListeners.add(listener);
      return () => {
        readyListeners.delete(listener);
      };
    },
    () => highlighter !== null,
  );
}

function warmGrammars(created: HighlighterCore): void {
  const idle =
    typeof requestIdleCallback === "function"
      ? requestIdleCallback
      : (callback: () => void) => setTimeout(callback, 0);
  const pending = Object.values(EXTENSION_TO_LANGUAGE).filter(
    (language, index, all) => all.indexOf(language) === index,
  );
  const warmNext = (): void => {
    const language = pending.shift();
    if (!language) return;
    created.codeToTokensBase("const x = 1", { lang: language, theme: "github-light-default" });
    idle(warmNext);
  };
  idle(warmNext);
}

export const MAX_HIGHLIGHTED_LINES = 500;

export function canHighlightLineCount(lineCount: number): boolean {
  return lineCount <= MAX_HIGHLIGHTED_LINES;
}

// TextMate FontStyle.Italic (the enum is not re-exported by shiki).
const ITALIC = 1;

export interface HighlightToken {
  readonly content: string;
  readonly color?: string;
  readonly fontStyle?: "italic";
}

export type HighlightLine = readonly HighlightToken[];

const EXTENSION_TO_LANGUAGE: Readonly<Record<string, string>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "tsx",
  json: "json",
  py: "python",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
};

export function extensionToLanguage(filePath: string): string | undefined {
  const dotIndex = filePath.lastIndexOf(".");
  if (dotIndex < 0) return undefined;
  const ext = filePath.slice(dotIndex + 1).toLowerCase();
  return EXTENSION_TO_LANGUAGE[ext];
}

const lineCache = new LRUCache<string, HighlightLine>({ max: 5000 });

/** Coloured tokens for one line, or null until the highlighter has loaded. */
export function highlightLine(
  line: string,
  language: string,
  theme: SyntaxThemeId,
): HighlightLine | null {
  if (!highlighter || !syntaxThemes) {
    void loadHighlighter().catch((error: unknown) => {
      console.error("[renderer] syntax highlighter failed to load", error);
    });
    return null;
  }
  const cacheKey = `${theme}\0${language}\0${line}`;
  const cached = lineCache.get(cacheKey);
  if (cached) return cached;
  const themeName = syntaxThemes[theme].name ?? theme;
  // The editor foreground is inherited from the surrounding text, so plain
  // tokens carry no colour and follow the app's --code-ink.
  const foreground = highlighter.getTheme(themeName).fg.toLowerCase();
  const tokens = (
    highlighter.codeToTokensBase(line, { lang: language, theme: themeName })[0] ?? []
  ).map((token): HighlightToken => {
    const color = token.color?.toLowerCase();
    return {
      content: token.content,
      ...(color && color !== foreground ? { color } : {}),
      ...(token.fontStyle !== undefined && token.fontStyle & ITALIC
        ? { fontStyle: "italic" as const }
        : {}),
    };
  });
  lineCache.set(cacheKey, tokens);
  return tokens;
}
