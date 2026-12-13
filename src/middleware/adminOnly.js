/* One gate in front of every route that only an administrator should reach.
 *
 * MsouWout already had two working locks, and both of them were fitted to a
 * handful of doors:
 *
 *   - adminAuth in server.js, checking ADMIN_SECRET, mounted only on /api/zones
 *   - adminPass in routes/drivers.js, checking the password stored in
 *     service_config('admin_auth'), on six routes under /api/drivers/admin/*
 *
 * Meanwhile PATCH /api/drivers/:id/approve - a second door to the same action -
 * had nothing on it, and answered anybody. So did the fare table, the business
 * approvals, the fleet verifications and the driver list with everybody's phone
 * number and licence in it. The lock was never the problem; the number of doors
 * it was fitted to was.
 *
 * This checks the SAME two credentials, so the two admin pages that already
 * send them keep working untouched: admin.html sends X-Admin-Secret, and
 * driver-admin.html sends x-admin-pass.
 *
 * It fails CLOSED. The old adminAuth read
 *
 *     if (process.env.ADMIN_SECRET && secret !== process.env.ADMIN_SECRET)
 *
 * which quietly lets the whole world through the day that variable goes
 * missing - a guard that stops guarding without anything looking broken. If
 * neither credential is configured this refuses every request and says so in
 * the log, loudly, rather than pretending to be a lock.
 */
const pool = require('../db/pool');
const adminAuth = require('../services/adminAuth');
const audit = require('../services/adminAudit');

/* 🛑 16 Oct 2026 - Jeffery: "temporarily restrict sensitive MsouWout
   administrative operations, particularly driver payouts and changes to
   banking information, until the password rotation and access review are
   complete." Locked for EVERYBODY (admin included) until MW_MONEY_LOCK=off is
   set on the server after his say-so. Cancelling a payout stays possible. */
const MONEY_LOCK = [
  ['POST', /^\/api\/payouts\/batch\/?$/],
  ['POST', /^\/api\/payouts\/[^/]+\/(approve|paid)$/],
  ['PUT', /^\/api\/payouts\/driver\/[^/]+\/(bank|method)$/]
];

