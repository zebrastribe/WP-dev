import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { LoadedConfig } from "../config/load.js";
import { resolveFromConfigDir } from "../config/load.js";

export type ResolvedThemePaths = {
  /** Repo / source folder (may contain package.json, tailwind/, etc.). */
  themeSourcePath: string;
  /** Folder synced to wp-content/themes/<slug>/ (compiled theme root). */
  deployDir: string;
  slug: string;
};

const DEFAULT_THEME_REL = "wp-content/themes/agency-starter";

/** WordPress default themes. A site theme is chosen only when exactly one other theme is installed. */
const BUNDLED_THEME =
  /^twenty(ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|twentyone|twentytwo|twentythree|twentyfour|twentyfive)$/;

function themeHasStyle(dir: string): boolean {
  return existsSync(join(dir, "style.css")) || existsSync(join(dir, "theme", "style.css"));
}

/** Installed themes that are not the bundled Twenty* themes. */
export function listCustomThemes(wpRoot: string): string[] {
  const themesDir = join(wpRoot, "wp-content", "themes");
  if (!existsSync(themesDir)) return [];
  return readdirSync(themesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !BUNDLED_THEME.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => themeHasStyle(join(themesDir, name)))
    .sort();
}

/**
 * Optional local.themePath in wp-dev.config.json; else wpRoot/wp-content/themes/agency-starter.
 */
export function resolveThemeSourcePath(loaded: LoadedConfig): string {
  const { config, configDir } = loaded;
  const configured = config.local.themePath?.trim();
  if (configured) {
    return resolveFromConfigDir(configDir, configured);
  }
  const wpRoot = resolveFromConfigDir(configDir, config.local.wpRoot);
  const fallback = join(wpRoot, DEFAULT_THEME_REL);
  if (themeHasStyle(fallback)) return fallback;
  const custom = listCustomThemes(wpRoot);
  if (custom.length === 1) return join(wpRoot, "wp-content", "themes", custom[0]!);
  if (custom.length === 0) {
    throw new Error(
      `No theme style.css found under ${fallback}. Set local.themePath in wp-dev.config.json to your theme directory.`,
    );
  }
  throw new Error(
    `Several themes are installed (${custom.join(", ")}). Set local.themePath in wp-dev.config.json to the one to sync.`,
  );
}

/**
 * _tw-style themes use `<source>/theme/style.css`; flat themes use `<source>/style.css`.
 */
export function resolveThemeDeployDir(themeSourcePath: string): string {
  const nestedStyle = join(themeSourcePath, "theme", "style.css");
  const flatStyle = join(themeSourcePath, "style.css");

  if (existsSync(nestedStyle)) {
    return join(themeSourcePath, "theme");
  }
  if (existsSync(flatStyle)) {
    return themeSourcePath;
  }

  throw new Error(
    `No theme style.css found under ${themeSourcePath} (expected ${nestedStyle} or ${flatStyle}). ` +
      `Set local.themePath in wp-dev.config.json to your theme source directory.`,
  );
}

function readSlugFromStyleCss(stylePath: string): string | null {
  const header = readFileSync(stylePath, "utf8").slice(0, 8192);
  const match = header.match(/^[\s*]*Text Domain:\s*(.+)$/im);
  if (match?.[1]) {
    return match[1].trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
  }
  const themeMatch = header.match(/^[\s*]*Theme Name:\s*(.+)$/im);
  if (themeMatch?.[1]) {
    return themeMatch[1]
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[^a-z0-9-]/g, "");
  }
  return null;
}

/** True when the theme source defines an `npm run production` script. */
export function themeHasProductionScript(themeSourcePath: string): boolean {
  const packageJson = join(themeSourcePath, "package.json");
  if (!existsSync(packageJson)) return false;
  try {
    const pkg = JSON.parse(readFileSync(packageJson, "utf8")) as {
      scripts?: { production?: unknown };
    };
    return typeof pkg.scripts?.production === "string" && pkg.scripts.production.trim() !== "";
  } catch {
    return false;
  }
}

export function resolveThemeSlug(
  loaded: LoadedConfig,
  themeSourcePath: string,
  deployDir: string,
): string {
  if (loaded.config.local.themeSlug?.trim()) {
    return loaded.config.local.themeSlug.trim();
  }

  const fromStyle = readSlugFromStyleCss(join(deployDir, "style.css"));
  if (fromStyle) {
    return fromStyle;
  }

  return basename(themeSourcePath);
}

export function resolveThemePaths(loaded: LoadedConfig): ResolvedThemePaths {
  const themeSourcePath = resolveThemeSourcePath(loaded);
  const deployDir = resolveThemeDeployDir(themeSourcePath);
  const slug = resolveThemeSlug(loaded, themeSourcePath, deployDir);

  return { themeSourcePath, deployDir, slug };
}

export function remoteThemePath(remoteWpPath: string, slug: string): string {
  const base = remoteWpPath.replace(/\/$/, "");
  return `${base}/wp-content/themes/${slug}`;
}

export type ThemeBuildCheck = {
  ok: boolean;
  deployDir: string;
  stylePath: string;
  styleBytes: number;
  issues: string[];
};

/** Heuristic: production CSS is usually smaller and often one long line. */
export function checkThemeBuildArtifacts(deployDir: string): ThemeBuildCheck {
  const stylePath = join(deployDir, "style.css");
  const issues: string[] = [];

  if (!existsSync(stylePath)) {
    return {
      ok: false,
      deployDir,
      stylePath,
      styleBytes: 0,
      issues: ["Missing theme/style.css — run: npm run wp-dev -- theme build"],
    };
  }

  const styleBytes = statSync(stylePath).size;
  const sample = readFileSync(stylePath, "utf8").slice(0, 4000);

  if (styleBytes > 120_000) {
    issues.push(
      `style.css is ${styleBytes} bytes — likely a dev build. Run: npm run wp-dev -- theme build`,
    );
  }
  if (sample.includes("sourceMappingURL")) {
    issues.push("style.css contains source maps — use production build before deploy");
  }
  if (!existsSync(join(deployDir, "functions.php"))) {
    issues.push("Missing functions.php in deploy directory");
  }

  return {
    ok: issues.length === 0,
    deployDir,
    stylePath,
    styleBytes,
    issues,
  };
}
