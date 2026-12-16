/**
 * Wikitext extraction. This is deliberately a scanner, not a full parser: it
 * pulls the structures the world model needs (links, categories, coordinates,
 * infobox dates) and leaves the text itself untouched in SQLite.
 */

/**
 * A normalized internal wiki link.
 * @typedef {Object} WikiLink
 * @property {string} title - Normalized target title, e.g. "Albert Einstein".
 * @property {string} surface - Human-readable surface form, e.g. "Einstein".
 * @property {number} span - Byte offset in the original text.
 */

/**
 * A category membership.
 * @typedef {Object} WikiCategory
 * @property {string} name - Normalized category name.
 * @property {string} surface - Display surface.
 * @property {number} span - Byte offset in the original text.
 */

/**
 * A geographic coordinate.
 * @typedef {Object} Coordinate
 * @property {number} lat - Latitude.
 * @property {number} lon - Longitude.
 * @property {number} alt - Altitude.
 */

/**
 * Date precision.
 * @typedef {string} Precision
 */

/**
 * A parsed date fact.
 * @typedef {Object} DateValue
 * @property {Date} date - Resolved date.
 * @property {string} precision - Precision ("year" | "month" | "day" | "second").
 * @property {string} raw - Raw value.
 */

/**
 * Parsed article structures.
 * @typedef {Object} ParsedArticle
 * @property {string|null} description - Short description.
 * @property {string|null} infobox - Infobox type.
 * @property {string} kind - Entity kind.
 * @property {Array<WikiLink>} links - Links.
 * @property {Array<WikiCategory>} categories - Categories.
 * @property {Array<Coordinate>} coordinates - Coordinates.
 * @property {Object} fields - Raw infobox field values keyed by lowercase parameter.
 * @property {Object} dates - Date facts keyed by fact name.
 */

/** Namespace prefixes treated as non-entity content. */
const NAMESPACES = new Set([
  "file", "image", "media", "category", "template", "wikipedia", "wp", "help",
  "portal", "special", "talk", "user", "user talk", "draft", "draft talk", "module",
  "mediawiki", "book", "timedtext", "wikt", "wiktionary", "commons", "s",
]);

/** Month name to number mapping. */
const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7,
  august: 8, september: 9, october: 10, november: 11, december: 12,
};

/** Infobox field names that carry dates. */
const DATE_FIELDS = new Set([
  "birth_date", "death_date", "founded", "founding_date", "dissolved", "dissolution_date",
  "established", "start_date", "end_date", "released", "date",
]);

/** Infobox field names that carry places. */
const PLACE_FIELDS = new Set([
  "birth_place", "death_place", "place", "location", "country", "capital", "hometown",
  "residence", "burial_place", "resting_place", "headquarters", "hq_location",
  "headquarters_location", "location_city", "location_country",
]);

/**
 * Decode the handful of HTML entities that survive in wikitext.
 * @param {string} text - Text.
 * @returns {string} Decoded text.
 */
function decodeEntities(text) {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&minus;/gi, "-")
    .replace(/&mdash;/gi, "-")
    .replace(/&ndash;/gi, "-");
}

/**
 * Normalize a MediaWiki title. The first letter is case-insensitive, so the
 * canonical key capitalizes it; underscores and repeated spaces are folded.
 * @param {string} title - Title.
 * @returns {string} Normalized title.
 */
export function normalizeTitle(title) {
  let value = decodeEntities(title)
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!value) return value;
  value = value.charAt(0).toUpperCase() + value.slice(1);
  return value;
}

/**
 * Return a mask where 1 means the byte is inside an HTML comment. Comments are
 * skipped so commented-out links do not become facts.
 * @param {string} text - Text.
 * @returns {Uint8Array} Mask.
 */
function commentMask(text) {
  const mask = new Uint8Array(text.length);
  const re = /<!--[\s\S]*?-->/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    mask.fill(1, m.index, m.index + m[0].length);
  }
  return mask;
}

/**
 * True when a title uses a namespace we do not model as an entity (files,
 * templates, other-language links, ...).
 * @param {string} title - Title.
 * @returns {boolean} True when skipped.
 */
function isSkippedTitle(title) {
  const colon = title.indexOf(":");
  if (colon <= 0) return false;
  const prefix = title.slice(0, colon).trim().toLowerCase();
  // Interlanguage links: a short language prefix.
  if (/^[a-z]{2,3}(-[a-z]+)?$/.test(prefix)) return true;
  return NAMESPACES.has(prefix);
}

