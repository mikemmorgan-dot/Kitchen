/**
 * server.js — Morgan's Kitchen backend
 *
 * Responsibilities:
 *   1. Serve the app (index.html + static files)
 *   2. Proxy blog images (defeats hotlink protection)
 *   3. Scrape + cache recipe menus from 6 food blogs
 *   4. Refresh recipes every Sunday at 3 AM automatically
 *   5. Persist user state (meal log, plan, goals) across sessions
 *
 * Deployment: Render.com free tier (see DEPLOY.md)
 * Local dev:  npm run dev  →  http://localhost:3000
 */

import express from "express";
import * as cheerio from "cheerio";
import { readFileSync, writeFileSync, existsSync } from "fs";
import cron from "node-cron";
import compression from "compression";

const PORT        = process.env.PORT || 3000;
const STATE_FILE  = "./state.json";
const RECIPES_FILE = "./recipes.json";
const WEEK_MS     = 7 * 24 * 60 * 60 * 1000;

// ── Upstash Redis — permanent storage that survives every Render deploy ───────
// Must be defined before loadRecipeStore which runs at startup
const UPSTASH_URL   = (process.env.UPSTASH_REDIS_REST_URL  || "").replace(/\/+$/, "");
const UPSTASH_TOKEN =  process.env.UPSTASH_REDIS_REST_TOKEN || "";

