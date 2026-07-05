/**
 * Meta Ad Library Scraper
 *
 * Tracks DTC brands and stores the top-performing ads scraped from
 * Meta's Ad Library for each one.
 */

require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { ApifyClient } = require('apify-client');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = process.env.PORT || 3001;

const APIFY_TOKEN = process.env.APIFY_TOKEN;
const APIFY_ACTOR_ID = 'JJghSZmShuco4j9gJ';
const apifyClient = APIFY_TOKEN ? new ApifyClient({ token: APIFY_TOKEN }) : null;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = 'gemini-2.5-flash';
const genAI = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ============================================
// DATABASE SETUP
// ============================================
const DB_DIR = path.join(__dirname, 'db');
fs.mkdirSync(DB_DIR, { recursive: true });
const db = new Database(path.join(DB_DIR, 'app.db'));
db.pragma('journal_mode = WAL');

function initDatabase() {
  db.exec(`
    -- Brands table: DTC brands to track
    CREATE TABLE IF NOT EXISTS brands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      meta_ad_library_url TEXT NOT NULL UNIQUE,
      category TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Ads table: ads scraped from Meta Ad Library
    CREATE TABLE IF NOT EXISTS ads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_id INTEGER NOT NULL,
      ad_archive_id TEXT UNIQUE,
      ad_body TEXT,
      ad_title TEXT,
      cta_text TEXT,
      thumbnail_url TEXT,
      image_url TEXT,
      video_url TEXT,
      is_active INTEGER DEFAULT 1,
      is_bookmarked INTEGER DEFAULT 0,
      rank INTEGER,
      start_date TEXT,
      raw_data TEXT,
      ai_analysis TEXT,
      hook_tactic TEXT,
      asset_type TEXT,
      visual_format TEXT,
      messaging_angle TEXT,
      offer_type TEXT,
      scraped_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (brand_id) REFERENCES brands(id)
    );

    -- Scrape jobs table: tracks Apify run status per brand
    CREATE TABLE IF NOT EXISTS scrape_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_id INTEGER NOT NULL,
      apify_run_id TEXT,
      status TEXT DEFAULT 'pending',
      ads_found INTEGER DEFAULT 0,
      ads_saved INTEGER DEFAULT 0,
      error_message TEXT,
      started_at DATETIME,
      completed_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (brand_id) REFERENCES brands(id)
    );
  `);
}

initDatabase();

// Add columns for ads inserted before these fields existed
for (const column of [
  'cta_text TEXT', 'thumbnail_url TEXT', 'is_active INTEGER DEFAULT 1', 'rank INTEGER', 'is_bookmarked INTEGER DEFAULT 0', 'ai_analysis TEXT',
  'hook_tactic TEXT', 'asset_type TEXT', 'visual_format TEXT', 'messaging_angle TEXT', 'offer_type TEXT'
]) {
  try {
    db.exec(`ALTER TABLE ads ADD COLUMN ${column}`);
  } catch (e) {
    // Column already exists, ignore
  }
}

// Migrate brands.facebook_page_id -> brands.meta_ad_library_url for existing databases
try {
  db.exec(`ALTER TABLE brands RENAME COLUMN facebook_page_id TO meta_ad_library_url`);
} catch (e) {
  // Column already renamed, ignore
}

// ============================================
// ROUTES - PAGES
// ============================================

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

// ============================================
// ROUTES - BRANDS API
// ============================================

app.get('/api/brands', (req, res) => {
  try {
    const brands = db.prepare(`
      SELECT brands.*, COUNT(ads.id) as ad_count
      FROM brands
      LEFT JOIN ads ON ads.brand_id = brands.id
      GROUP BY brands.id
      ORDER BY brands.created_at DESC
    `).all();
    res.json(brands);
  } catch (error) {
    console.error('Get brands error:', error);
    res.status(500).json({ error: 'Failed to get brands' });
  }
});

function isValidAdLibraryUrl(url) {
  return url.includes('facebook.com/ads/library');
}

