// recipe-parser.js
// The technical crux: turn any WordPress food-blog recipe page into one clean,
// predictable object your app can render. Works by reading the schema.org
// "Recipe" JSON-LD that recipe plugins (WP Recipe Maker, Tasty, etc.) embed in
// every page. JSON-LD is machine-readable and stable, so we never scrape fragile
// HTML layout.

import * as cheerio from "cheerio";

// ---------- small helpers ----------

const stripTags = (s = "") =>
  String(s)
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&rsquo;|&#8217;/g, "’")
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// "PT1H10M" -> "1 hr 10 mins"
const humanDuration = (iso) => {
  if (!iso || typeof iso !== "string") return null;
  const m = iso.match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/);
  if (!m) return null;
  const [, d, h, min] = m.map((x) => (x ? parseInt(x, 10) : 0));
  const parts = [];
  if (d) parts.push(`${d} day${d > 1 ? "s" : ""}`);
  if (h) parts.push(`${h} hr${h > 1 ? "s" : ""}`);
  if (min) parts.push(`${min} min${min > 1 ? "s" : ""}`);
  return parts.length ? parts.join(" ") : null;
};

// pull the first number out of "12 g" / "210 kcal" -> 12 / 210
const num = (v) => {
  if (v == null) return null;
  const m = String(v).match(/[\d.]+/);
  return m ? parseFloat(m[0]) : null;
};

const firstString = (v) => {
  if (!v) return null;
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return firstString(v[0]);
  if (typeof v === "object") return v.url || v.name || v["@id"] || null;
  return null;
};

// images come as: string | [string] | {url} | [{url}]
const pickImage = (img) => {
  if (!img) return null;
  if (typeof img === "string") return img;
  if (Array.isArray(img)) return pickImage(img[0]);
  if (typeof img === "object") return img.url || pickImage(img.contentUrl);
  return null;
};

// ---------- find the Recipe node inside any JSON-LD shape ----------

function findRecipeNode(json) {
  const queue = Array.isArray(json) ? [...json] : [json];
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== "object") continue;
    const type = node["@type"];
    const isRecipe = Array.isArray(type)
      ? type.includes("Recipe")
      : type === "Recipe";
    if (isRecipe) return node;
    if (Array.isArray(node["@graph"])) queue.push(...node["@graph"]);
  }
  return null;
}

// ---------- instructions: the messiest field in the spec ----------
// Can be: a string, [strings], [{HowToStep,text}], or grouped into
// [{HowToSection,name,itemListElement:[HowToStep]}]. We normalize to sections.

function parseInstructions(instr) {
  if (!instr) return [];
  if (typeof instr === "string") {
    return [{ name: null, steps: [stripTags(instr)] }];
  }
  const sections = [];
  let loose = [];
  for (const item of [].concat(instr)) {
    if (typeof item === "string") {
      loose.push(stripTags(item));
    } else if (item && item["@type"] === "HowToSection") {
      const steps = [].concat(item.itemListElement || [])
        .map((s) => stripTags(typeof s === "string" ? s : s.text))
        .filter(Boolean);
      sections.push({ name: stripTags(item.name) || null, steps });
    } else if (item && (item.text || item.name)) {
      loose.push(stripTags(item.text || item.name));
    }
  }
  if (loose.length) sections.unshift({ name: null, steps: loose });
  return sections;
}

// ---------- nutrition ----------

function parseNutrition(n = {}) {
  return {
    calories: num(n.calories),
    protein_g: num(n.proteinContent),
    carbs_g: num(n.carbohydrateContent),
    fat_g: num(n.fatContent),
    fiber_g: num(n.fiberContent),
    sugar_g: num(n.sugarContent),
    sodium_mg: num(n.sodiumContent),
    serving_size: n.servingSize || null,
  };
}

// ---------- HTML fallback, for posts with no Recipe JSON-LD ----------

const ING_HEAD  = /\bingredients?\b/i;
const STEP_HEAD = /\b(instructions?|directions?|method|preparation|steps)\b/i;
// An ingredient line almost always opens with an amount. Seasonings are the
// standard exception, so they are allowed through by name.
const QTY_START = /^\s*(?:[\d½¼¾⅓⅔⅛⅜⅝⅞]|a |an |one |two |three |four |half |salt|pepper|freshly|kosher|sea salt|olive oil|to taste)/i;

// Older posts bold a line instead of using a real heading element:
// <p><strong>Coconut Rice Ingredients</strong></p>
function isHeadingEl($, el) {
  const tag = (el.tagName || "").toLowerCase();
  if (/^h[1-6]$/.test(tag)) return true;
  if (tag !== "p") return false;
  const $el = $(el);
  const bold = $el.children("strong, b");
  return bold.length === 1 && bold.text().trim() === $el.text().trim() && bold.text().trim().length > 0;
}