// method + path patterns that require an administrator. Anything not listed
// here is untouched - the driver app, the passenger app and the sign-up forms
// carry no credential and must keep working.
const ADMIN_ONLY = [
  /* Reading the diagnostics. ⚠️ GET only - POSTing one must stay open or a
     passenger whose page is broken, and who is signed in to nothing, could
     never tell us. Anchored so the POST is untouched. */
  ['GET', /^\/api\/diag\/?$/],
  /* The simulated-ride audit log. No money in it, but it is an operations
     record and does not belong to the public. */
  ['GET', /^\/api\/rides\/reports\/test-log\/?$/],
  // Driver approval. The /admin/* copies of these already had adminPass on
  // them; these are the older unguarded doors to the same rows.
  ['PATCH', /^\/api\/drivers\/[^/]+\/(approve|reject|suspend)$/],
  ['PATCH', /^\/api\/drivers\/admin\/[^/]+$/],
  ['POST', /^\/api\/drivers\/admin\/[^/]+\/(approve|reject)$/],
  /* 🚨 22 Sep: GET /api/rides was PUBLIC and its own comment says "(admin)".
     It returns r.* for every ride - customer_name AND customer_phone - and
     with no ?limit it returns the WHOLE table to anyone who knows the URL.
     ⚠️ The pattern is anchored so it can only ever match the bare list. The
     driver board (/api/rides/available), a single ride (/api/rides/MW-xxxx)
     and the driver's active ride must all stay open - the apps carry no
     credential and would break instantly. */
  ['GET', /^\/api\/rides\/?$/],
  /* 🛑 3 Dec 2026 (Jeffery "OK LOCK"): these handed out drivers' and passengers' names, phone numbers and
     exact GPS positions to anyone. The site never calls them - they are admin tools. */
  ['GET', /^\/api\/safety\/nearby-drivers\/?$/],
  ['GET', /^\/api\/safety\/alerts\/?$/],
  ['GET', /^\/api\/safety\/ride-status\/[^/]+\/?$/],
  ['POST', /^\/api\/safety\/alerts\/[^/]+\/respond\/?$/],
  ['GET', /^\/api\/trips\/?$/],
  ['GET', /^\/api\/medical\/(accidents|claims)\/?$/],
  /* Writing off money owed to a passenger. It moves nothing, but it is the
     record that says she was paid back - so it must not be something a
     passenger can set on her own ride. */
  ['PATCH', /^\/api\/rides\/[^/]+\/refund$/],
  /* 16 Oct 2026: ending somebody's ride, reading every problem report (with
     phone numbers) and deciding a refund are the administrator's alone. */
  ['POST', /^\/api\/rides\/[^/]+\/admin-end$/],
  // Classifying a ride as an internal test takes it out of the business figures.
  ['POST', /^\/api\/rides\/[^/]+\/internal-test$/],
  ['GET', /^\/api\/rides\/admin\/problems$/],
  // Every driver's score, with names and phone numbers.
  ['GET', /^\/api\/rides\/admin\/driver-scores$/],
  ['POST', /^\/api\/rides\/problems\/[^/]+\/review$/],
  // The permanent admin activity record (who did what, from where).
  ['GET', /^\/api\/admin-account\/activity$/],
  /* The earnings ledger: every driver's name, payout number and what he is
     owed. It moves no money, but it is the payroll - it does not belong to
     anybody but Jeffery. Anchored so they cannot be reached as a ride id. */
  /* 🚨 27 Sep: the money report checked ADMIN_SECRET and NOTHING ELSE. That
     value is `generateValue: true` in render.yaml - Render invented it and it
     has never been revealed to anybody, so /money answered 401 to Jeffery, to
     me, and to everyone. A report nobody can open is not a report.
     Listing it here means it accepts the stored admin password like the rest
     of the system, which is the credential he actually has. */
  ['GET', /^\/api\/rides\/reports\/money\/?$/],
  ['GET', /^\/api\/rides\/reports\/attention\/?$/],
  ['POST', /^\/api\/drivers\/[^\/]+\/pin\/reset\/?$/],
  ['GET', /^\/api\/rides\/earnings\/owed\/?$/],
  ['POST', /^\/api\/rides\/earnings\/backfill\/?$/],

  /* 🚨 26 Sep - PAYOUTS. Two different things are behind this gate and only
     one of them is obvious:
       - the payout run itself (creating, approving, settling). Approval is
         Jeffery's, by his own instruction, so it cannot be a route anybody
         can POST to.
       - the BANK ACCOUNT NUMBER. "Bank account details are private and
         accessible only to authorized administrators." /driver/:id/bank is
         the ONLY path that returns or writes an account number, which is what
         makes that sentence checkable instead of merely intended.
     ⚠️ Anchored so the two DRIVER-facing routes stay open - the driver
     dashboard carries no credential and would break instantly:
       GET /api/payouts/driver/:id          (his own earnings, no account number)
       PUT /api/payouts/driver/:id/method   (which wallet he wants paying on) */
  ['GET', /^\/api\/payouts\/?$/],
  ['POST', /^\/api\/payouts\/batch\/?$/],
  ['POST', /^\/api\/payouts\/[^/]+\/(approve|paid|cancel)$/],
  ['GET', /^\/api\/payouts\/driver\/[^/]+\/bank\/?$/],
  ['PUT', /^\/api\/payouts\/driver\/[^/]+\/bank\/?$/],

  // The full driver list: name, phone, e-mail, licence number, plate.
  ['GET', /^\/api\/drivers\/?$/],
  ['GET', /^\/api\/drivers\/stats\/?$/],

  // Businesses
  ['PATCH', /^\/api\/businesses\/[^/]+\/(approve|reject)$/],
  ['GET', /^\/api\/businesses\/?$/],
  ['GET', /^\/api\/businesses\/stats\/?$/],

  // Logistics: verifying a fleet or a truck is an approval decision.
  ['PATCH', /^\/api\/logistics\/(fleets|trucks)\/[^/]+\/verify$/],

  // The fare table for the whole country.
  ['PUT', /^\/api\/pricing\/?$/],
  ['POST', /^\/api\/pricing\/reset$/],
  /* 4 Dec 2026: who changed which fare, when. Operations record. */
  ['GET', /^\/api\/pricing\/history\/?$/],
  /* Dec 2026: partner statistics carry MsouWout's revenue and commission totals - not the public's.
     Partners now each have their own private dashboard (routes/partners.js). */
  ['GET', /^\/api\/drivers\/(partner-stats|partner-drivers)\/?$/],

  // Trip review
  ['PATCH', /^\/api\/trips\/[^/]+\/(approve|reject)$/],

  // Turning a payment provider on or off decides whether anybody can pay at
  // all, and which of Jeffery's gateways the money goes through.
  ['GET', /^\/api\/payments\/admin\/providers\/?$/],
  ['PUT', /^\/api\/payments\/admin\/providers\/?$/],
  // Recent payments: references, amounts and payer phone numbers.
  ['GET', /^\/api\/payments\/admin\/recent\/?$/],

  // Medical claims and settlements move money.
  ['PATCH', /^\/api\/medical\/(claims|settlement)\/[^/]+$/],
  ['POST', /^\/api\/medical\/settlement$/],
  ['GET', /^\/api\/medical\/(dashboard|export)$/]
];