app.post('/api/brands', (req, res) => {
  try {
    const { name, meta_ad_library_url, category } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Brand name is required' });
    }
    if (!meta_ad_library_url) {
      return res.status(400).json({ error: 'Meta Ad Library URL is required' });
    }
    if (!isValidAdLibraryUrl(meta_ad_library_url)) {
      return res.status(400).json({ error: 'Please provide a valid Meta Ad Library URL' });
    }

    const result = db.prepare(`
      INSERT INTO brands (name, meta_ad_library_url, category)
      VALUES (?, ?, ?)
    `).run(name.trim(), meta_ad_library_url.trim(), category || null);

    res.json({ success: true, id: result.lastInsertRowid });
  } catch (error) {
    console.error('Create brand error:', error);
    if (error.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ error: 'A brand with this Meta Ad Library URL already exists' });
    }
    res.status(500).json({ error: 'Failed to create brand' });
  }
});

app.put('/api/brands/:id', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM brands WHERE id = ?').get(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Brand not found' });
    }

    const { name, meta_ad_library_url, category } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Brand name is required' });
    }
    if (!meta_ad_library_url) {
      return res.status(400).json({ error: 'Meta Ad Library URL is required' });
    }
    if (!isValidAdLibraryUrl(meta_ad_library_url)) {
      return res.status(400).json({ error: 'Please provide a valid Meta Ad Library URL' });
    }

    db.prepare(`
      UPDATE brands
      SET name = ?, meta_ad_library_url = ?, category = ?
      WHERE id = ?
    `).run(name.trim(), meta_ad_library_url.trim(), category || null, req.params.id);

    res.json({ success: true });
  } catch (error) {
    console.error('Update brand error:', error);
    if (error.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ error: 'A brand with this Meta Ad Library URL already exists' });
    }
    res.status(500).json({ error: 'Failed to update brand' });
  }
});

app.delete('/api/brands/:id', (req, res) => {
  try {
    const result = db.prepare('DELETE FROM brands WHERE id = ?').run(req.params.id);

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Brand not found' });
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Delete brand error:', error);
    res.status(500).json({ error: 'Failed to delete brand' });
  }
});

// ============================================
// ROUTES - ADS API
// ============================================

const AI_TAG_FILTER_FIELDS = ['hook_tactic', 'asset_type', 'visual_format', 'messaging_angle', 'offer_type'];

app.get('/api/ads', (req, res) => {
  try {
    const { brand_id, limit = 100 } = req.query;

    let sql = `
      SELECT ads.*, brands.name as brand_name
      FROM ads
      LEFT JOIN brands ON ads.brand_id = brands.id
      WHERE 1=1
    `;
    const params = [];

    if (brand_id) {
      sql += ' AND ads.brand_id = ?';
      params.push(brand_id);
    }

    // AI tag filters: OR within a category (any selected value matches),
    // AND across categories (must match a selection in every category used).
    // Done server-side (rather than filtering an already-fetched list) so
    // this stays correct once pagination is added on top of it.
    for (const field of AI_TAG_FILTER_FIELDS) {
      let values = req.query[field];
      if (values === undefined) continue;
      if (!Array.isArray(values)) values = [values];
      if (values.length === 0) continue;

      const placeholders = values.map(() => '?').join(', ');
      sql += ` AND ads.${field} IN (${placeholders})`;
      params.push(...values);
    }

    sql += ' ORDER BY ads.scraped_at DESC LIMIT ?';
    params.push(parseInt(limit));

    const ads = db.prepare(sql).all(...params);
    res.json(ads);
  } catch (error) {
    console.error('Get ads error:', error);
    res.status(500).json({ error: 'Failed to get ads' });
  }
});

app.post('/api/ads/:id/bookmark', (req, res) => {
  try {
    const ad = db.prepare('SELECT is_bookmarked FROM ads WHERE id = ?').get(req.params.id);
    if (!ad) {
      return res.status(404).json({ error: 'Ad not found' });
    }

    const newState = ad.is_bookmarked ? 0 : 1;
    db.prepare('UPDATE ads SET is_bookmarked = ? WHERE id = ?').run(newState, req.params.id);

    res.json({ success: true, is_bookmarked: newState });
  } catch (error) {
    console.error('Toggle bookmark error:', error);
    res.status(500).json({ error: 'Failed to toggle bookmark' });
  }
});

