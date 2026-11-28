// Owner customisations, all stored encrypted in the vault (docs/CUSTOMIZING.md):
//   .diary/config.json → "theme": a built-in preset, web/theme-<name>.css
//   .diary/theme.css   → owner CSS on top (applied through the CSSOM, which
//                        the page's CSP allows, unlike inline <style>)
//   .diary/labels.json → UI text overrides (web/labels.js)
// Nothing is cached outside the vault, so the unlock screen is always default.

import { api } from './api.js';
import { setLabels, resetLabels, parseLabels } from './labels.js';
import { setDateLocale } from './dom.js';

export const CUSTOM_PATHS = ['.diary/config.json', '.diary/theme.css', '.diary/labels.json'];

let ownerSheet = null;

async function readOptional(path, exists) {
  if (!exists(path)) return null; // no request, so no 404 noise in the console
  try {
    return await (await api.readFile(path)).text();
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

function setPreset(name) {
  let link = document.getElementById('theme-preset');
  if (!name || name === 'default' || !/^[a-z0-9-]+$/.test(name)) { link?.remove(); return; }
  const href = `/theme-${name}.css`;
  if (link?.getAttribute('href') === href) return;
  link?.remove();
  link = document.createElement('link');
  link.id = 'theme-preset';
  link.rel = 'stylesheet';
  link.href = href;
  // After style.css, so the preset wins; the owner's adopted sheet comes after both.
  document.querySelector('link[rel="stylesheet"][href="/style.css"]').after(link);
}

async function setOwnerCss(css) {
  if (!css) {
    if (ownerSheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== ownerSheet);
    ownerSheet = null;
    return;
  }
  if (!ownerSheet) {
    ownerSheet = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, ownerSheet];
  }
  try {
    await ownerSheet.replace(css); // invalid rules are dropped; @import is ignored
  } catch (e) {
    console.warn('[diary] .diary/theme.css could not be applied:', e);
  }
}

/**
 * Read and apply theme, owner CSS and labels. `exists(path)` says whether a
 * file is in the tree. Returns a labels.json problem, if any.
 */
export async function loadCustomization(exists) {
  const [configText, css, labelsText] = await Promise.all(CUSTOM_PATHS.map((p) => readOptional(p, exists)));
  let config = {};
  try { config = JSON.parse(configText || '{}') || {}; } catch { /* config.json is validated by the CLI */ }
  setPreset(typeof config.theme === 'string' ? config.theme : '');
  await setOwnerCss(css);
  const { overrides, error } = parseLabels(labelsText);
  setLabels(overrides, config.locale);
  setDateLocale(config.locale);
  return { labelsError: error };
}

export function clearCustomization() {
  setPreset('');
  setOwnerCss('');
  resetLabels();
  setDateLocale('en-GB');
}
