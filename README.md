# 🌳 MapTree — Group Spot Finder

Chrome extension that **navigates Google Maps like a human**, scrapes each place's text and menu photos, OCRs the menus with Gemini Vision, then ranks the best spots for your group.

> Works without any paid Maps API. Pure DOM scraping + Gemini generative API.

---

## How it works

```
Side panel (form)
      │ RUN
      ▼
Background service worker
  1. Navigate Maps tab → search feed (DOM scrape)
  2. For each place (up to 15):
       • Check 14-day local cache → skip if hit
       • Navigate to place detail page
       • Scrape text: name, rating, address, hours, price, category
       • Click Photos → Menu tab → collect menu photo URLs
       • Fetch images → Gemini Vision OCR → structured menu JSON
       • Save to cache
  3. Single text-only Gemini call → ranked recommendations
      ▼
Side panel renders cards with:
  • Score bars (groupFit / rating / menuMatch / priceMatch / vibe, each /20)
  • Full menu with matched items highlighted
  • Filter banners ("Found 4 pizza items ✓" / "No pizza found ✗" / "No menu available")
  • Open in Google Maps link
```

**Two-stage Gemini pipeline:**
- **Stage 1 (per place):** Vision call — OCR only. Gemini reads menu photos, returns structured JSON with sections + items + prices.
- **Stage 2 (once):** Text-only ranking call. Gemini scores all places against your constraints and returns ranked recommendations.

Food/preference filter is applied **after** menu extraction — it never narrows the Maps search query, so you don't miss places that serve your food but don't label themselves that way.

---

## Features

- **Live Maps navigation** — no Maps API key needed, no stale data
- **Menu photo OCR** — reads printed/handwritten/digital menus from photos
- **Full menu display** — every item, price, and description shown in results
- **Filter highlighting** — matched items highlighted yellow; miss shown in red banner
- **Place history cache** — 14-day local cache skips re-scraping visited places
- **Dark mode** — system preference detected, toggle with 🌙/☀️
- **Score bars** — 5-dimension breakdown per place
- **Side panel UI** — form on the left, scrollable results on the right

---

## Install (unpacked)

1. Get a free Gemini API key: https://aistudio.google.com/apikey
2. Open `chrome://extensions`, enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** → select the `maptree` folder.
4. Click the MapTree toolbar icon to open the side panel.
5. Click ⚙️ → paste your API key → Save.

---

## Usage

1. Fill in the form:
   - **Friends** — group size (affects groupFit scoring)
   - **Location** — neighbourhood, city, landmark (blank = "near me")
   - **Activity** — restaurant / café + cards / café chill / bar / anything fun
   - **Food / preferences** — pizza, vegetarian, quiet rooftop… (post-OCR filter)
   - **Budget** — Any / $ / $$ / $$$
   - **Places to visit** — slider 3–15 (more = slower + more API calls)
2. Click **Find spots**.
3. MapTree navigates Maps in the background, visits each place, reads menus, and returns ranked cards.

---

## Files

| File | Role |
|------|------|
| `manifest.json` | MV3 config — permissions, side panel, content script |
| `src/background.js` | Orchestrator: Maps nav, scrape loop, OCR, ranking, cache |
| `src/content.js` | Injected on Maps pages: feed scraper, detail scraper, photo collector |
| `src/sidepanel.html/css/js` | Main UI — form, results cards, menu renderer, dark mode |
| `src/options.html/js` | API key + model settings page |

---

## Models

Any Gemini model works. Default: `gemini-2.5-flash`.

Free tier (as of mid-2025): 15 RPM / 1500 RPD for Gemini 2.5 Flash.
Each MapTree run uses **N+1 Gemini calls** (N = places without cache hits, 1 = ranking call).
Cache hits cut that down significantly on repeat searches.

---

## Permissions used

| Permission | Why |
|---|---|
| `tabs` | Navigate the Maps tab during scraping |
| `scripting` | Inject content script dynamically after navigation |
| `storage` | API key, theme, last result, place history cache |
| `sidePanel` | Open the side panel on toolbar click |
| `activeTab` | Initial tab access |
| `https://www.google.com/maps/*` | Content script host match |
| `https://generativelanguage.googleapis.com/*` | Gemini API calls |
| `https://*.googleusercontent.com/*` | Fetch menu photos for OCR |

---

## Limitations

- Google Maps DOM selectors may break on Maps updates (no official scraping API).
- OCR quality depends on photo clarity; blurry/angled menu photos may yield partial results.
- Scraping 15 places takes ~3–5 minutes (navigation + photo loading + OCR per place).
- Chrome 114+ required for side panel API.
