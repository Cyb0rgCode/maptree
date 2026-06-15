// MapTree content script — injected on every google.com/maps/* page.

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitForElement(selector, timeout = 9000) {
  const el = document.querySelector(selector);
  if (el) return Promise.resolve(el);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { obs.disconnect(); reject(new Error(`Timeout: "${selector}"`)); }, timeout);
    const obs = new MutationObserver(() => {
      const found = document.querySelector(selector);
      if (found) { clearTimeout(timer); obs.disconnect(); resolve(found); }
    });
    obs.observe(document.body, { childList: true, subtree: true });
  });
}

// ── Feed scraper ──────────────────────────────────────────────────────────────
function scrapeFeed() {
  const seen = new Set();
  const places = [];
  document.querySelectorAll('a[href*="/maps/place/"]').forEach((a) => {
    const name = a.getAttribute("aria-label") || a.innerText.trim().split("\n")[0];
    const url = a.href;
    if (!name || !url || seen.has(url)) return;
    seen.add(url);
    const card = a.closest('[role="article"]') || a.closest(".Nv2PK") || a.parentElement;
    places.push({ name, url, previewText: card?.innerText?.trim().slice(0, 300) || name });
  });
  return places;
}

// ── Scroll the detail panel to trigger lazy image loading ────────────────────
async function scrollDetailPanel() {
  const candidates = [
    document.querySelector('[role="main"] > div'),
    document.querySelector(".m6QErb"),
    document.querySelector('[role="main"]')
  ];
  const panel = candidates.find((el) => el && el.scrollHeight > el.clientHeight);
  if (!panel) return;
  for (let step = 0; step < 5; step++) {
    panel.scrollBy(0, 500);
    await sleep(500);
  }
  await sleep(300);
  panel.scrollTo(0, 0);
}

// ── Navigate to Photos → Menu category ───────────────────────────────────────
// Google Maps detail panel has top-level tabs (Overview / Reviews / Photos / About).
// Inside Photos there are category chips: All | Videos | By owner | Menu | Food & drink …
// We click Photos first, wait, then click the Menu chip.
async function activateMenuPhotos() {
  // Step 1: click the "Photos" top-level tab.
  const photosTab = [...document.querySelectorAll('[role="tab"]')]
    .find((t) => /^photos$/i.test(t.innerText.trim()));
  if (photosTab) {
    photosTab.click();
    await sleep(2000); // wait for photo grid + category chips to render
  }

  // Step 2: click the "Menu" category chip inside the photo section.
  // After the Photos tab loads, the chips appear as buttons/tabs in a secondary bar.
  const menuChip = [...document.querySelectorAll('[role="tab"], button')]
    .find((b) => /^menu$/i.test(b.innerText.trim()));
  if (menuChip) {
    menuChip.click();
    await sleep(2000); // wait for menu photos to load
    return true;
  }
  return false;
}

