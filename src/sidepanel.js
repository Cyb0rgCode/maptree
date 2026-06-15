const $ = (id) => document.getElementById(id);

const statusEl     = $("status");
const progressLog  = $("progressLog");
const resultsEl    = $("results");
const emptyEl      = $("empty");
const goBtn        = $("go");

let mapsTabId = null;

// ── Slider ────────────────────────────────────────────────────────────────────
$("maxCards").addEventListener("input", () => { $("maxVal").textContent = $("maxCards").value; });

// ── Dark mode ─────────────────────────────────────────────────────────────────
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $("themeToggle").textContent = theme === "dark" ? "☀️" : "🌙";
}

chrome.storage.local.get(["theme"]).then(({ theme }) => {
  if (theme) {
    applyTheme(theme);
  } else if (window.matchMedia("(prefers-color-scheme: dark)").matches) {
    applyTheme("dark");
  }
});

$("themeToggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  chrome.storage.local.set({ theme: next });
});

// ── Helpers ───────────────────────────────────────────────────────────────────
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])
  );
}

function setStatus(text, isError = false) {
  statusEl.classList.remove("hidden");
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

function clearStatus() { statusEl.classList.add("hidden"); }

function appendLog(text) {
  progressLog.classList.remove("hidden");
  const line = document.createElement("div");
  line.className = "log-line";
  line.textContent = text;
  progressLog.appendChild(line);
  progressLog.scrollTop = progressLog.scrollHeight;
}

function clearLog() {
  progressLog.innerHTML = "";
  progressLog.classList.add("hidden");
}

// ── Score helpers ─────────────────────────────────────────────────────────────
function scoreColor(val, max = 20) {
  const p = val / max;
  if (p >= 0.75) return "var(--score-high)";
  if (p >= 0.50) return "var(--score-mid)";
  return "var(--score-low)";
}

function renderScoreBars(scores) {
  if (!scores) return "";
  const labels = {
    groupFit:   "Group fit",
    rating:     "Rating",
    menuMatch:  "Menu match",
    priceMatch: "Price",
    vibe:       "Vibe"
  };
  return Object.entries(labels).map(([key, label]) => {
    const val = scores[key] ?? 0;
    const pct = Math.round((val / 20) * 100);
    const col = scoreColor(val);
    return `
      <span class="bar-label">${esc(label)}</span>
      <span class="bar-track">
        <span class="bar-fill" style="width:${pct}%;background:${col}"></span>
      </span>
      <span class="bar-val" style="color:${col}">${val}</span>`;
  }).join("");
}

// ── Menu renderer ─────────────────────────────────────────────────────────────
function renderMenu(r, id) {
  const menu    = r.menu;
  const noMenu  = r.noMenu;
  const note    = r.filterNote || "";
  const matched = r.menuFilterMatch; // true | false | null

  // Banner: filter result or no-menu notice
  let bannerHtml = "";
  if (noMenu) {
    bannerHtml = `<div class="menu-banner no-menu">📋 No menu available for this place</div>`;
  } else if (note) {
    const cls = matched === false ? "filter-miss" : "filter-hit";
    bannerHtml = `<div class="menu-banner ${cls}">${esc(note)}</div>`;
  }

  if (!Array.isArray(menu) || menu.length === 0) {
    return bannerHtml
      ? `<div class="menu-wrap">${bannerHtml}</div>`
      : "";
  }

  const totalItems  = menu.reduce((n, s) => n + (s.items?.length ?? 0), 0);
  const matchCount  = menu.reduce((n, s) => n + (s.items?.filter(i => i.matched).length ?? 0), 0);

  const sectionsHtml = menu.map((sec) => {
    if (!sec.items?.length) return "";
    const items = sec.items.map((item) => {
      const matchCls = item.matched ? " matched" : "";
      const note     = item.note  ? `<span class="item-note">${esc(item.note)}</span>` : "";
      const price    = item.price ? `<span class="item-price">${esc(item.price)}</span>` : "";
      const desc     = item.description ? `<span class="item-desc">${esc(item.description)}</span>` : "";
      return `<div class="menu-item${matchCls}">
        <span class="item-name">${esc(item.name)}${note ? " " + note : ""}${desc ? " " + desc : ""}</span>${price}
      </div>`;
    }).join("");
    return `<div class="menu-section-title">${esc(sec.section || "Menu")}</div>${items}`;
  }).join("");

  const label = matchCount > 0
    ? `📋 Menu — ${totalItems} items · <span class="match-count">${matchCount} match${matchCount > 1 ? "es" : ""}</span>`
    : `📋 Menu — ${totalItems} items`;

  return `
    <div class="menu-wrap">
      ${bannerHtml}
      <div class="menu-header" id="mh-${id}" onclick="toggleMenu('${id}')">
        <span>${label}</span>
        <span class="menu-arrow">▼</span>
      </div>
      <div class="menu-body" id="mb-${id}">${sectionsHtml}</div>
    </div>`;
}

window.toggleMenu = function (id) {
  const header = $("mh-" + id);
  const body   = $("mb-" + id);
  if (!header || !body) return;
  const collapsed = body.classList.toggle("hidden");
  header.classList.toggle("collapsed", collapsed);
};

// ── Card renderer ─────────────────────────────────────────────────────────────
function rankClass(rank) {
  if (rank === 1) return "rank-badge gold";
  if (rank === 2) return "rank-badge silver";
  if (rank === 3) return "rank-badge bronze";
  return "rank-badge";
}

function renderRecs(recs, raw) {
  resultsEl.innerHTML = "";
  emptyEl.classList.add("hidden");

  if (!Array.isArray(recs) || recs.length === 0) {
    resultsEl.innerHTML = `<div class="rec" style="padding:14px">${esc(raw || "No recommendations returned.")}</div>`;
    return;
  }

  recs.forEach((r, idx) => {
    const rank  = r.rank ?? idx + 1;
    const score = r.score ?? Object.values(r.scores ?? {}).reduce((a, b) => a + b, 0);
    const id    = `rec-${idx}`;

    const rating = r.rating != null
      ? `★ ${esc(r.rating)}${r.reviews ? ` · ${esc(r.reviews)}` : ""}`
      : "";

    const meta = [r.category, r.price].filter(Boolean).map(esc).join(" · ");

    const detail = [
      r.hours   ? `🕐 ${r.hours}`   : null,
      r.address ? `📍 ${r.address}` : null
    ].filter(Boolean).join("<br>");

    const card = document.createElement("div");
    card.className = "rec";
    card.innerHTML = `
      <div class="rec-header">
        <div class="${rankClass(rank)}">#${rank}</div>
        <div class="rec-name-row">
          <div class="rec-name">${esc(r.name)}</div>
          <div class="rec-sub">
            ${rating ? `<span class="rec-rating">${rating}</span>` : ""}
            ${meta ? `<span style="color:var(--muted)"> · ${meta}</span>` : ""}
          </div>
        </div>
        <div class="score-pill">
          <span class="score-num">${esc(score)}</span>
          <span class="score-denom">/100</span>
        </div>
      </div>

      <div class="score-bars">${renderScoreBars(r.scores)}</div>

      ${r.why    ? `<div class="rec-why">${esc(r.why)}</div>` : ""}
      ${detail   ? `<div class="rec-detail">${detail}</div>` : ""}

      ${renderMenu(r, id)}

      ${r.mapsUrl
        ? `<a class="maps-link" href="${esc(r.mapsUrl)}" target="_blank">Open in Google Maps →</a>`
        : ""}
    `;
    resultsEl.appendChild(card);
  });
}

// ── Progress from background ──────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "PROGRESS") {
    setStatus(msg.text);
    appendLog(msg.text);
  }
});

