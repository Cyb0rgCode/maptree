// MapTree background service worker.
//
// Flow:
//  1. Navigate active tab to Maps search URL
//  2. SCRAPE_FEED → list of {name, url} from results feed
//  3. For each place:
//       a. Check place_history cache (14-day TTL) — if hit, skip b/c entirely
//       b. Navigate tab → SCRAPE_DETAIL → rawText + imageUrls
//       c. Dedicated Gemini VISION call → OCR images → structured menu JSON
//       d. Save result to place_history cache
//  4. Single text-only Gemini RANKING call using cached+fresh place data
//  5. Return ranked recommendations to side panel

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

// ── Place history cache ───────────────────────────────────────────────────────
const CACHE_TTL = 14 * 24 * 60 * 60 * 1000; // 14 days

function placeKey(url) {
  // Stable key: lowercase place-name slug from URL (immune to zoom/coordinate changes).
  const m = url.match(/\/maps\/place\/([^/@?#]+)/);
  return m ? decodeURIComponent(m[1].replace(/\+/g, " ")).toLowerCase().trim() : url;
}

async function getCachedPlace(key) {
  const { place_history = {} } = await chrome.storage.local.get("place_history");
  const entry = place_history[key];
  if (!entry || Date.now() - entry.cachedAt > CACHE_TTL) return null;
  return entry;
}

async function setCachedPlace(key, place) {
  const { place_history = {} } = await chrome.storage.local.get("place_history");
  place_history[key] = { ...place, cachedAt: Date.now() };
  await chrome.storage.local.set({ place_history });
}

async function getConfig() {
  const { geminiApiKey, geminiModel } = await chrome.storage.local.get([
    "geminiApiKey", "geminiModel"
  ]);
  return { apiKey: geminiApiKey, model: geminiModel || "gemini-2.5-flash" };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function progress(text) {
  chrome.runtime.sendMessage({ type: "PROGRESS", text }).catch(() => {});
}

function waitForTabLoad(tabId, timeout = 25000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("Tab load timeout."));
    }, timeout);
    function listener(id, info) {
      if (id === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function sendToTab(tabId, msg, timeout = 18000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Content script "${msg.type}" timed out.`)),
      timeout
    );
    chrome.tabs.sendMessage(tabId, msg, (res) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(res);
    });
  });
}

async function ensureContentScript(tabId) {
  try {
    await sendToTab(tabId, { type: "PING" }, 2000);
  } catch (_) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content.js"] });
    await sleep(500);
  }
}

// ── Image fetching ─────────────────────────────────────────────────────────────
async function fetchImageBase64(url) {
  try {
    const r = await fetch(url, { credentials: "omit" });
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    const mimeType = r.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
    return { data: btoa(bin), mimeType };
  } catch {
    return null;
  }
}

async function fetchImages(imageUrls) {
  const results = [];
  for (const url of imageUrls.slice(0, 10)) {
    const img = await fetchImageBase64(url);
    if (img) results.push(img);
  }
  return results;
}

// ── Stage 1: OCR menu images ───────────────────────────────────────────────────
// Dedicated vision call: Gemini reads ONLY the images and returns a structured menu.
// This is separate from the ranking call so Gemini focuses entirely on accurate OCR.
async function ocrMenuImages(apiKey, model, images) {
  if (!images.length) return null;

  const parts = [
    {
      text: [
        `You will see ${images.length} image(s) from a Google Maps place page.`,
        "Some are photos of printed menus, menu boards, or digital menu screens.",
        "Others may be food/drink photos, interior shots, or unrelated images — ignore those.",
        "",
        "For EVERY image that IS a menu (printed, handwritten, board, or digital):",
        "  1. OCR ALL visible text with exact spelling, punctuation, and prices as written.",
        "  2. Identify section headers (e.g. Entrées, Starters, Mains, Desserts, Boissons, Drinks…).",
        "  3. For each item: exact name, price as printed, short description if shown.",
        "  4. If a price is partially illegible, write what you can see (e.g. '1?.50').",
        "  5. If an item has no visible price, omit the price field entirely — do NOT guess.",
        "  6. Include ALL items — do not summarise or truncate.",
        "",
        'Return ONLY valid JSON (no prose, no code fences):',
        '{',
        '  "found": true,',
        '  "sections": [',
        '    {',
        '      "name": "Section name",',
        '      "items": [',
        '        { "name": "Item name", "price": "8.500 TND", "description": "optional note" }',
        '      ]',
        '    }',
        '  ]',
        '}',
        'If no image is a menu, return: { "found": false, "sections": [] }'
      ].join("\n")
    },
    ...images.map((img) => ({ inline_data: { mime_type: img.mimeType, data: img.data } }))
  ];

  try {
    const r = await fetch(`${GEMINI_BASE}/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts }] })
    });
    if (!r.ok) return null;
    const data = await r.json();
    let text = (
      data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || ""
    ).trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();

    // Try direct parse, then find { } bounds.
    try { return JSON.parse(text); } catch (_) {}
    const s = text.indexOf("{"), e = text.lastIndexOf("}");
    if (s !== -1 && e !== -1) { try { return JSON.parse(text.slice(s, e + 1)); } catch (_) {} }
    return null;
  } catch {
    return null;
  }
}