// ── Collect all image URLs from the current page ──────────────────────────────
// Maps photo grids render images as CSS background-image on divs, NOT as <img> tags.
// We must capture both <img> elements AND background-image styles.
function collectImages() {
  const found = new Set();

  function normalise(raw) {
    // Strip srcset candidate suffixes ("1x", "2x", " 400w" …) and normalise size.
    const url = (raw || "").split(/\s+/)[0].trim();
    if (!url || !url.includes("googleusercontent.com")) return;
    // Request a 1400 px version — better OCR on dense menu text.
    const large = url
      .replace(/=w\d+-h\d+(-[^?#&]*)?/, "=w1400-h1400")
      .replace(/=s\d+$/, "=s1400");
    found.add(large);
  }

  // 1. <img src> and <img data-src> (used for some Maps sections)
  document.querySelectorAll("img").forEach((img) => {
    normalise(img.src);
    normalise(img.getAttribute("data-src") || "");
    normalise(img.getAttribute("data-lazy-src") || "");
    // srcset on <img> itself
    (img.getAttribute("srcset") || "").split(",").forEach((e) => normalise(e.trim()));
  });

  // 2. <source srcset> inside <picture> elements
  document.querySelectorAll("source[srcset]").forEach((src) => {
    (src.getAttribute("srcset") || "").split(",").forEach((e) => normalise(e.trim().split(/\s+/)[0]));
  });

  // 3. CSS background-image — this is what Maps photo grids use.
  //    Query only elements that have "background" in their inline style
  //    (much cheaper than querySelectorAll("*")).
  document.querySelectorAll('[style*="background"]').forEach((el) => {
    const style = el.getAttribute("style") || "";
    const m = style.match(/url\(["']?(https?:\/\/[^"')]+googleusercontent[^"')]+)["']?\)/);
    if (m) normalise(m[1]);
  });

  // 4. data-background or data-src variants some Maps versions use
  document.querySelectorAll("[data-bg], [data-background], [data-photo-url]").forEach((el) => {
    normalise(
      el.getAttribute("data-bg") ||
      el.getAttribute("data-background") ||
      el.getAttribute("data-photo-url") || ""
    );
  });

  // Drop tiny icons: any image where natural size is known and small.
  return [...found].filter((url) => {
    const img = document.querySelector(`img[src="${url}"]`);
    if (!img || img.naturalWidth === 0) return true;
    return img.naturalWidth >= 150 && img.naturalHeight >= 150;
  });
}

// ── Detail page scraper ───────────────────────────────────────────────────────
function scrapeDetail() {
  const main = document.querySelector('[role="main"]') || document.body;
  const rawText = main.innerText.trim().slice(0, 4000);
  const name = main.querySelector("h1")?.innerText?.trim() ||
               document.title.replace(" - Google Maps", "").trim();

  const ratingBlock = main.querySelector("div.F7nice");
  const ratingStr = ratingBlock?.querySelector('span[aria-hidden="true"]')?.innerText?.trim();
  const rating = ratingStr ? parseFloat(ratingStr.replace(",", ".")) : null;

  const reviewsEl = [...main.querySelectorAll("span")].find((s) =>
    /\d[\d,\s]+\s*review/i.test(s.getAttribute("aria-label") || "")
  );
  const reviews = reviewsEl?.getAttribute("aria-label") || null;

  const category =
    main.querySelector("button.DkEaL")?.innerText?.trim() ||
    [...main.querySelectorAll("button")].find((b) => b.classList.contains("DkEaL"))
      ?.innerText?.trim() || null;

  const priceEl = [...main.querySelectorAll("span")].find(
    (s) => /^\$+$/.test(s.innerText?.trim()) || /price.*\$/i.test(s.getAttribute("aria-label") || "")
  );
  const price = priceEl?.getAttribute("aria-label") || priceEl?.innerText?.trim() || null;

  const addressEl = main.querySelector('[data-item-id="address"]');
  const address =
    addressEl?.querySelector(".fontBodyMedium, .Io6YTe")?.innerText?.trim() ||
    addressEl?.innerText?.trim() || null;

  const hoursEl = main.querySelector('[data-item-id*="oh"]');
  const hours = hoursEl?.innerText?.trim().slice(0, 200) || null;

  const phoneEl = main.querySelector('[data-item-id^="phone"]');
  const phone = phoneEl?.querySelector(".fontBodyMedium, .Io6YTe")?.innerText?.trim() || null;

  const webEl = main.querySelector('[data-item-id*="authority"]');
  const website = webEl?.querySelector(".fontBodyMedium, .Io6YTe")?.innerText?.trim() || null;

  return { name, rating: Number.isFinite(rating) ? rating : null, reviews, category,
           price, address, hours, phone, website, url: location.href, rawText };
}

// ── Message listener ──────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "SCRAPE_FEED") {
        await sleep(msg.delay ?? 1500);
        sendResponse({ ok: true, places: scrapeFeed() });

      } else if (msg.type === "SCRAPE_DETAIL") {
        try { await waitForElement("h1", 10000); } catch (_) {}
        await sleep(1200);

        // Scrape structured text fields first (before navigating to photo section).
        const data = scrapeDetail();

        // Scroll to trigger lazy images in the overview tab.
        await scrollDetailPanel();

        // Navigate to Photos → Menu category — this is where physical menu photos live.
        await activateMenuPhotos();
        await sleep(600); // let photo grid settle

        // Collect AFTER Menu category is active so we get the right photos.
        const imageUrls = collectImages().slice(0, 10);
        sendResponse({ ok: true, data: { ...data, imageUrls } });

      } else if (msg.type === "PING") {
        sendResponse({ ok: true });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  })();
  return true;
});