/**
 * Extract `[[...]]` links, excluding categories (handled separately).
 * @param {string} text - Text.
 * @param {Uint8Array} mask - Comment mask.
 * @returns {Array<Object>} Links.
 */
function extractLinks(text, mask) {
  const links = [];
  // A target linked many times is still one relation. Keep the first surface
  // form and offset; the raw text retains every occurrence.
  const seen = new Set();
  const re = /\[\[([^\[\]]{1,300})\]\]/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (mask[m.index]) continue;
    const inner = m[1];
    const pipe = inner.indexOf("|");
    const targetPart = (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
    if (!targetPart || targetPart.startsWith("#")) continue;
    if (/^(category|file|image)\s*:/i.test(targetPart)) continue;
    const hash = targetPart.indexOf("#");
    const title = normalizeTitle(hash === -1 ? targetPart : targetPart.slice(0, hash));
    if (!title || isSkippedTitle(title)) continue;
    if (seen.has(title)) continue;
    seen.add(title);
    const surface = decodeEntities(
      (pipe === -1 ? targetPart : inner.slice(pipe + 1)).replace(/\[\[|\]\]/g, "").trim()
    );
    links.push({ title, surface: surface || title, span: m.index });
  }
  return links;
}

/**
 * Extract `[[Category:...]]` memberships.
 * @param {string} text - Text.
 * @param {Uint8Array} mask - Comment mask.
 * @returns {Array<Object>} Categories.
 */