// ── Maps navigation helpers ───────────────────────────────────────────────────
async function fetchFeed(tabId, query) {
  const searchUrl = "https://www.google.com/maps/search/" + encodeURIComponent(query);
  progress(`Navigating Maps: "${query}"…`);
  await chrome.tabs.update(tabId, { url: searchUrl });
  await waitForTabLoad(tabId);
  await ensureContentScript(tabId);
  await sleep(2000);
  const res = await sendToTab(tabId, { type: "SCRAPE_FEED", delay: 500 });
  if (!res?.ok) throw new Error("Could not scrape feed: " + (res?.error || "unknown"));
  return res.places || [];
}

async function fetchPlaceDetails(tabId, placeUrls, names, apiKey, model) {
  const places = [];

  for (let i = 0; i < placeUrls.length; i++) {
    const name = names[i] || `Place ${i + 1}`;

    // Check cache first — skip navigation + OCR entirely on hit.
    const key = placeKey(placeUrls[i]);
    const cached = await getCachedPlace(key);
    if (cached) {
      progress(`[${i + 1}/${placeUrls.length}] ⚡ [cached] ${cached.name || name}`);
      places.push(cached);
      continue;
    }

    progress(`[${i + 1}/${placeUrls.length}] Visiting: ${name}`);

    try {
      await chrome.tabs.update(tabId, { url: placeUrls[i] });
      await waitForTabLoad(tabId);
      await ensureContentScript(tabId);

      const res = await sendToTab(tabId, { type: "SCRAPE_DETAIL" }, 30000);

      if (!res?.ok || !res.data) {
        progress(`  ⚠ No data for: ${name}`);
        continue;
      }

      // Destructure imageUrls out before the OCR step — keeping a reference then
      // deleting was silently wiping the array before it could be used.
      const { imageUrls, ...place } = res.data;

      // Stage 1: OCR menu images if available.
      if (imageUrls?.length) {
        progress(`  📷 Found ${imageUrls.length} images — fetching…`);
        const images = await fetchImages(imageUrls);
        progress(`  🔍 OCR-ing ${images.length} image(s) with Gemini…`);

        const ocr = await ocrMenuImages(apiKey, model, images);

        if (ocr?.found && ocr.sections?.length) {
          const totalItems = ocr.sections.reduce((n, s) => n + (s.items?.length ?? 0), 0);
          place.menu = ocr.sections;
          progress(`  ✓ Menu extracted: ${totalItems} items across ${ocr.sections.length} section(s)`);
        } else {
          progress(`  ℹ No menu found in images (food/interior photos only)`);
          place.menu = [];
        }
      } else {
        place.menu = [];
      }

      await setCachedPlace(key, place);
      places.push(place);
      progress(`  ✓ Done: ${place.name}`);

    } catch (e) {
      progress(`  ⚠ Skipped (${e.message.slice(0, 80)}): ${name}`);
    }

    if (i < placeUrls.length - 1) await sleep(600);
  }

  return places;
}

