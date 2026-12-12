import { Hono } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import { readFileSync } from "fs";

const AKEY = (process.env.ANTHROPIC_API_KEY || "").trim();
const SKEY = (process.env.STRIPE_SECRET_KEY || "").trim();
const SPRO = (process.env.STRIPE_PRICE_ID || "").trim();
const SBAS = (process.env.STRIPE_BASIC_PRICE_ID || "").trim();
// Tolerate stray spaces/case in the setting names, e.g. "SUPABASE_URL " or "supabase_url".
function envLoose(name) {
  if(process.env[name]) return process.env[name];
  const k = Object.keys(process.env).find(k => k.trim().toUpperCase() === name);
  return k ? process.env[k] : "";
}
const SB_URL = ((envLoose("SUPABASE_URL") || "https://optkmulvhwvbowfofpbd.supabase.co").trim()
  .replace(/\/rest\/v1\/?$/, "").replace(/\/+$/, ""));
const SB_SECRET = (envLoose("SUPABASE_SECRET_KEY") || envLoose("SUPABASE_SERVICE_ROLE_KEY")).trim();
// Public (publishable) key — same one the app page uses. Used to verify sign-ins.
const SB_PUBLIC = (process.env.SUPABASE_PUBLISHABLE_KEY || "sb_publishable_ikFTSJfkejuCmOlZ9Xv9Cg_FIdvRINq").trim();
const PORT = process.env.PORT || "3000";

console.log("ChefBid API | Anthropic:", !!AKEY, "| Stripe:", !!SKEY, "| Supabase:", !!(SB_URL && SB_SECRET));

// ── Plans ──
const PLAN_EVENT_LIMITS = { free: 3, basic: 10, pro: null }; // null = unlimited
const TRIAL_DAYS = 14; // new accounts get full PRO for 14 days, no card needed
const PLAN_RECHECK_MS = 24 * 60 * 60 * 1000; // re-confirm paid plans with Stripe daily
const DAILY_AI_CAP = { free: 40, basic: 150, pro: 400 }; // advice/chat calls per user per day