function extractCategories(text, mask) {
  const categories = [];
  const seen = new Set();
  const re = /\[\[\s*category\s*:\s*([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (mask[m.index]) continue;
    const name = normalizeTitle(m[1]);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    categories.push({
      name,
      surface: decodeEntities((m[2] || m[1]).trim()),
      span: m.index,
    });
  }
  return categories;
}

/**
 * Parse a DMS or decimal coordinate value.
 * @param {string} value - Coordinate value.
 * @returns {number|null} Decimal degrees or null.
 */
function parseCoordValue(value) {
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned) return null;
  if (/^-?\d+(\.\d+)?$/.test(cleaned)) return Number(cleaned);
  const slash = cleaned.split("/").map(Number);
  if (slash.length === 3 && slash.every((n) => Number.isFinite(n))) {
    return slash[0] + slash[1] / 60 + slash[2] / 3600;
  }
  return null;
}

/**
 * Parse the body of a `{{coord|...}}` template.
 * @param {string} body - Template body.
 * @returns {Coordinate|null} Coordinate or null.
 */
export function parseCoordinateBody(body) {
  const parts = body
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const named = new Map();
  const positional = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      named.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
    } else {
      positional.push(part);
    }
  }

  let lat = null;
  let lon = null;

  if (named.has("lat") && named.has("lon")) {
    lat = parseCoordValue(named.get("lat"));
    lon = parseCoordValue(named.get("lon"));
    const latDir = named.get("lat_dir") ?? named.get("ns");
    const lonDir = named.get("lon_dir") ?? named.get("ew");
    if (lat !== null && latDir && /^s/i.test(latDir)) lat = -Math.abs(lat);
    if (lon !== null && lonDir && /^w/i.test(lonDir)) lon = -Math.abs(lon);
  } else {
    // Walk the positional tokens and split at the direction letters.
    const tokens = [];
    for (const part of positional) {
      if (/^[NSEW]$/i.test(part)) {
        tokens.push({ kind: "dir", value: part.toUpperCase() });
      } else if (/^-?\d+(\.\d+)?$/.test(part)) {
        tokens.push({ kind: "num", value: part });
      } else if (/^\d+\/\d+\/\d+$/.test(part)) {
        tokens.push({ kind: "num", value: String(parseCoordValue(part) ?? NaN) });
      } else if (/^\d+\s+\d+\s+\d+$/.test(part)) {
        tokens.push({ kind: "num", value: String(parseCoordValue(part) ?? NaN) });
      }
    }

    const dirIndex = tokens.findIndex((t) => t.kind === "dir");
    if (dirIndex > 0) {
      const latNums = tokens
        .slice(0, dirIndex)
        .filter((t) => t.kind === "num")
        .map((t) => Number(t.value));
      const lonNums = tokens
        .slice(dirIndex + 1)
        .filter((t) => t.kind === "num")
        .map((t) => Number(t.value));
      const latDir = tokens[dirIndex].value;
      const lonDir = tokens.slice(dirIndex + 1).find((t) => t.kind === "dir")?.value;
      lat = dms(latNums);
      lon = dms(lonNums);
      if (lat !== null && /^S$/.test(latDir)) lat = -lat;
      if (lon !== null && lonDir && /^W$/.test(lonDir)) lon = -lon;
    } else {
      const nums = tokens.map((t) => Number(t.value));
      if (nums.length === 2) {
        lat = nums[0];
        lon = nums[1];
      } else if (nums.length === 4) {
        lat = dms(nums.slice(0, 2));
        lon = dms(nums.slice(2, 4));
      } else if (nums.length === 6) {
        lat = dms(nums.slice(0, 3));
        lon = dms(nums.slice(3, 6));
      }
    }
  }

  if (lat === null || lon === null || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (lat === 0 && lon === 0) return null;

  const alt = Number(named.get("alt") ?? named.get("elevation") ?? 0);
  return { lat, lon, alt: Number.isFinite(alt) ? alt : 0 };
}

/**
 * Convert DMS components to decimal degrees.
 * @param {Array<number>} parts - [deg, min, sec].
 * @returns {number|null} Decimal degrees or null.
 */
function dms(parts) {
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return null;
  const [d = 0, m = 0, s = 0] = parts;
  return Math.abs(d) + m / 60 + s / 3600;
}

/**
 * Extract all coordinates from `{{coord}}` templates.
 * @param {string} text - Text.
 * @param {Uint8Array} mask - Comment mask.
 * @returns {Array<Object>} Coordinates.
 */
function extractCoordinates(text, mask) {
  const coords = [];
  const seen = new Set();
  const re = /\{\{\s*coord\s*\|([^{}]*)\}\}/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (mask[m.index]) continue;
    const coord = parseCoordinateBody(m[1]);
    if (!coord) continue;
    // Integer microdegrees is enough to dedupe repeated infobox/coord templates.
    const key = `${Math.round(coord.lat * 1e6)},${Math.round(coord.lon * 1e6)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    coords.push(coord);
  }
  // Some infoboxes use {{coord|lat=...|lon=...}} nested in another template;
  // the regex above still matches the inner template.
  return coords;
}

/**
 * Extract the first Infobox template body with a balanced-brace scan.
 * @param {string} text - Text.
 * @returns {{ type: string|null, body: string } | null} Infobox or null.
 */
function extractInfobox(text) {
  const start = text.search(/\{\{\s*infobox\b/i);
  if (start === -1) return null;

  let depth = 0;
  let end = -1;
  for (let i = start; i < text.length - 1; i++) {
    if (text[i] === "{" && text[i + 1] === "{") {
      depth++;
      i++;
    } else if (text[i] === "}" && text[i + 1] === "}") {
      depth--;
      i++;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === -1) return null;

  // Keep only the inner parameters; the outer braces would otherwise make the
  // scanner think every `|` is nested.
  const body = text.slice(start + 2, end - 2);
  const typeMatch = body.match(/^\s*infobox\s+([^|\n}]+)/i);
  return { type: typeMatch ? typeMatch[1].trim() : null, body };
}

/**
 * Split an Infobox body into top-level `key = value` parameters. Nested
 * templates and links are kept intact; only `|` at brace depth zero splits.
 * @param {string} body - Infobox body.
 * @returns {Array<{key: string, value: string}>} Parameters.
 */
function infoboxParams(body) {
  const params = [];
  let depthTemplate = 0;
  let depthLink = 0;
  let current = "";
  for (let i = 0; i < body.length; i++) {
    const two = body.slice(i, i + 2);
    if (two === "{{") {
      depthTemplate++;
      current += two;
      i++;
      continue;
    }
    if (two === "}}") {
      depthTemplate = Math.max(0, depthTemplate - 1);
      current += two;
      i++;
      continue;
    }
    if (two === "[[") {
      depthLink++;
      current += two;
      i++;
      continue;
    }
    if (two === "]]") {
      depthLink = Math.max(0, depthLink - 1);
      current += two;
      i++;
      continue;
    }
    if (body[i] === "|" && depthTemplate === 0 && depthLink === 0) {
      params.push(splitParam(current));
      current = "";
      continue;
    }
    current += body[i];
  }
  if (current.trim()) params.push(splitParam(current));
  return params.filter((p) => p.key);
}

/**
 * Split one `key = value` parameter.
 * @param {string} param - Parameter text.
 * @returns {{ key: string, value: string }} Key and value.
 */
function splitParam(param) {
  const eq = param.indexOf("=");
  if (eq === -1) return { key: "", value: "" };
  return {
    key: param.slice(0, eq).trim().toLowerCase(),
    value: param.slice(eq + 1).trim(),
  };
}

/**
 * Build a UTC date, handling years below 100 without the Date constructor's
 * 1900 offset.
 * @param {number} year - Year.
 * @param {number} month - Month 1-12.
 * @param {number} day - Day 1-31.
 * @returns {Date|null} Date or null.
 */
function utcDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

/**
 * Parse a date from an infobox value or a date template. Returns the coarsest
 * precision actually present, so a year-only fact is not stored as January 1.
 * @param {string} raw - Raw date value.
 * @returns {DateValue|null} Date value or null.
 */
export function parseDate(raw) {
  if (!raw) return null;
  const text = decodeEntities(raw.replace(/\[\[|\]\]/g, "").trim());
  if (!text) return null;

  // {{Birth date|df=yes|1879|3|14}} and friends. Only the first three numeric
  // arguments matter; age templates append the reference date after them.
  const template = text.match(/\{\{\s*([^|}]+)\|([^}]*)\}\}/);
  if (template) {
    const name = template[1].trim().toLowerCase();
    const args = template[2]
      .split("|")
      .map((part) => part.trim())
      .filter((part) => part && !part.includes("="));
    const nums = args.map(Number).filter((n) => Number.isFinite(n));
    if (name.includes("date") && nums.length >= 1) {
      if (nums.length >= 3) {
        const date = utcDate(nums[0], nums[1], nums[2]);
        if (date) return { date, precision: "day", raw };
      }
      if (nums.length === 2) {
        const date = utcDate(nums[0], nums[1], 1);
        if (date) return { date, precision: "month", raw };
      }
      if (nums.length === 1 && nums[0] >= 1) {
        const date = utcDate(nums[0], 1, 1);
        if (date) return { date, precision: "year", raw };
      }
    }
  }

  // ISO: 1879-03-14, optionally with time.
  const iso = text.match(/(\d{4})-(\d{2})-(\d{2})(?:T[\d:.]+Z?)?/);
  if (iso) {
    const date = utcDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (date) return { date, precision: "day", raw };
  }

  // 14 March 1879 / 14 March [[1879]]
  const dmy = text.match(/(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
  if (dmy && MONTHS[dmy[2].toLowerCase()]) {
    const date = utcDate(Number(dmy[3]), MONTHS[dmy[2].toLowerCase()], Number(dmy[1]));
    if (date) return { date, precision: "day", raw };
  }

  // March 14, 1879
  const mdy = text.match(/([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
  if (mdy && MONTHS[mdy[1].toLowerCase()]) {
    const date = utcDate(Number(mdy[3]), MONTHS[mdy[1].toLowerCase()], Number(mdy[2]));
    if (date) return { date, precision: "day", raw };
  }

  // March 1879
  const my = text.match(/([A-Za-z]+)\s+(\d{4})/);
  if (my && MONTHS[my[1].toLowerCase()]) {
    const date = utcDate(Number(my[2]), MONTHS[my[1].toLowerCase()], 1);
    if (date) return { date, precision: "month", raw };
  }

  // A bare year, but not a random number like a population count.
  const year = text.match(/^(\d{3,4})$/);
  if (year) {
    const date = utcDate(Number(year[1]), 1, 1);
    if (date) return { date, precision: "year", raw };
  }

  return null;
}

/**
 * Infer the entity kind from infobox type and categories.
 * @param {string|null} infobox - Infobox type.
 * @param {string[]} categories - Category names.
 * @param {boolean} hasCoordinates - Whether coordinates exist.
 * @returns {string} Entity kind.
 */
function inferKind(infobox, categories, hasCoordinates) {
  const type = (infobox || "").toLowerCase();
  const cats = categories.join(" ").toLowerCase();

  if (
    /person|scientist|actor|actress|writer|author|politician|musician|artist|athlete|footballer|philosopher|poet|journalist|businessperson|royal|monarch|engineer|physician|economist|mathematician/.test(
      type
    ) ||
    /\b(births|deaths)\b/.test(cats) ||
    /living people/.test(cats)
  ) {
    return "person";
  }
  if (/settlement|city|town|village|country|place|region|province|state|county|district|island|mountain|river|lake|building|museum|university/.test(type)) {
    return "place";
  }
  if (/company|organization|organisation|government|party|military unit|sports team|band/.test(type)) {
    return "organization";
  }
  if (/film|album|song|book|novel|video game|television|series|magazine|newspaper|website/.test(type)) {
    return "work";
  }
  if (/event|war|battle|election|conflict|disaster/.test(type)) {
    return "event";
  }
  if (/programming language|software|algorithm|protocol|file format|language/.test(type)) {
    return "concept";
  }
  if (hasCoordinates) return "place";
  if (/populated places|cities|towns|villages|countries|states|counties|islands|mountains|rivers|lakes/.test(cats)) {
    return "place";
  }
  if (/companies|organizations|political parties|sports teams|musical groups/.test(cats)) {
    return "organization";
  }
  if (/films|albums|songs|novels|books|video games|television series/.test(cats)) {
    return "work";
  }
  if (/wars|battles|elections|conflicts|disasters/.test(cats)) {
    return "event";
  }
  return "concept";
}

/**
 * Parse one article's wikitext into model-ready structures.
 * @param {string} text - Wikitext.
 * @returns {ParsedArticle} Parsed structures.
 */
export function parseArticle(text) {
  const mask = commentMask(text);
  const links = extractLinks(text, mask);
  const categories = extractCategories(text, mask);
  const coordinates = extractCoordinates(text, mask);

  const infobox = extractInfobox(text);
  const fields = {};
  if (infobox) {
    for (const { key, value } of infoboxParams(infobox.body)) {
      if (key && key !== "type") fields[key] = value;
    }
  }

  const descriptionMatch = text.match(/\{\{\s*short description\s*\|\s*([^}|\n]+)/i);
  const description = descriptionMatch ? decodeEntities(descriptionMatch[1].trim()) : null;

  const dates = {};
  const dateSources = [
    ["birth", fields["birth_date"]],
    ["death", fields["death_date"]],
    ["founded", fields["founded"] ?? fields["founding_date"] ?? fields["established"]],
    ["dissolved", fields["dissolved"] ?? fields["dissolution_date"]],
    ["released", fields["released"] ?? fields["latest_release_date"]],
    ["start", fields["start_date"]],
    ["end", fields["end_date"]],
  ];

  // An event infobox usually has `date = <start> – <end>`.
  const range = fields["date"];
  if (range) {
    const sides = range.split(/\s+[–—−-]\s+|\s+to\s+/i);
    if (sides.length >= 2) {
      dateSources.push(["start", sides[0]], ["end", sides[sides.length - 1]]);
    } else {
      dateSources.push(["start", range]);
    }
  }

  // A date template outside the infobox is still a fact about the subject.
  for (const name of ["birth", "death", "released"]) {
    if (!dates[name]) {
      const re = new RegExp(`\\{\\{\\s*${name}\\s+date[^}]*\\}\\}`, "i");
      const match = text.match(re);
      if (match) dateSources.push([name, match[0]]);
    }
  }
  for (const [name, raw] of dateSources) {
    if (!raw) continue;
    const parsed = parseDate(raw);
    if (parsed) dates[name] = parsed;
  }

  const categoryNames = categories.map((c) => c.name);
  const kind = inferKind(infobox?.type ?? null, categoryNames, coordinates.length > 0);

  return {
    description,
    infobox: infobox?.type ?? null,
    kind,
    links,
    categories,
    coordinates,
    fields,
    dates,
  };
}

/**
 * Extract the link targets from a place-ish field value, e.g.
 * `[[Ulm]], Kingdom of Württemberg` -> `Ulm`.
 * @param {string|undefined} value - Field value.
 * @returns {string|null} First link target or null.
 */
export function firstLinkTarget(value) {
  if (!value) return null;
  const match = value.match(/\[\[([^\[\]|#]+)/);
  if (!match) return null;
  const title = normalizeTitle(match[1]);
  return title && !isSkippedTitle(title) ? title : null;
}

/**
 * All distinct place-like link targets in a field value. List pages are
 * deprioritized because `location = [[List of theaters...]]` is not a place.
 * @param {string|undefined} value - Field value.
 * @param {number} [limit] - Max targets.
 * @returns {Array<string>} Place targets.
 */
export function placeTargets(value, limit = 3) {
  if (!value) return [];
  const out = [];
  const seen = new Set();
  const re = /\[\[([^\[\]|#]+)/g;
  for (let m = re.exec(value); m; m = re.exec(value)) {
    const title = normalizeTitle(m[1]);
    if (!title || isSkippedTitle(title) || seen.has(title)) continue;
    if (/^list of /i.test(title)) continue;
    seen.add(title);
    out.push(title);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * True when a field key is place-ish.
 * @param {string} key - Field key.
 * @returns {boolean} True when place field.
 */
export function isPlaceField(key) {
  return PLACE_FIELDS.has(key);
}

/**
 * True when a field key is date-ish.
 * @param {string} key - Field key.
 * @returns {boolean} True when date field.
 */
export function isDateField(key) {
  return DATE_FIELDS.has(key);
}