// ── Stage 2: text-only ranking call ──────────────────────────────────────────
// No images here — OCR'd menu is already in place.menu as structured JSON.
function buildRankingParts(constraints, places) {
  const parts = [];

  parts.push({
    text: [
      `You are MapTree. A group of ${constraints.friends} people wants to go out together.`,
      `Activity: ${constraints.activity}.`,
      constraints.food ? `Food / preferences: ${constraints.food}.` : "",
      constraints.price ? `Budget: ${constraints.price}.` : "",
      "",
      "Below are real places scraped live from Google Maps.",
      "Each place includes structured data AND a 'menu' field with items OCR'd from",
      "actual menu images (or [] if no menu images were found). The 'rawText' field",
      "contains the full text of the place's Maps page.",
      "",
      "=== SCORING RUBRIC (each criterion 0–20, total /100) ===",
      "groupFit   — Table space, group layout, long-stay tolerance, noise level.",
      "             Critical for cards/games: needs roomy tables, relaxed non-rushed vibe.",
      "rating     — Google rating × review count weight. 4.5★ + 2000 reviews = 20.",
      "             < 3.8★ = 0. Low review count penalises score.",
      "menuMatch  — Alignment of actual menu items with food preferences.",
      "             Score variety + quality if no preference given.",
      "priceMatch — Match with budget tier. Perfect = 20, one tier off = 12, two+ = 4.",
      "vibe       — Atmosphere for the activity: energy, decor, seating, lingering allowed.",
      "",
      "Places data:"
    ].filter(Boolean).join("\n")
  });

  for (const place of places) {
    parts.push({ text: `\n--- ${place.name} ---\n${JSON.stringify(place, null, 2)}` });
  }

  const foodFilter = constraints.food
    ? `Food/preference filter: "${constraints.food}"`
    : "No food/preference filter given.";

  parts.push({
    text: [
      "",
      foodFilter,
      "",
      "Respond with ONLY a JSON array (no prose, no code fences), best place first.",
      "Use OCR'd menu items and prices EXACTLY — do not invent or guess prices.",
      "Include up to 5 places. Schema:",
      "[{",
      '  "rank": 1,',
      '  "name": "...",',
      '  "rating": 4.6,',
      '  "reviews": "1,234 reviews",',
      '  "category": "Italian restaurant",',
      '  "address": "...",',
      '  "hours": "Open · Closes 11 PM",',
      '  "price": "$$",',
      '  "score": 87,',
      '  "scores": { "groupFit": 18, "rating": 17, "menuMatch": 19, "priceMatch": 17, "vibe": 16 },',
      '  "why": "2–4 sentences specific to this group: activity, size, standout items, value.",',
      "",
      "  // Menu rules:",
      "  // • Include ALL items from OCR — do not truncate or summarise.",
      "  // • If a food/preference filter is given, set matched:true on EVERY item that",
      "  //   satisfies it (use semantic understanding, not just string match).",
      "  //   e.g. filter 'pizza' → match 'Margherita', 'Quattro Stagioni', 'Pizza Diavola'.",
      "  // • noMenu:true when no menu images/text were available for this place.",
      "  // • menuFilterMatch: true  = at least one item matched the filter",
      "  //                   false = filter given but zero items matched",
      "  //                   null  = no filter given",
      "  // • filterNote: plain-English summary shown to the user,",
      "  //   e.g. 'Found 4 pizza items ✓' or 'No pizza found in this menu ✗' or ''",
      '  "noMenu": false,',
      '  "menuFilterMatch": true,',
      '  "filterNote": "Found 4 pizza items ✓",',
      '  "menu": [',
      "    {",
      '      "section": "Starters",',
      '      "items": [',
      '        { "name": "Bruschetta", "price": "8 TND", "description": "...", "matched": false },',
      '        { "name": "Pizza Margherita", "price": "22 TND", "matched": true }',
      "      ]",
      "    }",
      "  ],",
      '  "mapsUrl": "..."',
      "}]"
    ].join("\n")
  });

  return parts;
}

async function callGemini(apiKey, model, parts) {
  const r = await fetch(`${GEMINI_BASE}/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({ contents: [{ role: "user", parts }] })
  });
  if (!r.ok) {
    const body = await r.text();
    throw new Error(`Gemini ${r.status}: ${body.slice(0, 400)}`);
  }
  const data = await r.json();
  return data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("\n") || "";
}

function parseResult(text) {
  let t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = t.indexOf("["), end = t.lastIndexOf("]");
  if (start !== -1 && end !== -1) {
    try { return { recs: JSON.parse(t.slice(start, end + 1)), raw: text }; } catch (_) {}
  }
  return { recs: null, raw: text };
}

// ── Main agent ────────────────────────────────────────────────────────────────
async function runAgent(constraints, tabId) {
  const { apiKey, model } = await getConfig();
  if (!apiKey) throw new Error("No Gemini API key. Click ⚙️ to add one.");

  const maxCards = Math.min(parseInt(constraints.maxCards) || 8, 15);

  // Food/preferences are used AFTER menu extraction for ranking — not in the Maps search.
  // Searching "café pizza" would narrow the feed too early and miss places that serve it.
  const queryParts = [constraints.activity, constraints.location || "near me"];

  const feedPlaces = await fetchFeed(tabId, queryParts.join(" "));
  if (!feedPlaces.length) throw new Error("No places found. Try a more specific location.");

  const toVisit = feedPlaces.slice(0, maxCards);
  progress(`Found ${feedPlaces.length} places — visiting ${toVisit.length}…`);

  // Stage 1 (per-place): scrape + OCR
  const placeDetails = await fetchPlaceDetails(
    tabId,
    toVisit.map((p) => p.url),
    toVisit.map((p) => p.name),
    apiKey,
    model
  );

  if (!placeDetails.length) throw new Error("Could not read any place details.");

  const withMenu = placeDetails.filter((p) => p.menu?.length > 0).length;
  progress(`Ranking ${placeDetails.length} places (${withMenu} with menus) with Gemini…`);

  // Stage 2 (once): text-only ranking
  const parts = buildRankingParts(constraints, placeDetails);
  const raw = await callGemini(apiKey, model, parts);
  return parseResult(raw);
}

// ── Side panel opener ─────────────────────────────────────────────────────────
chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
});

// ── Message listener ──────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "RUN") {
    runAgent(msg.constraints, msg.tabId)
      .then((result) => {
        chrome.storage.local.set({ lastResult: result, lastRunAt: Date.now() });
        sendResponse({ ok: true, ...result });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});
