import type { ITheme } from "@xterm/xterm";
import { mix } from "../../../contracts/theme";
import type { ActiveTheme } from "../../ui/active-theme";
import { loadSyntaxThemes } from "../../ui/syntax-highlight";

const ANSI_NAMES = ["Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White"] as const;

/** Keep ANSI colours usable while preset colors are loaded on demand. */
export function terminalThemeFor(theme: ActiveTheme): ITheme {
  return createTerminalTheme(theme);
}

export async function loadTerminalTheme(theme: ActiveTheme): Promise<ITheme> {
  const syntaxColors = (await loadSyntaxThemes())[theme.syntaxTheme].colors ?? {};
  return createTerminalTheme(theme, syntaxColors);
}

function createTerminalTheme(
  theme: ActiveTheme,
  syntaxColors: Readonly<Record<string, string>> = {},
): ITheme {
  const { tokens } = theme;
  const token = (name: `--${string}`): string => tokens[name] ?? "";
  const main = token("--main");
  const ink = token("--text-strong");
  const fallback: Record<(typeof ANSI_NAMES)[number], string> = {
    Black: theme.variant === "light" ? ink : mix(main, "#000000", 0.3),
    Red: token("--error"),
    Green: token("--success"),
    Yellow: token("--warning"),
    Blue: token("--accent"),
    Magenta: mix(token("--accent"), token("--error"), 0.5),
    Cyan: mix(token("--accent"), token("--success"), 0.5),
    White: theme.variant === "light" ? token("--muted") : ink,
  };
  const ansi: Record<string, string> = {};
  for (const name of ANSI_NAMES) {
    ansi[name.charAt(0).toLowerCase() + name.slice(1)] =
      syntaxColors[`terminal.ansi${name}`] ?? fallback[name];
    ansi[`bright${name}`] =
      syntaxColors[`terminal.ansiBright${name}`] ??
      syntaxColors[`terminal.ansi${name}`] ??
      fallback[name];
  }
  return {
    ...ansi,
    background: main,
    foreground: token("--text"),
    cursor: ink,
    cursorAccent: main,
    selectionBackground: token("--terminal-selection"),
  };
}
