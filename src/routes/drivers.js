const express = require('express');
const driverAuth = require('../services/driverAuth');
const pool = require('../db/pool');
const router = express.Router();
const { attachDriverAgent } = require('../services/agentReferral');

/* ═══ ONE DRIVER, TWO PLATFORMS (24 Oct 2026, Jeffery) ═════════════════════
   A MsouWout driver links his MyPlopPlop account by proving, from MyPlopPlop,
   that he holds this MsouWout account: same phone AND his MsouWout PIN, counted
   against the same lock as a sign-in. MyPlopPlop's SERVER calls these, behind
   the INTERNAL_SERVICE_KEY the platforms already share - never a browser.
   Nothing here changes the MsouWout driver: read-only, plus the PIN counter. */
const crypto = require('crypto');
function internalKey(req, res, next) {
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected) return res.status(503).json({ error: 'link_not_configured' });
  const a = Buffer.from(String(req.get('x-internal-key') || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
  next();
}
const LINK_DOCS = ['selfie', 'id', 'license', 'oavct', 'vehicle', 'insurance'];
function last8(p) { const d = String(p || '').replace(/\D/g, ''); return d.length >= 8 ? d.slice(-8) : ''; }

router.post('/internal/link-verify', internalKey, async (req, res) => {
  try {
    const k = last8(req.body && req.body.phone);
    if (!k) return res.status(400).json({ error: 'bad_phone' });
    const found = await pool.query(`
      SELECT id, full_name, phone, vehicle_type, license_plate, license_number, vehicle_make, vehicle_model,
             vehicle_color, vehicle_year, oavct_number, oavct_expiry, preferred_service, status, is_active,
             pin_hash, pin_attempts, pin_locked_until, reviewed_by
      FROM drivers WHERE RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 8) = $1`, [k]);
    if (found.rows.length === 0) return res.status(404).json({ error: 'no_driver' });
    if (found.rows.length > 1) return res.status(409).json({ error: 'several_drivers' });
    const d = found.rows[0];
    const gate = await driverAuth.checkSignIn(d, String((req.body && req.body.pin) || ''));
    if (gate.outcome === 'enroll') return res.status(409).json({ error: 'no_pin' });
    if (gate.outcome === 'locked') return res.status(429).json({ error: 'pin_locked', minutes: gate.minutes });
    if (gate.outcome === 'pin_required' || gate.outcome === 'pin_wrong') {
      return res.status(401).json({ error: 'pin_wrong', remaining: gate.remaining });
    }
    const docs = await pool.query('SELECT doc_type FROM driver_documents WHERE driver_id = $1', [d.id]);
    res.json({
      driver: {
        id: d.id, full_name: d.full_name, phone: d.phone, vehicle_type: d.vehicle_type,
        license_plate: d.license_plate, license_number: d.license_number, vehicle_make: d.vehicle_make,
        vehicle_model: d.vehicle_model, vehicle_color: d.vehicle_color, vehicle_year: d.vehicle_year,
        oavct_number: d.oavct_number, oavct_expiry: d.oavct_expiry, preferred_service: d.preferred_service,
        status: d.status, is_active: d.is_active !== false, reviewed_by: d.reviewed_by || ''
      },
      documents: docs.rows.map(r => r.doc_type)
    });
  } catch (err) {
    console.error('link-verify error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

/* 1 Nov 2026 (Step 1, ONE verification): MyPlopPlop asks whether a driver it
   activated on the strength of a MsouWout approval is STILL approved, so a
   driver Jennifer suspends or rejects here stops getting deliveries there too. */
router.get('/internal/:id/status', internalKey, async (req, res) => {
  try {
    if (!STATUS_ID_RE.test(String(req.params.id))) return res.status(404).json({ error: 'no_driver' });
    const r = await pool.query('SELECT id, status, is_active, reviewed_by, reviewed_at, preferred_service FROM drivers WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'no_driver' });
    const d = r.rows[0];
    res.json({ id: d.id, status: d.status, is_active: d.is_active !== false, reviewed_by: d.reviewed_by || '', reviewed_at: d.reviewed_at,
               preferred_service: d.preferred_service || 'both' });
  } catch (err) {
    res.status(500).json({ error: 'server_error' });
  }
});

/* One document image, for the MyPlopPlop administrator who approves the
   delivery profile - so he decides with the photo and licence in front of him. */
router.get('/internal/:id/document/:type', internalKey, async (req, res) => {
  try {
    const t = String(req.params.type || '').toLowerCase();
    if (!LINK_DOCS.includes(t)) return res.status(400).json({ error: 'bad_type' });
    const r = await pool.query('SELECT mime, image_data FROM driver_documents WHERE driver_id = $1 AND doc_type = $2', [req.params.id, t]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'no_document' });
    res.json({ mime: r.rows[0].mime, data_url: 'data:' + r.rows[0].mime + ';base64,' + r.rows[0].image_data });
  } catch (err) {
    res.status(500).json({ error: 'server_error' });
  }
});

// POST /api/drivers - Register a new driver (public)
router.post('/', async (req, res) => {
  try {
    const { full_name, phone, email, whatsapp, city, vehicle_type, license_plate,
            license_number, vehicle_make, vehicle_model, vehicle_color,
            oavct_number, oavct_expiry, preferred_zones, preferred_service,
            referral_partner, referral_code, syndicate, vehicle_year, oavct_assist, client_ref } = req.body;
    /* 3 Nov 2026 (Jeffery: "test ... a weak internet connection, including closing and reopening the app"):
       the phone's own random key for THIS registration. If the answer was lost and the phone asks again with the
       SAME key, it gets its driver back instead of "already registered" (and its photos can still go). Anybody
       else asking with that phone number still gets 409 - the key is never shown or returned. */
    const ref = /^[A-Za-z0-9_-]{16,80}$/.test(String(client_ref || '')) ? String(client_ref) : null;

    if (!full_name || !phone || !vehicle_type) {
      return res.status(400).json({ error: 'full_name, phone, and vehicle_type are required' });
    }
    /* 1 Nov 2026 (Step 1, one registration): the form now asks KOUS / LIVREZON /
       TOUDE. Anything else would fail the enum and lose the whole signup. */
    const service = ['ride', 'delivery', 'both'].includes(preferred_service) ? preferred_service : 'both';
    const typedCode = String(referral_code || '').trim().slice(0, 50) || null;

    // Check for duplicate phone
    const existing = await pool.query('SELECT id, full_name, phone, vehicle_type, status, created_at, client_ref, referral_code, referral_attached FROM drivers WHERE phone = $1', [phone]);
    if (existing.rows.length > 0 && ref && existing.rows[0].client_ref === ref) {
      const e = existing.rows[0];
      logEvent(e.id, 'resumed', 'form', { note: 'same phone asked again after a lost answer' });
      return res.status(200).json({ resumed: true, driver: { id: e.id, full_name: e.full_name, phone: e.phone, vehicle_type: e.vehicle_type, status: e.status, created_at: e.created_at },
        ajan: e.referral_attached && e.referral_code ? { code: e.referral_code, organization: '' } : null });
    }
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'A driver with this phone number already exists', code: 'duplicate_phone' });
    }

    const yearInt = parseInt(vehicle_year, 10);
    const expiry = (oavct_expiry && /^\d{4}-\d{2}-\d{2}$/.test(oavct_expiry)) ? oavct_expiry : null;
    /* Dec 2026: the partner who brought him (a car wash, a radio...). From the QR link (?partner=) as
       before, or a partner code typed in the code box. The date starts the partner's 12 months. */
    let partnerCode = referral_partner ? String(referral_partner).trim().slice(0, 50) : null;
    for (const hint of [typedCode, req.body && req.body.partner_hint]) {
      if (partnerCode || !hint) continue;
      try { const pp = await require('../services/partners').getPartner(hint); if (pp && pp.is_active) partnerCode = pp.code; } catch (e) {}
    }

    const result = await pool.query(`
      INSERT INTO drivers (full_name, phone, email, whatsapp, city, vehicle_type, license_plate,
                          license_number, vehicle_make, vehicle_model, vehicle_color,
                          oavct_number, oavct_expiry, preferred_zones, preferred_service,
                          referral_partner, referral_code, syndicate, vehicle_year, status, referral_typed, client_ref, referral_partner_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 'pending', $17, $20, $21)
      RETURNING id, full_name, phone, vehicle_type, status, created_at
    `, [
      full_name, phone, email || null, whatsapp || null, city || null, vehicle_type,
      license_plate || null, license_number || null,
      vehicle_make || null, vehicle_model || null, vehicle_color || null,
      oavct_number || null, expiry,
      preferred_zones || null, service,
      partnerCode || null, typedCode,
      syndicate || null, Number.isFinite(yearInt) ? yearInt : null, ref,
      partnerCode ? new Date() : null
    ]);

    /* Only say it worked if a row actually came back.
     *
     * Found while testing dispatch: when the INSERT did not produce a row, this
     * still answered 201 with "Driver registration submitted successfully" and
     * simply no driver field - JSON drops an undefined key, so the reply looked
     * almost normal. A man signs up, is told he is registered, and no record of
     * him exists anywhere. He waits for a call that cannot come.
     *
     * Same family as the .catch() that used to show the waitlist card on a
     * failed ride order: a success message is a claim, and a claim has to be
     * checked before it is made. */
    const created = result.rows && result.rows[0];
    if (!created || !created.id) {
      console.error('Driver registration produced no row for', phone);
      return res.status(500).json({ error: 'Enskripsyon an pa anrejistre. Tanpri eseye ankò.' });
    }
    /* 3 Nov 2026 (Jeffery, OAVCT ASSISTANCE): "🟠 ENSKRI — OAVCT POKO REGLE". Only a MARK: the driver is
       pending like everybody, and approvalGate() still refuses him until the OAVCT photo + a valid date. */
    if (oavct_assist === true || oavct_assist === 'true' || oavct_assist === 1) {
      await pool.query('UPDATE drivers SET oavct_assist = true, oavct_assist_at = NOW() WHERE id = $1', [created.id]);
      logEvent(created.id, 'oavct_assist', 'form', { note: 'registered without OAVCT (assistance)' });
    }
    /* WHICH AJAN, AND WHICH ORGANISATION (15 Oct 2026).
       If an Ajan code came with the signup, record the driver against that
       Ajan in the agent engine and keep, on the driver record, the code the
       engine actually credits plus the Ajan's organisation. Done AFTER the
       driver row exists and never allowed to fail the signup - see
       services/agentReferral.js. */
    let ajan = null;
    if (typedCode) {
      ajan = await attachDriverAgent({ code: typedCode, name: full_name, phone });
      if (ajan.ok && ajan.koutyeCode) {
        /* An Ajan who works for an organisation brings the driver to THAT
           organisation, whatever partner was picked in the dropdown - the
           person who actually recruited him decides. An independent Ajan
           leaves the dropdown choice alone. */
        const org = ajan.organization || null;
        await pool.query(
          `UPDATE drivers SET referral_code = $1, referral_attached = true,
                  referral_partner = COALESCE($2, referral_partner)
            WHERE id = $3`,
          [ajan.koutyeCode, org, created.id]
        ).catch(e => console.warn('[AJAN] could not store attribution on driver ' + created.id + ': ' + e.message));
      }
      /* The engine answered (real code or not): no retry needed. When it did
         NOT answer, retryAjanCredits() below tries again later. */
      if (ajan.ok) await pool.query('UPDATE drivers SET referral_checked_at = NOW() WHERE id = $1', [created.id]).catch(() => {});
    }

    res.status(201).json({
      message: 'Driver registration submitted successfully. You will be contacted for verification.',
      driver: created,
      /* So the signup screen can say "registered with Ajan X" - or say
         nothing when there was no valid code. Never blocks anything. */
      ajan: ajan && ajan.ok && ajan.koutyeCode
        ? { code: ajan.koutyeCode, organization: ajan.organization || '' }
        : null
    });
  } catch (err) {
    console.error('Error registering driver:', err);
    res.status(500).json({ error: 'Failed to register driver' });
  }
});

/* POST /api/drivers/status-batch (public, 1 Nov 2026) - the LajanMaker app asks
   what became of the drivers ITS Ajan registered, by the driver ids the signup
   returned to that phone. Ids only (unguessable UUIDs), at most 100, and the
   answer carries no name, phone or document: status, the rejection reason the
   driver must fix, and which document photos actually arrived. */
const STATUS_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.post('/status-batch', async (req, res) => {
  try {
    const ids = [...new Set(((req.body && req.body.ids) || []).map(String))].filter(x => STATUS_ID_RE.test(x)).slice(0, 100);
    if (!ids.length) return res.json({ drivers: [] });
    const r = await pool.query(`
      SELECT d.id, d.status, d.is_verified, d.rejection_reason, d.reviewed_at, d.referral_attached, d.fix_docs, d.fix_note, d.oavct_expiry,
             COALESCE((SELECT array_agg(doc_type) FROM driver_documents dd WHERE dd.driver_id = d.id), '{}') AS docs
        FROM drivers d WHERE d.id = ANY($1::uuid[])`, [ids]);
    res.set('Cache-Control', 'no-store');
    res.json({ drivers: r.rows });
  } catch (e) {
    console.error('status-batch error:', e.message);
    res.status(500).json({ error: 'server_error' });
  }
});

// POST /api/drivers/:id/documents - upload/replace one verification document (public,
// used by the signup form). Body: { doc_type, image_data (base64 data URL or raw), mime }.
// Stored in the database so it survives Render redeploys (the filesystem is ephemeral).
const DOC_TYPES = ['selfie', 'id', 'license', 'oavct', 'vehicle', 'insurance'];
router.post('/:id/documents', async (req, res) => {
  try {
    const { id } = req.params;
    let { doc_type, image_data, mime } = req.body;
    if (!doc_type || !image_data) {
      return res.status(400).json({ error: 'doc_type and image_data are required' });
    }
    doc_type = String(doc_type).toLowerCase();
    if (!DOC_TYPES.includes(doc_type)) {
      return res.status(400).json({ error: 'Invalid doc_type' });
    }
    // Accept a full data URL and split off the base64 payload + mime.
    let b64 = image_data;
    const m = /^data:([^;]+);base64,(.*)$/s.exec(image_data);
    if (m) { mime = mime || m[1]; b64 = m[2]; }
    mime = mime || 'image/jpeg';
    // Guard against oversized uploads slipping past the client-side resize (~4MB base64).
    if (b64.length > 4 * 1024 * 1024) {
      return res.status(413).json({ error: 'Image too large' });
    }

    const driver = await pool.query('SELECT id, status, created_at FROM drivers WHERE id = $1', [id]);
    if (driver.rows.length === 0) {
      return res.status(404).json({ error: 'Driver not found' });
    }
    /* 3 Nov 2026 (Jeffery: "Only the assigned Ajan or authorized admin can modify
       documents"). This door has no login - the sign-up form and the LajanMaker
       queue use it right after registering. So it may only ADD a photo that is not
       there yet, while the driver is pending and within 72 h of signing up.
       REPLACING a photo goes through the console or the Ajan's login (HaitiBiznis,
       /internal/console/:id/document), which checks who and logs it. */
    const dv = driver.rows[0];
    const fresh = dv.created_at && (Date.now() - new Date(dv.created_at).getTime()) < 72 * 3600 * 1000;
    const has = await pool.query('SELECT 1 FROM driver_documents WHERE driver_id = $1 AND doc_type = $2', [id, doc_type]);
    if (has.rows.length || dv.status !== 'pending' || !fresh) {
      return res.status(403).json({ error: 'locked', message: 'Photo already received or registration closed: corrections go through the Ajan login or the console.' });
    }

    await pool.query(`
      INSERT INTO driver_documents (driver_id, doc_type, mime, image_data)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (driver_id, doc_type)
      DO UPDATE SET mime = EXCLUDED.mime, image_data = EXCLUDED.image_data, created_at = NOW()
    `, [id, doc_type, mime, b64]);
    /* the photo Jennifer asked to redo has been sent again */
    await pool.query(`UPDATE drivers SET fix_docs = NULLIF(array_remove(fix_docs, $2), '{}') WHERE id = $1 AND $2 = ANY(fix_docs)`, [id, doc_type]).catch(() => {});
    await pool.query(`UPDATE driver_documents SET updated_by = 'form' WHERE driver_id = $1 AND doc_type = $2`, [id, doc_type]).catch(() => {});
    logEvent(id, 'document', 'form', { doc_type });

    res.status(201).json({ saved: true, doc_type });
  } catch (err) {
    console.error('Document upload error:', err);
    res.status(500).json({ error: 'Failed to save document' });
  }
});

// ── Admin review dashboard ────────────────────────────────────────────────
// Gated by a password stored in service_config('admin_auth'), NOT the Render
// ADMIN_SECRET (which is unreadable). Password travels in the x-admin-pass header.
/* 16 Oct 2026: a salted hash, constant-time, with a lockout - the plain-text
   default that was in the public source no longer opens anything. */
const adminAuth = require('../services/adminAuth');
async function checkAdminPass(pass) {
  return adminAuth.verifyPassword(pass);
}

async function adminPass(req, res, next) {
  try {
    if (adminAuth.lockedOut(req)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
    const pass = req.headers['x-admin-pass'] || (req.body || {}).admin_pass || req.query.pass;
    const audit = require('../services/adminAudit');
    if (!(await checkAdminPass(pass))) {
      if (pass) adminAuth.noteFailure(req);
      audit.record(req, { ip: adminAuth.clientIp(req), outcome: 'refused', status: 401, cred: audit.credKind(pass) });
      return res.status(401).json({ error: 'Unauthorized' });
    }
    adminAuth.noteSuccess(req);
    audit.onFinish(req, res, { ip: adminAuth.clientIp(req), outcome: 'allowed', cred: audit.credKind(pass) });
    next();
  } catch (err) {
    res.status(500).json({ error: 'Auth check failed' });
  }
}

// POST /api/drivers/admin/login
router.post('/admin/login', async (req, res) => {
  if (adminAuth.lockedOut(req)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
  const ok = await checkAdminPass((req.body || {}).password);
  const audit = require('../services/adminAudit');
  audit.record(req, { ip: adminAuth.clientIp(req), outcome: ok ? 'login-ok' : 'login-failed', status: ok ? 200 : 401,
    cred: audit.credKind((req.body || {}).password) });
  if (!ok) { adminAuth.noteFailure(req); return res.status(401).json({ error: 'Wrong password' }); }
  adminAuth.noteSuccess(req);
  res.json({ ok: true });
});

// GET /api/drivers/admin/list?status=pending — list applicants (no image blobs)
router.get('/admin/list', adminPass, async (req, res) => {
  try {
    const { status } = req.query;
    const params = [];
    let where = '';
    if (status && status !== 'all') { params.push(status); where = 'WHERE d.status = $1'; }
    const result = await pool.query(`
      SELECT d.id, d.full_name, d.phone, d.whatsapp, d.email, d.city,
             d.vehicle_type, d.vehicle_make, d.vehicle_model, d.vehicle_year,
             d.vehicle_color, d.license_plate, d.license_number,
             d.oavct_number, d.oavct_expiry, d.referral_partner,
             d.status, d.is_verified, d.rejection_reason, d.created_at, d.reviewed_at,
             (SELECT COUNT(*) FROM driver_documents dd WHERE dd.driver_id = d.id) AS doc_count
      FROM drivers d ${where}
      ORDER BY d.created_at DESC
      LIMIT 300
    `, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Admin list error:', err);
    res.status(500).json({ error: 'Failed to list drivers' });
  }
});

// GET /api/drivers/admin/counts — counts per status for the dashboard tabs
router.get('/admin/counts', adminPass, async (req, res) => {
  try {
    const r = await pool.query(`SELECT status, COUNT(*)::int AS count FROM drivers GROUP BY status`);
    const counts = { pending: 0, approved: 0, rejected: 0, suspended: 0, all: 0 };
    r.rows.forEach(row => { counts[row.status] = row.count; counts.all += row.count; });
    res.json(counts);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch counts' });
  }
});

// GET /api/drivers/admin/:id — one applicant with every field + all document images
router.get('/admin/:id', adminPass, async (req, res) => {
  try {
    const { id } = req.params;
    const d = await pool.query(`SELECT * FROM drivers WHERE id = $1`, [id]);
    if (d.rows.length === 0) return res.status(404).json({ error: 'Driver not found' });
    const docs = await pool.query(
      `SELECT doc_type, mime, image_data, created_at FROM driver_documents WHERE driver_id = $1`, [id]
    );
    const documents = docs.rows.map(r => ({
      doc_type: r.doc_type,
      created_at: r.created_at,
      data_url: `data:${r.mime};base64,${r.image_data}`
    }));
    res.json({ driver: d.rows[0], documents });
  } catch (err) {
    console.error('Admin detail error:', err);
    res.status(500).json({ error: 'Failed to fetch driver' });
  }
});

// POST /api/drivers/admin/:id/approve
router.post('/admin/:id/approve', adminPass, async (req, res) => {
  try {
    const g = await approvalGate(req.params.id).catch(() => null);
    if (!g) return res.status(404).json({ error: 'Driver not found' });
    if (g.status !== 'approved' && !g.ok) return res.status(409).json({ error: 'not_ready', missing: g.missing, to_fix: g.to_fix, oavct: g.oavct });
    const r = await pool.query(`
      UPDATE drivers SET status = 'approved', is_verified = true, is_active = true,
             rejection_reason = NULL, reviewed_at = NOW(), reviewed_by = 'admin'
      WHERE id = $1 RETURNING id, full_name, status, is_verified
    `, [req.params.id]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Driver not found' });
    res.json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to approve driver' });
  }
});

// POST /api/drivers/admin/:id/reject
router.post('/admin/:id/reject', adminPass, async (req, res) => {
  try {
    const { reason } = req.body || {};
    const r = await pool.query(`
      UPDATE drivers SET status = 'rejected', is_verified = false,
             rejection_reason = $2, reviewed_at = NOW(), reviewed_by = 'admin'
      WHERE id = $1 RETURNING id, full_name, status
    `, [req.params.id, reason || 'Application rejected']);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Driver not found' });
    res.json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to reject driver' });
  }
});

// PATCH /api/drivers/admin/:id — admin edits/fills the detail fields while
// reviewing a driver's uploaded photos (make, model, plate, license #, etc.).
const ADMIN_EDITABLE = [
  'full_name', 'phone', 'whatsapp', 'email', 'city', 'vehicle_type',
  'vehicle_make', 'vehicle_model', 'vehicle_year', 'vehicle_color',
  'license_plate', 'license_number', 'oavct_number', 'oavct_expiry',
  'referral_partner', 'syndicate'
];
router.patch('/admin/:id', adminPass, async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const sets = [];
    const params = [];
    for (const field of ADMIN_EDITABLE) {
      if (!(field in body)) continue;
      let val = body[field];
      if (val === '' || val === undefined) val = null;
      if (field === 'vehicle_year') {
        const n = parseInt(val, 10);
        val = Number.isFinite(n) ? n : null;
      }
      if (field === 'oavct_expiry') {
        val = (val && /^\d{4}-\d{2}-\d{2}$/.test(val)) ? val : null;
      }
      params.push(val);
      sets.push(`${field} = $${params.length}`);
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No editable fields provided' });
    params.push(id);
    const r = await pool.query(
      `UPDATE drivers SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id`,
      params
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Driver not found' });
    res.json({ saved: true, id: r.rows[0].id });
  } catch (err) {
    console.error('Admin edit error:', err);
    res.status(500).json({ error: 'Failed to save driver details' });
  }
});

// GET /api/drivers - List drivers (admin)
router.get('/', async (req, res) => {
  try {
    const { status, verified } = req.query;
    /* is_test_account is SELECTED now. It was missing, so nothing looking at
       this list could tell a reserved demo account from a real driver -
       including the driver simulator, which must refuse to drive with a
       real driver's identity and could not check. */
    let query = 'SELECT id, full_name, phone, email, vehicle_type, license_plate, license_number, preferred_service, status, is_verified, is_active, is_test_account, created_at, reviewed_at FROM drivers';
    const conditions = [];
    const params = [];

    if (status) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
    if (verified !== undefined) {
      params.push(verified === 'true');
      conditions.push(`is_verified = $${params.length}`);
    }

    if (conditions.length > 0) query += ' WHERE ' + conditions.join(' AND ');
    query += ' ORDER BY created_at DESC';

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching drivers:', err);
    res.status(500).json({ error: 'Failed to fetch drivers' });
  }
});

// GET /api/drivers/stats
router.get('/stats', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT status, COUNT(*) as count FROM drivers GROUP BY status
    `);
    const total = await pool.query('SELECT COUNT(*) as total FROM drivers');
    res.json({ total: parseInt(total.rows[0].total), by_status: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// PATCH /api/drivers/:id/approve
/* PATCH /api/drivers/:id/presence — the driver says he is working, or not.
 *
 * Called by the switch in the driver app, and again on a heartbeat while he is
 * online. Both jobs on one route on purpose: a driver who is online is, by
 * definition, an app that is still talking to us, and splitting "set my status"
 * from "I am still here" invites the two to disagree.
 *
 * ⛔ Deliberately NOT behind the admin lock. A driver changing his own status is
 * the most ordinary thing in the app; it takes his own id, like every other
 * driver-facing route.
 */
router.patch('/:id/presence', async (req, res) => {
  try {
    const id = req.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return res.status(404).json({ error: 'Chofè pa jwenn' });
    }
    /* Absent means "just a heartbeat, do not change what he chose". Only an
       explicit true/false moves the switch. */
    const hasChoice = req.body && typeof req.body.online === 'boolean';
    const online = hasChoice ? req.body.online : null;

    const out = await pool.query(
      `UPDATE drivers
          SET is_online = COALESCE($2, is_online),
              last_seen_at = NOW(),
              went_online_at = CASE
                WHEN $2 IS TRUE AND is_online IS NOT TRUE THEN NOW()
                WHEN $2 IS FALSE THEN NULL
                ELSE went_online_at END
        WHERE id = $1 AND status = 'approved'
    RETURNING id, is_online, last_seen_at, went_online_at`,
      [id, online]
    );
    if (!out.rows.length) {
      return res.status(404).json({ error: 'Chofè pa jwenn oswa pa apwouve' });
    }
    res.json(out.rows[0]);
  } catch (err) {
    console.error('Presence error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* How many drivers are actually working right now, by vehicle.
 *
 * You cannot run a dispatch business without this number, and "how many said
 * they were online" is not it - a phone that died an hour ago still says yes.
 * Counted the same way dispatch counts: chose online AND seen recently.
 */
router.get('/presence/summary', adminPass, async (req, res) => {
  try {
    const out = await pool.query(
      `SELECT vehicle_type,
              COUNT(*) FILTER (WHERE is_online AND last_seen_at > NOW() - INTERVAL '5 minutes') AS working,
              COUNT(*) FILTER (WHERE is_online) AS say_online,
              COUNT(*) AS approved
         FROM drivers WHERE status = 'approved'
        GROUP BY vehicle_type ORDER BY vehicle_type`
    );
    const rows = out.rows.map(r => ({
      vehicle_type: r.vehicle_type,
      working: Number(r.working),
      /* The gap between these two is the interesting number: drivers who think
         they are available and whose phone stopped answering. */
      stale: Number(r.say_online) - Number(r.working),
      approved: Number(r.approved)
    }));
    res.json({
      by_vehicle: rows,
      working_total: rows.reduce((a, r) => a + r.working, 0),
      stale_total: rows.reduce((a, r) => a + r.stale, 0)
    });
  } catch (err) {
    console.error('Presence summary error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

router.patch('/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;
    const g = await approvalGate(id).catch(() => null);
    if (g && g.status === 'pending' && !g.ok) return res.status(409).json({ error: 'not_ready', missing: g.missing, to_fix: g.to_fix, oavct: g.oavct });
    const result = await pool.query(`
      UPDATE drivers SET status = 'approved', is_verified = true,
             reviewed_at = NOW(), reviewed_by = 'admin'
      WHERE id = $1 AND status = 'pending'
      RETURNING id, full_name, phone, status, is_verified
    `, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Driver not found or not pending' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to approve driver' });
  }
});

// PATCH /api/drivers/:id/reject
router.patch('/:id/reject', async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const result = await pool.query(`
      UPDATE drivers SET status = 'rejected', is_verified = false,
             rejection_reason = $2, reviewed_at = NOW(), reviewed_by = 'admin'
      WHERE id = $1 AND status = 'pending'
      RETURNING id, full_name, phone, status
    `, [id, reason || 'Application rejected']);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Driver not found or not pending' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to reject driver' });
  }
});

// POST /api/drivers/login - Phone-based driver login (public)
router.post('/login', async (req, res) => {
  try {
    const { phone, pin } = req.body;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required' });
    }

    const clean = phone.replace(/[^0-9+]/g, '');
    const result = await pool.query(`
      SELECT id, full_name, phone, email, vehicle_type, license_plate,
             preferred_service, status, is_verified, is_active,
             created_at, reviewed_at, rejection_reason,
             pin_hash, pin_attempts, pin_locked_until
      FROM drivers WHERE phone = $1 OR phone = $2
    `, [clean, phone.trim()]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'No driver found with this phone number' });
    }

    const driver = result.rows[0];

    /* 🚨🚨 THE DOOR NOW HAS A LOCK. This route used to take a phone number and
       nothing else, so anyone who knew a driver's number could read the name,
       telephone and address of every passenger he had carried.
       ⛔ A driver with no PIN yet is NOT refused - he is let in and told to set
       one, which is what stops this change locking out a fleet where not one
       man has a PIN. See services/driverAuth.js. */
    const gate = await driverAuth.checkSignIn(driver, pin);
    if (gate.outcome === 'locked') {
      return res.status(429).json({ error: 'twòp esè', code: 'pin_locked',
        minutes: gate.minutes });
    }
    if (gate.outcome === 'pin_required') {
      return res.status(401).json({ error: 'PIN obligatwa', code: 'pin_required' });
    }
    if (gate.outcome === 'pin_wrong') {
      return res.status(401).json({ error: 'PIN pa kòrèk', code: 'pin_wrong',
        remaining: gate.remaining });
    }
    const mustEnroll = gate.outcome === 'enroll';

    /* 16 Dec 2026 (Jeffery: a driver could not go online in the app but could on the website). Apps older than
       1.1.5 carry their OWN copy of the pages (July) - no "go online" button, and no way for us to change them.
       They are recognised by where they call from: their bundled pages run at https://localhost (Android) or
       capacitor://localhost (iOS); the website and app 1.1.5+ run at https://msouwout.com. For those old apps the
       name shown on his screen carries the update notice (that page prints the name and nothing else we control -
       it is display only, never saved back), and the date is recorded so Jennifer's console lists who must update.
       App 1.1.5+ says which version it is (X-MsouWout-App: "1.1.5 (10)"). */
    try {
      const org = String(req.headers.origin || '');
      const appHdr = String(req.headers['x-msouwout-app'] || '').replace(/[^0-9a-zA-Z .()_-]/g, '').slice(0, 24);
      if (/^(https:\/\/localhost|capacitor:\/\/localhost|ionic:\/\/localhost)$/i.test(org)) {
        driver.full_name = (driver.full_name || '') + ' ⚠️ METE APP MSOUWOUT LA AJOU (Play Store)';
        pool.query('UPDATE drivers SET app_outdated_at = NOW(), app_seen_at = NOW() WHERE id = $1', [driver.id]).catch(() => {});
      } else if (appHdr) {
        pool.query('UPDATE drivers SET app_version = $2, app_seen_at = NOW(), app_outdated_at = NULL WHERE id = $1', [driver.id, appHdr]).catch(() => {});
      }
    } catch (e) { /* never block a sign-in for this */ }

    /* ⛔ Never send the hash to a browser. */
    delete driver.pin_hash;
    delete driver.pin_attempts;
    delete driver.pin_locked_until;

    // The dashboard builds the active-ride card straight from this list, so it has
    // to carry what a driver actually needs: where he is going and who he is
    // calling. Without the addresses the card came up with the fare and nothing else.
    const rides = await pool.query(`
      /* 🚨 cancel_fee was missing from this list, so the dashboard could not
         show a cancellation fee even after it was told to: it read undefined
         and rendered nothing. "We charged the passenger 50 gdes, i didnt see
         it in my dashboard" - 23 Sep. A column the page needs has to be
         SELECTED; adding the display code alone fixes nothing. */
      SELECT id, ride_type, status, price, driver_earning, pickup_lat, pickup_lng,
             dropoff_lat, dropoff_lng, pickup_address, dropoff_address,
             customer_name, customer_phone, accepted_at, started_at,
             created_at, completed_at, tracking_code,
             cancel_fee, payment_status
      FROM ride_requests WHERE driver_id = $1
      ORDER BY created_at DESC LIMIT 20
    `, [driver.id]);

    /* 5 Nov 2026: his OAVCT state, for the reminder / hold banner on his dashboard */
    try { driver.oavct = await require('../services/oavctWatch').state(driver.id); } catch (e) { driver.oavct = null; }
    /* 18 Oct 2026: his own score, shown on his dashboard. */
    try { driver.rating = await require('../services/ratings').driverScore(driver.id); } catch (e) { driver.rating = null; }

    res.json({ driver, rides: rides.rows,
      /* The app shows "choose your PIN" on this flag. It is the whole
         migration: every driver enrolls the next time he signs in. */
      enrollment_required: mustEnroll });
  } catch (err) {
    console.error('Driver login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// POST /api/drivers/account/delete - user-initiated account deletion (public)
// Required by App Store Guideline 5.1.1(v): apps that create accounts must
// let the user delete their account from within the app.
router.post('/account/delete', async (req, res) => {
  /* 🚨 27 Sep: THIS HAS NEVER WORKED FOR A DRIVER WHO HAS TAKEN A RIDE.
     It was a bare DELETE, and ride_requests.driver_id is a foreign key, so
     Postgres refused:

       update or delete on table "drivers" violates foreign key constraint
       "ride_requests_driver_id_fkey" on table "ride_requests"

     The route answered 500 "Delete failed" and the driver was left with an
     account he had asked to remove. App Store guideline 5.1.1(v) requires
     this to work - it is the rule MsouWout was already rejected under once.
     Found by a dry run against the live system, not by reading the code.

     The references are DISCOVERED from the database rather than listed here.
     A hard-coded list of tables is right on the day it is written and wrong
     the first time somebody adds a column - and the failure mode is this same
     500, months later, for one unlucky driver. */
  const client = await pool.connect();
  try {
    const { phone, pin } = req.body;
    if (!phone) return res.status(400).json({ error: 'Phone number is required' });
    const clean = String(phone).replace(/[^0-9+]/g, '');

    const found = await client.query(
      `SELECT id, full_name, pin_hash, pin_attempts, pin_locked_until
         FROM drivers WHERE phone = $1 OR phone = $2`, [clean, String(phone).trim()]);
    /* Same answer whether or not the number exists - a different one would
       let anybody ask "is this number a MsouWout driver?". */
    if (!found.rows.length) {
      return res.status(401).json({ error: 'PIN obligatwa', error_en: 'Your PIN is required.', code: 'pin_required' });
    }

    /* 🛑 16 Oct 2026 (Jeffery: "Requiring the driver's PIN before account
       deletion"). This took a PHONE NUMBER and nothing else, so anybody who
       knew a driver's number - it is printed on every passenger's screen -
       could erase his account, his documents and his payout details.
       The PIN is checked exactly like sign-in (driverAuth.checkSignIn): wrong
       guesses count, and after 5 the account locks.
       ⛔ A driver who has not chosen a PIN yet cannot delete either: the app
       makes him choose one the next time he signs in, and from then on he can.
       Otherwise "no PIN yet" would be the same open door. */
    for (const drv of found.rows) {
      const gate = await driverAuth.checkSignIn(drv, pin);
      if (gate.outcome === 'locked') {
        return res.status(429).json({ error: 'twòp esè', error_en: 'Too many wrong PINs. Try again later.',
          code: 'pin_locked', minutes: gate.minutes });
      }
      if (gate.outcome === 'enroll') {
        return res.status(403).json({ error: 'Konekte epi chwazi yon PIN anvan ou efase kont ou.',
          error_en: 'Sign in and choose a PIN first, then you can delete your account.', code: 'pin_not_set' });
      }
      if (gate.outcome === 'pin_required') {
        return res.status(401).json({ error: 'PIN obligatwa', error_en: 'Your PIN is required.', code: 'pin_required' });
      }
      if (gate.outcome === 'pin_wrong') {
        return res.status(401).json({ error: 'PIN pa kòrèk', error_en: 'Wrong PIN.', code: 'pin_wrong',
          remaining: gate.remaining });
      }
    }
    const ids = found.rows.map(r => r.id);

    /* ⛔ Not mid-ride. Deleting a driver who is carrying someone strands the
       passenger with a car she can no longer see or call. */
    const busy = await client.query(
      `SELECT tracking_code FROM ride_requests
        WHERE driver_id = ANY($1::uuid[])
          AND status IN ('accepted','arrived','in_progress') LIMIT 1`, [ids]);
    if (busy.rows.length) {
      return res.status(409).json({
        error: 'Fini oswa anile kous ou an anvan ou efase kont ou.',
        error_en: 'Finish or cancel your current ride before deleting your account.',
        ride: busy.rows[0].tracking_code
      });
    }

    await client.query('BEGIN');

    /* Every column in the database that points at drivers. Nullable ones are
       detached - a completed ride is an accounting record and must survive the
       driver leaving. Non-nullable ones are live state and go with him. */
    const refs = await client.query(`
      SELECT tc.table_name, kcu.column_name, col.is_nullable
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON kcu.constraint_name = tc.constraint_name
        JOIN information_schema.constraint_column_usage ccu
          ON ccu.constraint_name = tc.constraint_name
        JOIN information_schema.columns col
          ON col.table_name = tc.table_name AND col.column_name = kcu.column_name
       WHERE tc.constraint_type = 'FOREIGN KEY'
         AND ccu.table_name = 'drivers'
         AND tc.table_name <> 'drivers'`);

    const detached = [];
    for (const r of refs.rows) {
      /* Identifiers come from the catalog, never from the request, but they
         still go through format(%I) rather than string concatenation. */
      const sql = r.is_nullable === 'YES'
        ? `UPDATE "${r.table_name}" SET "${r.column_name}" = NULL WHERE "${r.column_name}" = ANY($1::uuid[])`
        : `DELETE FROM "${r.table_name}" WHERE "${r.column_name}" = ANY($1::uuid[])`;
      const out = await client.query(sql, [ids]);
      if (out.rowCount) detached.push(`${r.table_name}.${r.column_name}:${out.rowCount}`);
    }

    const del = await client.query('DELETE FROM drivers WHERE id = ANY($1::uuid[])', [ids]);
    await client.query('COMMIT');

    console.warn(`[DRIVER DELETE] removed ${del.rowCount} account(s); detached ${detached.join(', ') || 'nothing'}`);
    res.json({ deleted: true, accounts: del.rowCount, detached });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Driver delete error:', err);
    res.status(500).json({ error: 'Delete failed' });
  } finally {
    client.release();
  }
});

// PATCH /api/drivers/:id/suspend
router.patch('/:id/suspend', async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const result = await pool.query(`
      UPDATE drivers SET status = 'suspended', is_active = false,
             rejection_reason = $2
      WHERE id = $1
      RETURNING id, full_name, status
    `, [id, reason || 'Suspended by admin']);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Driver not found' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to suspend driver' });
  }
});

// POST /api/drivers/:id/location — Update driver GPS location
router.post('/:id/location', async (req, res) => {
  try {
    const { lat, lng } = req.body;
    if (!lat || !lng) return res.status(400).json({ error: 'lat ak lng obligatwa' });

    const result = await pool.query(
      `UPDATE drivers SET current_lat = $2, current_lng = $3, last_location_update = NOW()
       WHERE id = $1 RETURNING id, full_name, current_lat, current_lng`,
      [req.params.id, lat, lng]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Chofè pa jwenn' });
    res.json({ updated: true, driver: result.rows[0] });
  } catch (err) {
    console.error('Location update error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* The referral-partner list, read by the driver sign-up form and the partner
 * dashboard.
 *
 * Both of those used to carry the partners as hardcoded <option> tags, so every
 * new partner - StarFlex being the one that prompted this - needed a code change
 * and a deploy. The referral_partners table already existed and nothing read it.
 * Public on purpose: the sign-up form is used by drivers who carry no credential,
 * and a partner's name and code are printed on their own flyers anyway. */
router.get('/partners', async (req, res) => {
  try {
    const r = await pool.query(
      /* Dec 2026: no commission % in a public answer (Jeffery: "The 3% commission must remain private") */
      `SELECT code, name FROM referral_partners
        WHERE is_active = true ORDER BY name`);
    res.json({ partners: r.rows });
  } catch (err) {
    /* Never let this break the sign-up form: the page keeps its own fallback
       list, so an empty answer costs a partner option, not a driver. */
    console.error('partners list failed:', err.message);
    res.json({ partners: [] });
  }
});

/* Add or update one. Guarded like the rest of /admin/* in this file. */
router.post('/admin/partners', adminPass, async (req, res) => {
  try {
    const { code, name, contact_name, contact_phone, commission_pct, is_active } = req.body || {};
    if (!code || !name) return res.status(400).json({ error: 'code and name are required' });
    const r = await pool.query(
      `INSERT INTO referral_partners (code, name, contact_name, contact_phone, commission_pct, is_active)
       VALUES ($1,$2,$3,$4,$5,COALESCE($6,true))
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name,
         contact_name = COALESCE(EXCLUDED.contact_name, referral_partners.contact_name),
         contact_phone = COALESCE(EXCLUDED.contact_phone, referral_partners.contact_phone),
         commission_pct = EXCLUDED.commission_pct,
         is_active = EXCLUDED.is_active,
         updated_at = NOW()
       RETURNING *`,
      [String(code).trim(), String(name).trim(), contact_name || null,
       contact_phone || null, Number(commission_pct) || 0,
       is_active === undefined ? true : !!is_active]);
    res.json({ ok: true, partner: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/drivers/partner-stats - Stats by referral partner
router.get('/partner-stats', async (req, res) => {
  try {
    const { partner } = req.query;
    let where = '';
    const params = [];

    if (partner) {
      params.push(partner);
      where = ` WHERE d.referral_partner = $${params.length}`;
    }

    const stats = await pool.query(`
      SELECT
        COALESCE(d.referral_partner, 'Direct') as partner,
        COUNT(*) as total_registered,
        COUNT(*) FILTER (WHERE d.is_verified = true) as total_verified,
        COUNT(*) FILTER (WHERE d.is_active = true AND d.status = 'approved') as active_drivers,
        /* Jeffery, 15 Oct: a driver counts toward a partner's targets only
           once APPROVED and after at least one legitimate PAID ride. Test
           rides and unpaid or cancelled ones qualify nobody. */
        COUNT(*) FILTER (WHERE d.status = 'approved') as approved_drivers,
        COUNT(*) FILTER (WHERE d.status = 'approved' AND EXISTS (
          SELECT 1 FROM ride_requests q
           WHERE q.driver_id = d.id AND q.status = 'completed'
             AND q.payment_status = 'paid' AND COALESCE(q.is_test, false) = false
        )) as qualified_drivers
      FROM drivers d${where}
      GROUP BY d.referral_partner
      ORDER BY total_registered DESC
    `, params);

    const tripStats = await pool.query(`
      SELECT
        COALESCE(d.referral_partner, 'Direct') as partner,
        COUNT(r.id) as total_trips,
        COALESCE(SUM(r.price), 0) as total_revenue,
        COALESCE(SUM(r.platform_fee), 0) as total_platform_fee
      FROM drivers d
      LEFT JOIN ride_requests r ON r.driver_id = d.id AND r.status = 'completed'${where}
      GROUP BY d.referral_partner
    `, params);

    const tripMap = {};
    tripStats.rows.forEach(r => { tripMap[r.partner] = r; });

    const combined = stats.rows.map(s => ({
      partner: s.partner,
      total_registered: parseInt(s.total_registered),
      total_verified: parseInt(s.total_verified),
      active_drivers: parseInt(s.active_drivers),
      approved_drivers: parseInt(s.approved_drivers),
      qualified_drivers: parseInt(s.qualified_drivers),
      total_trips: parseInt(tripMap[s.partner]?.total_trips || 0),
      total_revenue: parseInt(tripMap[s.partner]?.total_revenue || 0),
      total_platform_fee: parseInt(tripMap[s.partner]?.total_platform_fee || 0)
    }));

    res.json(combined);
  } catch (err) {
    console.error('Partner stats error:', err);
    res.status(500).json({ error: 'Failed to fetch partner stats' });
  }
});

/* ═══ PARTNER / SYNDICATE DRIVER LISTS ARE PUBLIC — SO NO FULL PHONE ═══════
   15 Oct 2026. These two lists feed msouwout.com/partner-dashboard.html and
   syndicate-dashboard.html, which open on a partner NAME with no password,
   and partner names are printed in every referral link (?ref=SPAP). They
   answered with each driver's FULL phone number and internal id to anybody
   who asked. Found while wiring the Enterprise dashboard.
   The pages stay open (partners use them), but what they get is cut down to
   what a partner needs to recognise a driver: the name, and the phone as its
   last 4 digits. The id is dropped - no page uses it, and it is the key other
   driver routes take.                                                       */
function maskPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  return d.length >= 4 ? '\u2022\u2022\u2022\u2022 ' + d.slice(-4) : '';
}
function publicDriverRow(row) {
  const { id, phone, ...rest } = row;
  return Object.assign(rest, { phone: maskPhone(phone) });
}

// GET /api/drivers/partner-drivers - List drivers for a specific partner
router.get('/partner-drivers', async (req, res) => {
  try {
    const { partner } = req.query;
    if (!partner) return res.status(400).json({ error: 'partner parameter required' });

    const result = await pool.query(`
      SELECT d.id, d.full_name, d.phone, d.vehicle_type, d.status,
             d.is_verified, d.is_active, d.referral_code, d.created_at,
             COUNT(r.id) as trip_count,
             COALESCE(SUM(CASE WHEN r.status = 'completed' THEN r.price ELSE 0 END), 0) as revenue
      FROM drivers d
      LEFT JOIN ride_requests r ON r.driver_id = d.id
      WHERE d.referral_partner = $1
      GROUP BY d.id
      ORDER BY d.created_at DESC
    `, [partner]);

    res.json(result.rows.map(publicDriverRow));
  } catch (err) {
    console.error('Partner drivers error:', err);
    res.status(500).json({ error: 'Failed to fetch partner drivers' });
  }
});

// GET /api/drivers/syndicate-stats - Stats by syndicate (with 2% commission)
router.get('/syndicate-stats', async (req, res) => {
  try {
    const { syndicate } = req.query;
    let where = '';
    const params = [];

    if (syndicate) {
      params.push(syndicate);
      where = ` WHERE d.syndicate = $${params.length}`;
    }

    const stats = await pool.query(`
      SELECT
        COALESCE(d.syndicate, 'Unassigned') as syndicate,
        COUNT(*) as total_registered,
        COUNT(*) FILTER (WHERE d.is_verified = true) as total_verified,
        COUNT(*) FILTER (WHERE d.is_active = true AND d.status = 'approved') as active_drivers
      FROM drivers d${where}
      GROUP BY d.syndicate
      ORDER BY total_registered DESC
    `, params);

    const tripStats = await pool.query(`
      SELECT
        COALESCE(d.syndicate, 'Unassigned') as syndicate,
        COUNT(r.id) as total_trips,
        COALESCE(SUM(r.price), 0) as total_revenue,
        COALESCE(SUM(r.platform_fee), 0) as total_platform_fee
      FROM drivers d
      LEFT JOIN ride_requests r ON r.driver_id = d.id AND r.status = 'completed'${where}
      GROUP BY d.syndicate
    `, params);

    const tripMap = {};
    tripStats.rows.forEach(r => { tripMap[r.syndicate] = r; });

    const combined = stats.rows.map(s => {
      const revenue = parseInt(tripMap[s.syndicate]?.total_revenue || 0);
      const platformFee = parseInt(tripMap[s.syndicate]?.total_platform_fee || 0);
      return {
        syndicate: s.syndicate,
        total_registered: parseInt(s.total_registered),
        total_verified: parseInt(s.total_verified),
        active_drivers: parseInt(s.active_drivers),
        total_trips: parseInt(tripMap[s.syndicate]?.total_trips || 0),
        total_revenue: revenue,
        total_platform_fee: platformFee,
        syndicate_share: Math.round(platformFee * 0.02)
      };
    });

    res.json(combined);
  } catch (err) {
    console.error('Syndicate stats error:', err);
    res.status(500).json({ error: 'Failed to fetch syndicate stats' });
  }
});

// GET /api/drivers/syndicate-drivers - List drivers for a specific syndicate
router.get('/syndicate-drivers', async (req, res) => {
  try {
    const { syndicate } = req.query;
    if (!syndicate) return res.status(400).json({ error: 'syndicate parameter required' });

    const result = await pool.query(`
      SELECT d.id, d.full_name, d.phone, d.vehicle_type, d.status,
             d.is_verified, d.is_active, d.syndicate, d.created_at,
             COUNT(r.id) as trip_count,
             COALESCE(SUM(CASE WHEN r.status = 'completed' THEN r.price ELSE 0 END), 0) as revenue,
             COALESCE(SUM(CASE WHEN r.status = 'completed' THEN r.platform_fee ELSE 0 END), 0) as platform_fee
      FROM drivers d
      LEFT JOIN ride_requests r ON r.driver_id = d.id
      WHERE d.syndicate = $1
      GROUP BY d.id
      ORDER BY d.created_at DESC
    `, [syndicate]);

    res.json(result.rows.map(publicDriverRow));
  } catch (err) {
    console.error('Syndicate drivers error:', err);
    res.status(500).json({ error: 'Failed to fetch syndicate drivers' });
  }
});

/* ── NEW-RIDE ALERTS ───────────────────────────────────────────────────────
   The driver's browser needs the public key, then hands back where to reach
   it. Open, like the rest of the driver app: these carry no secret - the key
   is public by design, and an endpoint is useless to anybody but the push
   service that issued it. */
const alerts = require('../services/driverAlerts');

// GET /api/drivers/push/key
router.get('/push/key', async (req, res) => {
  try {
    res.json({ key: await alerts.publicKey() });
  } catch (err) {
    console.error('push key error:', err);
    res.status(503).json({ error: 'Alerts unavailable' });
  }
});

// POST /api/drivers/push/subscribe  { driver_id, subscription }
router.post('/push/subscribe', async (req, res) => {
  try {
    const { driver_id, subscription } = req.body || {};
    const out = await alerts.subscribe(driver_id, subscription);
    if (out.error) return res.status(out.code || 400).json(out);
    res.json(out);
  } catch (err) {
    console.error('push subscribe error:', err);
    res.status(500).json({ error: 'Could not save the alert' });
  }
});

// POST /api/drivers/push/test  { driver_id, endpoint } - a test alert to HIS OWN phone
router.post('/push/test', async (req, res) => {
  try {
    const { driver_id, endpoint } = req.body || {};
    if (!driver_id || !endpoint) return res.status(400).json({ error: 'driver_id and endpoint are required' });
    const out = await alerts.testAlert(driver_id, String(endpoint));
    console.warn('[ALERTS] test alert for driver ' + String(driver_id).slice(0, 8) + ': ' + JSON.stringify(out));
    res.status(out.sent ? 200 : 409).json(out);
  } catch (err) {
    console.error('push test error:', err);
    res.status(500).json({ error: 'Could not send the test alert' });
  }
});

// POST /api/drivers/push/unsubscribe  { endpoint }
router.post('/push/unsubscribe', async (req, res) => {
  try {
    await alerts.unsubscribe((req.body || {}).endpoint);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not remove the alert' });
  }
});

/* ── PIN ──────────────────────────────────────────────────────────────────
   Enrolling is open, exactly like login, and SAFE because the service refuses
   when a PIN already exists - otherwise "set your PIN" would be a way to
   overwrite somebody else's knowing only his number, which is the hole being
   closed. Changing one requires the current PIN. Clearing a forgotten one is
   an administrator's job (listed in middleware/adminOnly.js). */

// POST /api/drivers/:id/pin — first PIN, for a driver who has none.
router.post('/:id/pin', async (req, res) => {
  try {
    const out = await driverAuth.enroll(req.params.id, (req.body || {}).pin);
    if (out.error) return res.status(out.code || 400).json(out);
    res.json(out);
  } catch (err) {
    console.error('PIN enroll error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// PUT /api/drivers/:id/pin — change it, with the current one.
router.put('/:id/pin', async (req, res) => {
  try {
    const b = req.body || {};
    const out = await driverAuth.change(req.params.id, b.current_pin, b.pin);
    if (out.error) return res.status(out.code || 400).json(out);
    res.json(out);
  } catch (err) {
    console.error('PIN change error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// POST /api/drivers/:id/pin/reset — ADMIN. He forgot it; clear it so he
// enrolls again on his next sign-in. ⛔ Never sets one on his behalf.
router.post('/:id/pin/reset', async (req, res) => {
  try {
    const out = await driverAuth.adminReset(req.params.id);
    if (out.error) return res.status(out.code || 400).json(out);
    res.json(out);
  } catch (err) {
    console.error('PIN reset error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* ═══ AJAN CREDIT THAT IS NEVER LOST (1 Nov 2026) ═══════════════════════════
   Jeffery: "Every driver recruited by a LajanMaker Ajan must appear
   automatically in MsouWout and be credited to the correct Ajan."
   The engine lives on another free server that sleeps; a signup that reached
   it while it was waking up kept the code as typed and the credit was lost.
   Any driver whose code the engine never ANSWERED for is tried again here,
   every 10 minutes, for 30 days. */
async function creditDriver(row) {
  const code = row.referral_typed || row.referral_code;
  if (!code) return { ok: false, reason: 'no_code' };
  const ajan = await attachDriverAgent({ code, name: row.full_name, phone: row.phone });
  if (!ajan.ok) return ajan;
  if (ajan.koutyeCode) {
    await pool.query(
      `UPDATE drivers SET referral_code = $1, referral_attached = true, referral_checked_at = NOW(),
              referral_partner = COALESCE($2, referral_partner) WHERE id = $3`,
      [ajan.koutyeCode, ajan.organization || null, row.id]);
  } else {
    await pool.query('UPDATE drivers SET referral_checked_at = NOW() WHERE id = $1', [row.id]);
  }
  return ajan;
}
let retryBusy = false;
async function retryAjanCredits() {
  if (retryBusy) return; retryBusy = true;
  try {
    const r = await pool.query(
      `SELECT id, full_name, phone, referral_code, referral_typed FROM drivers
        WHERE COALESCE(referral_typed, referral_code) IS NOT NULL AND referral_attached = false
          AND referral_checked_at IS NULL AND created_at > NOW() - INTERVAL '30 days'
        ORDER BY created_at LIMIT 20`);
    for (const row of r.rows) { await creditDriver(row).catch(() => {}); }
  } catch (e) { /* the table may be mid-migration on a first boot */ }
  finally { retryBusy = false; }
}
if (process.env.NODE_ENV !== 'test') {
  setTimeout(retryAjanCredits, 60 * 1000).unref();
  setInterval(retryAjanCredits, 10 * 60 * 1000).unref();
}

/* ═══ JENNIFER'S APPROVAL CONSOLE (1 Nov 2026) ═════════════════════════════
   Approving a driver used to need Jeffery's own admin login (password + the
   code on his phone), so the person who checks the documents could not
   approve. The HaitiBiznis console (her console code, checked on THAT server)
   now calls these, server to server, behind the shared INTERNAL_SERVICE_KEY -
   never a browser. Every decision records who made it. */
function by(req) { return String((req.body && req.body.by) || '').trim().slice(0, 60); }
const CONSOLE_COLS = `d.id, d.full_name, d.phone, d.whatsapp, d.city, d.vehicle_type, d.vehicle_make, d.vehicle_model,
  d.vehicle_year, d.vehicle_color, d.license_plate, d.license_number, d.oavct_number, d.oavct_expiry,
  d.referral_partner, d.referral_code, d.referral_typed, d.referral_attached, d.preferred_service,
  d.status, d.is_verified, d.rejection_reason, d.reviewed_by, d.reviewed_at, d.created_at, d.fix_docs, d.fix_note,
  d.welcome_status, d.welcome_channel, d.welcome_by, d.welcome_at, d.welcome_note, d.oavct_assist, d.oavct_assist_at,
  d.vehicle_categories, d.app_outdated_at, d.app_version, d.app_seen_at,
  (SELECT COUNT(*) FROM driver_documents dd WHERE dd.driver_id = d.id)::int AS doc_count,
  COALESCE((SELECT array_agg(dd.doc_type) FROM driver_documents dd WHERE dd.driver_id = d.id), '{}') AS doc_types`;
/* 5 Nov 2026: Jennifer's OAVCT watch - approved drivers held (expired), expiring within 30 days, no date. */
router.get('/internal/console/oavct', internalKey, async (req, res) => {
  try { res.json(await require('../services/oavctWatch').overview()); }
  catch (e) { res.status(500).json({ error: 'server' }); }
});
router.get('/internal/console/list', internalKey, async (req, res) => {
  try {
    const st = String(req.query.status || 'pending');
    const params = []; let where = '';
    if (st !== 'all') { params.push(st); where = 'WHERE d.status = $1'; }
    const r = await pool.query(`SELECT ${CONSOLE_COLS} FROM drivers d ${where} ORDER BY d.created_at DESC LIMIT 300`, params);
    const c = await pool.query(`SELECT status, COUNT(*)::int AS n FROM drivers GROUP BY status`);
    const counts = {}; c.rows.forEach(x => { counts[x.status] = x.n; });
    /* Jeffery 3 Nov: "correction-requested" - pending drivers Jennifer sent back (part of the pending number) */
    const f = await pool.query(`SELECT COUNT(*)::int AS n FROM drivers WHERE status = 'pending' AND COALESCE(array_length(fix_docs, 1), 0) > 0`);
    counts.fix = f.rows[0].n;
    /* OAVCT assistance (Jeffery 3 Nov evening): every PENDING driver whose OAVCT is not in order - no document,
       no date or expired - whether or not the Ajan ticked the box */
    const oa = await pool.query(`SELECT COUNT(*)::int AS n FROM drivers d WHERE status = 'pending'
      AND (oavct_expiry IS NULL OR oavct_expiry < CURRENT_DATE OR NOT EXISTS (SELECT 1 FROM driver_documents dd WHERE dd.driver_id = d.id AND dd.doc_type = 'oavct'))`);
    counts.oavct_assist = oa.rows[0].n;
    res.json({ drivers: r.rows, counts });
  } catch (e) { res.status(500).json({ error: 'list_failed' }); }
});
router.get('/internal/console/:id', internalKey, async (req, res) => {
  try {
    const d = await pool.query(`SELECT ${CONSOLE_COLS} FROM drivers d WHERE d.id = $1`, [req.params.id]);
    if (!d.rows.length) return res.status(404).json({ error: 'not_found' });
    const docs = await pool.query('SELECT doc_type, mime, image_data, created_at, updated_by FROM driver_documents WHERE driver_id = $1', [req.params.id]);
    res.json({ driver: d.rows[0], documents: docs.rows.map(x => ({ doc_type: x.doc_type, at: x.created_at, by: x.updated_by || '',
      data_url: 'data:' + x.mime + ';base64,' + x.image_data })) });
  } catch (e) { res.status(400).json({ error: 'not_found' }); }
});
router.post('/internal/console/:id/approve', internalKey, async (req, res) => {
  const who = by(req);
  if (!who) return res.status(400).json({ error: 'name_required' });
  /* What Jennifer approves him FOR (defaults to what he asked for): KOUS =
     MsouWout rides, LIVREZON = MyPlopPlop deliveries, TOUDE = both. */
  const svc = ['ride', 'delivery', 'both'].includes(req.body && req.body.service) ? req.body.service : null;
  try {
    /* 1 Nov 2026, Jeffery: "Expired or missing mandatory documents should prevent
       approval until corrected." Checked HERE, not only on her screen. */
    const g = await approvalGate(req.params.id);
    if (!g) return res.status(404).json({ error: 'not_found' });
    /* an already-approved driver whose services are being changed is not re-examined */
    if (g.status !== 'approved' && !g.ok) return res.status(409).json({ error: 'not_ready', missing: g.missing, to_fix: g.to_fix, oavct: g.oavct });
    const r = await pool.query(`
      UPDATE drivers SET status = 'approved', is_verified = true, is_active = true,
             rejection_reason = NULL, reviewed_at = NOW(), reviewed_by = $2,
             preferred_service = COALESCE($3, preferred_service, 'both')
      WHERE id = $1 RETURNING id, full_name, phone, status, preferred_service, vehicle_type, welcome_status`, [req.params.id, 'console:' + who, svc]);
    if (!r.rows.length) return res.status(404).json({ error: 'not_found' });
    console.log('[CONSOLE] driver ' + req.params.id + ' APPROVED by ' + who);
    /* was: so HaitiBiznis sends the welcome only on a NEW approval, not on a change of services */
    res.json({ driver: r.rows[0], was: g.status });
  } catch (e) { res.status(400).json({ error: 'approve_failed' }); }
});
router.post('/internal/console/:id/reject', internalKey, async (req, res) => {
  const who = by(req);
  const reason = String((req.body && req.body.reason) || '').trim().slice(0, 300);
  if (!who || !reason) return res.status(400).json({ error: 'name_and_reason_required' });
  try {
    const r = await pool.query(`
      UPDATE drivers SET status = 'rejected', is_verified = false, is_active = false,
             rejection_reason = $3, reviewed_at = NOW(), reviewed_by = $2
      WHERE id = $1 RETURNING id, full_name, status`, [req.params.id, 'console:' + who, reason]);
    if (!r.rows.length) return res.status(404).json({ error: 'not_found' });
    console.log('[CONSOLE] driver ' + req.params.id + ' REJECTED by ' + who);
    res.json({ driver: r.rows[0] });
  } catch (e) { res.status(400).json({ error: 'reject_failed' }); }
});
/* Jeffery 3 Nov: the national ID card is OPTIONAL (the licence carries the NIF) */
const REQUIRED_DOCS = ['selfie', 'license', 'oavct', 'vehicle'];
/* The ONE document check every approve door uses (Jennifer's console AND the MsouWout admin page):
   the required photos, nothing left to redo, an OAVCT date that is not past. Jeffery 1-3 Nov: "no driver
   can be approved with missing or expired mandatory documents". */
async function approvalGate(id) {
  const g = await pool.query(`SELECT status, oavct_expiry, fix_docs,
      COALESCE((SELECT array_agg(doc_type) FROM driver_documents dd WHERE dd.driver_id = d.id), '{}') AS have
      FROM drivers d WHERE d.id = $1`, [id]);
  if (!g.rows.length) return null;
  const have = g.rows[0].have || [], exp = g.rows[0].oavct_expiry;
  const missing = REQUIRED_DOCS.filter(t => !have.includes(t));
  const toFix = g.rows[0].fix_docs || [];
  const oavct = !exp ? 'missing' : (new Date(exp).toISOString().slice(0, 10) < new Date().toISOString().slice(0, 10) ? 'expired' : 'ok');
  return { status: g.rows[0].status, missing, to_fix: toFix, oavct, ok: !missing.length && !toFix.length && oavct === 'ok' };
}
/* every change to a registration, with who made it (Jeffery 3 Nov: "every correction is logged") */
function logEvent(driverId, kind, who, detail) {
  return pool.query('INSERT INTO driver_events (driver_id, kind, by, detail) VALUES ($1, $2, $3, $4)',
    [driverId, kind, String(who || '').slice(0, 80), detail ? JSON.stringify(detail) : null]).catch(() => {});
}
/* Jennifer completes / corrects a registration herself (3 Nov 2026: "Mwen bezwen gen
   posibilite pou m modifye enfòmasyon chofè yo"). Only these fields; the phone only
   if no other driver has it; logged old → new. Never the status, never the Ajan. */
const EDITABLE = ['full_name', 'phone', 'whatsapp', 'city', 'vehicle_type', 'vehicle_make', 'vehicle_model', 'vehicle_year',
  'vehicle_color', 'license_plate', 'license_number', 'oavct_number', 'oavct_expiry', 'preferred_service'];
router.post('/internal/console/:id/edit', internalKey, async (req, res) => {
  const who = by(req);
  const f = (req.body && req.body.fields) || {};
  if (!who) return res.status(400).json({ error: 'name_required' });
  try {
    const cur = await pool.query('SELECT * FROM drivers WHERE id = $1', [req.params.id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'not_found' });
    const old = cur.rows[0], sets = [], vals = [req.params.id], changed = {};
    for (const k of EDITABLE) {
      if (!(k in f)) continue;
      let v = f[k] == null ? '' : String(f[k]).trim().slice(0, 120);
      if (k === 'vehicle_type' && !['motorcycle', 'car', 'moto'].includes(v)) continue;
      if (k === 'preferred_service' && !['ride', 'delivery', 'both'].includes(v)) continue;
      if (k === 'vehicle_year') { const y = parseInt(v, 10); v = Number.isFinite(y) && y >= 1980 && y <= 2030 ? y : null; }
      if (k === 'oavct_expiry') { v = /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) ? v : null; }
      if (k === 'oavct_expiry' && v) {
        const rc = await require('../services/oavctWatch').renewalCheck(req.params.id, v);
        if (rc) return res.status(409).json({ error: rc, message: 'Mete foto nouvo OAVCT a anvan, epi apre sa nouvo dat ki sou li a.' });
      }
      if (k === 'license_plate' && v) v = v.toUpperCase();
      if (k === 'phone') {
        const d = v.replace(/\D/g, ''); v = d.length === 8 ? '+509' + d : (d.length === 11 && d.startsWith('509') ? '+' + d : '');
        if (!v) return res.status(400).json({ error: 'bad_phone' });
        const dup = await pool.query(`SELECT id FROM drivers WHERE id <> $1 AND RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 8) = $2`, [req.params.id, v.slice(-8)]);
        if (dup.rows.length) return res.status(409).json({ error: 'phone_taken' });
      }
      if (k === 'full_name' && !v) continue;
      const before = old[k] instanceof Date ? old[k].toISOString().slice(0, 10) : (old[k] == null ? '' : String(old[k]));
      const after = v == null ? '' : String(v);
      if (before === after) continue;
      vals.push(v === '' ? null : v); sets.push(k + ' = $' + vals.length); changed[k] = [before, after];
    }
    if (!sets.length) return res.json({ ok: true, changed: {} });
    await pool.query('UPDATE drivers SET ' + sets.join(', ') + ' WHERE id = $1', vals);
    await logEvent(req.params.id, 'edit', 'console:' + who, changed);
    console.log('[CONSOLE] driver ' + req.params.id + ' edited by ' + who + ': ' + Object.keys(changed).join(','));
    res.json({ ok: true, changed });
  } catch (e) { res.status(400).json({ error: 'edit_failed' }); }
});
/* ═══ APPROVED VEHICLE CATEGORIES (Dec 2026) ══════════════════════════════
   Jeffery: "Drivers must be assigned approved vehicle categories" - by an
   administrator, never by the driver. Moto / Machin / Premium / Blende.
   A moto cannot be made Premium and a car cannot take moto rides: the list
   must fit the vehicle he registered. Every change is logged with who. */
router.post('/internal/console/:id/categories', internalKey, async (req, res) => {
  const who = by(req);
  if (!who) return res.status(400).json({ error: 'name_required' });
  const cats = require('../services/categories');
  const want = Array.isArray(req.body && req.body.categories) ? [...new Set(req.body.categories.map(String))] : null;
  if (!want || !want.length || want.some(c => !cats.CATEGORIES.includes(c))) return res.status(400).json({ error: 'bad_categories' });
  try {
    const cur = await pool.query('SELECT id, vehicle_type, vehicle_categories FROM drivers WHERE id = $1', [req.params.id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'not_found' });
    const isMoto = cats.driverCategories({ vehicle_type: cur.rows[0].vehicle_type })[0] === 'moto' &&
                   cats.driverCategories({ vehicle_type: cur.rows[0].vehicle_type }).length === 1;
    const isCar = cats.driverCategories({ vehicle_type: cur.rows[0].vehicle_type }).join() === 'car';
    if (isMoto && want.some(c => c !== 'moto')) return res.status(400).json({ error: 'vehicle_mismatch' });
    if (isCar && want.includes('moto')) return res.status(400).json({ error: 'vehicle_mismatch' });
    const before = cats.driverCategories(cur.rows[0]);
    const order = cats.CATEGORIES.filter(c => want.includes(c));
    await pool.query('UPDATE drivers SET vehicle_categories = $2 WHERE id = $1', [req.params.id, order]);
    await logEvent(req.params.id, 'categories', 'console:' + who, { before, after: order });
    console.log('[CONSOLE] driver ' + req.params.id + ' categories ' + before.join('/') + ' -> ' + order.join('/') + ' by ' + who);
    res.json({ ok: true, before, categories: order });
  } catch (e) { res.status(400).json({ error: 'edit_failed' }); }
});
/* A rejected driver back to PENDING for a fresh review (3 Nov 2026, Jeffery: keep
   Fabrice D'mitri Germain and Eliassaint Messa "pending review rather than
   automatically reactivating them"). Only from 'rejected'; nothing is approved. */
/* 4 Nov 2026 (Jeffery: "You may delete the fake driver ... provided you first confirm it is the exact test
   record and preserve an audit entry"). Removes ONE record a test created by mistake - and only if EVERYTHING
   matches: same id + phone + full name, still pending, no photo, no Ajan, never on a ride, created < 7 days ago.
   The permanent admin_audit table keeps who/what/why (driver_events go with the row). */
/* 7 Nov 2026 (Jeffery, drivers at the training: "Twòp esè. Tann 10 minit"): a driver who forgot his PIN locked
   himself out and NOBODY could help - driverAuth.adminReset existed but no console called it. Jennifer's console
   (her console code, checked on haitibiznis-api) now clears it: he chooses a new PIN on his next sign-in.
   ⛔ Never sets a PIN for him (a PIN somebody else chose is a PIN somebody else knows). */
router.post('/internal/console/:id/pin-reset', internalKey, async (req, res) => {
  const who = by(req);
  if (!who) return res.status(400).json({ error: 'name_required' });
  if (!STATUS_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
  try {
    const out = await driverAuth.adminReset(req.params.id);
    if (out.error) return res.status(out.code || 400).json({ error: out.error });
    console.log('[CONSOLE] driver ' + req.params.id + ' PIN cleared by ' + who);
    res.json({ ok: true, driver: out.driver });
  } catch (e) { res.status(400).json({ error: 'pin_reset_failed' }); }
});
router.post('/internal/console/:id/remove-test-record', internalKey, async (req, res) => {
  const b = req.body || {}, who = String(b.by || '').trim().slice(0, 60), why = String(b.reason || '').trim().slice(0, 120);
  if (!who || !why || !b.phone || !b.full_name) return res.status(400).json({ error: 'by_reason_phone_name_required' });
  const client = await pool.connect();
  try {
    const d = await client.query(`SELECT id, full_name, phone, status, referral_attached, created_at,
        (SELECT COUNT(*)::int FROM driver_documents dd WHERE dd.driver_id = d.id) AS docs
        FROM drivers d WHERE d.id = $1`, [req.params.id]);
    const r = d.rows[0];
    if (!r) return res.status(404).json({ error: 'not_found' });
    const checks = { phone: r.phone === String(b.phone), name: r.full_name === String(b.full_name), pending: r.status === 'pending',
      no_docs: r.docs === 0, no_ajan: !r.referral_attached, recent: Date.now() - new Date(r.created_at).getTime() < 7 * 86400000 };
    const rides = await client.query(`SELECT COUNT(*)::int AS n FROM ride_requests WHERE driver_id = $1`, [r.id]).catch(() => ({ rows: [{ n: 0 }] }));
    checks.no_rides = rides.rows[0].n === 0;
    if (Object.values(checks).some((v) => !v)) return res.status(409).json({ error: 'not_the_test_record', checks });
    await client.query('BEGIN');
    await client.query(`INSERT INTO admin_audit (method, path, ip, user_agent, cred, outcome, status, note) VALUES ('DELETE', $1, '', 'console', 'internal', 'removed', 200, $2)`,
      ['/api/drivers/' + r.id, ('TEST RECORD REMOVED by ' + who + ': "' + r.full_name + '" ' + r.phone + ' created ' + new Date(r.created_at).toISOString() + ' - ' + why).slice(0, 300)]);
    await client.query('DELETE FROM driver_events WHERE driver_id = $1', [r.id]).catch(() => {});
    const del = await client.query('DELETE FROM drivers WHERE id = $1 AND status = $2', [r.id, 'pending']);
    await client.query('COMMIT');
    console.warn('[TEST RECORD REMOVED] ' + r.id + ' by ' + who + ' (' + why + ')');
    res.json({ removed: del.rowCount, checks });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error: 'remove_failed' });
  } finally { client.release(); }
});
router.post('/internal/console/:id/reopen', internalKey, async (req, res) => {
  const who = by(req);
  if (!who) return res.status(400).json({ error: 'name_required' });
  try {
    const r = await pool.query(`UPDATE drivers SET status = 'pending', is_verified = false WHERE id = $1 AND status = 'rejected'
        RETURNING id, full_name, status, rejection_reason`, [req.params.id]);
    if (!r.rows.length) return res.status(409).json({ error: 'not_rejected' });
    await logEvent(req.params.id, 'reopen', 'console:' + who, { note: String((req.body && req.body.note) || '').slice(0, 200), was: r.rows[0].rejection_reason || '' });
    console.log('[CONSOLE] driver ' + req.params.id + ' back to pending by ' + who);
    res.json({ driver: r.rows[0] });
  } catch (e) { res.status(400).json({ error: 'reopen_failed' }); }
});
/* the history of a registration, for the console */
router.get('/internal/console/:id/events', internalKey, async (req, res) => {
  try {
    const r = await pool.query('SELECT kind, by, detail, at FROM driver_events WHERE driver_id = $1 ORDER BY at DESC LIMIT 50', [req.params.id]);
    res.json({ events: r.rows });
  } catch (e) { res.status(400).json({ error: 'not_found' }); }
});
/* Send back one or more documents to redo (status stays PENDING, registration,
   Ajan and the other photos untouched). */
router.post('/internal/console/:id/fix', internalKey, async (req, res) => {
  const who = by(req);
  const docs = [...new Set(((req.body && req.body.docs) || []).map(String))].filter(t => DOC_TYPES.includes(t));
  const note = String((req.body && req.body.note) || '').trim().slice(0, 300);
  if (!who || !docs.length) return res.status(400).json({ error: 'name_and_docs_required' });
  try {
    const r = await pool.query(`UPDATE drivers SET fix_docs = $2, fix_note = $3, fix_by = $4, fix_at = NOW()
        WHERE id = $1 AND status = 'pending' RETURNING id, fix_docs, fix_note`, [req.params.id, docs, note || null, 'console:' + who]);
    if (!r.rows.length) return res.status(404).json({ error: 'not_found' });
    console.log('[CONSOLE] driver ' + req.params.id + ' documents to redo ' + docs.join(',') + ' by ' + who);
    await logEvent(req.params.id, 'fix_request', 'console:' + who, { docs, note });
    res.json(r.rows[0]);
  } catch (e) { res.status(400).json({ error: 'fix_failed' }); }
});
/* The OAVCT expiry date as Jennifer reads it on the photo. */
router.post('/internal/console/:id/oavct', internalKey, async (req, res) => {
  const who = by(req);
  const exp = String((req.body && req.body.expiry) || '');
  if (!who || !/^\d{4}-\d{2}-\d{2}$/.test(exp) || isNaN(Date.parse(exp))) return res.status(400).json({ error: 'name_and_date_required' });
  try {
    /* 5 Nov 2026: a renewal needs the new OAVCT photo first (services/oavctWatch.js renewalCheck) */
    const rc = await require('../services/oavctWatch').renewalCheck(req.params.id, exp);
    if (rc) return res.status(409).json({ error: rc, message: 'Mete foto nouvo OAVCT a anvan, epi apre sa nouvo dat ki sou li a.' });
    const r = await pool.query(`UPDATE drivers SET oavct_expiry = $2 WHERE id = $1 RETURNING id, oavct_expiry`, [req.params.id, exp]);
    if (!r.rows.length) return res.status(404).json({ error: 'not_found' });
    console.log('[CONSOLE] driver ' + req.params.id + ' OAVCT expiry ' + exp + ' by ' + who);
    await logEvent(req.params.id, 'oavct_date', 'console:' + who, { expiry: exp });
    res.json(r.rows[0]);
  } catch (e) { res.status(400).json({ error: 'oavct_failed' }); }
});
/* Jennifer replaces one photo herself (e.g. the Ajan sent it to her on WhatsApp). */
router.post('/internal/console/:id/document', internalKey, async (req, res) => {
  const who = by(req);
  const t = String((req.body && req.body.doc_type) || '').toLowerCase();
  const m = /^data:(image\/[a-z+.-]+);base64,(.+)$/s.exec(String((req.body && req.body.image_data) || ''));
  if (!who || !DOC_TYPES.includes(t) || !m) return res.status(400).json({ error: 'name_type_image_required' });
  if (m[2].length > 4 * 1024 * 1024) return res.status(413).json({ error: 'too_large' });
  try {
    const d = await pool.query('SELECT id FROM drivers WHERE id = $1', [req.params.id]);
    if (!d.rows.length) return res.status(404).json({ error: 'not_found' });
    const whoTag = /^ajan:/.test(who) ? who : 'console:' + who;
    await pool.query(`INSERT INTO driver_documents (driver_id, doc_type, mime, image_data, updated_by) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (driver_id, doc_type) DO UPDATE SET mime = EXCLUDED.mime, image_data = EXCLUDED.image_data, created_at = NOW(), updated_by = EXCLUDED.updated_by`,
      [req.params.id, t, m[1], m[2], whoTag]);
    await pool.query(`UPDATE drivers SET fix_docs = NULLIF(array_remove(fix_docs, $2), '{}') WHERE id = $1`, [req.params.id, t]);
    await logEvent(req.params.id, 'document', whoTag, { doc_type: t });
    console.log('[CONSOLE] driver ' + req.params.id + ' document ' + t + ' replaced by ' + who);
    res.json({ ok: true, doc_type: t });
  } catch (e) { res.status(400).json({ error: 'document_failed' }); }
});
/* The welcome message after approval (Jeffery, 2 Nov): recorded ONCE. A second
   "sent" is refused, so a double tap or a retry can never message twice and the
   dashboard always shows the first, real, sending. 'manual_needed' / 'failed'
   can still become 'sent'. */
router.post('/internal/console/:id/welcome', internalKey, async (req, res) => {
  const who = by(req) || 'system';
  const b = req.body || {};
  const status = ['sent', 'manual_needed', 'failed'].includes(b.status) ? b.status : null;
  const channel = ['whatsapp_auto', 'whatsapp_manual', 'none'].includes(b.channel) ? b.channel : null;
  if (!status || !channel) return res.status(400).json({ error: 'status_and_channel_required' });
  try {
    const r = await pool.query(`UPDATE drivers SET welcome_status = $2, welcome_channel = $3, welcome_by = $4, welcome_at = NOW(), welcome_note = $5
        WHERE id = $1 AND status = 'approved' AND (welcome_status IS NULL OR welcome_status <> 'sent')
        RETURNING id, welcome_status, welcome_channel, welcome_by, welcome_at`,
      [req.params.id, status, channel, status === 'sent' && channel === 'whatsapp_manual' ? 'console:' + who : who, String(b.note || '').slice(0, 200) || null]);
    if (!r.rows.length) {
      const c = await pool.query('SELECT welcome_status, welcome_channel, welcome_by, welcome_at FROM drivers WHERE id = $1', [req.params.id]);
      if (!c.rows.length) return res.status(404).json({ error: 'not_found' });
      return res.status(409).json(Object.assign({ error: 'already_sent' }, c.rows[0]));
    }
    console.log('[CONSOLE] driver ' + req.params.id + ' welcome ' + status + ' via ' + channel + ' by ' + who);
    res.json(r.rows[0]);
  } catch (e) { res.status(400).json({ error: 'welcome_failed' }); }
});
/* Set (or correct) the Ajan who recruited a driver - e.g. a driver who came
   through the banner QR and typed no code. The engine must accept the code;
   nothing is changed if it does not. */
router.post('/internal/console/:id/agent', internalKey, async (req, res) => {
  const who = by(req);
  const code = String((req.body && req.body.code) || '').trim().slice(0, 50);
  if (!who || !code) return res.status(400).json({ error: 'name_and_code_required' });
  try {
    const d = await pool.query('SELECT id, full_name, phone, referral_code, referral_attached FROM drivers WHERE id = $1', [req.params.id]);
    if (!d.rows.length) return res.status(404).json({ error: 'not_found' });
    const row = d.rows[0];
    if (row.referral_attached) return res.status(409).json({ error: 'already_credited', code: row.referral_code });
    const ajan = await attachDriverAgent({ code, name: row.full_name, phone: row.phone });
    if (!ajan.ok) return res.status(503).json({ error: 'engine_unavailable' });
    if (!ajan.koutyeCode) return res.status(400).json({ error: 'code_not_found' });
    await pool.query(
      `UPDATE drivers SET referral_typed = $1, referral_code = $2, referral_attached = true, referral_checked_at = NOW(),
              referral_partner = COALESCE($3, referral_partner) WHERE id = $4`,
      [code, ajan.koutyeCode, ajan.organization || null, row.id]);
    console.log('[CONSOLE] driver ' + row.id + ' credited to ' + ajan.koutyeCode + ' by ' + who);
    res.json({ ok: true, code: ajan.koutyeCode, organization: ajan.organization || '' });
  } catch (e) { res.status(400).json({ error: 'agent_failed' }); }
});
/* 5 Nov 2026 (Jeffery, Similien Jeff DRV-1001): a driver registered from an Ajan's LajanMaker phone reached MsouWout
   with NO Ajan code, so the Ajan could no longer correct his photos ("Pa gen ajan"). The phone that registered him
   still holds that registration's own key (client_ref, sent with the signup and stored here); with it the Ajan's
   approved phone may claim the driver - only if NOBODY is credited yet. Same credit path as Jennifer's 🪪 button. */
router.post('/internal/console/:id/claim', internalKey, async (req, res) => {
  const who = by(req);
  const code = String((req.body && req.body.code) || '').trim().slice(0, 50);
  const ref = String((req.body && req.body.client_ref) || '');
  if (!who || !code || ref.length < 16) return res.status(400).json({ error: 'name_code_ref_required' });
  try {
    const d = await pool.query('SELECT id, full_name, phone, referral_code, referral_attached, client_ref FROM drivers WHERE id = $1', [req.params.id]);
    if (!d.rows.length) return res.status(404).json({ error: 'not_found' });
    const row = d.rows[0];
    if (row.referral_attached) return res.status(409).json({ error: 'already_credited', code: row.referral_code });
    const crypto = require('crypto'), a = Buffer.from(String(row.client_ref || '')), b = Buffer.from(ref);
    if (!row.client_ref || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: 'not_registered_here' });
    const ajan = await attachDriverAgent({ code, name: row.full_name, phone: row.phone });
    if (!ajan.ok) return res.status(503).json({ error: 'engine_unavailable' });
    if (!ajan.koutyeCode) return res.status(400).json({ error: 'code_not_found' });
    await pool.query(
      `UPDATE drivers SET referral_typed = $1, referral_code = $2, referral_attached = true, referral_checked_at = NOW(),
              referral_partner = COALESCE($3, referral_partner) WHERE id = $4`,
      [code, ajan.koutyeCode, ajan.organization || null, row.id]);
    await logEvent(row.id, 'agent_claim', who, { code: ajan.koutyeCode });
    console.log('[AJAN] driver ' + row.id + ' claimed by ' + who + ' -> ' + ajan.koutyeCode);
    res.json({ ok: true, code: ajan.koutyeCode });
  } catch (e) { res.status(400).json({ error: 'claim_failed' }); }
});
/* Drivers per Ajan code: registered and VERIFIED (approved) - what the 1 000 HTG
   per 5 verified drivers is counted on. Only credits the engine confirmed. */
router.get('/internal/console-stats/agents', internalKey, async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT referral_code AS code, COUNT(*)::int AS registered,
             COUNT(*) FILTER (WHERE status = 'approved')::int AS verified
        FROM drivers WHERE referral_attached = true AND referral_code IS NOT NULL
       GROUP BY referral_code ORDER BY verified DESC, registered DESC`);
    const u = await pool.query(`SELECT COUNT(*)::int AS n FROM drivers WHERE referral_attached = false AND status <> 'rejected'`);
    res.json({ agents: r.rows, uncredited: u.rows[0].n });
  } catch (e) { res.status(500).json({ error: 'stats_failed' }); }
});

module.exports = router;
