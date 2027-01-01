// render-server: a small standalone service that renders a URL with a
// real headless browser and returns the fully-loaded HTML. Exists because
// Supabase Edge Functions cannot run a headless browser at all (confirmed
// against Supabase's own documentation, 2026-08-16: "Edge Functions cannot
// run a Headless Browser instance due to resource constraints") - this is
// a hard platform limitation, not a workaround for anything. Evrit
// (e-vrit.co.il)'s search-results page ships no product data at all in
// its initial HTML response (confirmed live, 2026-08-16: a raw fetch
// returns a Next.js RSC/hydration payload with zero "/product/" links
// anywhere in it) - the real results only exist after client-side
// JavaScript runs. This server runs that JavaScript so the Edge Function
// can keep doing what it already does (a plain HTTP GET), just against
// this server's /render endpoint instead of the source site directly for
// sources that need it.
//
// This does NOT bypass any CAPTCHA, login wall, or anti-bot check - it
// only executes the same JavaScript a real visitor's browser would run to
// see the page's own content.

import express from "express";

const app = express();
const PORT = process.env.PORT || 3000;
const SHARED_SECRET = process.env.RENDER_SHARED_SECRET || "";
const NAV_TIMEOUT_MS = 20_000;
// Real finding (2026-08-16, first live test): navigation with
// waitUntil:"networkidle" completed successfully, but the page was still
// showing its loading skeleton ("טוען...") - the site's own network
// traffic goes idle before the search results actually render into the
// DOM. A fixed post-navigation wait for the loading text to disappear
// closes that gap. Generous but bounded, so a genuinely-empty search
// result doesn't hang the request forever.
const RESULTS_WAIT_MS = 12_000;
const MAX_HTML_BYTES = 4_000_000;
// Render Free has 512MB RAM; one Chromium at a time is all it can hold.
// Extra requests wait in line instead of launching parallel browsers
// (the cause of repeated OOM restarts, Dec 2026).
const QUEUE_WAIT_MS = 120_000;
let renderBusy = false;
const renderWaiters = [];

function acquireRenderSlot() {
  if (!renderBusy) {
    renderBusy = true;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const index = renderWaiters.indexOf(waiter);
      if (index !== -1) renderWaiters.splice(index, 1);
      resolve(false);
    }, QUEUE_WAIT_MS);
    renderWaiters.push(waiter);
  });
}

function releaseRenderSlot() {
  const next = renderWaiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve(true);
  } else {
    renderBusy = false;
  }
}

if (!SHARED_SECRET) {
  console.warn(
    "WARNING: RENDER_SHARED_SECRET is not set. Every request will be rejected until it is configured.",
  );
}

function isAllowedTarget(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid URL" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "only https URLs are allowed" };
  }
  // Defensive allowlist (2026-08-16): this server should only ever be
  // asked to render the specific book-source sites this project scans -
  // never an arbitrary URL. Add a hostname here only after confirming
  // with the user that a new source genuinely needs JS rendering (the
  // same bar as any other source integration in this project).
  const ALLOWED_HOSTNAMES = new Set([
    "e-vrit.co.il",
    "www.e-vrit.co.il",
    "rebooks.org.il",
    "www.rebooks.org.il",
    "booknet.co.il",
    "www.booknet.co.il",
    "steimatzky.co.il",
    "www.steimatzky.co.il",
    "findabook.co.il",
    "www.findabook.co.il",
  ]);
  if (!ALLOWED_HOSTNAMES.has(url.hostname)) {
    return { ok: false, reason: `hostname not allowlisted: ${url.hostname}` };
  }
  return { ok: true, url };
}

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true });
});

