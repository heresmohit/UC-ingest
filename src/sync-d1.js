import { createHash } from "crypto";
import { readFile } from "fs/promises";
import { resolve } from "path";
import { fileURLToPath } from "url";
import { COMMUNITIES_CONFIG } from "./lib/config.js";
import { normTitle } from "./lib/merge.js";
import { d1Query, d1Batch } from "./lib/d1.js";

// Scope is deliberately a single hardcoded community for now — see the admin
// plan. Not a loop over communities.json, since every other community stays
// pure JSON/Release with no D1 involvement at all.
const COMMUNITY_NAME = "improvlore";

// Bump when sync matching / slug rules change so the next run doesn't
// short-circuit on an old last_source_hash and misses backfilling rows.
const SYNC_VERSION = "v2";

// Every editable event field, as (jsonKey, columnSuffix) pairs. Drives both
// the ingested_* column list and the display_* seeding on insert.
export const FIELDS = [
  ["title", "title"],
  ["author", "author"],
  ["excerpt", "excerpt"],
  ["full_content", "full_content"],
  ["image_url", "image_url"],
  ["event_starts_at", "event_starts_at"],
  ["event_ends_at", "event_ends_at"],
  ["venue", "venue"],
  ["url", "url"],
  ["learn_more", "learn_more"],
];

const DAY_MS = 24 * 60 * 60 * 1000;

function hash(text) {
  return createHash("sha256").update(`${SYNC_VERSION}:${text}`).digest("hex");
}

function tagsJson(tags) {
  return JSON.stringify(tags ?? []);
}

function parseTime(str) {
  if (!str) return NaN;
  return new Date(String(str).replace(" ", "T")).getTime();
}