async function kvGet(key) {
  if (!UPSTASH_URL) return null;
  try {
    const r = await fetch(`${UPSTASH_URL}/get/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
    });
    const { result } = await r.json();
    return result ? JSON.parse(result) : null;
  } catch { return null; }
}

async function kvSet(key, value) {
  if (!UPSTASH_URL) return;
  try {
    await fetch(UPSTASH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(["SET", key, JSON.stringify(value)])
    });
  } catch {}
}

// ── DEMO image backfill ───────────────────────────────────────────────────────
// Harvests og:image for DEMO recipes with blank images (Cloudflare-blocked
// blogs). Run once by opening /api/backfill-images in a browser. Results are
// stored in Redis ("demo_images") and served to the frontend via /api/menu,
// where existing merge code fills blank DEMO card images by source_url.
let demoImages = {};
let demoNoPhoto = {}; // url -> trace of why every route failed (parked; skipped on reruns)
const demoImagesLoaded = Promise.all([
  kvGet("demo_images").then(d => { if (d && typeof d === "object") demoImages = d; }),
  kvGet("demo_nophoto").then(d => { if (d && typeof d === "object") demoNoPhoto = d; }),
]).catch(() => {});

const BF_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

async function bfFetchPage(url) {
  const T = () => ({ signal: AbortSignal.timeout(15000) }); // 15s cap per attempt
  const trace = [];
  // 1) direct (works for non-blocked blogs)
  try {
    const r = await fetch(url, { headers: { "User-Agent": BF_UA, Accept: "text/html" }, redirect: "follow", ...T() });
    if (r.ok) { const t = await r.text(); if (t.includes("og:image")) return { html: t, trace }; trace.push("direct:no-og"); }
    else trace.push("direct:" + r.status);
  } catch { trace.push("direct:err"); }
  // 2) jina.ai reader proxy
  try {
    const r = await fetch("https://r.jina.ai/" + url, { headers: { "X-Return-Format": "html" }, ...T() });
    if (r.ok) { const t = await r.text(); if (t.includes("og:image")) return { html: t, trace }; trace.push("jina:no-og"); }
    else trace.push("jina:" + r.status);
  } catch { trace.push("jina:err"); }
  // 3) allorigins raw proxy
  try {
    const r = await fetch("https://api.allorigins.win/raw?url=" + encodeURIComponent(url), T());
    if (r.ok) { const t = await r.text(); if (t.includes("og:image")) return { html: t, trace }; trace.push("allorigins:no-og"); }
    else trace.push("allorigins:" + r.status);
  } catch { trace.push("allorigins:err"); }
  // 4) codetabs proxy
  try {
    const r = await fetch("https://api.codetabs.com/v1/proxy?quest=" + encodeURIComponent(url), T());
    if (r.ok) { const t = await r.text(); if (t.includes("og:image")) return { html: t, trace }; trace.push("codetabs:no-og"); }
    else trace.push("codetabs:" + r.status);
  } catch { trace.push("codetabs:err"); }
  // 5) Wayback Machine ("id_" returns the original, unmodified snapshot HTML);
  // cool off and retry once on throttling.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch("https://web.archive.org/web/20240101000000id_/" + url,
        { headers: { "User-Agent": BF_UA }, redirect: "follow", signal: AbortSignal.timeout(25000) });
      if (r.status === 429) { trace.push("wayback:429"); await new Promise(rs => setTimeout(rs, 45000)); continue; }
      if (r.ok) { const t = await r.text(); if (t.includes("og:image")) return { html: t, trace }; trace.push("wayback:no-og"); }
      else trace.push("wayback:" + r.status);
      break;
    } catch { trace.push("wayback:err"); break; }
  }
  return { html: null, trace };
}

function bfExtractOgImage(html, pageUrl) {
  const m = html.match(/property=["']og:image["'][^>]*?content=["']([^"']+)["']/i)
         || html.match(/content=["']([^"']+)["'][^>]*?property=["']og:image["']/i);
  if (!m) return null;
  let img = m[1].replace(/&amp;/g, "&");
  // Unwrap Wayback Machine URLs back to the original blog URL
  const arch = img.match(/^https?:\/\/web\.archive\.org\/web\/[^/]+\/(https?.+)$/);
  if (arch) img = arch[1].replace(/^(https?):\/+/, "$1://");
  try {
    const base = new URL(pageUrl).hostname.replace(/^www\./, "");
    if (!img.includes(base)) return null;                       // must belong to same blog
    if (!/\.(jpe?g|png|webp)(\?.*)?$/i.test(img)) return null;  // must be a real photo
    return img;
  } catch { return null; }
}

// Find the enclosing {...} object around a string index (same brace-matching
// used for all DEMO edits).
function bfEntryBounds(s, idx) {
  let depth = 0, st = -1;
  for (let i = idx; i >= 0; i--) {
    const c = s[i];
    if (c === "}") depth++;
    else if (c === "{") { if (depth === 0) { st = i; break; } depth--; }
  }
  if (st < 0) return null;
  depth = 0;
  for (let j = st; j < s.length; j++) {
    const c = s[j];
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (!depth) return [st, j + 1]; }
  }
  return null;
}

// ── Blog category URLs scraped each week ─────────────────────────────────────
const MEAL_SOURCES = {
  breakfast: [
    "https://www.eatingbirdfood.com/category/meal-type/breakfast/",
    "https://www.themediterraneandish.com/category/breakfast/",
    "https://theeastcoastkitchen.com/category/breakfast/",
    "https://detoxinista.com/category/all-recipes/course/breakfast/",
    "https://www.skinnytaste.com/recipes/breakfast-brunch/",
    "https://pinchofyum.com/recipes/breakfast",
  ],
  lunch: [
    "https://www.eatingbirdfood.com/category/meal-type/lunch/",
    "https://www.themediterraneandish.com/category/entree/",
    "https://theeastcoastkitchen.com/category/lunch/",
    "https://detoxinista.com/category/all-recipes/course/main-entrees/",
    "https://www.skinnytaste.com/recipes/lunch/",
    "https://pinchofyum.com/recipes/lunch",
  ],
  dinner: [
    "https://www.eatingbirdfood.com/category/meal-type/dinner/",
    "https://www.themediterraneandish.com/category/entree/",
    "https://theeastcoastkitchen.com/category/dinner/",
    "https://detoxinista.com/category/all-recipes/course/main-entrees/",
    "https://www.skinnytaste.com/recipes/dinner-recipes/",
    "https://pinchofyum.com/recipes/dinner",
    "https://www.fufuskitchen.com/category/dinner/",
  ],
  salad: [
    "https://www.eatingbirdfood.com/category/meal-type/salads/",
    "https://www.themediterraneandish.com/category/salads/",
    "https://detoxinista.com/category/all-recipes/course/salads-dressings/",
    "https://www.skinnytaste.com/recipes/salad/",
    "https://pinchofyum.com/recipes/salad",
    "https://www.fufuskitchen.com/category/salads/",
  ],
};

// Derive blog slug from URL
function blogFromUrl(url) {
  if (url.includes("eatingbirdfood"))      return "eatingbirdfood";
  if (url.includes("themediterraneandish")) return "themediterraneandish";
  if (url.includes("theeastcoastkitchen")) return "theeastcoastkitchen";
  if (url.includes("detoxinista"))         return "detoxinista";
  if (url.includes("skinnytaste"))         return "skinnytaste";
  if (url.includes("pinchofyum"))          return "pinchofyum";
  return "";
}

// ── Recipe store (in-memory + disk persistence) ───────────────────────────────
let recipeStore = { lastUpdated: null };

async function loadRecipeStore() {
  // Try Upstash first (survives deploys)
  const fromKV = await kvGet("recipe_cache");
  if (fromKV && fromKV.lastUpdated) {
    recipeStore = fromKV;
    console.log(`[store] Loaded ${Object.values(fromKV).flat().length - 1} recipes from Upstash (updated ${fromKV.lastUpdated})`);
    return;
  }
  // Fall back to local file (local dev / first run before Upstash)
  try {
    if (existsSync(RECIPES_FILE)) {
      recipeStore = JSON.parse(readFileSync(RECIPES_FILE, "utf8"));
      console.log(`[store] Loaded recipes from disk (updated ${recipeStore.lastUpdated})`);
      // Migrate to Upstash immediately
      await kvSet("recipe_cache", recipeStore);
      console.log("[store] Migrated recipe cache to Upstash");
    }
  } catch (e) {
    console.warn("[store] Could not load recipes.json:", e.message);
  }
}

async function saveRecipeStore() {
  // Save to Upstash (primary — deploy-proof)
  await kvSet("recipe_cache", recipeStore);
  // Also save to disk as local backup
  try { writeFileSync(RECIPES_FILE, JSON.stringify(recipeStore)); }
  catch (e) { console.warn("[store] Could not save recipes.json:", e.message); }
}

function isStale() {
  if (!recipeStore.lastUpdated) return true;
  return Date.now() - new Date(recipeStore.lastUpdated).getTime() > WEEK_MS;
}

// ── Image extraction ───────────────────────────────────────────────────────
// Recipe blogs (pinchofyum, detoxinista, skinnytaste…) lazy-load card images:
// the visible <img src> is a data: placeholder, and the real URL lives in
// srcset / data-lazy-src / data-src or a <noscript> fallback (which cheerio
// keeps as text). Pull the first genuine image URL out of any of those.
function bestFromSrcset(v) {
  if (!v) return null;
  const parts = v.split(",").map(s => s.trim().split(/\s+/)[0]).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null; // last = largest
}
function looksLikeRealImage(u) {
  if (!u || u.startsWith("data:")) return false;
  if (/(sprite|icon|logo|favicon|placeholder|blank|spacer|1x1|avatar|gravatar|emoji)/i.test(u)) return false;
  return /\.(jpe?g|png|webp)(\?|$)/i.test(u);
}
function pickImage($, el) {
  const cands = [];
  $(el).find("img").each((_, im) => {
    const $im = $(im);
    ["data-lazy-src", "data-src", "data-original", "src"].forEach(a => {
      const v = $im.attr(a); if (v) cands.push(v);
    });
    ["data-lazy-srcset", "data-srcset", "srcset"].forEach(a => {
      const u = bestFromSrcset($im.attr(a)); if (u) cands.push(u);
    });
  });
  // <noscript> contents are parsed as text by cheerio — scan the raw HTML too.
  const html = $(el).html() || "";
  let m;
  const re = /(?:src|data-lazy-src|data-src|srcset)=["']([^"']+)["']/gi;
  while ((m = re.exec(html))) {
    cands.push(m[1].includes(",") ? bestFromSrcset(m[1]) : m[1]);
  }
  for (const u of cands) if (looksLikeRealImage(u)) return u;
  return "";
}

// ── Scraping ──────────────────────────────────────────────────────────────────
async function scrapeCategoryPage(pageUrl) {
  const blog = blogFromUrl(pageUrl);
  const r = await fetch(pageUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; MorgansKitchen/1.0; personal use)" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const $ = cheerio.load(await r.text());
  const host = new URL(pageUrl).origin;
  const seen = new Set();
  const items = [];

  $("article, .post, .recipe-card, .entry").each((_, el) => {
    const a    = $(el).find("a[href]").first();
    let href   = a.attr("href");
    if (!href || href === "#") return;
    if (!href.startsWith("http")) href = host + href;
    if (seen.has(href)) return;
    seen.add(href);

    // Skip category/tag/author pages — must look like a real post slug
    if (/\/(category|tag|author|page)\//.test(href)) return;

    const thumb = pickImage($, el);

    const title =
      $(el).find("h2, h3, .entry-title, .recipe-card__title").first().text().trim() ||
      a.attr("title") || $(el).find("img").first().attr("alt") || "";
    if (!title || title.length < 4) return;

    items.push({ title, source_url: href, blog, image: thumb || "" });
  });
  return items;
}

async function scrapeAll() {
  console.log("[cron] Starting recipe refresh…");
  const updated = {};
  let total = 0;
  for (const [meal, urls] of Object.entries(MEAL_SOURCES)) {
    const seen = new Set();
    const recipes = [];
    for (const url of urls) {
      try {
        const items = await scrapeCategoryPage(url);
        for (const item of items) {
          if (!seen.has(item.source_url)) {
            seen.add(item.source_url);
            // Filter detoxinista dressings from salad
            if (meal === "salad" && /dressing/i.test(item.title)) continue;
            recipes.push(item);
          }
        }
        console.log(`  [ok] ${url.split("/")[2]} → ${items.length} items`);
      } catch (e) {
        console.warn(`  [fail] ${url}: ${e.message}`);
      }
    }
    updated[meal] = recipes;
    total += recipes.length;
  }
  recipeStore = { ...updated, lastUpdated: new Date().toISOString() };
  await saveRecipeStore();
  console.log(`[cron] Done — ${total} recipes across ${Object.keys(updated).length} meal types.`);
}

// Load on startup, scrape if stale
loadRecipeStore().then(() => {
  if (isStale()) {
    console.log("[startup] Recipe store is empty or stale — triggering scrape…");
    scrapeAll().catch(e => console.error("[startup] Scrape failed:", e.message));
  }
}).catch(e => console.error("[startup] loadRecipeStore failed (continuing):", e.message));

// Never let a background/init error take the whole server down — the app must
// stay up serving recipes even if Redis or a scrape hiccups.
process.on("unhandledRejection", e => console.error("[unhandledRejection]", e?.message || e));
process.on("uncaughtException",  e => console.error("[uncaughtException]",  e?.message || e));

// Weekly refresh: every Sunday at 3 AM
cron.schedule("0 3 * * 0", () => {
  console.log("[cron] Weekly refresh triggered");
  scrapeAll().catch(e => console.error("[cron] Scrape failed:", e.message));
});

// Canonical form of a recipe URL, matching normUrl() in index.html. Without
// this, https://www.blog.com/x/ and http://blog.com/x?utm=1 look like two
// different recipes and the same dish gets discovered and stored twice.
function canonUrl(u) {
  return (u || "").trim().toLowerCase()
    .replace(/^https?:\/\//, "").replace(/^www\./, "")
    .replace(/[?#].*$/, "").replace(/\/+$/, "");
}

// ── Express app ───────────────────────────────────────────────────────────────
const app = express();
app.use(compression());          // gzip all responses — shrinks index.html ~5x
app.use(express.json({ limit: "2mb" }));
app.use((_, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  next();
});
app.options("*", (_, res) => res.sendStatus(204));

// ── Keep-alive ping (set UptimeRobot to hit this every 5 min — prevents Render spin-down) ──
app.get("/ping", (_, res) => res.json({ ok: true, t: Date.now() }));

// ── Service worker — caches app shell for near-instant repeat loads ──────────
app.get("/sw.js", (_, res) => {
  res.set("Content-Type", "application/javascript");
  res.set("Cache-Control", "no-cache");
  res.send(`
const CACHE = "morgans-kitchen-v67";

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.add("/")));
  self.skipWaiting();
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
  ));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  // Images: cache-first (rarely change)
  if (url.pathname.startsWith("/img")) {
    e.respondWith(caches.match(e.request).then(hit =>
      hit || fetch(e.request).then(r => {
        if (r.ok) caches.open(CACHE).then(c => c.put(e.request, r.clone()));
        return r;
      }).catch(() => hit)
    ));
    return;
  }
  // API: network-first (always fresh)
  if (url.pathname.startsWith("/api")) {
    e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
    return;
  }
  // App shell: stale-while-revalidate — instant from cache, refreshes in background
  if (url.pathname === "/" || url.pathname === "/index.html") {
    e.respondWith(caches.open(CACHE).then(async cache => {
      const cached = await cache.match("/");
      const fresh = fetch(e.request).then(r => {
        if (r.ok) cache.put("/", r.clone());
        return r;
      });
      return cached || fresh;
    }));
    return;
  }
  e.respondWith(fetch(e.request));
});