$("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());

// ── Maps tab setup ────────────────────────────────────────────────────────────
// On panel open: reuse an existing Maps tab or create a new one (active, visible).
async function ensureMapsTab() {
  const currentWin = await chrome.windows.getCurrent();

  // Prefer an existing Maps tab in this window.
  const existing = await chrome.tabs.query({
    windowId: currentWin.id,
    url: "https://www.google.com/maps/*"
  });
  if (existing.length) {
    mapsTabId = existing[0].id;
    return;
  }

  // No Maps tab — open a new one (active so the user sees Maps alongside the panel).
  const tab = await chrome.tabs.create({
    url: "https://www.google.com/maps",
    active: true
  });
  mapsTabId = tab.id;
}

ensureMapsTab().catch(() => {});

// ── Form submit ───────────────────────────────────────────────────────────────
$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  resultsEl.innerHTML = "";
  emptyEl.classList.add("hidden");
  clearLog();

  // Fallback: re-resolve the tab if something changed since panel opened.
  if (!mapsTabId) await ensureMapsTab().catch(() => {});
  if (!mapsTabId) { setStatus("Could not find or open a Maps tab.", true); return; }

  const constraints = {
    friends:  $("friends").value,
    location: $("location").value.trim(),
    activity: $("activity").value,
    food:     $("food").value.trim(),
    price:    $("price").value,
    maxCards: $("maxCards").value
  };

  goBtn.disabled = true;
  setStatus("Starting search…");
  progressLog.classList.remove("hidden");

  try {
    const res = await chrome.runtime.sendMessage({ type: "RUN", constraints, tabId: mapsTabId });
    if (!res?.ok) throw new Error(res?.error || "Unknown error.");
    clearStatus();
    clearLog();
    renderRecs(res.recs, res.raw);
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    goBtn.disabled = false;
  }
});

// Restore last result
chrome.storage.local.get(["lastResult"]).then(({ lastResult }) => {
  if (lastResult?.recs) {
    emptyEl.classList.add("hidden");
    renderRecs(lastResult.recs, lastResult.raw);
  }
});
