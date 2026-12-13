const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const pricing = require('../services/pricing');
const { getPricingConfig, savePricingConfig, getDynamicSurge, DEFAULT_CONFIG } = pricing;

/* Numbers that are business-internal: what the payment provider keeps. They
   drive the sustainability report only and are not the public's business. */
const PRIVATE_KEYS = ['gateway_fee_pct_moncash', 'gateway_fee_pct_natcash'];
function publicConfig(cfg) {
  const out = { ...cfg };
  PRIVATE_KEYS.forEach(k => { delete out[k]; });
  return out;
}

// GET /api/pricing — the live fare table. The booking page READS this, so a
// change made in the console reaches every passenger without a deploy.
router.get('/', async (req, res) => {
  try {
    const config = await getPricingConfig();
    res.json({ config: publicConfig(config), editable_fields: Object.keys(DEFAULT_CONFIG) });
  } catch (err) {
    console.error('Get pricing error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// GET /api/pricing/surge — Get current dynamic surge info (public)
router.get('/surge', async (req, res) => {
  try {
    const config = await getPricingConfig();
    const rideType = (req.query.ride_type || 'moto').toLowerCase();
    const surge = await getDynamicSurge(config, rideType);
    res.json({
      dynamic_pricing: config.dynamic_pricing,
      ride_type: rideType === 'car' ? 'car' : 'moto',
      multiplier: surge.multiplier,
      surge_pct: surge.pct,
      surge_type: surge.type,
      factors: surge.factors,
      hour: surge.hour,
      active_rides: surge.active_rides,
      raining: surge.raining,
      max_surge_pct: config.max_surge_pct
    });
  } catch (err) {
    console.error('Surge check error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* The three examples Jeffery used ("on the same 1.2 km trip"), plus a longer
   one, so whoever changes a number sees what a passenger and a driver get
   before confirming. No surge, one way, no extras. */
const EXAMPLE_TRIPS = [
  { label: 'Moto 1.2 km', rideType: 'moto', km: 1.2, ac: false },
  { label: 'Machin 1.2 km', rideType: 'car', km: 1.2, ac: false },
  { label: 'Machin A/C 1.2 km', rideType: 'car', km: 1.2, ac: true },
  { label: 'Moto 5 km', rideType: 'moto', km: 5, ac: false },
  { label: 'Machin A/C 5 km', rideType: 'car', km: 5, ac: true }
];
function examples(cfg) {
  const med = pricing.calculateMedicalFee(0, cfg);
  return EXAMPLE_TRIPS.map(t => {
    const fare = pricing.calculatePrice(t.rideType, t.km, cfg, 1.0, t.ac);
    const c = pricing.calculateCommission(fare, cfg);
    return { label: t.label, fare, passenger_pays: fare + med.rider_share,
             msouwout: c.platform_fee, driver_net: c.driver_earning - med.driver_share };
  });
}

// PUT /api/pricing — the old admin page (X-Admin-Secret, see adminOnly.js)
router.put('/', async (req, res) => {
  try {
    const v = pricing.validateChanges(req.body || {});
    if (!v.ok) return res.status(400).json({ error: 'invalid_values', errors: v.errors });
    if (Object.keys(v.clean).length === 0) {
      return res.status(400).json({ error: 'Pa gen chanjman', editable_fields: Object.keys(DEFAULT_CONFIG) });
    }
    const current = await getPricingConfig();
    const saved = await savePricingConfig({ ...current, ...v.clean }, 'admin', 'admin');
    res.json({ message: 'Konfigurasyon pri aktyalize', config: saved });
  } catch (err) {
    console.error('Update pricing error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// POST /api/pricing/reset — Reset to defaults (admin)
router.post('/reset', async (req, res) => {
  try {
    const saved = await savePricingConfig(DEFAULT_CONFIG, 'admin', 'admin-reset');
    res.json({ message: 'Konfigurasyon retounen pa defo', config: saved });
  } catch (err) {
    console.error('Reset pricing error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// GET /api/pricing/history — admin (adminOnly.js)
router.get('/history', async (req, res) => {
  try { res.json({ changes: await pricing.pricingHistory(req.query.limit) }); }
  catch (err) { res.status(500).json({ error: 'Erè sèvè' }); }
});

/* ═══ JENNIFER'S CONSOLE (HaitiBiznis) ═══════════════════════════════════
   Same pattern as the driver console: her console code is checked on the
   HaitiBiznis server, which calls these server to server behind the shared
   INTERNAL_SERVICE_KEY - never a browser. Every save records `by`. */
function internalKey(req, res, next) {
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected) return res.status(503).json({ error: 'link_not_configured' });
  const a = Buffer.from(String(req.get('x-internal-key') || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
  next();
}
function by(req) { return String((req.body && req.body.by) || '').trim().slice(0, 60); }

router.get('/internal/console', internalKey, async (req, res) => {
  try {
    const cfg = await getPricingConfig();
    res.json({ config: cfg, limits: pricing.LIMITS, examples: examples(cfg),
               history: await pricing.pricingHistory(50) });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

/* Before/after for a proposed change. Nothing is saved. */
router.post('/internal/console/preview', internalKey, async (req, res) => {
  try {
    const v = pricing.validateChanges((req.body || {}).changes || {});
    const cfg = await getPricingConfig();
    const next = { ...cfg, ...v.clean };
    res.json({ ok: v.ok, errors: v.errors, before: examples(cfg), after: examples(next) });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

router.post('/internal/console/save', internalKey, async (req, res) => {
  try {
    const who = by(req);
    if (!who) return res.status(400).json({ error: 'name_required' });
    const v = pricing.validateChanges((req.body || {}).changes || {});
    if (!v.ok) return res.status(400).json({ error: 'invalid_values', errors: v.errors });
    if (!Object.keys(v.clean).length) return res.status(400).json({ error: 'no_changes' });
    const cur = await getPricingConfig();
    const saved = await savePricingConfig({ ...cur, ...v.clean }, who + ' (konsòl)', 'console');
    res.json({ ok: true, config: saved, examples: examples(saved), history: await pricing.pricingHistory(50) });
  } catch (e) { console.error('console pricing save', e.message); res.status(500).json({ error: 'server' }); }
});

module.exports = router;
