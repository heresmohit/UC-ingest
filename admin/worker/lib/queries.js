import { normTitle } from "../../../src/lib/merge.js";

const COMMUNITY = "improvlore";

// Every editable field, as (jsonKey, columnSuffix) pairs — mirrors
// src/sync-d1.js's FIELDS list exactly, since both sides read/write the same
// display_*/ingested_* column pairs.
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

const EDITABLE_COLUMNS = new Set([...FIELDS.map(([, col]) => col), "tags"]);

function parseValidDate(str) {
  if (!str) return null;
  const d = new Date(String(str).replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Canonical timing + visibility/occurrence state shared by /admin and the public feed.
 * Uses only the existing `display_enabled` and `occurrence_status` columns.
 */
export function computeEventState(row, now = new Date()) {
  const startDate = parseValidDate(row.display_event_starts_at);
  const endDate = parseValidDate(row.display_event_ends_at) || startDate;

  let timing = "upcoming";
  if (endDate && endDate < now) {
    timing = "past";
  } else if (startDate && startDate <= now && endDate && endDate >= now) {
    timing = "ongoing";
  }

  const isPast = timing === "past";
  const enabled = !!row.display_enabled;
  const occurrence = row.occurrence_status || null; // null | 'occurred' | 'cancelled'

  let status;
  if (occurrence === "cancelled") {
    status = "cancelled";
  } else if (isPast) {
    if (occurrence === "occurred") status = "occurred";
    else status = enabled ? "occurred" : "past_hidden";
  } else {
    status = enabled ? "live" : "hidden";
  }

  const isVisible = status === "live";
  return { timing, status, isPast, isVisible, enabled, occurrence_status: occurrence };
}

function rowToEvent(row) {
  const now = new Date();
  const computed = computeEventState(row, now);

  const event = {
    id: row.id,
    slug: row.slug,
    normalized_title: row.normalized_title,
    first_seen_at: row.first_seen_at,
    last_synced_at: row.last_synced_at,
    last_edited_at: row.last_edited_at,
    enabled: computed.enabled,
    occurrence_status: computed.occurrence_status,
    timing: computed.timing,       // 'upcoming' | 'ongoing' | 'past'
    status: computed.status,       // 'live' | 'hidden' | 'cancelled' | 'occurred' | 'past_hidden'
    is_visible: computed.isVisible,
    is_past: computed.isPast,
  };
  const diff = {};
  const source = {};
  for (const [jsonKey, col] of FIELDS) {
    event[jsonKey] = row[`display_${col}`];
    source[jsonKey] = row[`ingested_${col}`];
    if ((row[`ingested_${col}`] ?? null) !== (row[`display_${col}`] ?? null)) {
      diff[jsonKey] = row[`ingested_${col}`];
    }
  }
  event.tags = JSON.parse(row.display_tags ?? "[]");
  const ingestedTags = row.ingested_tags ?? "[]";
  source.tags = JSON.parse(ingestedTags);
  if (ingestedTags !== (row.display_tags ?? "[]")) {
    diff.tags = source.tags;
  }

  // If the event is in the past, or if the ingested update has an end/start date before now,
  // disregard the update completely so past events never prompt for review.
  const ingestedStart = parseValidDate(row.ingested_event_starts_at);
  const ingestedEnd = parseValidDate(row.ingested_event_ends_at) || ingestedStart;
  const ingestedIsPast = ingestedEnd ? ingestedEnd < now : false;

  if (!computed.isPast && !ingestedIsPast && Object.keys(diff).length > 0) {
    event.pending_source_update = diff;
  }
  event.source = source;
  return event;
}

// All events for the community in flat chronological order
export async function getAllEvents(db) {
  const { results } = await db
    .prepare(
      `SELECT * FROM events WHERE community = ? ORDER BY display_event_starts_at ASC`
    )
    .bind(COMMUNITY)
    .all();

  return results.map(rowToEvent);
}

// All events for the (single, hardcoded) community, grouped by normalized
// title — a recurring show's past and future dates all land in one group.
export async function getGroupedEvents(db) {
  const { results } = await db
    .prepare(
      `SELECT * FROM events WHERE community = ? ORDER BY normalized_title, display_event_starts_at`
    )
    .bind(COMMUNITY)
    .all();

  const groups = new Map();
  for (const row of results) {
    const event = rowToEvent(row);
    if (!groups.has(row.normalized_title)) {
      groups.set(row.normalized_title, { title: event.title, events: [] });
    }
    groups.get(row.normalized_title).events.push(event);
  }
  return [...groups.values()];
}

// Patches exactly one event row. Keeps `display_enabled` and
// `occurrence_status` mutually consistent:
//   - Cancelling automatically forces `display_enabled = 0`.
//   - Setting `enabled = true` on a cancelled event clears `occurrence_status`
//     (unless an explicit `occurrence_status` is also passed).
//   - Accepts convenience `status` values: 'live' | 'hidden' | 'cancelled' | 'occurred' | 'past_hidden'.
// Never touches ingested_* — that's sync-d1.js's lane only.
export async function patchEvent(db, id, patch) {
  const normalized = { ...patch };

  if (normalized.status !== undefined) {
    switch (normalized.status) {
      case "live":
        normalized.enabled = true;
        normalized.occurrence_status = null;
        break;
      case "hidden":
      case "past_hidden":
        normalized.enabled = false;
        normalized.occurrence_status = null;
        break;
      case "cancelled":
        normalized.enabled = false;
        normalized.occurrence_status = "cancelled";
        break;
      case "occurred":
        normalized.enabled = true;
        normalized.occurrence_status = "occurred";
        break;
      default:
        throw new Error(`Invalid status: ${normalized.status}`);
    }
    delete normalized.status;
  }

  const sets = [];
  const values = [];

  const hasExplicitOccurrence = "occurrence_status" in normalized;
  let occurrenceVal;
  if (hasExplicitOccurrence) {
    const raw = normalized.occurrence_status;
    if (raw !== null && raw !== "" && raw !== "occurred" && raw !== "cancelled") {
      throw new Error(`Invalid occurrence_status: ${raw}`);
    }
    occurrenceVal = raw || null;
  }

  // Cancelling ALWAYS hides the event from the live site.
  let enabledVal = normalized.enabled !== undefined ? (normalized.enabled ? 1 : 0) : undefined;
  if (occurrenceVal === "cancelled") {
    enabledVal = 0;
  }

  // If re-enabling a previously cancelled event without passing occurrence_status,
  // clear 'cancelled' so it can't stay stuck in a contradictory state.
  let clearCancelledOnEnable = false;
  if (enabledVal === 1 && !hasExplicitOccurrence) {
    clearCancelledOnEnable = true;
  }

  if (enabledVal !== undefined) {
    sets.push("display_enabled = ?");
    values.push(enabledVal);
  }
  if (hasExplicitOccurrence) {
    sets.push("occurrence_status = ?");
    values.push(occurrenceVal);
  } else if (clearCancelledOnEnable) {
    sets.push("occurrence_status = CASE WHEN occurrence_status = 'cancelled' THEN NULL ELSE occurrence_status END");
  }

  for (const [jsonKey] of Object.entries(normalized)) {
    if (jsonKey === "enabled" || jsonKey === "occurrence_status") continue;
    if (jsonKey === "tags") {
      sets.push("display_tags = ?");
      const tagsArr = Array.isArray(normalized.tags)
        ? normalized.tags
        : typeof normalized.tags === "string"
        ? normalized.tags.split(",").map((t) => t.trim()).filter(Boolean)
        : [];
      values.push(JSON.stringify(tagsArr));
    } else if (EDITABLE_COLUMNS.has(jsonKey)) {
      sets.push(`display_${jsonKey} = ?`);
      values.push(normalized[jsonKey] ?? null);
    }
  }

  if (normalized.title !== undefined) {
    sets.push("normalized_title = ?");
    values.push(normTitle(normalized.title));
  }

  if (sets.length === 0) return;

  sets.push("last_edited_at = datetime('now')");
  values.push(id, COMMUNITY);

  await db
    .prepare(`UPDATE events SET ${sets.join(", ")} WHERE id = ? AND community = ?`)
    .bind(...values)
    .run();
}

export async function deleteEvent(db, id) {
  await db
    .prepare("DELETE FROM events WHERE id = ? AND community = ?")
    .bind(id, COMMUNITY)
    .run();
}

function stripTrailingDateStamp(slug) {
  return String(slug || "event")
    .replace(/-\d{8}(?:-\d+)?$/, "")
    .replace(/^-+|-+$/g, "") || "event";
}

function allocateRepeatSlug(baseSlug, startsIso, usedSlugs) {
  const stamp = String(startsIso || "").slice(0, 10).replace(/-/g, "");
  const base = stamp ? `${baseSlug}-${stamp}` : baseSlug;
  if (!usedSlugs.has(base)) return base;
  let n = 2;
  while (usedSlugs.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/**
 * Repeats an existing event onto multiple new dates.
 * Each item in `occurrences` is `{ event_starts_at, event_ends_at? }` (ISO UTC strings).
 * Skips any date that already has a row with the same normalized title on the same day.
 */
export async function repeatEvent(db, sourceId, occurrences, { enabled = true } = {}) {
  if (!Array.isArray(occurrences) || occurrences.length === 0) {
    throw new Error("Provide at least one date to repeat.");
  }

  const source = await db
    .prepare("SELECT * FROM events WHERE id = ? AND community = ?")
    .bind(sourceId, COMMUNITY)
    .first();
  if (!source) {
    throw new Error("Source event not found.");
  }

  const srcStart = parseValidDate(source.display_event_starts_at);
  const srcEnd = parseValidDate(source.display_event_ends_at);
  const durationMs = srcStart && srcEnd && srcEnd > srcStart ? srcEnd - srcStart : 0;

  const { results: existingRows } = await db
    .prepare("SELECT slug, normalized_title, display_event_starts_at FROM events WHERE community = ?")
    .bind(COMMUNITY)
    .all();

  const usedSlugs = new Set(existingRows.map((r) => r.slug));
  const existingKeys = new Set(
    existingRows
      .filter((r) => r.display_event_starts_at)
      .map((r) => `${r.normalized_title}__${String(r.display_event_starts_at).slice(0, 10)}`)
  );

  const baseSlug = stripTrailingDateStamp(source.slug);
  const created = [];
  const skipped = [];

  for (const occ of occurrences) {
    const startDate = parseValidDate(occ?.event_starts_at);
    if (!startDate) {
      skipped.push({ event_starts_at: occ?.event_starts_at ?? null, reason: "invalid date" });
      continue;
    }
    const startsIso = startDate.toISOString();
    let endsIso = null;
    if (occ?.event_ends_at) {
      const endDate = parseValidDate(occ.event_ends_at);
      if (endDate) endsIso = endDate.toISOString();
    } else if (durationMs > 0) {
      endsIso = new Date(startDate.getTime() + durationMs).toISOString();
    }

    const dupKey = `${source.normalized_title}__${startsIso.slice(0, 10)}`;
    if (existingKeys.has(dupKey)) {
      skipped.push({ event_starts_at: startsIso, reason: "already exists" });
      continue;
    }

    const slug = allocateRepeatSlug(baseSlug, startsIso, usedSlugs);
    usedSlugs.add(slug);
    existingKeys.add(dupKey);

    const cols = ["community", "slug", "normalized_title", "display_enabled", "occurrence_status", "last_edited_at"];
    const vals = [COMMUNITY, slug, source.normalized_title, enabled ? 1 : 0, null];
    const placeholders = ["?", "?", "?", "?", "?", "datetime('now')"];

    for (const [jsonKey, col] of FIELDS) {
      let val = source[`display_${col}`] ?? null;
      if (jsonKey === "event_starts_at") val = startsIso;
      if (jsonKey === "event_ends_at") val = endsIso;
      // Seed both display_* and ingested_* so newly repeated dates don't show false diffs.
      cols.push(`display_${col}`, `ingested_${col}`);
      vals.push(val, val);
      placeholders.push("?", "?");
    }

    const tags = source.display_tags ?? "[]";
    cols.push("display_tags", "ingested_tags");
    vals.push(tags, tags);
    placeholders.push("?", "?");

    await db
      .prepare(`INSERT INTO events (${cols.join(", ")}) VALUES (${placeholders.join(", ")})`)
      .bind(...vals)
      .run();

    created.push({ slug, event_starts_at: startsIso, event_ends_at: endsIso });
  }

  return { created, skipped };
}

export async function setCommunityEnabled(db, enabled) {
  await db
    .prepare("UPDATE communities SET display_enabled = ?, updated_at = datetime('now') WHERE name = ?")
    .bind(enabled ? 1 : 0, COMMUNITY)
    .run();
}

export async function getCommunityState(db) {
  const row = await db
    .prepare("SELECT display_enabled FROM communities WHERE name = ?")
    .bind(COMMUNITY)
    .first();
  return { enabled: !!row?.display_enabled };
}

// Public feed: returns ONLY live events — enabled, not cancelled, and not yet ended.
// Mirrors d1-overrides.js and computeEventState() exactly.
export async function getPublicFeed(db) {
  const community = await db
    .prepare("SELECT display_enabled, updated_at FROM communities WHERE name = ?")
    .bind(COMMUNITY)
    .first();
  if (!community?.display_enabled) return { events: [], lastSyncedAt: community?.updated_at ?? null };

  const { results } = await db
    .prepare(
      `SELECT * FROM events
       WHERE community = ?
         AND display_enabled = 1
         AND (occurrence_status IS NULL OR occurrence_status != 'cancelled')
         AND COALESCE(NULLIF(display_event_ends_at, ''), display_event_starts_at) >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       ORDER BY display_event_starts_at`
    )
    .bind(COMMUNITY)
    .all();

  const events = results.map((row) => {
    const event = {};
    for (const [jsonKey, col] of FIELDS) event[jsonKey] = row[`display_${col}`];
    event.slug = row.slug;
    event.tags = JSON.parse(row.display_tags ?? "[]");
    return event;
  });

  return { events, lastSyncedAt: community.updated_at };
}