function isWithinMs(a, b, maxMs) {
  const ta = parseTime(a);
  const tb = parseTime(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return false;
  return Math.abs(ta - tb) < maxMs;
}

function dateStampOf(isoStr) {
  return String(isoStr || "").slice(0, 10).replace(/-/g, "");
}

async function loadCommunityConfig() {
  const raw = await readFile(COMMUNITIES_CONFIG, "utf8");
  const all = JSON.parse(raw);
  const cfg = all.find((c) => c.name === COMMUNITY_NAME);
  if (!cfg) throw new Error(`"${COMMUNITY_NAME}" not found in ${COMMUNITIES_CONFIG}`);
  return cfg;
}

async function upsertCommunityRow(cfg) {
  const ingestedEnabled = cfg.enabled !== false ? 1 : 0;
  await d1Query(
    `INSERT INTO communities (name, output, ingested_enabled, display_enabled)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET
       output = excluded.output,
       ingested_enabled = excluded.ingested_enabled,
       updated_at = datetime('now')`,
    [cfg.name, cfg.output, ingestedEnabled, ingestedEnabled]
  );
}

async function getStoredHash() {
  const rows = await d1Query("SELECT last_source_hash FROM communities WHERE name = ?", [
    COMMUNITY_NAME,
  ]);
  return rows[0]?.last_source_hash ?? null;
}

async function setStoredHash(newHash) {
  await d1Query("UPDATE communities SET last_source_hash = ? WHERE name = ?", [
    newHash,
    COMMUNITY_NAME,
  ]);
}

// Load existing rows (including display_event_starts_at, ingested_event_starts_at,
// normalized_title, display_enabled) so incoming occurrences can be matched
// accurately instead of colliding with past runs of a recurring show.
async function loadExistingRows() {
  return d1Query(
    `SELECT slug, normalized_title, display_enabled,
            display_event_starts_at,
            ${FIELDS.map(([, col]) => `ingested_${col}`).join(", ")},
            ingested_tags
     FROM events WHERE community = ?`,
    [COMMUNITY_NAME]
  );
}

/**
 * Matches an incoming source event to an existing D1 row without letting a
 * recurring show's new date collide with an old past occurrence.
 */
export function matchExistingRow(event, existingRows, { nowMs = Date.now(), claimedSlugs = new Set() } = {}) {
  const available = existingRows.filter((r) => !claimedSlugs.has(r.slug));
  const bySlug = available.find((r) => r.slug === event.slug);

  // 1. Exact slug match for the same occurrence (within 24h of display or ingested start).
  if (
    bySlug &&
    (isWithinMs(bySlug.display_event_starts_at, event.event_starts_at, DAY_MS) ||
      isWithinMs(bySlug.ingested_event_starts_at, event.event_starts_at, DAY_MS))
  ) {
    return bySlug;
  }

  // 2. Same normalized title and same date (within 24h) — handles date-stamped
  //    vs bare slugs and admin-edited slugs/old recycled rows.
  const titleKey = normTitle(event.title);
  const titleDateMatches = available.filter(
    (r) =>
      r.normalized_title === titleKey &&
      (isWithinMs(r.display_event_starts_at, event.event_starts_at, DAY_MS) ||
        isWithinMs(r.ingested_event_starts_at, event.event_starts_at, DAY_MS))
  );
  if (titleDateMatches.length > 0) {
    return titleDateMatches.find((r) => r.display_enabled !== 0) ?? titleDateMatches[0];
  }

  // 3. Upcoming reschedule: same slug where existing row is still in the future
  //    and within 14 days of the incoming date. Past rows are NEVER reused.
  if (bySlug) {
    const existingDisplayTs = parseTime(bySlug.display_event_starts_at);
    if (
      !Number.isNaN(existingDisplayTs) &&
      existingDisplayTs >= nowMs &&
      isWithinMs(bySlug.display_event_starts_at, event.event_starts_at, 14 * DAY_MS)
    ) {
      return bySlug;
    }
  }

  return null;
}

/**
 * Picks a unique slug for a newly inserted event row that does not collide
 * with any existing D1 row or already-allocated slug in this sync batch.
 */
export function allocateSlug(event, usedSlugs) {
  let slug = event.slug;
  if (!usedSlugs.has(slug)) return slug;

  const stamp = dateStampOf(event.event_starts_at);
  const base = slug.endsWith(`-${stamp}`) ? slug : `${slug}-${stamp}`;
  if (!usedSlugs.has(base)) return base;

  let n = 2;
  while (usedSlugs.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function hasChanged(event, existing) {
  if (!existing) return true;
  for (const [jsonKey, col] of FIELDS) {
    if ((event[jsonKey] ?? null) !== (existing[`ingested_${col}`] ?? null)) return true;
  }
  if (tagsJson(event.tags) !== (existing.ingested_tags ?? "[]")) return true;
  return false;
}

export function buildUpsert(event, targetSlug = event.slug) {
  const title = normTitle(event.title);
  const insertCols = ["community", "slug", "normalized_title"];
  const insertVals = [COMMUNITY_NAME, targetSlug, title];
  // Never overwrite normalized_title on update so admin title edits stay grouped cleanly.
  const updateSets = ["last_synced_at = datetime('now')"];

  for (const [jsonKey, col] of FIELDS) {
    insertCols.push(`display_${col}`, `ingested_${col}`);
    insertVals.push(event[jsonKey] ?? null, event[jsonKey] ?? null);
    updateSets.push(`ingested_${col} = excluded.ingested_${col}`);
  }
  insertCols.push("display_tags", "ingested_tags", "ingested_thumbnails");
  insertVals.push(tagsJson(event.tags), tagsJson(event.tags), JSON.stringify(event.thumbnails ?? null));
  updateSets.push("ingested_tags = excluded.ingested_tags", "ingested_thumbnails = excluded.ingested_thumbnails");

  const placeholders = insertVals.map(() => "?").join(", ");
  return {
    sql: `INSERT INTO events (${insertCols.join(", ")})
          VALUES (${placeholders})
          ON CONFLICT (community, slug) DO UPDATE SET
            ${updateSets.join(",\n            ")}`,
    params: insertVals,
  };
}

export function planSyncUpserts(events, existingRows, { nowMs = Date.now() } = {}) {
  const usedSlugs = new Set(existingRows.map((r) => r.slug));
  const claimedSlugs = new Set();
  const planned = [];

  for (const event of events) {
    const existing = matchExistingRow(event, existingRows, { nowMs, claimedSlugs });
    if (existing) {
      claimedSlugs.add(existing.slug);
      if (hasChanged(event, existing)) {
        planned.push({ action: "update", targetSlug: existing.slug, event });
      }
    } else {
      const targetSlug = allocateSlug(event, usedSlugs);
      usedSlugs.add(targetSlug);
      claimedSlugs.add(targetSlug);
      planned.push({ action: "insert", targetSlug, event });
    }
  }

  return planned;
}

async function stampOccurrenceRollover() {
  // Only auto-mark enabled, non-cancelled events as 'occurred' once they have ended.
  // Hidden events (display_enabled = 0) stay unset so they never masquerade as occurred.
  const result = await d1Query(
    `UPDATE events
     SET occurrence_status = 'occurred'
     WHERE community = ?
       AND occurrence_status IS NULL
       AND display_enabled = 1
       AND COALESCE(NULLIF(display_event_ends_at, ''), display_event_starts_at) < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    [COMMUNITY_NAME]
  );
  return result;
}

async function main() {
  const cfg = await loadCommunityConfig();
  await upsertCommunityRow(cfg);

  const raw = await readFile(cfg.output, "utf8");
  const newHash = hash(raw);
  const storedHash = await getStoredHash();

  if (newHash === storedHash) {
    console.log(`No source change for ${COMMUNITY_NAME} since last sync — skipping row sync.`);
    await stampOccurrenceRollover();
    console.log("Occurrence rollover stamped (if any rows crossed into the past).");
    return;
  }

  const events = JSON.parse(raw);
  const existingRows = await loadExistingRows();
  const planned = planSyncUpserts(events, existingRows);

  const inserts = planned.filter((p) => p.action === "insert").length;
  const updates = planned.filter((p) => p.action === "update").length;
  console.log(
    `${COMMUNITY_NAME}: ${events.length} event(s) in source, ${planned.length} changed-or-new (${inserts} new, ${updates} updated)`
  );

  if (planned.length > 0) {
    await d1Batch(planned.map((p) => buildUpsert(p.event, p.targetSlug)));
  }

  await stampOccurrenceRollover();
  await setStoredHash(newHash);
  console.log(`Synced ${planned.length} row(s), rollover stamped, hash updated.`);
}

const isEntrypoint =
  process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