app.delete('/api/ads/:id', (req, res) => {
  try {
    const result = db.prepare('DELETE FROM ads WHERE id = ?').run(req.params.id);

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Ad not found' });
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Delete ad error:', error);
    res.status(500).json({ error: 'Failed to delete ad' });
  }
});

// ============================================
// AI ANALYSIS (GEMINI)
// ============================================

async function fetchMediaAsBase64(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch media: ${response.status}`);
  }
  const buffer = await response.arrayBuffer();
  const base64 = Buffer.from(buffer).toString('base64');
  const mimeType = response.headers.get('content-type') || null;
  return { base64, mimeType };
}

const HOOK_TACTICS = ['Pattern Interrupt', 'Question', 'Bold Claim', 'Curiosity Gap', 'Call Out', 'Shocking Statement', 'Relatable Scenario'];
const ASSET_TYPES = ['UGC', 'High Production', 'Static Image', 'Animation', 'Screen Recording', 'Stock Footage'];
const VISUAL_FORMATS = ['Talking Head', 'Product Demo', 'Unboxing', 'Before/After', 'Lifestyle', 'Testimonial', 'Tutorial', 'Text Overlay', 'Split Screen'];
const MESSAGING_ANGLES = ['Problem/Solution', 'Social Proof', 'FOMO', 'Aspiration', 'Educational', 'Comparison', 'Emotional Story', 'Authority/Expert'];
const OFFER_TYPES = ['Percentage Off', 'Free Shipping', 'BOGO', 'Free Trial', 'Bundle Deal', 'Limited Time', 'No Offer'];

// Single source of truth for the checkbox lists in the AI tag filter dropdown
app.get('/api/ai-categories', (req, res) => {
  res.json({
    hook_tactic: HOOK_TACTICS,
    asset_type: ASSET_TYPES,
    visual_format: VISUAL_FORMATS,
    messaging_angle: MESSAGING_ANGLES,
    offer_type: OFFER_TYPES
  });
});

const AD_ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    hook: { type: 'string', description: 'The opening moment or line that grabs attention: the first ~3 seconds for video, or the headline/visual focal point for a static ad.' },
    hook_tactic: { type: 'string', enum: HOOK_TACTICS },
    asset_type: { type: 'string', enum: ASSET_TYPES },
    visual_format: { type: 'string', enum: VISUAL_FORMATS },
    pacing: { type: 'string', description: 'The rhythm and speed of the creative, e.g. "fast-cut montage", "slow cinematic", "static single shot", "text-only scroll".' },
    messaging_angle: { type: 'string', enum: MESSAGING_ANGLES },
    offer_type: { type: 'string', enum: OFFER_TYPES },
    angle_elaboration: { type: 'string', description: 'A short elaboration on the core angle the ad is taking - what specific story or positioning it uses, beyond just the messaging_angle category label.' },
    emotional_trigger: { type: 'string', description: 'A short elaboration on the specific emotional trigger(s) the ad leans on to persuade the viewer (e.g. desire for self-enhancement, confidence, social recognition, fear of missing out, value/smart purchasing).' }
  },
  required: ['hook', 'hook_tactic', 'asset_type', 'visual_format', 'pacing', 'messaging_angle', 'offer_type', 'angle_elaboration', 'emotional_trigger']
};

// The model doesn't reliably honor response_format's JSON schema constraint
// (it sometimes wraps the JSON in prose or markdown fences), so extract the
// first {...} block rather than assuming output_text is pure JSON.
function parseAnalysisJson(outputText) {
  const match = outputText.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('Gemini did not return a parseable JSON analysis');
  }
  return JSON.parse(match[0]);
}

const ENUM_FIELDS = {
  hook_tactic: HOOK_TACTICS,
  asset_type: ASSET_TYPES,
  visual_format: VISUAL_FORMATS,
  messaging_angle: MESSAGING_ANGLES,
  offer_type: OFFER_TYPES
};

const REQUIRED_TEXT_FIELDS = ['hook', 'pacing', 'angle_elaboration', 'emotional_trigger'];

// The schema enum constraint isn't reliably enforced either, and the model
// occasionally swaps in a value from a different field's list (e.g. putting
// a messaging_angle value into hook_tactic). Fail loudly rather than store
// mis-categorized data - a retry is cheap and usually fixes it.
function validateCategories(categories) {
  const problems = [
    ...REQUIRED_TEXT_FIELDS
      .filter(field => typeof categories[field] !== 'string' || !categories[field].trim())
      .map(field => `${field} is missing`),
    ...Object.entries(ENUM_FIELDS)
      .filter(([field, allowedValues]) => !allowedValues.includes(categories[field]))
      .map(([field]) => `${field}="${categories[field]}"`)
  ];

  if (problems.length > 0) {
    throw new Error(`Gemini returned an incomplete/invalid analysis (${problems.join(', ')}). Please try analyzing again.`);
  }
}

async function analyzeAdWithGemini(ad) {
  if (!genAI) {
    throw new Error('Gemini API key not configured');
  }

  const isVideo = !!ad.video_url;
  const mediaUrl = ad.video_url || ad.image_url;
  if (!mediaUrl) {
    throw new Error('This ad has no image or video creative to analyze');
  }

  const { base64, mimeType } = await fetchMediaAsBase64(mediaUrl);

  const prompt = `You are an expert advertising analyst specializing in DTC (direct-to-consumer) brand marketing.
Analyze this ${isVideo ? 'video' : 'image'} ad creative from ${ad.brand_name || 'an unknown brand'} and categorize it across these dimensions:

1. hook (free text): The opening moment or line that grabs attention (first 3 seconds for video, headline for static).
2. hook_tactic (choose exactly one value from THIS list only: ${HOOK_TACTICS.join(', ')}).
3. asset_type (choose exactly one value from THIS list only: ${ASSET_TYPES.join(', ')}).
4. visual_format (choose exactly one value from THIS list only: ${VISUAL_FORMATS.join(', ')}).
5. pacing (free text): The rhythm and speed of the creative (e.g. fast-cut montage, slow cinematic, static single shot, text-only scroll).
6. messaging_angle (choose exactly one value from THIS list only: ${MESSAGING_ANGLES.join(', ')}).
7. offer_type (choose exactly one value from THIS list only: ${OFFER_TYPES.join(', ')}). Use "No Offer" if none is present.
8. angle_elaboration (free text, 1-2 sentences): Elaborate on the core angle the ad is taking - what specific story or positioning it uses, beyond just the messaging_angle label. For example: "The core angle is aspirational identity, where wearing the culturally significant and elegant pendant elevates the wearer's style and connects them to tradition and spiritual values."
9. emotional_trigger (free text, 1-2 sentences): Elaborate on the specific emotional trigger(s) the ad leans on to persuade the viewer. For example: "It primarily triggers desire for self-enhancement, confidence, and social recognition through fashionable appearance, complemented by the desire for value and smart purchasing."

IMPORTANT: each numbered field has its own separate list. Never use a value from one field's list for a different field. angle_elaboration and emotional_trigger are two distinct fields - do not merge them into one.

Ad copy: ${ad.ad_body || '(none)'}
Headline: ${ad.ad_title || '(none)'}

Respond with ONLY a single valid JSON object with exactly these keys: hook, hook_tactic, asset_type, visual_format, pacing, messaging_angle, offer_type, angle_elaboration, emotional_trigger. No markdown, no code fences, no commentary before or after it.`;

  const interaction = await genAI.interactions.create({
    model: GEMINI_MODEL,
    input: [
      { type: 'text', text: prompt },
      isVideo
        ? { type: 'video', data: base64, mime_type: mimeType || 'video/mp4' }
        : { type: 'image', data: base64, mime_type: mimeType || 'image/jpeg' }
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: AD_ANALYSIS_SCHEMA
    }
  });

  const categories = parseAnalysisJson(interaction.output_text);
  validateCategories(categories);

  return {
    ...categories,
    mediaType: isVideo ? 'video' : 'image',
    model: GEMINI_MODEL,
    analyzedAt: new Date().toISOString()
  };
}

function saveAdAnalysis(adId, result) {
  db.prepare(`
    UPDATE ads
    SET ai_analysis = ?, hook_tactic = ?, asset_type = ?, visual_format = ?, messaging_angle = ?, offer_type = ?
    WHERE id = ?
  `).run(
    JSON.stringify(result),
    result.hook_tactic,
    result.asset_type,
    result.visual_format,
    result.messaging_angle,
    result.offer_type,
    adId
  );
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Analyzes a batch of ads sequentially in the background (not awaited by the
// caller) so one slow/failed analysis can't block the rest. Used both right
// after a scrape saves new ads, and by the pending-ads backfill endpoint.
async function autoAnalyzeAds(adIds) {
  if (!genAI) return;

  for (const adId of adIds) {
    try {
      const ad = db.prepare(`
        SELECT ads.*, brands.name as brand_name
        FROM ads
        LEFT JOIN brands ON ads.brand_id = brands.id
        WHERE ads.id = ?
      `).get(adId);
      if (!ad) continue;

      const result = await analyzeAdWithGemini(ad);
      saveAdAnalysis(adId, result);
    } catch (error) {
      console.error(`Auto-analyze failed for ad ${adId}:`, error.message);
    }

    await sleep(1000);
  }
}

app.post('/api/ads/:id/analyze', async (req, res) => {
  try {
    if (!genAI) {
      return res.status(500).json({ error: 'Gemini API is not configured. Please set GEMINI_API_KEY environment variable.' });
    }

    const ad = db.prepare(`
      SELECT ads.*, brands.name as brand_name
      FROM ads
      LEFT JOIN brands ON ads.brand_id = brands.id
      WHERE ads.id = ?
    `).get(req.params.id);

    if (!ad) {
      return res.status(404).json({ error: 'Ad not found' });
    }

    const result = await analyzeAdWithGemini(ad);
    saveAdAnalysis(req.params.id, result);

    res.json(result);
  } catch (error) {
    console.error('Analyze ad error:', error);
    res.status(500).json({ error: error.message || 'Failed to analyze ad' });
  }
});

// Backfills AI analysis for any already-scraped ad that has creative to
// analyze but hasn't been categorized yet (e.g. ads scraped before
// auto-analysis existed). Kicks off in the background and returns immediately.
app.post('/api/ads/analyze-pending', (req, res) => {
  if (!genAI) {
    return res.status(500).json({ error: 'Gemini API is not configured. Please set GEMINI_API_KEY environment variable.' });
  }

  const pending = db.prepare(`
    SELECT id FROM ads
    WHERE hook_tactic IS NULL AND (image_url IS NOT NULL OR video_url IS NOT NULL)
  `).all();

  autoAnalyzeAds(pending.map(row => row.id)).catch(error => console.error('Backfill analyze error:', error));

  res.json({ success: true, queued: pending.length });
});

// ============================================
// ROUTES - SCRAPE JOBS API
// ============================================

// Extracts creative fields from an Apify Ad Library item. Carousel/DCO/DPA
// ads carry their creative in snapshot.cards[0]; single-media VIDEO/IMAGE
// ads instead carry it directly on snapshot.videos[0]/snapshot.images[0].
function parseAdFields(ad) {
  const snapshot = ad.snapshot || {};
  const card = snapshot.cards?.[0] || {};
  const video = snapshot.videos?.[0] || {};
  const image = snapshot.images?.[0] || {};

  const imageUrl = card.originalImageUrl || card.resizedImageUrl
    || image.originalImageUrl || image.resizedImageUrl || null;
  const videoUrl = card.videoHdUrl || card.videoSdUrl
    || video.videoHdUrl || video.videoSdUrl || null;
  const thumbnailUrl = card.videoPreviewImageUrl || video.videoPreviewImageUrl || imageUrl || null;

  return {
    body: card.body || snapshot.body?.text || snapshot.body || null,
    title: card.title || snapshot.title || null,
    ctaText: card.ctaText || snapshot.ctaText || null,
    imageUrl,
    videoUrl,
    thumbnailUrl
  };
}

// Meta's Ad Library frequently returns duplicate/near-duplicate ads for the
// same brand. This runs the raw results through 3 dedup passes, in order:
//   1. Exact duplicate ad_archive_id (the same ad served up twice)
//   2. Same media URL under a different ad ID (identical creative re-run)
//   3. Same headline (usually an A/B test variation of the same creative)
// The Ad Library URL sorts by total_impressions, so Apify already returns
// items in impression-rank order - dedup only filters, it never reorders -
// so keeping the first maxAds survivors after filtering is "top N by impressions".
function deduplicateAndRank(items, maxAds) {
  const seenArchiveIds = new Set();
  const seenMediaUrls = new Set();
  const seenHeadlines = new Set();
  const deduped = [];

  for (const item of items) {
    const archiveId = item.adArchiveID || item.adArchiveId || item.id || null;
    if (archiveId) {
      if (seenArchiveIds.has(archiveId)) continue;
      seenArchiveIds.add(archiveId);
    }

    const fields = parseAdFields(item);

    const mediaUrl = fields.videoUrl || fields.imageUrl || null;
    if (mediaUrl) {
      if (seenMediaUrls.has(mediaUrl)) continue;
      seenMediaUrls.add(mediaUrl);
    }

    const headlineKey = fields.title ? fields.title.trim().toLowerCase() : null;
    if (headlineKey) {
      if (seenHeadlines.has(headlineKey)) continue;
      seenHeadlines.add(headlineKey);
    }

    deduped.push({ item, fields });
  }

  return deduped.slice(0, maxAds);
}

// How many unique ads we want to end up with per brand after dedup, and how
// many raw results to request from Apify to get there. Meta regularly returns
// duplicates/A-B variations, so fetching only 20 raw results would often leave
// fewer than 20 unique ones after the 3 dedup passes - fetching a buffer of
// extra raw results gives dedup enough headroom to still land on a full 20.
const TARGET_UNIQUE_ADS_PER_BRAND = 20;
const DEFAULT_APIFY_FETCH_LIMIT = 30;

// Start a scrape job for a brand
app.post('/api/brands/:id/scrape', async (req, res) => {
  try {
    if (!apifyClient) {
      return res.status(500).json({ error: 'Apify is not configured. Please set APIFY_TOKEN environment variable.' });
    }

    const brand = db.prepare('SELECT * FROM brands WHERE id = ?').get(req.params.id);
    if (!brand) {
      return res.status(404).json({ error: 'Brand not found' });
    }

    const jobResult = db.prepare(`
      INSERT INTO scrape_jobs (brand_id, status, started_at)
      VALUES (?, 'running', CURRENT_TIMESTAMP)
    `).run(brand.id);
    const jobId = jobResult.lastInsertRowid;

    try {
      const resultsLimit = parseInt(req.body?.resultsLimit) || DEFAULT_APIFY_FETCH_LIMIT;
      const run = await apifyClient.actor(APIFY_ACTOR_ID).start({
        startUrls: [{ url: brand.meta_ad_library_url }],
        resultsLimit
      });

      db.prepare('UPDATE scrape_jobs SET apify_run_id = ? WHERE id = ?').run(run.id, jobId);

      res.json({ success: true, job_id: jobId, apify_run_id: run.id });
    } catch (apifyError) {
      db.prepare(`
        UPDATE scrape_jobs
        SET status = 'failed', error_message = ?, completed_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(apifyError.message, jobId);

      throw apifyError;
    }
  } catch (error) {
    console.error('Start scrape error:', error);
    res.status(500).json({ error: 'Failed to start scrape: ' + error.message });
  }
});

