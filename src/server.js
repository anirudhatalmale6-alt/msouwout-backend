require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');

const { initDatabase } = require('./db/init');
const zonesRouter = require('./routes/zones');
const tripsRouter = require('./routes/trips');
const driversRouter = require('./routes/drivers');
const businessesRouter = require('./routes/businesses');
const paymentsRouter = require('./routes/payments');
const ridesRouter = require('./routes/rides');
const pricingRouter = require('./routes/pricing');
const messagesRouter = require('./routes/messages');
const safetyRouter = require('./routes/safety');
const logisticsRouter = require('./routes/logistics');
const medicalRouter = require('./routes/medical');
const payoutsRouter = require('./routes/payouts');
const adminAccountRouter = require('./routes/adminAccount');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(morgan('combined'));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

// Static files for admin dashboard
app.use(express.static(path.join(__dirname, '..', 'public')));

// Simple auth middleware for admin routes.
//
// This used to read `if (process.env.ADMIN_SECRET && secret !== ...)`, which
// let everybody through on any day that variable went missing - a lock that
// stops locking without anything looking broken. It now refuses when nothing
// is configured, and says so in the log.
/* 16 Oct 2026: the same check as every other admin route
   (services/adminAuth.js): the server secret, or an admin SESSION from
   password + authenticator code - so admin.html, which now holds a session,
   is not refused here. Constant-time, fails closed. */
function adminAuth(req, res, next) {
  const given = req.headers['x-admin-secret'] || req.headers['x-admin-pass'] || req.query.secret;
  require('./services/adminAuth').verifyPassword(given)
    .then(function (ok) { return ok ? next() : res.status(401).json({ error: 'Unauthorized' }); })
    .catch(function () { res.status(401).json({ error: 'Unauthorized' }); });
}

// Everything an administrator alone should be able to do - approving drivers
// and businesses, verifying fleets, the fare table, the driver list with
// everyone's phone number in it. See middleware/adminOnly.js for the list and
// for why it exists. Mounted BEFORE the routers so a route cannot be added
// later that quietly misses it.
const { adminOnly } = require('./middleware/adminOnly');
app.use(adminOnly);

// API Routes
app.use('/api/zones', adminAuth, zonesRouter);
app.use('/api/trips', tripsRouter);
app.use('/api/drivers', driversRouter);
app.use('/api/businesses', businessesRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/rides', ridesRouter);
app.use('/api/pricing', pricingRouter);
app.use('/api/geo', require('./routes/geo'));   /* 19 Dec: one point per address text for every device */
app.use('/api/messages', messagesRouter);
app.use('/api/safety', safetyRouter);
app.use('/api/logistics', logisticsRouter);
app.use('/api/medical', medicalRouter);
app.use('/api/payouts', payoutsRouter);
/* Dec 2026: one partner system (car washes, media, influencers) + the sustainability report */
app.use('/api/partners', require('./routes/partners'));
app.use('/api/admin-account', adminAccountRouter);
/* DASH's partner structures. Reading the list is public - the emergency
   page has to work for a passenger with no key - writing takes the admin
   secret or the key minted for DASH. See routes/dash.js. */
app.use('/api/dash', require('./routes/dash'));
/* Where the page writes down what failed on somebody else's phone.
   POST is public (a broken page is signed in to nothing); GET is gated in
   middleware/adminOnly. See routes/diag.js. */
app.use('/api/diag', require('./routes/diag'));

// Admin dashboard route
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'admin.html'));
});

// Money & payouts dashboard (gated client-side by the admin code)
app.get('/money', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'money.html'));
});

// Driver review dashboard (password-gated by the DB-stored admin password)
app.get('/driver-admin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'driver-admin.html'));
});

let dbReady = false;
let dbError = null;

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: dbReady ? 'ok' : 'degraded', db: dbReady, dbError: dbError ? dbError.message : null, service: 'msouwout-geofence', timestamp: new Date().toISOString() });
});

// Start server immediately, init DB in background
app.listen(PORT, () => {
  console.log(`MsouWout Geofencing API running on port ${PORT}`);
  initDatabase()
    .then(() => {
      dbReady = true; console.log('Database initialized successfully.');
      require('./services/pricing').applyLaunchSettings();      /* one-time, 13 Dec: car minimum 500 + Blende public */
      /* Only after the tables exist. The gateway never calls us back, so this
         is what turns a payment finished on the gateway's own page into a ride
         marked paid — including when the passenger closed the app to do it. */
      require('./services/payments').startPoller();
      /* Close rides nobody accepted, so 'searching' never means "forgotten".
         Idempotent and bounded; a failure logs and the API carries on. */
      require('./services/dispatch').startSweeper();
      console.log('Dispatch sweeper started.');
      /* 5 Nov 2026: OAVCT reminders / hold / lift, hourly (services/oavctWatch.js). A failure logs and the API carries on. */
      const oavctRun = () => require('./services/oavctWatch').sweep().catch(e => console.error('[OAVCT] sweep failed:', e.message));
      setTimeout(oavctRun, Number(process.env.OAVCT_FIRST_MS) || 60000);
      setInterval(oavctRun, Number(process.env.OAVCT_EVERY_MS) || 3600000);
      console.log('Payment poller started.');
      /* Record what is owed on rides that finished before the ledger existed.
         Bounded, idempotent - (ride_id, recipient_type) is unique, so a second
         boot records nothing - and deliberately not awaited: a ledger problem
         must never stop the API coming up. It writes only what is OWED; it
         moves no money and never will. */
      require('./services/earnings').backfill(500)
        .then(out => {
          if (out.rows) console.warn(`[EARNINGS] backfill recorded ${out.rows} entitlement(s) across ${out.rides} ride(s)`);
          else console.log('[EARNINGS] ledger already up to date.');
        })
        .catch(e => console.error('[EARNINGS] backfill failed (API unaffected):', e.message));
    })
    .catch(err => { dbError = err; console.error('Database init failed:', err.message); });
});

module.exports = app;
// deploy Wed Jun 25 2026 - added DB retry logic
