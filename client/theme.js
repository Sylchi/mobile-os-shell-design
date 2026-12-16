/**
 * Theme defaults come from the web app manifest. The manifest is the single
 * source for the install surface, accent color, and wallpaper, so the shell can
 * be themed without duplicating values in JavaScript and CSS.
 */
export const manifestTheme = {
  accent: '#73b9a2',
  wallpaper: './orbit-wallpaper.png',
  palette: {},
};

/** Read `public/manifest.webmanifest` and apply its theme to the document. */
export async function loadManifestTheme() {
  const link = document.querySelector('link[rel="manifest"]');
  if (!link) return manifestTheme;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 1500);
  try {
    const manifest = await fetch(link.href, { cache: 'no-cache', signal: controller.signal }).then(response => response.json());
    const orbit = manifest?.orbit;
    if (orbit && typeof orbit === 'object') {
      if (typeof orbit.accent === 'string') manifestTheme.accent = orbit.accent;
      if (typeof orbit.wallpaper === 'string') manifestTheme.wallpaper = orbit.wallpaper;
      if (orbit.palette && typeof orbit.palette === 'object') manifestTheme.palette = orbit.palette;
    }
    if (typeof manifest?.theme_color === 'string') {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', manifest.theme_color);
    }
  } catch {
    // The hard-coded defaults above keep the shell usable offline.
  } finally {
    window.clearTimeout(timer);
  }
  return manifestTheme;
}
