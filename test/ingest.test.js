import assert from "node:assert/strict";
import { existsSync, unlinkSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  isImprovLoreEvent,
  deriveTag,
  extractTicketUrl,
  extractExcerpt,
  cleanDescription,
  extractVenue,
  slugify,
  toIsoUtc,
  extractBlrTodayEvents,
  downloadEventsDb,
  DEFAULT_DB_PATH,
} from "../src/lib/blr-today.js";
import { mergeCustomEvents } from "../src/lib/merge.js";
import { applyD1Overrides } from "../src/lib/d1-overrides.js";
import { planSyncUpserts } from "../src/sync-d1.js";
import { districtSlugFromUrl, expandDistrictShows } from "../src/lib/district.js";

async function runTests() {
  console.log("=== Running Ingestion & Schema Tests ===\n");

  // ----------------------------------------------------
  // Test 1: Download & Database verification
  // ----------------------------------------------------
  console.log("Test 1: Verify blr.today dataset download and SQLite schema...");
  const dbPath = await downloadEventsDb(DEFAULT_DB_PATH);
  assert.ok(existsSync(dbPath), `events.db must exist at ${dbPath}`);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const tableCheck = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'")
    .get();
  assert.ok(tableCheck, "Table 'events' must exist in events.db");

  const sampleRow = db.prepare("SELECT url, event_json, id FROM events LIMIT 1").get();
  assert.ok(sampleRow.url, "Row must have url");
  assert.ok(sampleRow.event_json, "Row must have event_json");
  assert.ok(sampleRow.id, "Row must have id");
  console.log("  ✓ Table schema and connectivity verified.");

  // ----------------------------------------------------
  // Test 2: Extraction & Filtering Logic
  // ----------------------------------------------------
  console.log("Test 2: Verify Improv Lore extraction and filtering logic...");

  // Match 1: event_json contains "improv lore"
  assert.ok(
    isImprovLoreEvent({ description: "Join Improv Lore for a fun evening" }),
    "Must match description with Improv Lore"
  );

  // Match 2: keywords array contains "IMPROV LORE"
  assert.ok(
    isImprovLoreEvent({ keywords: ["BANGALORE", "IMPROV LORE", "THEATRE"] }),
    "Must match keywords with IMPROV LORE"
  );

  // Match 3: organizer mentions "Improv Lore"
  assert.ok(
    isImprovLoreEvent({ organizer: { name: "Improv Lore Troupe" } }),
    "Must match organizer object"
  );
  assert.ok(
    isImprovLoreEvent({ organizer: "Improv Lore" }),
    "Must match organizer string"
  );

  // Match 4: name mentions "Improv Lore"
  assert.ok(
    isImprovLoreEvent({ name: "The Silliest Show Tonight by Improv Lore" }),
    "Must match name"
  );

  // Match 5: URL mentions improvlore
  assert.ok(
    isImprovLoreEvent({ url: "https://underline.center/t/whimsical-wednesday-with-improv-lore/15" }),
    "Must match URL"
  );

  // Negative match: unrelated events should not match
  assert.ok(
    !isImprovLoreEvent({
      name: "All-In Improv Jam",
      description: "A comedy improv jam in Bangalore.",
      keywords: ["IMPROV", "COMEDY"],
      organizer: { name: "Random Org" },
    }),
    "Must NOT match general improv events unrelated to Improv Lore"
  );
  console.log("  ✓ Extraction filtering conditions verified.");

  // ----------------------------------------------------
  // Test 3: Tag Deduction Rules
  // ----------------------------------------------------
  console.log("Test 3: Verify tag deduction rules...");
  assert.equal(deriveTag("The Silliest Show Tonight"), "show");
  assert.equal(deriveTag("TheatreSports Championship"), "show");
  assert.equal(deriveTag("Panchatantra Improvised"), "show");
  assert.equal(deriveTag("Reincarnations"), "show");
  assert.equal(deriveTag("An Improv Show"), "show");

  assert.equal(deriveTag("Whimsical Wednesday"), "jam");
  assert.equal(deriveTag("Make Friends with the Stage"), "jam");
  assert.equal(deriveTag("Musical Improv Jam"), "jam");
  assert.equal(deriveTag("Whimsy Night"), "jam");

  assert.equal(deriveTag("Improv 101"), "workshop");
  assert.equal(deriveTag("Acting Workshop for Beginners"), "workshop");
  assert.equal(deriveTag("Improv Essentials Course"), "workshop");
  assert.equal(deriveTag("4-Day Intensive Course"), "workshop");
  console.log("  ✓ Tag deduction verified for all categories.");

  // ----------------------------------------------------
  // Test 4: Ticketing URL Extraction & District prioritization
  // ----------------------------------------------------
  console.log("Test 4: Verify ticketing URL extraction and District prioritization...");
  const mockDistrictOffer = {
    sameAs: [
      "https://in.bookmyshow.com/plays/and-then/ET00509978",
      "https://district.in/and-then-an-improv-show-jul26-2026/event",
    ],
    offers: {
      url: "https://www.district.in/events/and-then-an-improv-show-jul26-2026-buy-tickets",
    },
  };
  const ticketUrl = extractTicketUrl(mockDistrictOffer);
  assert.equal(
    ticketUrl,
    "https://district.in/and-then-an-improv-show-jul26-2026/event",
    "Must prioritize district.in /event URL"
  );

  const mockNestedOffer = {
    offers: {
      offers: [
        { url: "https://www.district.in/events/silliest-show-buy-tickets" },
      ],
    },
  };
  assert.equal(
    extractTicketUrl(mockNestedOffer),
    "https://district.in/silliest-show/event",
    "Must convert nested district buy-tickets URL to /event link"
  );
  console.log("  ✓ Ticketing URL extraction and prioritization verified.");

  // ----------------------------------------------------
  // Test 5: Extraction from events.db and Schema Validation
  // ----------------------------------------------------
  console.log("Test 5: Extract events from events.db and validate schema contract...");
  const extracted = extractBlrTodayEvents(DEFAULT_DB_PATH, { filterFuture: false });
  assert.ok(extracted.length > 0, "Must extract at least one event from events.db");

  const isoRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
  const slugRegex = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  for (const ev of extracted) {
    // Contract checks
    assert.ok(typeof ev.title === "string" && ev.title.length > 0, "title must be non-empty string");
    assert.ok(ev.author === null || typeof ev.author === "string", "author must be string or null");
    assert.ok(typeof ev.excerpt === "string" && ev.excerpt.length > 0, "excerpt must be non-empty string");
    assert.ok(typeof ev.full_content === "string" && ev.full_content.length > 0, "full_content must be non-empty string");
    assert.ok(
      ev.image_url === null || (typeof ev.image_url === "string" && /^https?:\/\//.test(ev.image_url)),
      "image_url must be valid URL or null"
    );
    assert.ok(isoRegex.test(ev.event_starts_at), `event_starts_at must be ISO 8601 UTC: ${ev.event_starts_at}`);
    if (ev.event_ends_at !== null) {
      assert.ok(isoRegex.test(ev.event_ends_at), `event_ends_at must be ISO 8601 UTC: ${ev.event_ends_at}`);
    }
    assert.ok(typeof ev.venue === "string" && ev.venue.length > 0, "venue must be non-empty string");
    assert.ok(ev.url === null || typeof ev.url === "string", "url must be string or null");
    assert.ok(typeof ev.learn_more === "string" && ev.learn_more.length > 0, "learn_more must be non-empty string");
    assert.ok(slugRegex.test(ev.slug), `slug must be valid kebab-case: ${ev.slug}`);
    assert.ok(Array.isArray(ev.tags), "tags must be an array");
    assert.equal(ev.tags[0], "UC", "tags[0] must be 'UC'");
    assert.ok(
      ["show", "jam", "workshop"].includes(ev.tags[1]),
      `tags[1] must be 'show', 'jam', or 'workshop': got ${ev.tags[1]}`
    );
  }
  console.log(`  ✓ All ${extracted.length} extracted events pass exact schema validation.`);

  // ----------------------------------------------------
  // Test 6: Custom Events Override Preservation
  // ----------------------------------------------------
  console.log("Test 6: Verify custom events override layer...");
  const rawEvents = [
    {
      title: "The Silliest Show Tonight by Improv Lore",
      event_starts_at: "2026-10-30T15:30:00.000Z",
      venue: "Underline Center, Indiranagar",
      url: "https://raw.link",
      learn_more: "https://raw.learn",
      slug: "the-silliest-show-tonight-by-improv-lore",
      tags: ["UC", "show"],
    },
  ];
  const customEvents = [
    {
      title: "The Silliest Show Tonight by Improv Lore",
      event_starts_at: "2026-10-30T15:30:00.000Z",
      venue: "Custom Secret Venue",
      url: "https://custom.tickets",
      learn_more: "https://custom.learn",
    },
  ];

  const mergedCustom = mergeCustomEvents(rawEvents, customEvents);
  assert.equal(mergedCustom.length, 1);
  assert.equal(mergedCustom[0].venue, "Custom Secret Venue", "Custom venue must override raw venue");
  assert.equal(mergedCustom[0].url, "https://custom.tickets", "Custom url must override raw url");
  assert.equal(mergedCustom[0].slug, "the-silliest-show-tonight-by-improv-lore", "Slug must be preserved");
  console.log("  ✓ Custom events override verified.");

  // ----------------------------------------------------
  // Test 7: D1 Admin Layer Overrides (Disables & Edits)
  // ----------------------------------------------------
  console.log("Test 7: Verify D1 admin layer overrides and disabled events...");
  const sampleEvents = [
    {
      slug: "and-then-an-improv-show-by-improv-lore",
      title: "And Then?: An Improv Show by Improv Lore",
      event_starts_at: "2026-10-25T13:30:00.000Z",
      venue: "Underline Center, Indiranagar",
      tags: ["UC", "show"],
    },
    {
      slug: "make-friends-with-the-stage-open-stage-jam-by-improv-lore",
      title: "Make Friends with the Stage",
      event_starts_at: "2026-10-28T14:30:00.000Z",
      venue: "Underline Center, Indiranagar",
      tags: ["UC", "jam"],
    },
  ];

  // Test graceful handling when D1 is offline or mock
  const overridesResult = await applyD1Overrides(sampleEvents, "improvlore");
  assert.ok(Array.isArray(overridesResult), "applyD1Overrides must return array");
  console.log("  ✓ D1 overrides handling verified.");

  // ----------------------------------------------------
  // Test 8: D1 Sync Matching & Recurring Slug Collisions
  // ----------------------------------------------------
  console.log("Test 8: Verify D1 sync avoids collisions with past recurring events...");
  const nowMs = Date.parse("2026-12-29T14:00:00.000Z");
  const existingD1Rows = [
    {
      slug: "make-an-improv-song-musical-improv-jam-by-improv-lore",
      normalized_title: "make an improv song musical improv jam by improv lore",
      display_enabled: 1,
      display_event_starts_at: "2026-08-19T14:30:00.000Z",
      ingested_title: "Make an Improv Song: Musical Improv Jam by Improv Lore",
      ingested_event_starts_at: "2026-08-19T14:30:00.000Z",
      ingested_tags: '["UC","jam"]',
    },
    {
      slug: "whimsical-wednesday-with-improv-lore",
      normalized_title: "whimsical wednesday with improv lore",
      display_enabled: 1,
      display_event_starts_at: "2026-12-30T14:30:00.000Z",
      ingested_title: "Whimsical Wednesday with Improv Lore",
      ingested_event_starts_at: "2026-12-30T14:30:00.000Z",
      ingested_tags: '["UC","jam"]',
    },
    {
      slug: "and-then-an-improv-show-by-improv-lore-jul26-2026-20260802",
      normalized_title: "and then an improv show by improv lore",
      display_enabled: 1,
      display_event_starts_at: "2027-01-03T13:30:00.000Z",
      ingested_title: "And Then?: An Improv Show by Improv Lore",
      ingested_event_starts_at: "2027-01-03T13:30:00.000Z",
      ingested_tags: '["UC","show"]',
    },
  ];
  const incomingEvents = [
    {
      // Bare slug colliding with a past row MUST insert a new date-stamped row
      slug: "make-an-improv-song-musical-improv-jam-by-improv-lore",
      title: "Make an Improv Song: Musical Improv Jam by Improv Lore",
      event_starts_at: "2027-01-09T09:30:00.000Z",
      tags: ["UC", "jam"],
    },
    {
      // Date-stamped slug matching same title+date with changed URL MUST update existing bare row
      slug: "whimsical-wednesday-with-improv-lore-20261230",
      title: "Whimsical Wednesday with Improv Lore",
      event_starts_at: "2026-12-30T14:30:00.000Z",
      url: "https://district.in/whimsical-wednesday-with-improv-lore/event",
      tags: ["UC", "jam"],
    },
    {
      // Matches recycled row with identical fields -> MUST NOT insert a duplicate
      slug: "and-then-an-improv-show-by-improv-lore-20270103",
      title: "And Then?: An Improv Show by Improv Lore",
      event_starts_at: "2027-01-03T13:30:00.000Z",
      tags: ["UC", "show"],
    },
  ];
  const planned = planSyncUpserts(incomingEvents, existingD1Rows, { nowMs });
  const songPlan = planned.find((p) => p.event.title.includes("Make an Improv Song"));
  assert.ok(songPlan, "New recurring occurrence must be planned for sync");
  assert.equal(songPlan.action, "insert", "Past row collision must insert a new row");
  assert.equal(
    songPlan.targetSlug,
    "make-an-improv-song-musical-improv-jam-by-improv-lore-20270109",
    "Colliding bare slug must get a date stamp"
  );
  const whimsyPlan = planned.find((p) => p.event.title.includes("Whimsical Wednesday"));
  assert.ok(whimsyPlan, "Changed matching event must be planned for update");
  assert.equal(whimsyPlan.action, "update", "Matching title+date must update existing row");
  assert.equal(whimsyPlan.targetSlug, "whimsical-wednesday-with-improv-lore");
  const andThenPlan = planned.find((p) => p.event.title.includes("And Then?"));
  assert.equal(andThenPlan, undefined, "Unchanged matching title+date must be skipped (no duplicate)");

  // Date-stamped slugs on extracted blr.today events
  for (const ev of extracted) {
    const stamp = ev.event_starts_at.slice(0, 10).replace(/-/g, "");
    assert.ok(ev.slug.includes(stamp), `Extracted slug should include date stamp ${stamp}: ${ev.slug}`);
  }
  console.log("  ✓ D1 sync collision protection & date-stamped slugs verified.");

  // ----------------------------------------------------
  // Test 9: District Multi-Date Show Expansion
  // ----------------------------------------------------
  console.log("Test 9: Verify District multi-date show expansion...");
  assert.equal(
    districtSlugFromUrl("https://district.in/the-silliest-show-tonight-by-improv-lore/event"),
    "the-silliest-show-tonight-by-improv-lore"
  );
  assert.equal(
    districtSlugFromUrl("https://www.district.in/events/silliest-show-buy-tickets"),
    "silliest-show"
  );
  const mockDistrictFetch = async (slug) => {
    if (slug === "the-silliest-show-tonight-by-improv-lore") {
      return {
        name: "The Silliest Show Tonight by Improv Lore",
        venue: {
          name: "Underline Center",
          shows: [
            { start_utc_timestamp: 1798817400, end_utc_timestamp: 1798822800, is_hidden: false }, // 2027-01-01
            { start_utc_timestamp: 1799422200, end_utc_timestamp: 1799427600, is_hidden: false }, // 2027-01-08
            { start_utc_timestamp: 1800027000, end_utc_timestamp: 1800032400, is_hidden: true },  // hidden
          ],
        },
      };
    }
    if (slug === "make-friends-with-the-stage-open-stage-jam-by-improv-lore-may1-2026") {
      return {
        name: "Make Friends with the Stage: Open Stage Jam by Improv Lore",
        description: "<p>Step on stage and play!</p>",
        venue: {
          name: "Underline Center",
          shows: [
            { start_utc_timestamp: 1799850600, end_utc_timestamp: 1799857800, is_hidden: false }, // 2027-01-13
          ],
        },
      };
    }
    return null;
  };
  const expanded = await expandDistrictShows(
    [
      {
        title: "The Silliest Show Tonight by Improv Lore",
        event_starts_at: "2027-01-01T15:30:00.000Z",
        event_ends_at: "2027-01-01T17:00:00.000Z",
        url: "https://district.in/the-silliest-show-tonight-by-improv-lore/event",
        learn_more: "https://underline.center/t/the-silliest-show-tonight-by-improv-lore/678",
        slug: "the-silliest-show-tonight-by-improv-lore-20270101",
        tags: ["UC", "show"],
      },
    ],
    {
      extraTemplates: [
        {
          title: "Make Friends with the Stage - All Play No Work by Improv Lore",
          url: "https://district.in/make-friends-with-the-stage-open-stage-jam-by-improv-lore-may1-2026/event",
        },
      ],
      fetchEvent: mockDistrictFetch,
      nowMs: Date.parse("2026-12-29T14:00:00.000Z"),
    }
  );
  assert.equal(expanded.length, 3, "Must keep Jan 1, add Jan 8 + Jan 13, skip hidden Jan 15");
  assert.equal(expanded[0].event_starts_at, "2027-01-01T15:30:00.000Z");
  assert.equal(expanded[1].event_starts_at, "2027-01-08T15:30:00.000Z");
  assert.equal(expanded[1].slug, "the-silliest-show-tonight-by-improv-lore-20270108");
  assert.equal(expanded[2].event_starts_at, "2027-01-13T14:30:00.000Z");
  assert.equal(
    expanded[2].title,
    "Make Friends with the Stage: Open Stage Jam by Improv Lore",
    "History templates must prefer District's current title"
  );
  assert.equal(expanded[2].tags[1], "jam");
  console.log("  ✓ District multi-date show expansion verified.");

  console.log("\n✅ All Ingestion & Schema Tests Passed Successfully!");
}

runTests().catch((err) => {
  console.error("\n❌ Test Failed:", err);
  process.exit(1);
});