/* 🛑 16 Oct 2026: Express matches routes IGNORING CASE and with or without a
   trailing slash, but these patterns were tested against the raw path - so
   GET /api/Payouts reached the payout list with no password at all. The path
   is now normalised the way Express sees it (lower case, no trailing slash,
   no doubled slashes, percent-decoded) and HEAD is treated as GET, before it
   is compared. */
function normalisePath(path) {
  let p = String(path || '').split('?')[0];
  try { p = decodeURIComponent(p); } catch (e) { /* keep the raw path */ }
  p = p.toLowerCase().replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

function isAdminOnly(method, path) {
  const m0 = String(method || '').toUpperCase() === 'HEAD' ? 'GET' : String(method || '').toUpperCase();
  const p = normalisePath(path);
  for (const [m, re] of ADMIN_ONLY) {
    if (m === m0 && (re.test(p) || re.test(p + '/'))) return true;
  }
  return false;
}

async function storedPassword() {
  try {
    const r = await pool.query("SELECT value FROM service_config WHERE key = 'admin_auth'");
    return (r.rows[0] && r.rows[0].value && r.rows[0].value.password) || null;
  } catch (e) {
    console.error('adminOnly: could not read the stored admin password:', e.message);
    return null;
  }
}

function isMoneyLocked(method, path) {
  if (String(process.env.MW_MONEY_LOCK || '').toLowerCase() === 'off') return false;
  const m0 = String(method || '').toUpperCase();
  const p = normalisePath(path);
  return MONEY_LOCK.some(function (x) { return x[0] === m0 && x[1].test(p); });
}

async function adminOnly(req, res, next) {
  const path = req.path.split('?')[0];
  if (isMoneyLocked(req.method, path)) {
    audit.record(req, { path, ip: adminAuth.clientIp(req), outcome: 'money-locked', status: 423,
      cred: audit.credKind(req.headers['x-admin-secret'] || req.headers['x-admin-pass']) });
    return res.status(423).json({ error: 'Payouts and bank details are temporarily locked for a security review.' });
  }
  if (!isAdminOnly(req.method, path)) return next();
  if (adminAuth.lockedOut(req)) {
    audit.record(req, { path, ip: adminAuth.clientIp(req), outcome: 'locked-out', status: 429 });
    return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
  }

  const envSecret = process.env.ADMIN_SECRET || null;
  const given = req.headers['x-admin-secret'] || req.headers['x-admin-pass'] ||
    (req.body || {}).admin_pass || req.query.secret || req.query.pass || '';

  /* 16 Oct 2026: the stored password is a salted hash now, compared in
     constant time (services/adminAuth.js); a plain-text one no longer works. */
  if (await adminAuth.verifyPassword(given)) {
    adminAuth.noteSuccess(req);
    audit.onFinish(req, res, { path, ip: adminAuth.clientIp(req), outcome: 'allowed', cred: audit.credKind(given) });
    return next();
  }
  if (given) adminAuth.noteFailure(req);
  audit.record(req, { path, ip: adminAuth.clientIp(req), outcome: 'refused', status: 401, cred: audit.credKind(given) });

  if (!envSecret) {
    console.error('ADMIN LOCKOUT: neither ADMIN_SECRET nor the stored admin ' +
      'password is set, so ' + req.method + ' ' + path + ' is being refused. ' +
      'Set one of them - this route is NOT open in the meantime.');
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

module.exports = { adminOnly, isAdminOnly, isMoneyLocked, normalisePath, ADMIN_ONLY };