function scrapeRecipeFromHtml($, sourceUrl = "") {
  const root = $(".entry-content, article .post-content, article, main").first();
  const scope = root.length ? root : $("body");

  let mode = null;
  const ingredients = [], steps = [], blocks = [];
  scope.find("h1,h2,h3,h4,h5,h6,p,li").each((_, el) => {
    const text = $(el).text().replace(/\s+/g, " ").trim();
    if (!text) return;
    blocks.push(text);
    if (isHeadingEl($, el)) {
      // A heading that is neither ingredients nor method closes the block, so
      // sidebars like "Save This Recipe" cannot leak into the list.
      mode = ING_HEAD.test(text) ? "ing" : STEP_HEAD.test(text) ? "step" : null;
      return;
    }
    if (mode === "ing") {
      if (text.length > 160) return;        // a paragraph, not an ingredient
      if (ingredients.length < 60) ingredients.push(text);
    } else if (mode === "step") {
      if (text.length < 8) return;
      if (steps.length < 40) steps.push(text);
    }
  });

  // Refuse anything that does not read like a real ingredient list.
  if (ingredients.length < 3 || !steps.length) return null;
  const quantified = ingredients.filter((l) => QTY_START.test(l)).length;
  if (quantified / ingredients.length < 0.5) return null;

  // Join block by block. cheerio's text() runs adjacent elements together
  // ("2-3Total Time:"), which destroys the word boundaries these patterns need.
  const bodyText = blocks.join(" | ");
  const RANGE = "(\\d{1,3}(?:\\s*[-\u2013to]+\\s*\\d{1,3})?)";
  const servMatch = bodyText.match(new RegExp("\\bservings?\\b\\s*:?\\s*" + RANGE, "i"))
                 || bodyText.match(new RegExp("\\byields?\\b\\s*:?\\s*" + RANGE, "i"));
  const totalMatch = bodyText.match(
    /\btotal time\b\s*:?\s*(?:approx\.?|about|roughly)?\s*(\d+\s*(?:hours?|hrs?|minutes?|mins?)(?:\s*\d+\s*(?:minutes?|mins?))?)/i);

  let blog = null;
  try { blog = new URL(sourceUrl).hostname.replace(/^www\./, "").split(".")[0]; } catch {}

  const ogTitle = $('meta[property="og:title"]').attr("content");
  const title = stripTags((ogTitle || $("h1").first().text() || "").split(/\s+[-|–]\s+/)[0].trim());
  if (!title) return null;

  return {
    title,
    blog,
    author: null,
    source_url: sourceUrl,
    image: $('meta[property="og:image"]').attr("content") || null,
    description: null,
    // "Servings: 2-3" -> servings 2 (matching num() on JSON-LD yields), but keep
    // the stated range so the card can show what the author actually wrote.
    servings: servMatch ? Number(String(servMatch[1]).match(/\d+/)[0]) : null,
    yield_text: servMatch ? servMatch[1].replace(/\s+/g, "") : null,
    times: { prep: null, cook: null, total: totalMatch ? totalMatch[1].trim() : null },
    ingredients,
    instructions: [{ name: null, steps }],
    nutrition: parseNutrition({}),   // blank, so the estimator fills it in later
    video: null,
    rating: null,
    parsed_from: "html",             // not JSON-LD — handy when a record looks odd
  };
}

// ---------- main entry points ----------

export function parseRecipeFromHtml(html, sourceUrl = "") {
  const $ = cheerio.load(html);
  let recipe = null;

  $('script[type="application/ld+json"]').each((_, el) => {
    if (recipe) return;
    const raw = $(el).contents().text();
    if (!raw) return;
    try {
      recipe = findRecipeNode(JSON.parse(raw));
    } catch {
      /* some sites emit invalid JSON-LD; just skip that block */
    }
  });

  if (!recipe) {
    // Posts written before the blog adopted a recipe plugin carry no Recipe
    // JSON-LD at all — they are prose with bolded section headings. Rather
    // than fail outright, read the HTML; the scraper refuses unless what it
    // finds genuinely looks like an ingredient list, so a miss stays a miss
    // instead of becoming a junk recipe.
    const scraped = scrapeRecipeFromHtml($, sourceUrl);
    if (scraped) return scraped;
    throw new Error("No schema.org Recipe JSON-LD found on this page.");
  }

  const yieldRaw = Array.isArray(recipe.recipeYield)
    ? recipe.recipeYield[0]
    : recipe.recipeYield;
  const servings = num(yieldRaw);

  // derive a clean blog name from the host, e.g. eatingbirdfood
  let blog = null;
  try {
    blog = new URL(sourceUrl).hostname.replace(/^www\./, "").split(".")[0];
  } catch {}

  const video = recipe.video || null;

  return {
    title: stripTags(firstString(recipe.name)),
    blog,                                   // subtitle, per your spec
    author: firstString(recipe.author),
    source_url: sourceUrl,
    image: pickImage(recipe.image),
    description: stripTags(firstString(recipe.description)),
    servings: servings || null,
    yield_text: typeof yieldRaw === "string" ? yieldRaw : null,
    times: {
      prep: humanDuration(recipe.prepTime),
      cook: humanDuration(recipe.cookTime),
      total: humanDuration(recipe.totalTime),
    },
    ingredients: [].concat(recipe.recipeIngredient || []).map(stripTags),
    instructions: parseInstructions(recipe.recipeInstructions),
    nutrition: parseNutrition(recipe.nutrition || {}),
    video: video
      ? {
          embed_url: video.embedUrl || null,
          content_url: video.contentUrl || null,
          thumbnail: pickImage(video.thumbnailUrl),
        }
      : null,
    rating: recipe.aggregateRating
      ? {
          value: num(recipe.aggregateRating.ratingValue),
          count: num(recipe.aggregateRating.ratingCount),
        }
      : null,
  };
}

export async function fetchAndParseRecipe(url) {
  const res = await fetch(url, {
    headers: {
      // identify politely; some hosts block empty UAs
      "User-Agent":
        "Mozilla/5.0 (compatible; FamilyMenuApp/0.1; personal use)",
    },
  });
  if (!res.ok) throw new Error(`Fetch failed: ${res.status} ${res.statusText}`);
  const html = await res.text();
  return parseRecipeFromHtml(html, url);
}