// Get scrape job status
app.get('/api/scrape-jobs/:id', (req, res) => {
  try {
    const job = db.prepare(`
      SELECT scrape_jobs.*, brands.name as brand_name
      FROM scrape_jobs
      LEFT JOIN brands ON scrape_jobs.brand_id = brands.id
      WHERE scrape_jobs.id = ?
    `).get(req.params.id);

    if (!job) {
      return res.status(404).json({ error: 'Scrape job not found' });
    }

    res.json(job);
  } catch (error) {
    console.error('Get scrape job error:', error);
    res.status(500).json({ error: 'Failed to get scrape job' });
  }
});

// Check Apify run status, and save results once it's done
app.post('/api/scrape-jobs/:id/check', async (req, res) => {
  try {
    if (!apifyClient) {
      return res.status(500).json({ error: 'Apify is not configured' });
    }

    const job = db.prepare('SELECT * FROM scrape_jobs WHERE id = ?').get(req.params.id);
    if (!job) {
      return res.status(404).json({ error: 'Scrape job not found' });
    }
    if (!job.apify_run_id) {
      return res.status(400).json({ error: 'No Apify run associated with this job' });
    }

    // Already resolved - don't hit Apify again
    if (job.status === 'completed' || job.status === 'failed') {
      return res.json({ status: job.status, ads_found: job.ads_found, ads_saved: job.ads_saved, error: job.error_message });
    }

    const run = await apifyClient.run(job.apify_run_id).get();

    if (run.status === 'SUCCEEDED') {
      const { items } = await apifyClient.dataset(run.defaultDatasetId).listItems();
      const deduped = deduplicateAndRank(items, TARGET_UNIQUE_ADS_PER_BRAND);

      // INSERT OR IGNORE only ever adds new ads and never deletes/overwrites
      // existing rows, so bookmarked ads are preserved automatically even if
      // they drop out of the brand's latest top-N results.
      let adsSaved = 0;
      const newAdIds = [];
      const insertAd = db.prepare(`
        INSERT OR IGNORE INTO ads (
          brand_id, ad_archive_id, ad_body, ad_title, cta_text, thumbnail_url,
          image_url, video_url, is_active, rank, start_date, raw_data
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (let i = 0; i < deduped.length; i++) {
        const { item: ad, fields } = deduped[i];
        try {
          let startDate = null;
          if (ad.startDateFormatted) {
            startDate = ad.startDateFormatted.split('T')[0];
          } else if (ad.startDate) {
            const timestamp = typeof ad.startDate === 'number' ? ad.startDate * 1000 : ad.startDate;
            startDate = new Date(timestamp).toISOString().split('T')[0];
          }

          const result = insertAd.run(
            job.brand_id,
            ad.adArchiveID || ad.adArchiveId || ad.id || null,
            fields.body,
            fields.title,
            fields.ctaText,
            fields.thumbnailUrl,
            fields.imageUrl,
            fields.videoUrl,
            ad.isActive === false ? 0 : 1,
            i,
            startDate,
            JSON.stringify(ad)
          );
          if (result.changes > 0) {
            adsSaved++;
            newAdIds.push(result.lastInsertRowid);
          }
        } catch (insertError) {
          console.error('Error inserting ad:', insertError);
        }
      }

      db.prepare(`
        UPDATE scrape_jobs
        SET status = 'completed', ads_found = ?, ads_saved = ?, completed_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(items.length, adsSaved, job.id);

      res.json({ status: 'completed', ads_found: items.length, ads_saved: adsSaved });

      // Auto-analyze newly scraped ads in the background - the scrape request
      // has already responded, this doesn't block the frontend's polling.
      autoAnalyzeAds(newAdIds).catch(error => console.error('Auto-analyze after scrape error:', error));
    } else if (run.status === 'FAILED' || run.status === 'ABORTED' || run.status === 'TIMED-OUT') {
      db.prepare(`
        UPDATE scrape_jobs
        SET status = 'failed', error_message = ?, completed_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(`Apify run ${run.status}`, job.id);

      res.json({ status: 'failed', error: `Apify run ${run.status}` });
    } else {
      res.json({ status: 'running', apify_status: run.status });
    }
  } catch (error) {
    console.error('Check scrape job error:', error);
    res.status(500).json({ error: 'Failed to check scrape job: ' + error.message });
  }
});

// ============================================
// HEALTH CHECK
// ============================================

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    apify_configured: !!APIFY_TOKEN,
    gemini_configured: !!GEMINI_API_KEY
  });
});

// ============================================
// START SERVER
// ============================================

app.listen(PORT, () => {
  console.log(`Meta Ad Library Scraper listening on port ${PORT}`);
});