// Receive notification requests from the app
self.addEventListener("message", e => {
  if (e.data?.type === "WATER_NOTIF") {
    self.registration.showNotification(e.data.title, {
      body:  e.data.body,
      icon:  e.data.icon  || "/apple-touch-icon.jpg",
      badge: e.data.badge || "/apple-touch-icon.jpg",
      tag:   "water-reminder",
      requireInteraction: false,
    });
  }
});

// Tap notification → open the app
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({type:"window"}).then(list => {
    for (const c of list) if (c.url === "/" && "focus" in c) return c.focus();
    if (clients.openWindow) return clients.openWindow("/");
  }));
});
  `);
});

let bfState = { running: false, done: 0, total: 0, ok: 0, fail: 0, failures: [] };

app.all("/api/backfill-images", async (req, res) => {
  await demoImagesLoaded; // never start before saved progress is loaded
  if (bfState.running) {
    return res.type("text/plain").send(
      `Backfill running: ${bfState.done}/${bfState.total} checked, ${bfState.ok} images found so far. Reopen this page to check progress.`);
  }
  let targets = [];
  try {
    const html = readFileSync("./index.html", "utf8");
    const re = /["']?image["']?\s*:\s*""/g;
    let m;
    while ((m = re.exec(html))) {
      const b = bfEntryBounds(html, m.index);
      if (!b) continue;
      const sm = html.slice(b[0], b[1]).match(/["']?source_url["']?\s*:\s*"(https?:\/\/[^"]+)"/);
      if (sm) targets.push(sm[1]);
    }
  } catch (e) {
    return res.status(500).type("text/plain").send("Could not read index.html: " + e.message);
  }
  const force = "retry" in req.query;
  const todo = [...new Set(targets)].filter(u => !demoImages[u] && (force || !demoNoPhoto[u]));
  if (!todo.length) {
    return res.type("text/plain").send(
      `Done: ${Object.keys(demoImages).length} photos saved. ${Object.keys(demoNoPhoto).length} recipes have no findable photo anywhere (likely dead or unarchived pages) — see /api/backfill-status for the list. Add ?retry=1 to this URL to force another attempt on those.`);
  }
  bfState = { running: true, done: 0, total: todo.length, ok: 0, fail: 0, failures: [] };
  res.type("text/plain").send(
    `Backfill started for ${todo.length} remaining recipes — ${Object.keys(demoImages).length} photos from earlier runs are already saved and will be kept. Reopen this page to check progress; pull to refresh the app when it finishes.`);
  (async () => {
    for (const u of todo) {
      try {
        const { html, trace } = await bfFetchPage(u);
        const img = html ? bfExtractOgImage(html, u) : null;
        if (img) {
          demoImages[u] = img;
          delete demoNoPhoto[u];
          bfState.ok++;
          await kvSet("demo_images", demoImages); // checkpoint every success
          await kvSet("demo_nophoto", demoNoPhoto);
        } else {
          bfState.fail++; bfState.failures.push(u);
          demoNoPhoto[u] = (html ? "og-rejected " : "") + trace.join(" ");
          await kvSet("demo_nophoto", demoNoPhoto);
        }
      } catch (e) { bfState.fail++; bfState.failures.push(u); }
      bfState.done++;
      // Render free tier sleeps after ~15 min without inbound traffic, which
      // would kill this run. Ping our own public URL periodically to stay awake.
      const SELF = process.env.RENDER_EXTERNAL_URL || "";
      if (SELF && bfState.done % 5 === 0) fetch(SELF + "/api/status").catch(() => {});
      await new Promise(r => setTimeout(r, 2500)); // gentle pace — avoids archive.org throttling
    }
    await kvSet("demo_images", demoImages);
    bfState.running = false;
    console.log(`[backfill] finished: ${bfState.ok} found, ${bfState.fail} failed`);
  })().catch(e => { bfState.running = false; console.error("[backfill]", e.message); });
});

// ── RSS auto-discovery ────────────────────────────────────────────────────────
// Reads each blog's RSS feed, parses every new post through the JSON-LD recipe
// parser (full ingredients, the blog's own nutrition facts, official photo).
// Posts without a Recipe schema (roundups, essays) and desserts/snacks/drinks
// are skipped. Results persist in Redis and are served through /api/menu.
let discovered = {};
const discoveredLoaded = kvGet("discovered_recipes")
  .then(d => {
    if (d && typeof d === "object") {
      discovered = d;
      // Recipes saved before timestamps existed get stamped now (one-time),
      // so they appear under the app's "New" filter.
      let stamped = false;
      for (const r of Object.values(discovered)) if (!r.added) { r.added = Date.now(); stamped = true; }
      if (stamped) kvSet("discovered_recipes", discovered).catch(() => {});
    }
  }).catch(() => {});

const FEED_BLOGS = ["skinnytaste.com","eatingbirdfood.com","themediterraneandish.com",
  "pinchofyum.com","detoxinista.com","theeastcoastkitchen.com","fufuskitchen.com"];

const SKIP_CATS = /dessert|sweets?\b|treats?\b|baking|snacks?\b|drinks?\b|beverage|cocktail|condiment|sauces?\b|dips?\b|dressing/i;
const DESSERT_RX = /\b(ice cream|sorbet|gelato|popsicles?|cupcakes?|cakes?|cookies?|brownies?|blondies?|fudge|frosting|icing|candy|truffles?|donuts?|doughnuts?|cheesecake|puddings?|cobbler|crumble|macarons?|meringue|s'?mores|pies?)\b/i;
const DESSERT_OK = /\b(crab|salmon|fish|potato|rice|corn|zucchini|quinoa) cakes?\b|pot pies?|shepherd'?s pie|tamale pie|pancakes?|spanakopita|\b(spinach|meat|chicken|beef|cottage|fish|steak|cheese) pie\b/i;
const DRINK_RX   = /\b(smoothies?|milkshakes?|shakes?|juice|lattes?|lemonade|cocktails?|mocktails?|margaritas?|iced tea|hot chocolate)\b/i;
const CONDIMENT_RX = /\b(dip|sauce|dressing|aioli|marinade|salsa|hummus|syrup|jam|jelly|relish|chutney|seasoning|pesto|tzatziki|guacamole|mayo|mayonnaise|butter|compound butter|glaze|rub|vinaigrette|spread|confit|compote|curd|preserve|pickle|brine|paste)s?\b/i;
// Party food is not a meal, and the app has no course for it, so it would
// otherwise land in dinner — a brie tree and a salad wreath among the roasts.
const APPETIZER_RX = /\b(appetiser|appetizer|hors d'?oeuvre|canap[eé]|charcuterie|crudit[eé]|wreath|cheese board|grazing board|snack board|party platter|christmas tree|veggie tray|snack tray)s?\b/i;
// Titles often open with filler that pushes the real name past the word count
// used to spot a condiment: "How to Make Garlic Confit" is five words, so the
// head noun never got checked.
const TITLE_FILLER_RX = /^(how to make|how to|the best|best ever|best|easy|quick|simple|homemade|classic|perfect|my favou?rite|favou?rite)\s+/i;
// A joining word means the condiment is an accompaniment, not the dish itself:
// "Salmon with Basil Sauce" is dinner, "Bang Bang Sauce" is a condiment. Without
// this the four-word rule threw out real meals.
const JOINER_RX = /\b(with|and|over|on|in|topped|served|plus|for)\b/i;

// Decide whether a post is a real MEAL for the app. Returns a reason string
// if it should be skipped, or null if it's a keeper.
function unwantedRecipe(title, cats) {
  const t = (title || "").toLowerCase().trim();
  if (!t || t === "null" || t.length < 3) return "no-title";
  const c = (cats || []).filter(Boolean).join(" ").toLowerCase();
  if (SKIP_CATS.test(c)) return "category";
  if (DESSERT_RX.test(t) && !DESSERT_OK.test(t)) return "dessert";
  if (APPETIZER_RX.test(t)) return "appetizer";
  if (DRINK_RX.test(t) && !/breakfast|brunch/.test(c)) return "drink"; // smoothies allowed as breakfast only
  // condiments: short titles whose HEAD NOUN is the condiment ("Bang Bang Sauce"),
  // not dishes that merely mention one ("Shrimp Pasta in Light Tomato Sauce")
  const words = t.replace(/\(.*?\)/g, "").replace(/ recipe$/,"").replace(TITLE_FILLER_RX, "").trim().split(/\s+/);
  if (words.length <= 4
      && !JOINER_RX.test(words.slice(0, -1).join(" "))
      && CONDIMENT_RX.test(words[words.length - 1] || "")) return "condiment";
  return null;
}
function feedCourse(cats) {
  const c = cats.join(" ").toLowerCase();
  if (/breakfast|brunch/.test(c)) return "breakfast";
  if (/salad/.test(c))            return "salad";
  if (/lunch|sandwich|wrap/.test(c)) return "lunch";
  return "dinner";                                // mains, soups, everything else
}

let discState = { running: false, done: 0, total: 0, added: 0, skipped: 0, lastRun: null, feeds: "" };

// Feeds need the same proxy fallbacks as recipe pages. Several of these blogs
// sit behind Cloudflare and answer a datacenter IP with 403, and the feed fetch
// below used to be a single direct call inside a catch that swallowed the
// failure — so discovery reported success while adding nothing, for weeks.
// Returns the feed XML, or null when every route failed.
async function fetchFeedXml(host, page) {
  const feed = `https://www.${host}/feed/?paged=${page}&nocache=${Date.now()}`;
  const T = () => ({ signal: AbortSignal.timeout(12000) });
  const looksLikeFeed = t => /<rss[\s>]|<feed[\s>]/i.test(t) && /<item[\s>]|<entry[\s>]/i.test(t);
  const routes = [
    () => fetch(feed, { headers: { "User-Agent": BF_UA, Accept: "application/rss+xml,text/xml,*/*",
                                   "Cache-Control": "no-cache" }, redirect: "follow", ...T() }),
    () => fetch("https://r.jina.ai/" + feed, { headers: { "X-Return-Format": "html" }, ...T() }),
    () => fetch("https://api.allorigins.win/raw?url=" + encodeURIComponent(feed), T()),
    () => fetch("https://api.codetabs.com/v1/proxy?quest=" + encodeURIComponent(feed), T()),
  ];
  for (const route of routes) {
    try {
      const r = await route();
      if (!r.ok) continue;
      const body = await r.text();
      if (looksLikeFeed(body)) return body;
    } catch {}
  }
  return null;
}

