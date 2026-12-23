import { MAX_SERIES } from "./detect";
import type { AccentId, ChartTheme } from "./types";

/**
 * Curated, de-AI business themes tailored for distinct commercial presentation scenarios.
 * Designed with restrained typography, authentic paper/slate/charcoal textures, and
 * mathematically verified CVD safety (Machado 2009 ΔE00 >= 15.0 protan/deutan, >= 9.0 tritan)
 * & WCAG 1.4.11 contrast (>= 3:1 across ±1 rounding neighborhood).
 */
export const THEMES: Record<string, ChartTheme> = {
  editorial: {
    id: "editorial",
    name: "Editorial",
    description: "Warm paper & pine lead (Financial Times / Economist publication style)",
    bg: "#fffdf8",
    ink: "#1c1a15",
    muted: "#6f6a5f",
    grid: "#ece6d9",
    palette: ["#155e4c", "#ca8233", "#2f4161", "#5885e7", "#7b0900", "#b76385"],
  },
  corporate: {
    id: "corporate",
    name: "Corporate",
    description: "Pure white & classic navy lead (Boardroom / investor pitch deck style)",
    bg: "#ffffff",
    ink: "#0f172a",
    muted: "#475569",
    grid: "#e2e8f0",
    palette: ["#0f4c81", "#0284c7", "#0f766e", "#b45309", "#1f2937", "#7b0900"],
  },
  nordic: {
    id: "nordic",
    name: "Nordic",
    description: "Crisp stone & charcoal lead (Linear / Notion tech analytics style)",
    bg: "#fafaf9",
    ink: "#18181b",
    muted: "#52525b",
    grid: "#e4e4e7",
    palette: ["#18181b", "#2563eb", "#d97706", "#7b0900", "#b76385", "#2f4161"],
  },
  obsidian: {
    id: "obsidian",
    name: "Obsidian",
    description: "Warm dark charcoal & jade lead (Dark slide decks & social feeds)",
    bg: "#171614",
    ink: "#f3efe6",
    muted: "#a8a295",
    grid: "#2b2925",
    palette: ["#34ad8a", "#f2c15a", "#4b82e6", "#b83d4e", "#f0ece2", "#6e7b8f"],
  },
};

export interface AccentOption {
  id: AccentId;
  label: string;
  /** Verified >= 4.9:1 on light paper/white backgrounds. */
  light: string;
  /** Verified >= 4.8:1 on dark obsidian (#171614) background. */
  dark: string;
}

export const ACCENTS: readonly AccentOption[] = [
  { id: "default", label: "Theme default", light: "", dark: "" },
  { id: "pine", label: "Pine", light: "#155e4c", dark: "#34ad8a" },
  { id: "navy", label: "Blue", light: "#0f4c81", dark: "#5c94f0" },
  { id: "amber", label: "Ochre", light: "#b45309", dark: "#f2c15a" },
  { id: "crimson", label: "Crimson", light: "#991b1b", dark: "#e05c6c" },
  { id: "plum", label: "Plum", light: "#6b21a8", dark: "#b884e6" },
];

export const DEFAULT_THEME_ID = "editorial";

/** Determine whether a theme uses a dark background (relative luminance < 0.2). */
export function isDarkTheme(theme: ChartTheme): boolean {
  const m = /^#([0-9a-fA-F]{6})$/.exec(theme.bg.trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const srgb = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * srgb((n >> 16) & 255) + 0.7152 * srgb((n >> 8) & 255) + 0.0722 * srgb(n & 255);
  return lum < 0.2;
}

/**
 * Apply a contrast-safe accent swatch override to a theme's lead color (palette[0]).
 * Returns `theme` untouched when accentId is "default" or unrecognized (preserving
 * byte-identical exports). Deduplicates if the chosen hex already appears in palette[1..].
 */
export function resolveThemeWithAccent(theme: ChartTheme, accentId?: AccentId): ChartTheme {
  if (!accentId || accentId === "default") return theme;
  const opt = ACCENTS.find((a) => a.id === accentId);
  if (!opt) return theme;
  const hex = isDarkTheme(theme) ? opt.dark : opt.light;
  if (!hex || hex.toLowerCase() === theme.palette[0].toLowerCase()) return theme;

  const rest = [...theme.palette];
  const existingIdx = rest.findIndex((c) => c.toLowerCase() === hex.toLowerCase());
  if (existingIdx > 0) {
    // Swap the chosen accent into lead position so all 6 series stay distinct.
    const next = [...theme.palette];
    [next[0], next[existingIdx]] = [next[existingIdx], next[0]];
    return { ...theme, palette: next };
  }
  return { ...theme, palette: [hex, ...theme.palette.slice(1)] };
}

const SAFE_COLOR_RE =
  /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$|^[a-zA-Z]+$|^rgba?\([0-9,.\s%]+\)$|^hsla?\([0-9,.\s%]+\)$/;

function isValidColor(c: unknown): boolean {
  return typeof c === "string" && SAFE_COLOR_RE.test(c.trim());
}

/** Look up a theme by id, falling back to the default theme if unspecified or unrecognized. */
export function getTheme(id?: string): ChartTheme {
  if (id && Object.prototype.hasOwnProperty.call(THEMES, id)) {
    return THEMES[id];
  }
  return THEMES[DEFAULT_THEME_ID];
}

/** Return an array of all registered themes in registry order. */
export function listThemes(): ChartTheme[] {
  return Object.values(THEMES);
}

/**
 * Register or update a theme dynamically without modifying core chart logic.
 * Enables zero-friction theme expansion ("不要寫死") with strict input sanitization.
 */
export function registerTheme(theme: ChartTheme): boolean {
  if (!theme || typeof theme !== "object") return false;
  if (typeof theme.id !== "string" || !theme.id.trim()) return false;
  const id = theme.id.trim();
  if (id === "__proto__" || id === "constructor" || id === "prototype") return false;

  // Validate that colors are safe CSS/hex colors
  if (
    !isValidColor(theme.bg) ||
    !isValidColor(theme.ink) ||
    !isValidColor(theme.muted) ||
    !isValidColor(theme.grid)
  ) {
    return false;
  }
  if (
    !Array.isArray(theme.palette) ||
    theme.palette.length < MAX_SERIES ||
    !theme.palette.every(isValidColor)
  ) {
    return false;
  }

  THEMES[id] = {
    ...theme,
    id,
    name: typeof theme.name === "string" && theme.name.trim() ? theme.name.trim() : id,
  };
  return true;
}