app.get("/render", async (req, res) => {
  const providedSecret = req.header("x-render-secret") || "";
  if (!SHARED_SECRET || providedSecret !== SHARED_SECRET) {
    return res.status(401).json({ error: "unauthorized" });
  }
  const rawUrl = typeof req.query.url === "string" ? req.query.url : "";
  if (!rawUrl) {
    return res.status(400).json({ error: "missing url query parameter" });
  }
  const allowed = isAllowedTarget(rawUrl);
  if (!allowed.ok) {
    return res.status(400).json({ error: allowed.reason });
  }

  const acquired = await acquireRenderSlot();
  if (!acquired) {
    return res.status(503).json({ error: "render queue timeout" });
  }

  let browser;
  let context;
  try {
    // The caller may have given up while waiting in the queue. Don't start a
    // browser for a response nobody will read.
    if (res.destroyed) return;
    // Loaded on first use so waking up for /health stays fast and light.
    const { chromium } = await import("playwright");
    browser = await chromium.launch({
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        // Low-memory flags for the 512MB instance.
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-extensions",
        "--disable-background-networking",
        "--mute-audio",
        "--no-first-run",
      ],
    });
    context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      locale: "he-IL",
      viewport: { width: 800, height: 600 },
      javaScriptEnabled: true,
      serviceWorkers: "block",
    });
    // We only need the rendered HTML, not the visuals. Blocking heavy
    // resources cuts memory and bandwidth; stylesheets stay allowed so
    // layout-dependent rendering is unchanged.
    await context.route("**/*", (route) => {
      const type = route.request().resourceType();
      if (type === "image" || type === "media" || type === "font") {
        return route.abort();
      }
      return route.continue();
    });
    const page = await context.newPage();
    // "networkidle" never fires on sites with persistent background
    // connections (analytics beacons, live-chat widgets, ad trackers -
    // common on commercial e-commerce sites). Confirmed live 2026-09-03:
    // Steimatzky timed out here every time with networkidle, while
    // e-vrit/booknet/findabook all passed it fine. "domcontentloaded" is
    // a strictly earlier milestone than "networkidle" (fires first, by
    // definition) - anything that already passed networkidle still
    // passes this, so this is a pure widening of compatibility, not a
    // behavior change for the sites that already worked. The next step
    // (waitForFunction below) already handles waiting for the page's
    // own loading indicator to actually clear, so switching this
    // doesn't remove any real readiness check - it removes the one that
    // was never a reliable signal for a page like this to begin with.
    await page.goto(allowed.url.toString(), {
      waitUntil: "domcontentloaded",
      timeout: NAV_TIMEOUT_MS,
    });
    // See RESULTS_WAIT_MS comment above: wait for the page's own loading
    // indicator to clear, rather than trusting network-idle alone. Not
    // fatal if this times out - the page may genuinely have no results
    // for this query, so we still return whatever HTML exists rather
    // than failing the request outright.
    try {
      await page.waitForFunction(
        () => !document.body || !document.body.innerText.includes("טוען"),
        { timeout: RESULTS_WAIT_MS },
      );
    } catch {
      // Loading indicator never cleared within the budget - proceed with
      // whatever rendered so far; the caller (classifySearchResponse) is
      // already designed to treat "no product link found" as a normal,
      // non-fatal outcome.
    }
    // Real finding (2026-08-18, second live test): page.content() thrown
    // right after the waitForFunction above resolved, with "Unable to
    // retrieve content because the page is navigating and changing the
    // content" - a race where the DOM is still mutating (React finishing
    // its render pass) in the instant content() is called. A short settle
    // delay plus a couple of retries closes this without adding much
    // latency in the common case. (An earlier attempt at this exact fix
    // was made but never actually committed to git before this.)
    await page.waitForTimeout(400);
    let html = null;
    let lastContentError;
    for (let attempt = 0; attempt < 3 && html === null; attempt += 1) {
      try {
        html = await page.content();
      } catch (error) {
        lastContentError = error;
        await page.waitForTimeout(500);
      }
    }
    if (html === null) {
      throw lastContentError || new Error("page.content() failed repeatedly");
    }
    if (html.length > MAX_HTML_BYTES) {
      return res.status(502).json({ error: "rendered page too large" });
    }
    return res.status(200).json({ ok: true, html });
  } catch (error) {
    console.error("render failed", rawUrl, error);
    return res.status(502).json({
      error: "render failed",
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (context) {
      try {
        await context.close();
      } catch {
        // Already closed - nothing to clean up.
      }
    }
    if (browser) {
      try {
        await browser.close();
      } catch {
        // Already closed or failed to launch - nothing to clean up.
      }
    }
    releaseRenderSlot();
  }
});

app.listen(PORT, () => {
  console.log(`render-server listening on port ${PORT}`);
});