async function discoverNew(pages = 1) {
  if (discState.running) return;
  await Promise.all([discoveredLoaded, demoImagesLoaded]);
  discState = { running: true, done: 0, total: 0, added: 0, skipped: 0, lastRun: new Date().toISOString(), feeds: "" };
  try {
    const { parseRecipeFromHtml } = await import("./recipe-parser.js");
    // Self-heal: sweep out any previously-saved recipe the (improved) filters
    // now consider junk — desserts, drinks, condiments, titleless parses.
    let pruned = 0;
    for (const [u, r] of Object.entries(discovered)) {
      if (unwantedRecipe(r?.title, [r?.course])) { delete discovered[u]; pruned++; }
    }
    if (pruned) { await kvSet("discovered_recipes", discovered); console.log(`[discover] pruned ${pruned} junk entries`); }
    // URLs the app already has: DEMO entries + previously discovered
    const known = new Set(Object.keys(discovered).map(canonUrl));
    try {
      const html = readFileSync("./index.html", "utf8");
      for (const m of html.matchAll(/["']?source_url["']?\s*:\s*"(https?:\/\/[^"]+)"/g)) known.add(canonUrl(m[1]));
    } catch {}
    // Collect candidate posts from all feeds
    const candidates = [];
    const feedReport = [];
    for (const host of FEED_BLOGS) {
      // WordPress feeds are paginated (?paged=N) — deep mode walks back through
      // history to bulk-add older recipes; weekly runs read just page 1.
      let posts = 0, reachable = false;
      for (let p = 1; p <= pages; p++) {
        const xml = await fetchFeedXml(host, p);
        if (!xml) break;            // every route failed, or past the last page
        reachable = true;
        const $ = cheerio.load(xml, { xmlMode: true });
        let found = 0;
        $("item").each((_, el) => {
          const link = $(el).find("link").first().text().trim();
          const cats = $(el).find("category").map((_, c) => $(c).text()).get();
          const ft = $(el).find("title").first().text().trim();
          if (link) { candidates.push({ link, cats, ft }); found++; }
        });
        if (!found) break;
        posts += found;
        await new Promise(rs => setTimeout(rs, 700));
      }
      // A blog we cannot read is the difference between "nothing new this week"
      // and "we have been blind here since July", so say which it was.
      feedReport.push(`${host.split(".")[0]}:${reachable ? posts : "UNREACHABLE"}`);
      console.log(`[discover] ${host}: ${reachable ? posts + " posts" : "feed unreachable"}`);
    }
    discState.feeds = feedReport.join(" ");
    const todo = candidates.filter(c => !known.has(canonUrl(c.link)));
    discState.total = todo.length;
    for (const { link, cats, ft } of todo) {
      try {
        if (unwantedRecipe(ft, cats)) { discState.skipped++; discState.done++; continue; }
        const course = feedCourse(cats);
        const { html } = await bfFetchPage(link);
        const rec = html ? parseRecipeFromHtml(html, link) : null;
        if (rec?.title && rec.ingredients?.length && !unwantedRecipe(rec.title, [course, ...cats])) {
          rec.course = course;
          rec.added = Date.now();
          rec.blog = rec.blog || new URL(link).hostname.replace(/^www\./, "").split(".")[0];
          await withEstimatedNutrition(rec);
          discovered[link] = rec;
          discState.added++;
          await kvSet("discovered_recipes", discovered);
        } else discState.skipped++;
      } catch { discState.skipped++; }
      discState.done++;
      const SELF = process.env.RENDER_EXTERNAL_URL || "";
      if (SELF && discState.done % 5 === 0) fetch(SELF + "/api/status").catch(() => {});
      await new Promise(rs => setTimeout(rs, 2000));
    }
  } finally {
    discState.running = false;
    console.log(`[discover] done: +${discState.added} recipes, ${discState.skipped} skipped | feeds ${discState.feeds}`);
  }
}

app.all("/api/discover", async (req, res) => {
  if (discState.running) {
    return res.type("text/plain").send(
      `Discovery running: ${discState.done}/${discState.total} posts checked, ${discState.added} recipes added, ${discState.skipped} skipped.`
      + (discState.feeds ? `\nFeeds: ${discState.feeds}` : ""));
  }
  const deep = "deep" in req.query;
  res.type("text/plain").send(
    `Discovery started${deep ? " in DEEP mode — walking back through up to 5 pages of every blog's feed (10-20 min)" : " — reading all 7 blog feeds for new recipes"}. Reopen this page for progress; pull to refresh the app when done. (Library so far: ${Object.keys(discovered).length} discovered recipes.)`);
  discoverNew(deep ? 5 : 1).catch(e => console.error("[discover]", e.message));
});

// ── Estimated nutrition ───────────────────────────────────────────────────────
// Some blogs (e.g. fufuskitchen) don't publish nutrition facts. Rather than
// showing blanks, approximate per-serving values from the ingredient list and
// flag them as estimates so nothing is passed off as the blog's own numbers.
// A recipe that doesn't state its servings gets divided by an assumed 4. That
// is right for a weeknight dinner and wrong for a sharing platter: a brie,
// prosciutto and pear wreath came out at 1114 cal and 52 g "per serving".
// The denominator matters as much as the ingredients, so when it was guessed
// and the result is implausible for one plate, the guess was wrong — publish
// nothing rather than a number built on it.
const ASSUMED_SERVINGS = 4;
const PLATE_CAL_CEILING = 800;   // the 12 affected recipes split cleanly: 1114/962/850 vs 599 and below
function estimateForRecipe(estimateNutrition, rec) {
  const stated = Number(rec && rec.servings);
  const known = stated > 0;
  const est = estimateNutrition(rec.ingredients || [], known ? stated : ASSUMED_SERVINGS);
  if (est && !known && est.calories > PLATE_CAL_CEILING) return null;
  return est;
}

async function withEstimatedNutrition(rec) {
  try {
    if (!rec || !Array.isArray(rec.ingredients) || !rec.ingredients.length) return rec;
    const { estimateNutrition, needsNutrition } = await import("./nutrition-estimator.js");
    if (!needsNutrition(rec)) return rec;
    const est = estimateForRecipe(estimateNutrition, rec);
    if (est) { rec.nutrition = { ...(rec.nutrition || {}), ...est }; rec.nutrition_estimated = true; }
  } catch (e) { console.error("[nutrition-est]", e.message); }
  return rec;
}

// One-shot: add estimates to everything already stored that's missing nutrition.
app.all("/api/estimate-nutrition", async (req, res) => {
  await discoveredLoaded;
  const { estimateNutrition, needsNutrition } = await import("./nutrition-estimator.js");
  // ?force=1 redoes estimates we produced ourselves — used after fixing the
  // estimator, since a wrong figure still counts as "has nutrition" and would
  // otherwise be skipped forever. Published blog nutrition is never touched.
  const force = req.query.force === "1";
  let filled = 0, skipped = 0, cleared = 0;
  for (const r of Object.values(discovered)) {
    if (force ? !r.nutrition_estimated : !needsNutrition(r)) continue;
    const est = estimateForRecipe(estimateNutrition, r);
    if (est) { r.nutrition = { ...(r.nutrition || {}), ...est }; r.nutrition_estimated = true; filled++; }
    else if (force) {
      // The fixed estimator refuses to put a number on this one, but an old
      // wrong number is already stored. Leaving it would keep showing a figure
      // we know is bad, so clear it and let the card read blank instead.
      delete r.nutrition; delete r.nutrition_estimated; cleared++;
    }
    else skipped++;
  }
  if (filled || cleared) await kvSet("discovered_recipes", discovered);
  res.type("text/plain").send(
    `Nutrition estimated for ${filled} recipes. ${skipped} couldn't be estimated confidently (left blank on purpose).`
    + (cleared ? ` ${cleared} stale wrong estimates were cleared.` : "")
    + ` Pull to refresh the app.`);
});

// ── Dead link checking ────────────────────────────────────────────────────────
// Verifies that recipe pages still exist. Only an explicit 404/410 counts as
// dead — a Cloudflare 403 means "we can't see it from here", not "it's gone".
let deadLinks = {};
const deadLinksLoaded = kvGet("dead_links")
  .then(d => { if (d && typeof d === "object") deadLinks = d; }).catch(() => {});

// A status code isn't enough: WordPress commonly answers a missing slug with a
// 200 — either a soft-404 page or a redirect to the homepage. So judge the
// CONTENT: a live recipe page carries Recipe structured data. Anything short of
// clear evidence is "unknown", never "dead" — we don't delete on a hunch.
const SOFT_404 = /(page (you (requested|are looking for) )?(could not be|cannot be|was not|not) found)|nothing found|no results found|error 404|404 error|sorry,? (but )?(nothing|that page)/i;

function pageVerdict(html, url) {
  if (!html || html.length < 200) return "unknown";
  const head = html.slice(0, 200000);
  const hasRecipe = /"@type"\s*:\s*(\[[^\]]*)?"Recipe"/i.test(head) ||
                    /recipeIngredient|wprm-recipe-container|tasty-recipes/i.test(head);
  if (hasRecipe) return "alive";                    // it's a real recipe page
  if (SOFT_404.test(head.slice(0, 8000))) return "dead";
  // No recipe data at all — check whether we simply landed on the site's front
  // page (classic "unknown slug redirects home" behaviour).
  let slugWords = [];
  try {
    slugWords = new URL(url).pathname.toLowerCase().split(/[\/-]/).filter(w => w.length > 3);
  } catch {}
  const title = (head.match(/<title[^>]*>([^<]{0,200})/i) || [])[1] || "";
  const ogTitle = (head.match(/property=["']og:title["'][^>]*content=["']([^"']{0,200})/i) || [])[1] || "";
  const hay = (title + " " + ogTitle).toLowerCase();
  if (slugWords.length && !slugWords.some(w => hay.includes(w))) return "dead";  // landed somewhere else
  return "unknown";
}

async function checkLink(url) {
  // Live routes only — a Wayback snapshot would "prove" a deleted page exists.
  const attempts = [
    () => fetch(url, { headers: { "User-Agent": BF_UA, Accept: "text/html" },
                       redirect: "follow", signal: AbortSignal.timeout(15000) }),
    () => fetch("https://api.allorigins.win/raw?url=" + encodeURIComponent(url),
                { signal: AbortSignal.timeout(15000) }),
  ];
  for (const attempt of attempts) {
    try {
      const r = await attempt();
      if (r.status === 404 || r.status === 410) return "dead";
      if (!r.ok) continue;
      const html = await r.text();
      const verdict = pageVerdict(html, url);
      if (verdict !== "unknown") return verdict;
    } catch {}
  }
  return "unknown";
}

let linkState = { running: false, done: 0, total: 0, dead: 0, alive: 0, unknown: 0 };

app.all("/api/check-links", async (req, res) => {
  if (linkState.running) {
    return res.type("text/plain").send(
      `Checking links: ${linkState.done}/${linkState.total} — ${linkState.dead} dead, ${linkState.alive} alive, ${linkState.unknown} unclear.`);
  }
  await Promise.all([deadLinksLoaded, discoveredLoaded]);
  const blog = (req.query.blog || "").toLowerCase();
  const urls = new Set();
  try {
    const html = readFileSync("./index.html", "utf8");
    for (const m of html.matchAll(/["']?source_url["']?\s*:\s*"(https?:\/\/[^"]+)"/g)) urls.add(m[1]);
  } catch {}
  Object.keys(discovered).forEach(u => urls.add(u));
  const todo = [...urls].filter(u => (!blog || u.toLowerCase().includes(blog)) && !deadLinks[u]);
  if (!todo.length) {
    return res.type("text/plain").send(
      `Nothing to check${blog ? " for " + blog : ""}. ${Object.keys(deadLinks).length} dead links already recorded and hidden.`);
  }
  linkState = { running: true, done: 0, total: todo.length, dead: 0, alive: 0, unknown: 0 };
  res.type("text/plain").send(
    `Checking ${todo.length} ${blog || "recipe"} links — reopen this page for progress. Dead ones get hidden automatically; pull to refresh the app when it finishes.`);
  (async () => {
    for (const u of todo) {
      const verdict = await checkLink(u);
      if (verdict === "dead") {
        deadLinks[u] = Date.now();
        delete discovered[u];              // don't keep serving a dead recipe
        linkState.dead++;
        await kvSet("dead_links", deadLinks);
      } else linkState[verdict === "alive" ? "alive" : "unknown"]++;
      linkState.done++;
      const SELF = process.env.RENDER_EXTERNAL_URL || "";
      if (SELF && linkState.done % 10 === 0) fetch(SELF + "/api/status").catch(() => {});
      await new Promise(r => setTimeout(r, 800));
    }
    await kvSet("discovered_recipes", discovered);
    linkState.running = false;
    console.log(`[links] ${linkState.dead} dead, ${linkState.alive} alive, ${linkState.unknown} unknown`);
  })().catch(e => { linkState.running = false; console.error("[links]", e.message); });
});

app.get("/api/dead-links", async (_, res) => {
  await deadLinksLoaded;
  res.json({ count: Object.keys(deadLinks).length, urls: Object.keys(deadLinks) });
});

// ── Sitemap harvesting ────────────────────────────────────────────────────────
// Search feeds (?s=) are often blocked, but every WordPress blog publishes a
// sitemap listing every post it has ever run. Static XML, rarely protected, and
// it covers the full archive rather than the last few pages of a feed.
const sitemapCache = new Map();   // host -> [urls]

async function fetchXml(url) {
  const tries = [
    () => fetch(url, { headers: { "User-Agent": BF_UA, Accept: "application/xml,text/xml,*/*" },
                       redirect: "follow", signal: AbortSignal.timeout(15000) }),
    () => fetch("https://api.allorigins.win/raw?url=" + encodeURIComponent(url),
                { signal: AbortSignal.timeout(15000) }),
  ];
  for (const t of tries) {
    try {
      const r = await t();
      if (!r.ok) continue;
      const body = await r.text();
      if (/<(urlset|sitemapindex)[\s>]/i.test(body)) return body;
    } catch {}
  }
  return null;
}

async function blogPostUrls(host) {
  if (sitemapCache.has(host)) return sitemapCache.get(host);
  const roots = [
    `https://www.${host}/wp-sitemap.xml`,
    `https://www.${host}/sitemap_index.xml`,
    `https://www.${host}/sitemap.xml`,
  ];
  const urls = new Set();
  for (const root of roots) {
    const xml = await fetchXml(root);
    if (!xml) continue;
    const $ = cheerio.load(xml, { xmlMode: true });
    if (/<sitemapindex[\s>]/i.test(xml)) {
      // index of sub-sitemaps — take the ones holding posts
      const subs = $("sitemap > loc").map((_, e) => $(e).text().trim()).get()
        .filter(u => /post|page|recipe/i.test(u) && !/(category|tag|author|image)/i.test(u))
        .slice(0, 8);
      for (const sub of subs) {
        const sx = await fetchXml(sub);
        if (!sx) continue;
        const $s = cheerio.load(sx, { xmlMode: true });
        $s("url > loc").each((_, e) => urls.add($s(e).text().trim()));
        await new Promise(r => setTimeout(r, 400));
      }
    } else {
      $("url > loc").each((_, e) => urls.add($(e).text().trim()));
    }
    if (urls.size) break;
  }
  const list = [...urls];
  sitemapCache.set(host, list);
  return list;
}

// ── Targeted recipe search ────────────────────────────────────────────────────
// WordPress exposes search results as a feed (?s=term&feed=rss2), so we can ask
// every blog for a specific ingredient and pull in what they have.
let findState = { running: false, done: 0, total: 0, added: 0, skipped: 0, q: "" };

app.all("/api/find", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.status(400).type("text/plain").send("Add a search term, e.g. /api/find?q=beef");
  if (findState.running) {
    return res.type("text/plain").send(
      `Searching for "${findState.q}": ${findState.done}/${findState.total} checked, ${findState.added} added, ${findState.skipped} skipped.`);
  }
  await Promise.all([discoveredLoaded, deadLinksLoaded]);
  const forced = (req.query.course || "").toLowerCase();
  const max = Math.min(150, Number(req.query.max) || 60);
  findState = { running: true, done: 0, total: 0, added: 0, skipped: 0, q };
  res.type("text/plain").send(
    `Searching all 7 blogs for "${q}" recipes — reopen this page for progress, then pull to refresh the app.`);
  (async () => {
    try {
      const { parseRecipeFromHtml } = await import("./recipe-parser.js");
      const known = new Set(Object.keys(discovered).map(canonUrl));
      try {
        const html = readFileSync("./index.html", "utf8");
        for (const m of html.matchAll(/["']?source_url["']?\s*:\s*"(https?:\/\/[^"]+)"/g)) known.add(canonUrl(m[1]));
      } catch {}
      // Blogs ignore ?s= search feeds (they just return the standard latest-posts
      // feed), so go straight to sitemaps — they list every post ever published.
      const terms = q.split(",").map(t => t.trim()).filter(Boolean);
      const slugTerms = terms.map(t => t.toLowerCase().replace(/\s+/g, "-"));
      const candidates = [];
      for (const host of FEED_BLOGS) {
        try {
          const posts = await blogPostUrls(host);
          let hits = 0;
          for (const u of posts) {
            let path = "";
            try { path = new URL(u).pathname.toLowerCase(); } catch { continue; }
            if (!slugTerms.some(t => path.includes(t))) continue;
            // slug doubles as the title for screening and as the course hint
            const slugWords = path.replace(/\/+$/, "").split("/").pop().replace(/-/g, " ");
            candidates.push({ link: u, ft: slugWords, cats: [slugWords] });
            hits++;
          }
          console.log(`[find] ${host}: ${posts.length} posts, ${hits} match`);
        } catch (e) { console.error("[find] sitemap", host, e.message); }
        await new Promise(rs => setTimeout(rs, 400));
      }
      const seenLinks = new Set();
      const todo = candidates
        .filter(c => {
          const k = c.link.replace(/\/$/, "");
          if (seenLinks.has(k) || known.has(canonUrl(k)) || deadLinks[c.link]) return false;
          seenLinks.add(k); return true;
        })
        .slice(0, max);
      findState.total = todo.length;
      for (const { link, ft, cats } of todo) {
        try {
          if (unwantedRecipe(ft, cats)) { findState.skipped++; findState.done++; continue; }
          const course = forced || feedCourse(cats);
          const { html } = await bfFetchPage(link);
          const rec = html ? parseRecipeFromHtml(html, link) : null;
          if (rec?.title && rec.ingredients?.length && !unwantedRecipe(rec.title, [course, ...cats])) {
            // only keep recipes that genuinely feature the search term
            const hay = (rec.title + " " + rec.ingredients.join(" ")).toLowerCase();
            if (!terms.some(t => hay.includes(t.toLowerCase()))) { findState.skipped++; findState.done++; continue; }
            rec.course = course;
            rec.added = Date.now();
            rec.blog = rec.blog || new URL(link).hostname.replace(/^www\./, "").split(".")[0];
            await withEstimatedNutrition(rec);
            discovered[link] = rec;
            findState.added++;
            await kvSet("discovered_recipes", discovered);
          } else findState.skipped++;
        } catch { findState.skipped++; }
        findState.done++;
        const SELF = process.env.RENDER_EXTERNAL_URL || "";
        if (SELF && findState.done % 5 === 0) fetch(SELF + "/api/status").catch(() => {});
        await new Promise(rs => setTimeout(rs, 1500));
      }
    } finally {
      findState.running = false;
      console.log(`[find] "${q}": +${findState.added}, ${findState.skipped} skipped`);
    }
  })().catch(e => { findState.running = false; console.error("[find]", e.message); });
});

// One-tap diagnostic for targeted search: what does each blog actually give us?
app.get("/api/find-check", async (req, res) => {
  const q = (req.query.q || "beef").trim();
  const lines = [];
  for (const host of FEED_BLOGS) {
    let searchItems = 0, searchNote = "blocked/none";
    try {
      const r = await fetch(`https://www.${host}/?s=${encodeURIComponent(q)}&feed=rss2&nocache=${Date.now()}`,
        { headers: { "User-Agent": BF_UA, Accept: "application/rss+xml,text/xml,*/*" },
          signal: AbortSignal.timeout(12000) });
      const body = r.ok ? await r.text() : "";
      if (r.ok && /<rss[\s>]|<feed[\s>]/i.test(body)) {
        searchItems = (body.match(/<item[\s>]/gi) || []).length;
        searchNote = `${searchItems} results`;
      } else searchNote = `HTTP ${r.status}`;
    } catch { searchNote = "error"; }

    let mapNote = "none";
    try {
      const posts = await blogPostUrls(host);
      const hits = posts.filter(u => u.toLowerCase().includes(q.toLowerCase().replace(/\s+/g, "-")));
      mapNote = `${posts.length} posts, ${hits.length} match "${q}"`;
    } catch { mapNote = "error"; }
    lines.push(`${host}\n   search feed: ${searchNote}\n   sitemap:     ${mapNote}`);
  }
  res.type("text/plain").send(`TARGETED SEARCH CHECK for "${q}"\n\n` + lines.join("\n\n"));
});

// ── Featured recipes loader (curated, parsed through the same pipeline) ───────
// Verified real URLs are fetched via the full chain and parsed for the blog's
// own ingredients / nutrition / photo, then stored alongside discovered recipes
// (date-stamped, so they also show under the app's New filter). One tap.
const FEATURED = [
  { url: "https://theeastcoastkitchen.com/nova-scotian-lobster-boil/", course: "dinner" },
  { url: "https://theeastcoastkitchen.com/lobster-mac-cheese/", course: "dinner" },
  { url: "https://theeastcoastkitchen.com/lobster-pasta/", course: "dinner" },
  { url: "https://theeastcoastkitchen.com/creamed-lobster-on-toast-a-cozy-nova-scotia-classic/", course: "dinner" },
  { url: "https://theeastcoastkitchen.com/east-coast-lobster-rolls-delicious-dinner-recipes/", course: "lunch" },
  { url: "https://theeastcoastkitchen.com/lobster-roll/", course: "lunch" },
];
let featState = { running: false, done: 0, total: 0, added: 0, failed: [] };

app.all("/api/add-featured", async (req, res) => {
  if (featState.running) {
    return res.type("text/plain").send(`Loading featured recipes: ${featState.done}/${featState.total} done, ${featState.added} added.`);
  }
  await discoveredLoaded;
  const todo = FEATURED.filter(f => !discovered[f.url]);
  if (!todo.length) {
    return res.type("text/plain").send(`All ${FEATURED.length} featured recipes are already in your library 🦞 — pull to refresh the app.`);
  }
  featState = { running: true, done: 0, total: todo.length, added: 0, failed: [] };
  res.type("text/plain").send(`Loading ${todo.length} featured lobster recipes 🦞 — reopen this page for progress, then pull to refresh the app.`);
  (async () => {
    const { parseRecipeFromHtml } = await import("./recipe-parser.js");
    for (const { url, course } of todo) {
      try {
        const { html } = await bfFetchPage(url);
        const rec = html ? parseRecipeFromHtml(html, url) : null;
        if (rec && rec.title && (rec.ingredients || []).length) {
          rec.course = course;
          rec.added = Date.now();
          rec.blog = rec.blog || new URL(url).hostname.replace(/^www\./, "").split(".")[0];
          await withEstimatedNutrition(rec);
          discovered[url] = rec;
          featState.added++;
          await kvSet("discovered_recipes", discovered);
        } else {
          featState.failed.push(url);
        }
      } catch (e) {
        featState.failed.push(url);
      }
      featState.done++;
      await new Promise(r => setTimeout(r, 1500));
    }
    featState.running = false;
    console.log(`[featured] done: +${featState.added}, failed ${featState.failed.length}`);
  })().catch(e => { featState.running = false; console.error("[featured]", e.message); });
});

app.get("/api/add-featured-status", (_, res) => res.json(featState));

// ── RSS feed reachability check ───────────────────────────────────────────────
// One-tap diagnostic: which blogs' RSS feeds can this server actually read?
// Tries each /feed/ directly, then through the proxies. Wayback is skipped on
// purpose — archived feeds are stale, useless for discovering new posts.
app.get("/api/feed-check", async (_, res) => {
  const blogs = ["skinnytaste.com","eatingbirdfood.com","themediterraneandish.com",
    "pinchofyum.com","detoxinista.com","theeastcoastkitchen.com","fufuskitchen.com"];
  const looksLikeFeed = t => /<rss[\s>]|<feed[\s>]/i.test(t) && /<item[\s>]|<entry[\s>]/i.test(t);
  const tryOne = async (label, u, opts) => {
    try {
      const r = await fetch(u, { ...opts, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { label, fail: r.status };
      const t = await r.text();
      if (!looksLikeFeed(t)) return { label, fail: "not-a-feed" };
      const items = (t.match(/<item[\s>]|<entry[\s>]/gi) || []).length;
      const title = (t.match(/<item[\s\S]*?<title>(?:<!\[CDATA\[)?([^<\]]+)/i) || [])[1] || "?";
      return { label, ok: true, items, title: title.trim() };
    } catch { return { label, fail: "err" }; }
  };
  const checkBlog = async host => {
    const feed = `https://www.${host}/feed/`;
    const routes = [
      ["direct", feed, { headers: { "User-Agent": BF_UA, Accept: "application/rss+xml,text/xml,*/*" } }],
      ["jina", "https://r.jina.ai/" + feed, { headers: { "X-Return-Format": "html" } }],
      ["allorigins", "https://api.allorigins.win/raw?url=" + encodeURIComponent(feed), {}],
      ["codetabs", "https://api.codetabs.com/v1/proxy?quest=" + encodeURIComponent(feed), {}],
    ];
    const fails = [];
    for (const [label, u, opts] of routes) {
      const r = await tryOne(label, u, opts);
      if (r.ok) return `✅ ${host} — readable via ${label} (${r.items} posts, latest: "${r.title}")`;
      fails.push(`${label}:${r.fail}`);
    }
    return `❌ ${host} — unreadable (${fails.join(" ")})`;
  };
  const results = await Promise.all(blogs.map(checkBlog));
  res.type("text/plain").send("RSS FEED CHECK\n\n" + results.join("\n\n"));
});

// Backfill report — see what failed
app.get("/api/backfill-status", async (_, res) => {
  await demoImagesLoaded;
  const byBlog = {};
  for (const u of Object.keys(demoNoPhoto)) {
    let b = "?"; try { b = new URL(u).hostname.replace(/^www\./, "").split(".")[0]; } catch {}
    byBlog[b] = (byBlog[b] || 0) + 1;
  }
  res.json({
    running: bfState.running, progress: `${bfState.done}/${bfState.total}`,
    photosSaved: Object.keys(demoImages).length,
    noPhotoFound: Object.keys(demoNoPhoto).length,
    noPhotoByBlog: byBlog,
    details: demoNoPhoto,
  });
});

// ── Recipe menu endpoint ─────────────────────────────────────────────────────
// Returns fresh scraped recipes for a meal type.
// The frontend merges these with hardcoded DEMO data (DEMO fills in nutrition).
app.get("/api/menu/:meal", (req, res) => {
  const { meal } = req.params;
  const recipes = recipeStore[meal] || [];
  // Append image-only stubs for DEMO recipes whose photos were harvested by
  // /api/backfill-images. The frontend uses these solely to fill blank DEMO
  // card images by source_url; they never render as new cards (all stub blogs
  // are in the frontend's CLOUDFLARE_BLOGS exclusion list and their URLs match
  // existing DEMO entries).
  const have = new Set(recipes.map(r => r.source_url));
  // Recipes auto-discovered from the blogs' RSS feeds (full details parsed)
  const disc = Object.values(discovered).filter(r =>
    (r.course || "dinner") === meal && !have.has(r.source_url) && !deadLinks[r.source_url]);
  disc.forEach(r => have.add(r.source_url));
  const stubs = Object.entries(demoImages)
    .filter(([u]) => !have.has(u))
    .map(([u, img]) => {
      let blog = "";
      try { blog = new URL(u).hostname.replace(/^www\./, "").split(".")[0]; } catch {}
      return { source_url: u, image: img, title: "", blog };
    });
  // Dead-link markers: the app hides any card whose recipe page no longer exists
  const deadMarkers = Object.keys(deadLinks).map(u => ({ source_url: u, dead: true, title: "" }));
  res.json([...recipes.filter(r => !deadLinks[r.source_url]), ...disc, ...stubs, ...deadMarkers]);
});

// Trigger a manual refresh (useful right after first deploy)
app.all("/api/refresh", async (req, res) => {
  res.send("Refresh started — give it a minute or two, then reopen the app and pull to refresh.");
  scrapeAll().catch(e => console.error("[manual] Scrape failed:", e.message))
    .finally(() => discoverNew().catch(e => console.error("[discover]", e.message)));
});

// Scrape status
app.get("/api/status", (_, res) => {
  const discByCourse = {};
  for (const r of Object.values(discovered)) {
    const c = r.course || "dinner";
    discByCourse[c] = (discByCourse[c] || 0) + 1;
  }
  res.set("X-Discovered", String(Object.keys(discovered).length));
  // Last discovery run, including which feeds were readable — a silently
  // unreachable feed looks exactly like "no new recipes" without this.
  const discovery = { running: discState.running, lastRun: discState.lastRun,
                      added: discState.added, skipped: discState.skipped,
                      feeds: discState.feeds || null };
  const counts = Object.fromEntries(
    Object.entries(recipeStore)
      .filter(([k]) => k !== "lastUpdated")
      .map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])
  );
  res.json({ discovered: discByCourse, discovery, lastUpdated: recipeStore.lastUpdated || null, counts });
});

// ── Profile management ────────────────────────────────────────────────────────
const PROFILES_FILE = "./profiles.json";
function sanitizeName(n){ return (n||"").replace(/[^a-zA-Z0-9_\-]/g,"").slice(0,30)||"anonymous"; }

app.get("/api/profiles", async (_, res) => {
  const d = await kvGet("profiles");
  if (d) return res.json(d);
  try { if (existsSync(PROFILES_FILE)) return res.json(JSON.parse(readFileSync(PROFILES_FILE,"utf8"))); } catch {}
  res.json([]);
});
app.post("/api/profiles", async (req, res) => {
  const list = (Array.isArray(req.body)?req.body:[]).filter(n=>typeof n==="string").slice(0,30);
  await kvSet("profiles", list);
  try { writeFileSync(PROFILES_FILE, JSON.stringify(list)); } catch {}
  res.json({ ok: true });
});

// ── Shared state (plan + shopping) — defined before /:profile ─────────────────
app.get("/api/state/shared", async (_, res) => {
  const d = await kvGet("state_shared");
  if (d) return res.json(d);
  try { if (existsSync("./state_shared.json")) return res.json(JSON.parse(readFileSync("./state_shared.json","utf8"))); } catch {}
  res.json({});
});
app.post("/api/state/shared", async (req, res) => {
  await kvSet("state_shared", req.body);
  try { writeFileSync("./state_shared.json", JSON.stringify(req.body,null,2)); } catch {}
  res.json({ ok: true });
});

// ── Personal state per profile ────────────────────────────────────────────────
app.get("/api/state/:profile", async (req, res) => {
  const key  = `state_${sanitizeName(req.params.profile)}`;
  const d    = await kvGet(key);
  if (d) return res.json(d);
  const file = `./${key}.json`;
  try { if (existsSync(file)) return res.json(JSON.parse(readFileSync(file,"utf8"))); } catch {}
  res.json({});
});
app.post("/api/state/:profile", async (req, res) => {
  const key  = `state_${sanitizeName(req.params.profile)}`;
  await kvSet(key, req.body);
  const file = `./${key}.json`;
  try { writeFileSync(file, JSON.stringify(req.body,null,2)); } catch {}
  res.json({ ok: true });
});

// Legacy /api/state (backward compat)
app.get("/api/state", async (_, res) => {
  const d = await kvGet("state_anonymous");
  if (d) return res.json(d);
  try { if (existsSync("./state_anonymous.json")) return res.json(JSON.parse(readFileSync("./state_anonymous.json","utf8"))); } catch {}
  res.json({});
});
app.post("/api/state", async (req, res) => {
  await kvSet("state_anonymous", req.body);
  try { writeFileSync("./state_anonymous.json", JSON.stringify(req.body,null,2)); } catch {}
  res.json({ ok: true });
});

// ── Single recipe parser ─────────────────────────────────────────────────────
// Dynamically import recipe-parser so the module is optional
app.get("/api/recipe", async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: "missing ?url=" });
  try {
    // Fetch through the full chain (direct -> proxies -> Wayback) so recipes
    // from Cloudflare-blocked blogs load reliably, then parse the JSON-LD.
    const { parseRecipeFromHtml } = await import("./recipe-parser.js");
    const { html } = await bfFetchPage(url);
    if (!html) return res.status(502).json({ error: "Could not reach that page from any route" });
    const rec = parseRecipeFromHtml(html, url);
    await withEstimatedNutrition(rec);   // blogs that publish no nutrition get an estimate
    res.json(rec);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ── Image proxy ──────────────────────────────────────────────────────────────
const imgCache = new Map();
app.get("/img", async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).end();
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
  const grab = (u, extraHeaders) =>
    fetch(u, {
      headers: { "User-Agent": UA, ...extraHeaders },
      signal: AbortSignal.timeout(10_000),
    });
  try {
    if (imgCache.has(url)) {
      const { type, buf } = imgCache.get(url);
      res.set("Content-Type", type).set("Cache-Control", "public, max-age=604800");
      return res.end(buf);
    }
    // 1) Try the origin directly (with a matching Referer to beat basic hotlink rules).
    let r = null;
    try { r = await grab(url, { Referer: new URL(url).origin + "/" }); } catch { r = null; }
    // 2) If the origin blocks datacenter IPs (Cloudflare / hotlink protection),
    //    retry through weserv.nl, which fetches from its own infrastructure.
    if (!r || !r.ok) {
      const noScheme = url.replace(/^https?:\/\//, "");
      const weserv = "https://images.weserv.nl/?url=ssl:" + noScheme;
      try { r = await grab(weserv); } catch { r = null; }
    }
    if (!r || !r.ok) return res.status(502).end();
    const type = r.headers.get("content-type") || "image/jpeg";
    const buf  = Buffer.from(await r.arrayBuffer());
    if (buf.length < 3_000_000) imgCache.set(url, { type, buf });
    res.set("Content-Type", type).set("Cache-Control", "public, max-age=604800").end(buf);
  } catch { res.status(502).end(); }
});

// Serve PWA manifest
app.get("/manifest.json", (_, res) => {
  res.set("Content-Type", "application/manifest+json");
  res.set("Cache-Control", "public, max-age=3600");
  res.sendFile("manifest.json", { root: "." });
});

// Serve the app
app.use(express.static("."));

app.listen(PORT, () =>
  console.log(`Morgan's Kitchen running → http://localhost:${PORT}`)
);