// ── Supabase helpers (server uses the SECRET key; never sent to browsers) ──
async function sbRest(path, opts = {}) {
  const res = await fetch(SB_URL + "/rest/v1/" + path, {
    ...opts,
    headers: { apikey: SB_SECRET, "Content-Type": "application/json", Prefer: "return=representation", ...(opts.headers || {}) }
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if(!res.ok) throw new Error("Supabase " + res.status + ": " + (data?.message || text));
  return data;
}

// Who is calling? Checks the sign-in token the app sends with each request.
async function getUser(c) {
  c.set && c.set("authFail", "");
  const fail = (why) => { console.error("auth check failed:", why); try { c.set("authFail", why); } catch(e) {} return null; };
  if(!SB_URL) return fail("server is missing SUPABASE_URL");
  const auth = c.req.header("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if(!token) return fail("no sign-in token sent");
  try {
    const res = await fetch(SB_URL + "/auth/v1/user", { headers: { apikey: SB_PUBLIC, Authorization: "Bearer " + token } });
    if(!res.ok) {
      const body = (await res.text()).slice(0, 160);
      return fail("Supabase said " + res.status + ": " + body);
    }
    const user = await res.json();
    return user && user.id ? user : fail("Supabase returned no user");
  } catch(e) { return fail("could not reach Supabase: " + e.message); }
}

function signinError(c) {
  let why = ""; try { why = c.get("authFail") || ""; } catch(e) {}
  return c.json({ error: { code: "signin_required", message: "Please sign in again.", detail: why } }, 401);
}

async function getProfile(uid) {
  const rows = await sbRest("profiles?id=eq." + encodeURIComponent(uid) + "&select=*");
  return rows && rows[0] ? rows[0] : { id: uid, plan: "free" };
}

// Ask Stripe what this user actually pays for, and record it in Supabase.
async function stripePlanFor(email) {
  if(!email) return { plan: "free", customerId: null };
  const custRes = await fetch(`https://api.stripe.com/v1/customers?email=${encodeURIComponent(email)}&limit=10`, {
    headers: { Authorization: `Bearer ${SKEY}` }
  });
  const custData = await custRes.json();
  if(!custRes.ok) throw new Error("Stripe customers: " + (custData.error?.message || custRes.status));
  let best = { plan: "free", customerId: custData.data?.[0]?.id || null };
  for(const cust of (custData.data || [])) {
    const subRes = await fetch(`https://api.stripe.com/v1/subscriptions?customer=${cust.id}&status=active&limit=5`, {
      headers: { Authorization: `Bearer ${SKEY}` }
    });
    const subData = await subRes.json();
    if(!subRes.ok) throw new Error("Stripe subscriptions: " + (subData.error?.message || subRes.status));
    for(const sub of (subData.data || [])) {
      const priceUsed = sub.items?.data?.[0]?.price?.id;
      const plan = priceUsed === SBAS ? "basic" : (priceUsed === SPRO ? "pro" : null);
      if(plan === "pro") return { plan: "pro", customerId: cust.id };
      if(plan === "basic") best = { plan: "basic", customerId: cust.id };
    }
  }
  return best;
}

async function syncPlan(user) {
  // If Stripe isn't set up on this server, never change anyone's plan.
  if(!SKEY) return (await getProfile(user.id)).plan || "free";
  // Only trust a confirmed email address when matching Stripe customers.
  const email = user.email_confirmed_at ? user.email : null;
  const { plan, customerId } = await stripePlanFor(email);
  await sbRest("profiles?id=eq." + encodeURIComponent(user.id), {
    method: "PATCH",
    body: JSON.stringify({ plan, stripe_customer_id: customerId, plan_checked_at: new Date().toISOString() })
  });
  return plan;
}

function trialEndsAt(profile) {
  const created = Date.parse(profile.created_at || "");
  return isNaN(created) ? 0 : created + TRIAL_DAYS * 24 * 60 * 60 * 1000;
}
// What the user can actually use right now: paid plan, or PRO while in the trial.
function effectivePlan(paidPlan, profile) {
  if(paidPlan === "free" && Date.now() < trialEndsAt(profile)) return "pro";
  return paidPlan;
}

async function currentPlan(user) {
  const profile = await getProfile(user.id);
  return effectivePlan(await paidPlan(user, profile), profile);
}

async function paidPlan(user, profile) {
  let plan = profile.plan || "free";
  const checked = profile.plan_checked_at ? Date.parse(profile.plan_checked_at) : 0;
  if(plan !== "free" && Date.now() - checked > PLAN_RECHECK_MS) {
    try { plan = await syncPlan(user); } catch(e) { console.error("plan recheck failed", e.message); }
  }
  return plan;
}

function monthKey() {
  const d = new Date();
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
}

const dailyCalls = new Map();
function overDailyCap(uid, plan) {
  const key = uid + ":" + new Date().toISOString().slice(0, 10);
  const n = (dailyCalls.get(key) || 0) + 1;
  dailyCalls.set(key, n);
  if(dailyCalls.size > 20000) dailyCalls.clear();
  return n > (DAILY_AI_CAP[plan] || DAILY_AI_CAP.free);
}

const app = new Hono();
// ── Only chefbidpro.com (and our own hosts) may use the API from a browser ──
const ALLOWED_ORIGINS = [
  "https://chefbidpro.com",
  "https://www.chefbidpro.com",
  "https://chefbid-api.onrender.com",
  "https://chefbid-app-production.up.railway.app"
];
app.use("/*", cors({ origin: (o) => ALLOWED_ORIGINS.includes(o) ? o : null }));

// No-cache headers for HTML files
const noCache = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0'
};

// Meta Pixel: turns on only when META_PIXEL_ID is set in Render (digits only).
const META_PIXEL_ID = String(process.env.META_PIXEL_ID || "").replace(/\D/g, "");
const PIXEL_SNIPPET = META_PIXEL_ID ? `<script>
!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
fbq('init','${META_PIXEL_ID}');fbq('track','PageView');
</script>` : "";
function page(file) {
  const html = readFileSync(file, "utf8");
  return PIXEL_SNIPPET ? html.replace("</head>", PIXEL_SNIPPET + "\n</head>") : html;
}

app.get("/", (c) => {
  try {
    const html = page("./index.html");
    return c.html(html, 200, noCache);
  } catch(e) { return c.text("index.html not found", 404); }
});

app.get("/app", (c) => {
  try {
    const html = page("./app.html");
    return c.html(html, 200, noCache);
  } catch(e) { return c.text("app.html not found", 404); }
});

app.get("/app.html", (c) => {
  try {
    const html = page("./app.html");
    return c.html(html, 200, noCache);
  } catch(e) { return c.text("Not found", 404); }
});

// Test page for the new pricing (real buying units). Not linked anywhere.
app.get("/app-test", (c) => {
  try {
    const html = page("./app-test.html");
    return c.html(html, 200, noCache);
  } catch(e) { return c.text("Not found", 404); }
});

// /app2 was the Phase 2 test address; it now lives at /app.
app.get("/app2", (c) => c.redirect("/app", 301));

// Old browser-only version retired Nov 2026.
app.get("/app-old", (c) => c.redirect("/app", 301));

// Link-preview image (Facebook, texts) and browser-tab icon
app.get("/og-image.png", (c) => {
  try { return c.body(readFileSync("./og-image.png"), 200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" }); }
  catch(e) { return c.text("Not found", 404); }
});
app.get("/favicon.svg", (c) => {
  try { return c.body(readFileSync("./favicon.svg", "utf8"), 200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" }); }
  catch(e) { return c.text("Not found", 404); }
});
app.get("/favicon.ico", (c) => c.redirect("/favicon.svg", 301));
app.get("/privacy.html", (c) => c.redirect("/privacy", 301));
app.get("/terms.html", (c) => c.redirect("/terms", 301));
app.get("/contact.html", (c) => c.redirect("/contact", 301));

app.get("/privacy", (c) => {
  try { return c.html(page("./privacy.html"), 200, noCache); }
  catch(e) { return c.text("Not found", 404); }
});

app.get("/terms", (c) => {
  try { return c.html(page("./terms.html"), 200, noCache); }
  catch(e) { return c.text("Not found", 404); }
});

app.get("/contact", (c) => {
  try { return c.html(page("./contact.html"), 200, noCache); }
  catch(e) { return c.text("Not found", 404); }
});

// ── AI endpoint guard ──
// The server, not the browser, decides which model runs and how big the
// answer can be, and refuses anyone who isn't the ChefBid app.
const AI_MODEL = (process.env.AI_MODEL || "claude-sonnet-4-6").trim();
const MAX_TOKENS_CAP = 4000;        // biggest request the app makes
const MAX_PROMPT_CHARS = 40000;     // far above any real menu
const RATE_LIMIT = 30;              // requests per IP...
const RATE_WINDOW_MS = 10 * 60 * 1000; // ...per 10 minutes
const hits = new Map();
function tooMany(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  if(hits.size > 5000) hits.clear();
  return list.length > RATE_LIMIT;
}

app.post("/api/ai", async (c) => {
  if(!AKEY) return c.json({ error: { message: "API key not configured." } }, 500);
  const origin = c.req.header("origin") || "";
  if(!ALLOWED_ORIGINS.includes(origin)) {
    return c.json({ error: { message: "Not allowed." } }, 403);
  }
  const ip = (c.req.header("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  if(tooMany(ip)) {
    return c.json({ error: { message: "Too many requests. Please wait a few minutes and try again." } }, 429);
  }
  const user = await getUser(c);
  if(!user) return signinError(c);
  try {
    const body = await c.req.json();
    // Until SUPABASE_SECRET_KEY is set on this server, plans and event counts
    // can't be read, so signed-in users get the AI without counting.
    const plan = SB_SECRET ? await currentPlan(user) : "pro";
    if(!SB_SECRET) console.warn("SUPABASE_SECRET_KEY missing: event limits not enforced");

    // A NEW event uses one of this month's slots. Re-analyzing the same event
    // (same fingerprint) is free. Enforced here, so no browser trick gets around it.
    if(SB_SECRET && typeof body.eventFingerprint === "string" && body.eventFingerprint.trim()) {
      const slot = await sbRest("rpc/claim_event_slot", {
        method: "POST",
        body: JSON.stringify({
          p_user: user.id, p_month: monthKey(),
          p_fingerprint: body.eventFingerprint.trim().toLowerCase().slice(0, 300),
          p_limit: (plan in PLAN_EVENT_LIMITS) ? PLAN_EVENT_LIMITS[plan] : PLAN_EVENT_LIMITS.free
        })
      });
      if(!slot || !slot.allowed) {
        return c.json({ error: { code: "limit_reached", plan, used: slot?.used,
          message: "You've used all of this month's events on your plan. Upgrade to keep pricing events." } }, 402);
      }
    } else if(overDailyCap(user.id, plan)) {
      return c.json({ error: { message: "Daily AI limit reached. Please try again tomorrow." } }, 429);
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    if(!messages.length || JSON.stringify(messages).length > MAX_PROMPT_CHARS) {
      return c.json({ error: { message: "Request too large or empty." } }, 400);
    }
    const safeBody = {
      model: AI_MODEL,
      max_tokens: Math.min(parseInt(body.max_tokens) || 1000, MAX_TOKENS_CAP),
      messages
    };
    if(typeof body.system === "string") safeBody.system = body.system.slice(0, 4000);
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": AKEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(safeBody)
    });
    const data = await response.json();
    // Never pass Anthropic's 401/403 through: the app would read it as "you're signed out".
    if(response.status === 401 || response.status === 403) {
      console.error("Anthropic rejected ANTHROPIC_API_KEY:", JSON.stringify(data).slice(0, 200));
      return c.json({ error: { code: "ai_key_invalid",
        message: "The AI service key on the server is invalid. ChefBid support has to update ANTHROPIC_API_KEY on Render." } }, 502);
    }
    return c.json(data, response.status);
  } catch(e) {
    return c.json({ error: { message: e.message } }, 500);
  }
});

app.post("/api/create-checkout", async (c) => {
  if(!SKEY || !SPRO) return c.json({ error: "Stripe not configured." }, 500);
  const user = await getUser(c);
  if(!user) { let why=""; try{why=c.get("authFail")||"";}catch(e){} return c.json({ error: "Please sign in again.", detail: why }, 401); }
  try {
    const { plan } = await c.req.json();
    const email = user.email, userId = user.id;
    const selectedPrice = (plan === "basic" && SBAS) ? SBAS : SPRO;
    const params = new URLSearchParams({
      "mode": "subscription",
      "payment_method_types[0]": "card",
      "line_items[0][price]": selectedPrice,
      "line_items[0][quantity]": "1",
      "success_url": "https://chefbidpro.com/app?upgrade=success&plan=" + (plan || "pro"),
      "cancel_url": "https://chefbidpro.com/app?upgrade=cancelled",
      "customer_email": email,
      "client_reference_id": userId,
      "metadata[userId]": userId,
      "metadata[plan]": plan || "pro"
    });
    const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${SKEY}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });
    const session = await response.json();
    if(session.error) return c.json({ error: session.error.message }, 400);
    return c.json({ url: session.url });
  } catch(e) {
    return c.json({ error: e.message }, 500);
  }
});

// Signed-in user asks: "what plan am I on?" The server checks Stripe itself.
async function handlePlanSync(c) {
  if(!SB_SECRET) return c.json({ plan: "pro", isPro: true, onTrial: false, setupIncomplete: true });
  const user = await getUser(c);
  if(!user) { let why=""; try{why=c.get("authFail")||"";}catch(e){} return c.json({ error: "Please sign in again.", detail: why }, 401); }
  let paid, stale = false;
  try { paid = await syncPlan(user); }
  catch(e) { console.error("sync-plan", e.message); stale = true; }   // Stripe unreachable: keep current plan
  try {
    const profile = await getProfile(user.id);
    if(paid === undefined) paid = profile.plan || "free";
    const plan = effectivePlan(paid, profile);
    const trialEnd = trialEndsAt(profile);
    const onTrial = paid === "free" && Date.now() < trialEnd;
    return c.json({ plan, paidPlan: paid, isPro: plan === "pro", onTrial,
      trialEndsAt: onTrial ? new Date(trialEnd).toISOString() : null, stale });
  } catch(e2) {
    return c.json({ error: "Could not check your plan right now." }, 500);
  }
}
app.post("/api/sync-plan", handlePlanSync);

// ── Vendor Price Tracker: each user's prices saved to their account ──
// One private file per user in Supabase Storage (bucket made on first use),
// so prices follow the user to every device.
const PRICE_BUCKET = "chefbid-data";
let priceBucketReady = false;
function storageHeaders(extra = {}) {
  const h = { apikey: SB_SECRET, ...extra };
  if(SB_SECRET.startsWith("eyJ")) h.Authorization = "Bearer " + SB_SECRET;
  return h;
}
async function ensurePriceBucket() {
  if(priceBucketReady) return;
  const r = await fetch(SB_URL + "/storage/v1/bucket", {
    method: "POST", headers: storageHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ id: PRICE_BUCKET, name: PRICE_BUCKET, public: false })
  });
  const t = await r.text();
  if(!r.ok && !/exist|duplicate/i.test(t)) throw new Error("Storage " + r.status + ": " + t.slice(0, 120));
  priceBucketReady = true;
}
const priceFile = (uid) => SB_URL + "/storage/v1/object/" + PRICE_BUCKET + "/prices/" + encodeURIComponent(uid) + ".json";
function cleanPrices(list) {
  if(!Array.isArray(list)) return null;
  const str = (v, n) => String(v == null ? "" : v).replace(/[<>]/g, "").trim().slice(0, n);
  return list.slice(0, 3000).map(v => ({
    vendor: str(v && v.vendor, 60), ingredient: str(v && v.ingredient, 80),
    price: Math.round(Number(v && v.price) * 100) / 100, unit: str(v && v.unit, 40) || "each",
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(v && v.date)) ? String(v.date) : new Date().toISOString().slice(0, 10),
    source: str(v && v.source, 20)
  })).filter(v => v.vendor && v.ingredient && v.price > 0 && v.price < 100000);
}
async function priceRequestUser(c) {
  const origin = c.req.header("origin") || "";
  if(!ALLOWED_ORIGINS.includes(origin)) return { res: c.json({ error: { message: "Not allowed." } }, 403) };
  if(!SB_SECRET) return { res: c.json({ error: { message: "Saving to your account isn't set up on the server yet." } }, 503) };
  const user = await getUser(c);
  if(!user) return { res: signinError(c) };
  return { user };
}
app.get("/api/prices", async (c) => {
  const { user, res } = await priceRequestUser(c);
  if(res) return res;
  try {
    await ensurePriceBucket();
    const r = await fetch(priceFile(user.id), { headers: storageHeaders() });
    const t = await r.text();
    if(r.status === 404 || (r.status === 400 && /not.?found/i.test(t))) return c.json({ prices: [] });
    if(!r.ok) throw new Error("Storage " + r.status + ": " + t.slice(0, 120));
    return c.json({ prices: cleanPrices(JSON.parse(t)) || [] });
  } catch(e) {
    console.error("load prices", e.message);
    return c.json({ error: { message: "Could not load your saved prices." } }, 502);
  }
});
app.post("/api/prices", async (c) => {
  const { user, res } = await priceRequestUser(c);
  if(res) return res;
  try {
    const body = await c.req.json();
    const prices = cleanPrices(body && body.prices);
    if(!prices) return c.json({ error: { message: "No prices sent." } }, 400);
    await ensurePriceBucket();
    const r = await fetch(priceFile(user.id), {
      method: "POST", headers: storageHeaders({ "Content-Type": "application/json", "x-upsert": "true" }),
      body: JSON.stringify(prices)
    });
    if(!r.ok) throw new Error("Storage " + r.status + ": " + (await r.text()).slice(0, 120));
    return c.json({ ok: true, count: prices.length });
  } catch(e) {
    console.error("save prices", e.message);
    return c.json({ error: { message: "Could not save your prices to your account." } }, 502);
  }
});

// Open chefbidpro.com/api/health in a browser to see whether the server is set up.
app.get("/api/health", async (c) => {
  const E = process.env;
  const out = {
    running_on: E.RAILWAY_SERVICE_NAME ? "Railway" : (E.RENDER || E.RENDER_SERVICE_NAME ? "Render" : "unknown"),
    service_name: E.RAILWAY_SERVICE_NAME || E.RENDER_SERVICE_NAME || "(unknown)",
    project_name: E.RAILWAY_PROJECT_NAME || "",
    environment_name: E.RAILWAY_ENVIRONMENT_NAME || "",
    default_address: E.RAILWAY_PUBLIC_DOMAIN || E.RENDER_EXTERNAL_HOSTNAME || "",
    anthropic_key: !!AKEY, stripe_key: !!SKEY, stripe_prices: !!(SPRO && SBAS),
    supabase_url: SB_URL || "(missing)",
    supabase_url_setting: envLoose("SUPABASE_URL") ? "found" : "(not found — using built-in project URL)",
    supabase_setting_names_seen: Object.keys(process.env).filter(k => /supa/i.test(k)).map(k => JSON.stringify(k)),
    all_setting_names: Object.keys(process.env).filter(k => !/^(RENDER|PATH|HOME|HOSTNAME|NODE|NPM|PWD|SHLVL|TERM|LANG|_$|IS_PULL_REQUEST|PORT$|BUN|XDG|YARN|COREPACK|DEBIAN|LD_|SSL_|PYTHON|GIT_)/i.test(k)).sort(),
    supabase_secret_key: SB_SECRET ? (SB_SECRET.startsWith("sb_secret_") || SB_SECRET.startsWith("eyJ") ? "present" : "present but does not look like a secret key") : "(missing)"
  };
  try {
    const r = await fetch("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": AKEY, "anthropic-version": "2023-06-01" } });
    out.anthropic_key_works = r.ok ? "yes" : "no (" + r.status + ") — replace ANTHROPIC_API_KEY on Render";
  } catch(e) { out.anthropic_key_works = "unknown — " + e.message; }
  try {
    const r = await fetch(SB_URL + "/auth/v1/health", { headers: { apikey: SB_PUBLIC } });
    out.supabase_reachable = r.ok ? "yes" : "no (" + r.status + ")";
  } catch(e) { out.supabase_reachable = "no (" + e.message + ")"; }
  try {
    await sbRest("profiles?select=id&limit=1");
    out.secret_key_works = "yes";
  } catch(e) { out.secret_key_works = "no — " + e.message.slice(0, 120); }
  try {
    const r = await sbRest("rpc/claim_event_slot", { method: "POST", body: JSON.stringify({ p_user: "00000000-0000-0000-0000-000000000000", p_month: "health", p_fingerprint: "x", p_limit: 0 }) });
    out.event_counter_installed = "yes";
  } catch(e) {
    out.event_counter_installed = /does not exist|Could not find/i.test(e.message) ? "no — run the second Supabase script"
      : /foreign key|violates/i.test(e.message) ? "yes" : "unknown — " + e.message.slice(0, 100);
  }
  try {
    await ensurePriceBucket();
    out.price_saving = "ready";
  } catch(e) { out.price_saving = "no — " + e.message.slice(0, 120); }
  return c.json(out);
});
app.post("/api/verify-subscription", handlePlanSync);

