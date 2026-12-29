import { normTitle } from "./merge.js";
import { cleanDescription, deriveTag, extractExcerpt, slugify } from "./blr-today.js";
import { VENUE } from "./config.js";

const DISTRICT_API = "https://api-events.district.in/event/getBySlug/";

/**
 * Extracts a District event slug from either:
 *   - https://district.in/<slug>/event
 *   - https://www.district.in/events/<slug>-buy-tickets
 */
export function districtSlugFromUrl(url) {
  if (!url || typeof url !== "string") return null;
  try {
    const parsed = new URL(url.trim());
    if (!/(^|\.)district\.in$/i.test(parsed.hostname)) return null;
    const parts = parsed.pathname.split("/").filter(Boolean);
    const eventIdx = parts.lastIndexOf("event");
    if (eventIdx > 0) return parts[eventIdx - 1];
    const eventsIdx = parts.indexOf("events");
    if (eventsIdx >= 0 && parts[eventsIdx + 1]) {
      return parts[eventsIdx + 1].replace(/-buy-tickets$/i, "");
    }
    return null;
  } catch {
    return null;
  }
}

export async function fetchDistrictEvent(slug) {
  const res = await fetch(`${DISTRICT_API}${encodeURIComponent(slug)}`, {
    headers: { "User-Agent": "UC-ingest/1.0", Accept: "application/json" },
  });
  if (!res.ok) return null;
  const json = await res.json();
  return json?.data ?? null;
}

function toIsoFromUnixSeconds(ts) {
  if (typeof ts !== "number" || Number.isNaN(ts)) return null;
  return new Date(ts * 1000).toISOString();
}

function dateStampOf(isoStr) {
  return String(isoStr || "").slice(0, 10).replace(/-/g, "");
}

function formatVenue(name) {
  if (!name) return VENUE;
  if (/^underline center$/i.test(name.trim())) return VENUE;
  return name.trim();
}

/**
 * Expands multi-date District.in events (e.g. weekly shows like Silliest Show)
 * and checks known District URLs from D1 history so upcoming dates missing from
 * blr.today's single-date snapshot are still ingested.
 */
export async function expandDistrictShows(
  events,
  { extraTemplates = [], fetchEvent = fetchDistrictEvent, nowMs = Date.now() } = {}
) {
  const existingKeys = new Set();
  const seenSlugs = new Set();
  const templatesByDistrictSlug = new Map();

  for (const ev of events) {
    const dateKey = String(ev.event_starts_at || "").slice(0, 10);
    if (dateKey) existingKeys.add(`${normTitle(ev.title)}__${dateKey}`);
    if (ev.slug) seenSlugs.add(ev.slug);

    const dSlug = districtSlugFromUrl(ev.url) || districtSlugFromUrl(ev.learn_more);
    if (dSlug && !templatesByDistrictSlug.has(dSlug)) {
      templatesByDistrictSlug.set(dSlug, ev);
    }
  }

  for (const tpl of extraTemplates) {
    const dSlug = districtSlugFromUrl(tpl.url) || districtSlugFromUrl(tpl.learn_more);
    if (dSlug && !templatesByDistrictSlug.has(dSlug)) {
      templatesByDistrictSlug.set(dSlug, { ...tpl, _fromHistory: true });
    }
  }

  const expanded = [...events];

  for (const [dSlug, tpl] of templatesByDistrictSlug.entries()) {
    let data;
    try {
      data = await fetchEvent(dSlug);
    } catch {
      continue;
    }
    if (!data) continue;

    const shows = data.venue?.shows ?? [];
    if (!Array.isArray(shows) || shows.length === 0) continue;

    const fromHistory = !!tpl._fromHistory;
    const title = (fromHistory ? data.name || tpl.title : tpl.title || data.name || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!title) continue;
    const titleKey = normTitle(title);

    const districtDesc = cleanDescription(data.description);
    const fullContent = fromHistory
      ? districtDesc || tpl.full_content || ""
      : tpl.full_content || districtDesc || "";
    const excerpt = fromHistory
      ? extractExcerpt(fullContent) || tpl.excerpt || ""
      : tpl.excerpt || extractExcerpt(fullContent) || "";
    const imageUrl = fromHistory
      ? data.horizontal_cover_image || data.cover_image || tpl.image_url || null
      : tpl.image_url || data.horizontal_cover_image || data.cover_image || null;
    const venue = fromHistory
      ? formatVenue(data.venue?.name) || tpl.venue || VENUE
      : tpl.venue || formatVenue(data.venue?.name);
    const ticketUrl = fromHistory
      ? `https://district.in/${dSlug}/event`
      : tpl.url || `https://district.in/${dSlug}/event`;
    const learnMore = fromHistory
      ? ticketUrl
      : tpl.learn_more || ticketUrl;
    const tags = fromHistory
      ? ["UC", deriveTag(title, fullContent)]
      : Array.isArray(tpl.tags) && tpl.tags.length > 0
        ? tpl.tags
        : ["UC", deriveTag(title, fullContent)];
    const baseSlug = slugify(title) || dSlug;

    for (const show of shows) {
      if (show.is_hidden) continue;
      const startsAt = toIsoFromUnixSeconds(show.start_utc_timestamp);
      const endsAt = toIsoFromUnixSeconds(show.end_utc_timestamp);
      if (!startsAt) continue;

      const endMs = endsAt ? new Date(endsAt).getTime() : new Date(startsAt).getTime();
      if (endMs < nowMs) continue;

      const dateKey = startsAt.slice(0, 10);
      const groupKey = `${titleKey}__${dateKey}`;
      if (existingKeys.has(groupKey)) continue;
      existingKeys.add(groupKey);

      const stamp = dateStampOf(startsAt);
      let slug = baseSlug.endsWith(`-${stamp}`) ? baseSlug : `${baseSlug}-${stamp}`;
      let n = 2;
      while (seenSlugs.has(slug)) {
        slug = `${baseSlug}-${stamp}-${n++}`;
      }
      seenSlugs.add(slug);

      expanded.push({
        title,
        author: tpl.author ?? null,
        excerpt,
        full_content: fullContent,
        image_url: imageUrl,
        event_starts_at: startsAt,
        event_ends_at: endsAt,
        venue,
        url: ticketUrl,
        learn_more: learnMore,
        tags,
        slug,
      });
    }
  }

  return expanded.sort((a, b) => new Date(a.event_starts_at) - new Date(b.event_starts_at));
}