app.post("/api/cancel-subscription", async (c) => {
  if(!SKEY) return c.json({ error: "Not configured" }, 500);
  const user = await getUser(c);
  if(!user) { let why=""; try{why=c.get("authFail")||"";}catch(e){} return c.json({ error: "Please sign in again.", detail: why }, 401); }
  try {
    const email = user.email;
    const custRes = await fetch(`https://api.stripe.com/v1/customers?email=${encodeURIComponent(email)}&limit=1`, {
      headers: { "Authorization": `Bearer ${SKEY}` }
    });
    const custData = await custRes.json();
    if(!custData.data?.length) return c.json({ error: "Customer not found" }, 404);
    const subRes = await fetch(`https://api.stripe.com/v1/subscriptions?customer=${custData.data[0].id}&status=active&limit=1`, {
      headers: { "Authorization": `Bearer ${SKEY}` }
    });
    const subData = await subRes.json();
    if(!subData.data?.length) return c.json({ error: "No active subscription" }, 404);
    const cancelRes = await fetch(`https://api.stripe.com/v1/subscriptions/${subData.data[0].id}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${SKEY}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "cancel_at_period_end=true"
    });
    const cancelData = await cancelRes.json();
    return c.json({ success: true, endsAt: cancelData.current_period_end });
  } catch(e) {
    return c.json({ error: e.message }, 500);
  }
});

serve({ fetch: app.fetch, port: parseInt(PORT) });
console.log("ChefBid PRO v2 running on port", PORT);
