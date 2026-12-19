const fs = require('fs');
const path = require('path');
const pool = require('./pool');

// App Store and Play reviewers log in with the demo phone 0000 0000. If those rows
// are missing the reviewer cannot get into the app and the submission is rejected,
// which is what happened to iOS 1.0 (7) on 2026-07-07. Re-seeding on every boot
// means a wiped or recreated database still comes up reviewable.
//
// A failure here must not take the API down — a live app with a broken demo login
// beats no app at all — so this logs loudly instead of throwing. The deploy
// workflow is what actually fails the release: it asserts the demo login returns
// 200 before the deploy is allowed to go green.
async function seedDemoAccounts(client) {
  try {
    const demo = fs.readFileSync(path.join(__dirname, 'seed-demo.sql'), 'utf8');
    await client.query(demo);

    /* 🚨 APPLE MUST STILL BE ABLE TO SIGN IN. From 28 Sep the login verifies a
       PIN, and a driver without one is asked to choose one - correct for a real
       driver, and an extra step a reviewer was never told about. App Review
       Information says phone 0000 0000, PIN 0000, so that is what this account
       has. It cannot be done in seed-demo.sql because the hash is scrypt.
       ⛔ Only ever set when missing, so a real PIN is never overwritten, and
       ⛔ only for the reserved demo number. */
    const already = await client.query(
      `SELECT id, pin_hash FROM drivers WHERE phone = '+50900000000'`);
    if (already.rows.length && !already.rows[0].pin_hash) {
      const hash = await require('../services/driverAuth').makeHash('0000');
      await client.query(
        `UPDATE drivers SET pin_hash = $2, pin_set_at = NOW() WHERE id = $1 AND pin_hash IS NULL`,
        [already.rows[0].id, hash]);
      console.log('Demo driver PIN seeded for store review.');
    }
    console.log('Demo review accounts seeded.');
  } catch (err) {
    console.error('DEMO SEED FAILED — store review will be rejected:', err.message);
  }
}

async function initDatabase(retries = 3) {
  let client;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      client = await pool.connect();
      break;
    } catch (err) {
      console.error(`DB connect attempt ${attempt}/${retries} failed:`, err.message);
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 5000 * attempt));
    }
  }
  try {
    // Check if zones table exists
    const tableCheck = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables WHERE table_name = 'zones'
      )
    `);

    if (!tableCheck.rows[0].exists) {
      console.log('Initializing database schema...');
      const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
      await client.query(schema);
      console.log('Schema created.');
    } else {
      console.log('Database already initialized.');
    }

    // Every statement in runMigrations is idempotent, but it used to run only when
    // the database already existed. schema.sql never creates the logistics tables,
    // so a freshly created database had no fleets/trucks/freight_loads until some
    // later boot happened to take the other branch. Run them every time.
    await runMigrations(client);

    /* 6 Nov 2026: seed-zones.sql says ON CONFLICT DO NOTHING but zones has no unique key, so every boot since July
       inserted the 18 launch zones AGAIN (186 copies each on 6 Nov). Now: seed only when no launch zone exists yet,
       and fold existing exact copies back into one (dedupeSeedZones). */
    const seeded = await client.query("SELECT count(*)::int AS n FROM zones WHERE created_by = 'system_seed'");
    if (!seeded.rows[0].n) {
      const seed = fs.readFileSync(path.join(__dirname, 'seed-zones.sql'), 'utf8');
      await client.query(seed);
      console.log('Launch zones seeded.');
    } else {
      await dedupeSeedZones(client);
    }
    await seedDemoAccounts(client);
    console.log('Zones synced. Database ready!');
  } catch (err) {
    console.error('Database init error:', err.message);
    throw err;
  } finally {
    client.release();
  }
}

/* Exact copies of a launch zone (same name, description, type, polygon, service, active flag, hours, days) become ONE:
   the oldest copy is kept, every row anywhere that points at a copy (any foreign key to zones + zone_audit_log) is
   moved to the kept one, then the copies are deleted - all in one transaction. A zone an administrator edited differs
   from the others, so it is its own group and is never touched. Safe to run on every boot: nothing to do = no change. */
async function dedupeSeedZones(client) {
  const g = await client.query(`
    SELECT array_agg(id ORDER BY created_at, id) AS ids
      FROM zones WHERE created_by = 'system_seed'
     GROUP BY name, coalesce(description, ''), zone_type, geometry::text, service_rule, is_active,
              active_from, active_until, coalesce(active_days::text, '')
    HAVING count(*) > 1`);
  if (!g.rows.length) return 0;
  const fks = await client.query(`
    SELECT kcu.table_name, kcu.column_name
      FROM information_schema.referential_constraints rc
      JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = rc.constraint_name AND kcu.constraint_schema = rc.constraint_schema
      JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = rc.unique_constraint_name AND ccu.constraint_schema = rc.unique_constraint_schema
     WHERE ccu.table_name = 'zones' AND ccu.column_name = 'id'`);
  const audit = await client.query("SELECT to_regclass('zone_audit_log') IS NOT NULL AS ok");
  let removed = 0;
  await client.query('BEGIN');
  try {
    for (const r of g.rows) {
      const keep = r.ids[0], drop = r.ids.slice(1);
      for (const f of fks.rows) {
        await client.query('UPDATE "' + f.table_name + '" SET "' + f.column_name + '" = $1 WHERE "' + f.column_name + '" = ANY($2::uuid[])', [keep, drop]);
      }
      if (audit.rows[0].ok) await client.query('UPDATE zone_audit_log SET zone_id = $1 WHERE zone_id = ANY($2::uuid[])', [keep, drop]);
      const d = await client.query('DELETE FROM zones WHERE id = ANY($1::uuid[])', [drop]);
      removed += d.rowCount;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Launch zone de-duplication skipped (nothing changed):', e.message);
    return 0;
  }
  console.log('Launch zones: ' + removed + ' duplicate rows removed, ' + g.rows.length + ' zones kept (one copy each).');
  return removed;
}

async function runMigrations(client) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS ride_requests (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          customer_name VARCHAR(255),
          customer_phone VARCHAR(50) NOT NULL,
          user_id VARCHAR(255),
          pickup_lat DOUBLE PRECISION NOT NULL,
          pickup_lng DOUBLE PRECISION NOT NULL,
          dropoff_lat DOUBLE PRECISION NOT NULL,
          dropoff_lng DOUBLE PRECISION NOT NULL,
          ride_type VARCHAR(20) NOT NULL DEFAULT 'moto',
          distance_km DOUBLE PRECISION,
          duration_min INTEGER,
          price INTEGER NOT NULL,
          platform_fee INTEGER NOT NULL DEFAULT 0,
          driver_earning INTEGER NOT NULL DEFAULT 0,
          payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
          tracking_code VARCHAR(20) UNIQUE,
          driver_id UUID REFERENCES drivers(id),
          status VARCHAR(50) NOT NULL DEFAULT 'searching',
          cancel_reason TEXT,
          started_at TIMESTAMP WITH TIME ZONE,
          completed_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ride_requests_status ON ride_requests (status);
        CREATE INDEX IF NOT EXISTS idx_ride_requests_driver ON ride_requests (driver_id);
        CREATE INDEX IF NOT EXISTS idx_ride_requests_tracking ON ride_requests (tracking_code);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS conversations (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          ride_id UUID REFERENCES ride_requests(id),
          driver_id UUID REFERENCES drivers(id),
          rider_phone VARCHAR(50) NOT NULL,
          rider_name VARCHAR(255),
          last_message TEXT,
          last_message_at TIMESTAMP WITH TIME ZONE,
          is_archived BOOLEAN DEFAULT false,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS messages (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          sender_type VARCHAR(10) NOT NULL DEFAULT 'rider',
          sender_id VARCHAR(255),
          content TEXT,
          type VARCHAR(10) NOT NULL DEFAULT 'text',
          file_url TEXT,
          read_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_conversations_driver ON conversations (driver_id);
        CREATE INDEX IF NOT EXISTS idx_conversations_phone ON conversations (rider_phone);
        CREATE INDEX IF NOT EXISTS idx_messages_convo ON messages (conversation_id);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS sos_alerts (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          phone VARCHAR(50) NOT NULL,
          name VARCHAR(255),
          lat DOUBLE PRECISION,
          lng DOUBLE PRECISION,
          ride_id UUID REFERENCES ride_requests(id),
          platform VARCHAR(50) DEFAULT 'msouwout',
          status VARCHAR(30) DEFAULT 'active',
          admin_note TEXT,
          responded_at TIMESTAMP WITH TIME ZONE,
          resolved_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_sos_status ON sos_alerts (status);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ride_shares (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          ride_id UUID NOT NULL REFERENCES ride_requests(id),
          share_code VARCHAR(20) NOT NULL UNIQUE,
          shared_with_name VARCHAR(255),
          shared_with_phone VARCHAR(50),
          expires_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ride_shares_code ON ride_shares (share_code);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS trusted_contacts (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          owner_phone VARCHAR(50) NOT NULL,
          contact_name VARCHAR(255),
          contact_phone VARCHAR(50) NOT NULL,
          relationship VARCHAR(50) DEFAULT 'family',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_trusted_owner ON trusted_contacts (owner_phone);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS route_checkpoints (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          ride_id UUID NOT NULL REFERENCES ride_requests(id),
          lat DOUBLE PRECISION NOT NULL,
          lng DOUBLE PRECISION NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_checkpoints_ride ON route_checkpoints (ride_id);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS safety_events (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          sos_id UUID REFERENCES sos_alerts(id),
          ride_id UUID REFERENCES ride_requests(id),
          event_type VARCHAR(50) NOT NULL,
          data JSONB,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_safety_events_ride ON safety_events (ride_id);
      `);
      await client.query(`
        ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS alert_level VARCHAR(20) DEFAULT 'warning';
        ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS is_silent BOOLEAN DEFAULT false;
        ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS trigger_reason VARCHAR(50) DEFAULT 'manual';
      `);
      await client.query(`
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS ride_pin VARCHAR(4);
      `);

      /* ═══ TEST RIDES ════════════════════════════════════════════════════
         Jeffery, 9 Oct 2026: "IMPLEMENT COST-EFFECTIVE TESTING. Use simulated
         transactions and a safe test environment to identify problems without
         requiring us to spend money on every test… asking us to perform 10
         consecutive real rides is not financially reasonable."

         He is right, and the reason my own end-to-end runs never closed the
         loop is written in their own comments: "the one thing this cannot do
         is put real money through MonCash." So the only step that costs money
         is the only step that was never covered.

         A ride booked from a reserved test number carries is_test = true. It
         goes through the REAL booking, matching, acceptance, completion and
         payment code - the point is to exercise the real path - but the
         payment is settled by a simulated gateway and the ride is excluded
         from every figure that represents money owed to a real person.

         🚨 THE WHOLE VALUE OF THIS COLUMN IS THAT IT IS INVISIBLE TO MONEY.
         There are exactly three places a ride becomes money, and all three
         exclude it:
           1. services/earnings.js  ELIGIBLE   - no ledger rows, so no payout
              and nothing on a driver's statement
           2. routes/rides.js       dash/summary - not in the DASH pot, not in
              what is owed to DASH, not on the partner's monthly statement
           3. routes/medical.js     dashboard  - not in the medical totals
         scripts/../test_testmode.js asserts every one of those figures is
         byte-for-byte unchanged after a full test ride. If one moves, this is
         not finished.

         ⛔ DEFAULT false, NOT NULL. A real ride can never become a test ride
         by omission, and an older row written before this column existed
         counts as real - which is the safe direction. */
      await client.query(`
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT false;
        CREATE INDEX IF NOT EXISTS idx_rides_is_test ON ride_requests (is_test) WHERE is_test = true;
      `);
      // Logistics module
      await client.query(`
        CREATE TABLE IF NOT EXISTS fleets (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          owner_name VARCHAR(255) NOT NULL,
          company_name VARCHAR(255),
          phone VARCHAR(50) NOT NULL,
          email VARCHAR(255),
          address TEXT,
          lat DOUBLE PRECISION,
          lng DOUBLE PRECISION,
          status VARCHAR(30) NOT NULL DEFAULT 'pending',
          is_verified BOOLEAN DEFAULT false,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_fleets_phone ON fleets (phone);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS trucks (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          fleet_id UUID REFERENCES fleets(id),
          driver_id UUID REFERENCES drivers(id),
          truck_type VARCHAR(50) NOT NULL,
          make VARCHAR(100),
          model VARCHAR(100),
          year INTEGER,
          license_plate VARCHAR(50),
          registration_url TEXT,
          insurance_url TEXT,
          photo_url TEXT,
          payload_capacity_kg INTEGER,
          payload_capacity_desc VARCHAR(255),
          is_available BOOLEAN DEFAULT true,
          status VARCHAR(30) NOT NULL DEFAULT 'pending',
          is_verified BOOLEAN DEFAULT false,
          current_lat DOUBLE PRECISION,
          current_lng DOUBLE PRECISION,
          last_location_update TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_trucks_fleet ON trucks (fleet_id);
        CREATE INDEX IF NOT EXISTS idx_trucks_type ON trucks (truck_type);
        CREATE INDEX IF NOT EXISTS idx_trucks_available ON trucks (is_available, status);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS freight_loads (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          tracking_code VARCHAR(20) UNIQUE,
          posted_by_phone VARCHAR(50) NOT NULL,
          posted_by_name VARCHAR(255),
          business_id UUID REFERENCES businesses(id),
          cargo_type VARCHAR(100) NOT NULL,
          cargo_description TEXT,
          weight_kg INTEGER,
          quantity VARCHAR(100),
          truck_type_needed VARCHAR(50),
          pickup_address TEXT,
          pickup_lat DOUBLE PRECISION NOT NULL,
          pickup_lng DOUBLE PRECISION NOT NULL,
          pickup_contact VARCHAR(255),
          pickup_phone VARCHAR(50),
          dropoff_address TEXT,
          dropoff_lat DOUBLE PRECISION NOT NULL,
          dropoff_lng DOUBLE PRECISION NOT NULL,
          dropoff_contact VARCHAR(255),
          dropoff_phone VARCHAR(50),
          distance_km DOUBLE PRECISION,
          price INTEGER,
          currency VARCHAR(10) DEFAULT 'HTG',
          urgency VARCHAR(20) DEFAULT 'normal',
          pickup_date TIMESTAMP WITH TIME ZONE,
          notes TEXT,
          pickup_pin VARCHAR(6),
          delivery_pin VARCHAR(6),
          status VARCHAR(30) NOT NULL DEFAULT 'posted',
          assigned_truck_id UUID REFERENCES trucks(id),
          assigned_driver_id UUID REFERENCES drivers(id),
          assigned_at TIMESTAMP WITH TIME ZONE,
          picked_up_at TIMESTAMP WITH TIME ZONE,
          in_transit_at TIMESTAMP WITH TIME ZONE,
          delivered_at TIMESTAMP WITH TIME ZONE,
          cancelled_at TIMESTAMP WITH TIME ZONE,
          cancel_reason TEXT,
          platform_fee INTEGER DEFAULT 0,
          driver_earning INTEGER DEFAULT 0,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_freight_status ON freight_loads (status);
        CREATE INDEX IF NOT EXISTS idx_freight_tracking ON freight_loads (tracking_code);
        CREATE INDEX IF NOT EXISTS idx_freight_poster ON freight_loads (posted_by_phone);
        CREATE INDEX IF NOT EXISTS idx_freight_truck ON freight_loads (assigned_truck_id);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS delivery_receipts (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          load_id UUID NOT NULL REFERENCES freight_loads(id),
          receipt_type VARCHAR(20) NOT NULL DEFAULT 'delivery',
          photo_url TEXT,
          signature_url TEXT,
          confirmed_by_name VARCHAR(255),
          confirmed_by_phone VARCHAR(50),
          lat DOUBLE PRECISION,
          lng DOUBLE PRECISION,
          notes TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_receipts_load ON delivery_receipts (load_id);
      `);
      // DASH medical + settlements migration
      await client.query(`
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS medical_protection BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS medical_fee INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS dash_fee INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS msouwout_medical_fee INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS total_with_protection INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS is_delegated BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS orderer_name VARCHAR(255);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS orderer_phone VARCHAR(50);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS passenger_name VARCHAR(255);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS passenger_phone VARCHAR(50);
      `);
      /* "How can we let the customer know when the driver arrived without
         having to call?" - his question, 11 Sep 2026.
         A timestamp rather than a new status on purpose. The status machine is
         searching -> accepted -> in_progress -> completed and several places
         switch on it; adding a fifth value would change behaviour in all of
         them. A column only adds something, so nothing that reads status can
         be surprised by it. */
      await client.query(`
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS arrived_at TIMESTAMP WITH TIME ZONE;
      `);
      /* 🛑 23 Sep 2026. MW-4RQDSL0: Jennifer paid 368 HTG, the ride was
         cancelled eight minutes later, a 50 HTG cancellation fee was kept, and
         318 HTG was owed back to her - with nothing anywhere in this codebase
         that could send it. There is no refund route, no refund function, no
         provider call. The word "refund" appears once, in a comment.

         Until today a passenger could not pay before the ride ended, so
         "paid then cancelled" could not happen. Payment at accept time is what
         opened it.

         Building the refund itself needs the gateway to support one, which is
         an open question with SolutionIP. What must NOT wait for that is the
         RECORD: an amount owed to a passenger that exists only in someone's
         memory is an amount that gets lost. The cancel route now writes what
         is owed, and it stays on the row until someone marks it settled. */
      await client.query(`
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS refund_due INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS refund_status VARCHAR(20);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS refund_note TEXT;
        /* How many times a driver walked away from this PAID ride and it went
           back on the board. Kept so "no replacement was found" is a number
           somebody can see rather than a feeling, and so a ride that has been
           round three times can be spotted and refunded by hand. */
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS reassigned_count INTEGER NOT NULL DEFAULT 0;
      `);
      /* 🚨 Changing DEFAULT_CONFIG.cancel_fee to 0 was NOT enough, and the only
         reason I know that is that I read /api/pricing on the live server after
         the deploy instead of trusting it. getPricingConfig() returns
         { ...DEFAULT_CONFIG, ...stored } — a stored row was already holding
         cancel_fee 50, so the deploy landed and the behaviour did not move.

         This rewrites the stored value once, and leaves every other pricing
         field alone. The marker means a fee deliberately set from the admin
         screen later is never clobbered on the next restart - a migration that
         re-applies itself forever is a setting nobody can change. */
      const zeroed = await client.query(
        `SELECT 1 FROM service_config WHERE key = 'launch_cancel_fee_zeroed'`);
      if (!zeroed.rows.length) {
        const r = await client.query(
          `UPDATE service_config
              SET value = jsonb_set(value, '{cancel_fee}', '0'::jsonb), updated_at = NOW()
            WHERE key = 'pricing'
              AND (value ->> 'cancel_fee') IS DISTINCT FROM '0'
          RETURNING value ->> 'cancel_fee' AS now_is`);
        await client.query(
          `INSERT INTO service_config (key, value, updated_at)
           VALUES ('launch_cancel_fee_zeroed', '{"done":true}'::jsonb, NOW())
           ON CONFLICT (key) DO NOTHING`);
        console.warn('[LAUNCH] cancellation fee set to 0 on ' + r.rows.length +
                     ' stored pricing row(s); it stays editable from the admin screen.');
      }
      /* 🚨 THE EARNINGS LEDGER. Jeffery's first priority, 25 Sep.
         Until now the money was worked out correctly on every ride and stored
         as columns ON THE RIDE, then SUMmed whenever a screen asked. Nothing
         said "this driver is owed this much for THIS ride, unpaid" - which is
         what a payout run reads and what settles an argument with a driver.

         🔑 UNIQUE (ride_id, recipient_type) is the whole safety design: a ride
         can earn a driver exactly one entitlement, ever. Retries, double taps
         and re-running the backfill all become no-ops instead of paying twice.
         ⛔ Never drop that constraint to "fix" a duplicate-key error. */
      await client.query(`
        CREATE TABLE IF NOT EXISTS ride_earnings (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          ride_id UUID NOT NULL REFERENCES ride_requests(id) ON DELETE CASCADE,
          tracking_code VARCHAR(32),
          recipient_type VARCHAR(20) NOT NULL,   -- driver | dash | msouwout | referral
          recipient_id VARCHAR(64),              -- driver uuid, or a partner code
          recipient_phone VARCHAR(50),
          amount INTEGER NOT NULL,
          currency VARCHAR(8) NOT NULL DEFAULT 'HTG',
          status VARCHAR(20) NOT NULL DEFAULT 'pending',  -- pending | approved | paid
          payout_reference VARCHAR(120),
          paid_at TIMESTAMP WITH TIME ZONE,
          earned_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          CONSTRAINT ride_earnings_once UNIQUE (ride_id, recipient_type)
        );
        CREATE INDEX IF NOT EXISTS idx_earnings_status ON ride_earnings (status);
        CREATE INDEX IF NOT EXISTS idx_earnings_recipient ON ride_earnings (recipient_type, recipient_id);
        CREATE INDEX IF NOT EXISTS idx_earnings_earned ON ride_earnings (earned_at);
        /* A driver's login number is not necessarily his MonCash number, and
           paying the wrong one is not a bug you can take back. Separate field,
           filled in deliberately. */
        /* 🚨 27 Sep - THE PRIVATE BOOKING LINK.
           "Separate the passenger's private booking page from the family
           tracking link." Until now there was ONE link. The page decided who
           you were from ?shared=1 in the URL - a query string the VIEWER
           types, so anyone who was forwarded the link could delete it and
           become the owner. A gate the attacker controls is not a gate.
           This is the owner's half: a random secret that only the ordering
           app is ever given. No token => family view, and the family view
           carries no name, no phone and no PIN. */
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS owner_token VARCHAR(64);
        /* 🚨 27 Sep: "Make sure that a delayed or lost server response never
           creates duplicate bookings." The order POST had NO idempotency at
           all - a retry, a double tap, or the app recovering from a lost
           answer would book a second ride and send a second driver.
           The browser makes one id per booking ATTEMPT and reuses it on every
           retry; UNIQUE is what makes that a promise rather than a hope. */
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS client_request_id VARCHAR(64);
        /* 🚨 28 Sep - WILKENDY. A ride nobody accepted sat on 'searching' for
           ever while the driver board only ever showed the last 2 hours, so
           after 120 minutes it was invisible to every driver AND still open in
           the database. He waited 5 hours and was never told anything.
           'expired' is a real ending: the record is kept in full for reporting,
           it simply stops pretending a car is coming. */
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS expired_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS expire_reason VARCHAR(40);
        /* She pressed "keep waiting" - so the 10-minute nudge does not nag her
           again, and the expiry clock is pushed back. */
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS keep_waiting_until TIMESTAMP WITH TIME ZONE;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS no_driver_warned BOOLEAN NOT NULL DEFAULT false;
        /* 🚨 WHO ABANDONED IT. Releasing a ride sets driver_id back to NULL so
           it can be offered again - which quietly destroyed the one fact that
           matters afterwards: which driver took it and never came. The first
           ride this ran on, MW-V64SWJB, lost its driver the moment it was
           released, in a module whose entire purpose is keeping the record.
           Nobody can answer "which driver keeps doing this" without it. */
        /* 🚨🚨 28 Sep, THE LIVE MONCASH TEST. A safety alert used to write
           'emergency' / 'monitoring' straight into ride_requests.status - the
           SAME column that says whether the ride is searching, accepted, under
           way or finished. The moment safety fired, the ride's real state was
           destroyed, and /complete only accepts 'in_progress', so MW-8EF6GP6
           could never be finished: no receipt, no earnings, and the alarm
           re-appeared on every refresh for BOTH of them.

           Safety is a flag ABOUT a ride, not a kind of ride. It gets its own
           column, status is never touched, and an alert can no longer strand a
           paid trip. */
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS safety_state VARCHAR(20);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS safety_at TIMESTAMP WITH TIME ZONE;
        /* Rides already stranded by the old behaviour. started_at is the only
           honest evidence of where they really were: a ride with a start time
           was under way, one without had merely been accepted. ⛔ Guessing
           'in_progress' for both - which the old "I am safe" route did - would
           silently skip the PIN on a ride that never started. */
        UPDATE ride_requests
           SET safety_state = status,
               safety_at    = COALESCE(safety_at, updated_at, NOW()),
               status       = CASE WHEN started_at IS NOT NULL THEN 'in_progress' ELSE 'accepted' END
         WHERE status IN ('emergency', 'monitoring');
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS last_driver_id UUID;
        /* 16 Oct 2026: "report a problem". A report is a NOTE about a ride -
           it never changes the ride, its payment or anybody's earnings. Only
           an administrator's review can record a refund as owed. */
        CREATE TABLE IF NOT EXISTS ride_problems (
          id SERIAL PRIMARY KEY,
          ride_id UUID NOT NULL REFERENCES ride_requests(id) ON DELETE CASCADE,
          tracking_code VARCHAR(20),
          reporter VARCHAR(10) NOT NULL DEFAULT 'rider',
          category VARCHAR(20) NOT NULL DEFAULT 'other',
          message TEXT,
          refund_requested BOOLEAN NOT NULL DEFAULT false,
          ride_status_at_report VARCHAR(20),
          status VARCHAR(12) NOT NULL DEFAULT 'open',
          decision VARCHAR(12),
          refund_amount INTEGER NOT NULL DEFAULT 0,
          admin_note TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          reviewed_at TIMESTAMP WITH TIME ZONE
        );
        CREATE INDEX IF NOT EXISTS idx_ride_problems_open ON ride_problems (status, created_at);
        /* 16 Oct 2026: the permanent admin activity record (services/adminAudit.js).
           Render keeps logs ~7 days; this has no expiry. Never holds a credential. */
        CREATE TABLE IF NOT EXISTS admin_audit (
          id BIGSERIAL PRIMARY KEY,
          at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          method VARCHAR(8), path VARCHAR(300), ip VARCHAR(64), user_agent VARCHAR(200),
          cred VARCHAR(16), outcome VARCHAR(20), status INTEGER, note VARCHAR(300)
        );
        CREATE INDEX IF NOT EXISTS idx_admin_audit_at ON admin_audit (at);
        /* 18 Oct 2026: driver scores - one rating per ride (the ride id IS the
           key), 1 to 5 stars, from the passenger who booked it. */
        CREATE TABLE IF NOT EXISTS ride_ratings (
          ride_id UUID PRIMARY KEY REFERENCES ride_requests(id) ON DELETE CASCADE,
          driver_id UUID REFERENCES drivers(id) ON DELETE SET NULL,
          stars SMALLINT NOT NULL CHECK (stars BETWEEN 1 AND 5),
          comment TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ride_ratings_driver ON ride_ratings (driver_id);
        /* 16 Oct 2026, Jeffery: "Classify both transactions as internal testing
           transactions. Keep the original payment records... excluded from actual
           business revenue, driver earnings, DASH commissions, and Koutye
           commissions... without deleting their original audit records."
           An INTERNAL TEST is a ride an authorised tester paid for with REAL
           money. It is also marked is_test, so every existing money exclusion
           (revenue, earnings, DASH, qualification) applies at once - but unlike a
           simulated test ride it is NEVER deleted, and any refund on it stays on
           the money page ("to reconcile") until somebody closes it. */
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS internal_test BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS internal_test_note TEXT;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS internal_test_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS released_at TIMESTAMP WITH TIME ZONE;
        -- 4 Nov 2026 (Jeffery: "bring back the Schedule A Ride feature and make sure it works"): the time she booked for.
        -- A ride with a scheduled_at waits as 'scheduled' (off every driver screen) until it is released shortly before.
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMP WITH TIME ZONE;
        CREATE INDEX IF NOT EXISTS idx_ride_requests_scheduled ON ride_requests (scheduled_at) WHERE status = 'scheduled';
        /* Where to reach a driver's phone when the page is CLOSED. One row per
           browser, not per driver: a man with a phone and a tablet gets told
           on both. endpoint is UNIQUE because that is what the browser
           regenerates when it changes - re-subscribing must update, not
           accumulate. */
        CREATE TABLE IF NOT EXISTS driver_push (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          driver_id UUID REFERENCES drivers(id) ON DELETE CASCADE,
          endpoint TEXT NOT NULL UNIQUE,
          subscription JSONB NOT NULL,
          failures INTEGER NOT NULL DEFAULT 0,
          last_ok TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_driver_push_driver ON driver_push (driver_id);
        CREATE INDEX IF NOT EXISTS idx_rides_searching_age
          ON ride_requests (status, created_at) WHERE status = 'searching';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_rides_client_request
          ON ride_requests (client_request_id) WHERE client_request_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_rides_owner_token ON ride_requests (owner_token);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS payout_phone VARCHAR(50);
        /* 🚨 26 Sep: "allow drivers to receive their earnings through their
           bank accounts as well as MonCash and NatCash."
           ⛔ The account NUMBER is not writable by the driver app, and this is
           deliberate: POST /api/drivers/login authenticates on a PHONE NUMBER
           ALONE - the PIN the app asks for is never checked against anything,
           because no pin column exists. Anyone who knows a driver's number can
           already open his account. Putting a bank account behind that door
           would be handing it to the same people. Until the login verifies
           something, these three are written by an administrator only.
           Flagged to Jeffery in writing. */
        /* 🚨🚨 28 Sep — REAL DRIVER AUTHENTICATION. Until now the login took a
           phone number and nothing else; the PIN the app collected was never
           checked against anything because this column did not exist.
           ⛔ NOBODY IS LOCKED OUT: pin_hash starts NULL for every existing
           driver, and a NULL hash means "sign in with your phone as before and
           set your PIN now". The fleet migrates itself one man at a time, at
           the moment he next opens the app. See services/driverAuth.js. */
        /* 🚨 28 Sep, Jeffery: "Do not allow +509 0000 0000 to receive or accept
           real customer rides. We still need Apple review capability."
           Apple rejected 1.0(7) because a reviewer could not sign in, so this
           account is a RELEASE REQUIREMENT and cannot simply be disabled. It is
           marked instead: it keeps its login and its demo history, and dispatch
           refuses to put a real passenger anywhere near it. */
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS is_test_account BOOLEAN NOT NULL DEFAULT false;
        UPDATE drivers SET is_test_account = true WHERE phone = '+50900000000';
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS pin_hash VARCHAR(200);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS pin_set_at TIMESTAMP WITH TIME ZONE;
        /* A 4-digit PIN is 10,000 guesses. The HASH is not what protects it —
           this pair is. Five wrong tries and the account stops answering. */
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS pin_attempts INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMP WITH TIME ZONE;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS payout_method VARCHAR(20) NOT NULL DEFAULT 'moncash';
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS bank_name VARCHAR(120);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS bank_account_name VARCHAR(160);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS bank_account_number VARCHAR(64);
      `);
      /* A payout: one recipient, one batch of entitlements, one reference.
         🚨 reference is UNIQUE and paid_at is set once - together they are what
         "cannot be paid twice" actually means. The gateway's own withdrawal API
         refuses a duplicate reference too, so the same string protects us on
         both sides of the wire. */
      await client.query(`
        CREATE TABLE IF NOT EXISTS driver_payouts (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          reference VARCHAR(64) NOT NULL UNIQUE,
          recipient_type VARCHAR(20) NOT NULL DEFAULT 'driver',
          recipient_id VARCHAR(64),
          recipient_name VARCHAR(160),
          method VARCHAR(20) NOT NULL,            -- moncash | natcash | bank
          destination VARCHAR(160),               -- wallet number, or bank account name
          amount INTEGER NOT NULL,
          currency VARCHAR(8) NOT NULL DEFAULT 'HTG',
          status VARCHAR(24) NOT NULL DEFAULT 'pending_approval',
          bank_reference VARCHAR(120),
          note TEXT,
          approved_at TIMESTAMP WITH TIME ZONE,
          paid_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_payouts_status ON driver_payouts (status);
        CREATE INDEX IF NOT EXISTS idx_payouts_recipient ON driver_payouts (recipient_type, recipient_id);
        /* Which payout an entitlement went into. */
        ALTER TABLE ride_earnings ADD COLUMN IF NOT EXISTS payout_id UUID;
        CREATE INDEX IF NOT EXISTS idx_earnings_payout ON ride_earnings (payout_id);
      `);

      /* One-time repair for rides cancelled BEFORE the column existed - today
         that is exactly one, MW-4RQDSL0. Only touches rows that are cancelled,
         actually paid, and carry no refund record yet, so re-running it can
         never disturb a refund somebody has already settled. */
      /* 🚨 28 Sep: this ran BEFORE the ALTER that adds payment_status (further
         down this same function), so on a FRESH database it threw
         `column "payment_status" does not exist` and took the whole init with
         it - the API never became ready. Invisible on Jeffery's database,
         where an earlier deploy had already added the column, and therefore
         invisible until I built the schema from nothing on a local Postgres.
         ⇒ A migration that reads a column must not assume the migration that
         CREATES it has already run. Guarded rather than reordered: the order
         of everything else here is load-bearing. */
      const hasPayCol = await client.query(`
        SELECT 1 FROM information_schema.columns
         WHERE table_name = 'ride_requests' AND column_name = 'payment_status'`);
      const backfill = hasPayCol.rows.length ? await client.query(`
        UPDATE ride_requests
           SET refund_due = GREATEST(0, ROUND(
                 (CASE WHEN total_with_protection > 0 THEN total_with_protection
                       ELSE price END) - COALESCE(cancel_fee, 0)))::INTEGER,
               refund_status = 'owed'
         WHERE status = 'cancelled'
           AND LOWER(COALESCE(payment_status, '')) = 'paid'
           AND COALESCE(refund_due, 0) = 0
           AND refund_status IS NULL
        RETURNING tracking_code, refund_due`) : { rows: [] };
      if (backfill.rows.length) {
        console.warn('[REFUND OWED] recorded on ' + backfill.rows.length +
          ' already-cancelled paid ride(s): ' +
          backfill.rows.map(x => `${x.tracking_code}=${x.refund_due} HTG`).join(', '));
      }
      // Money split, payout & cancellation tracking (confirmed 2026-07-18)
      await client.query(`
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS driver_dash_share NUMERIC(10,2) NOT NULL DEFAULT 0;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(20);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS cancel_fee INTEGER NOT NULL DEFAULT 0;
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS medical_claims (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          ride_id UUID NOT NULL REFERENCES ride_requests(id),
          claimant_name VARCHAR(255),
          claimant_phone VARCHAR(50),
          description TEXT NOT NULL,
          photos TEXT[],
          status VARCHAR(50) NOT NULL DEFAULT 'pending',
          admin_note TEXT,
          reviewed_by VARCHAR(255),
          reviewed_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_medical_claims_ride ON medical_claims (ride_id);
        CREATE INDEX IF NOT EXISTS idx_medical_claims_status ON medical_claims (status);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS dash_settlements (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          period_start TIMESTAMP WITH TIME ZONE NOT NULL,
          period_end TIMESTAMP WITH TIME ZONE NOT NULL,
          total_rides INTEGER NOT NULL DEFAULT 0,
          total_protection_fees INTEGER NOT NULL DEFAULT 0,
          dash_amount INTEGER NOT NULL DEFAULT 0,
          msouwout_amount INTEGER NOT NULL DEFAULT 0,
          status VARCHAR(50) NOT NULL DEFAULT 'pending',
          dash_bank_ref VARCHAR(255),
          transferred_at TIMESTAMP WITH TIME ZONE,
          notes TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_dash_settlements_status ON dash_settlements (status);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS accident_reports (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          ride_id UUID REFERENCES ride_requests(id),
          reporter_type VARCHAR(20) NOT NULL DEFAULT 'passenger',
          reporter_name VARCHAR(255),
          reporter_phone VARCHAR(50),
          driver_name VARCHAR(255),
          driver_phone VARCHAR(50),
          vehicle_info TEXT,
          gps_lat DOUBLE PRECISION,
          gps_lng DOUBLE PRECISION,
          description TEXT,
          severity VARCHAR(20) DEFAULT 'moderate',
          dash_notified BOOLEAN NOT NULL DEFAULT false,
          dash_notified_at TIMESTAMP WITH TIME ZONE,
          sms_sent BOOLEAN NOT NULL DEFAULT false,
          whatsapp_sent BOOLEAN NOT NULL DEFAULT false,
          nearest_facility TEXT,
          status VARCHAR(50) NOT NULL DEFAULT 'reported',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_accident_reports_ride ON accident_reports (ride_id);
        CREATE INDEX IF NOT EXISTS idx_accident_reports_status ON accident_reports (status);
      `);
      // Referral partner tracking
      await client.query(`
        CREATE TABLE IF NOT EXISTS referral_partners (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          code VARCHAR(50) NOT NULL UNIQUE,
          name VARCHAR(255) NOT NULL,
          contact_name VARCHAR(255),
          contact_phone VARCHAR(50),
          contact_email VARCHAR(255),
          commission_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
          is_active BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        INSERT INTO referral_partners (code, name, commission_pct) VALUES
          ('FTPH/COTRASMOTHA', 'FTPH/COTRASMOTHA', 0)
        ON CONFLICT (code) DO NOTHING;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS referral_partner VARCHAR(50);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS referral_code VARCHAR(50);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS syndicate VARCHAR(50);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS preferred_zones TEXT;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS vehicle_year INTEGER;
        -- 1 Nov 2026: the Ajan code exactly as typed, and whether the Ajan engine
        -- has really recorded the driver (a cold engine used to lose the credit).
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS referral_typed VARCHAR(50);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS referral_attached BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS referral_checked_at TIMESTAMP WITH TIME ZONE;
        -- 1 Nov 2026 (night): Jennifer sends back ONE document to redo instead of
        -- rejecting the whole registration; cleared as each one is uploaded again.
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS fix_docs TEXT[];
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS fix_note TEXT;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS fix_by VARCHAR(80);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS fix_at TIMESTAMP WITH TIME ZONE;
        -- 2 Nov 2026: the welcome message after approval - sent ONCE, and how.
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS welcome_status VARCHAR(20);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS welcome_channel VARCHAR(30);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS welcome_by VARCHAR(80);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS welcome_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS welcome_note TEXT;
        -- 3 Nov 2026 (Jeffery, OAVCT ASSISTANCE): registered WITHOUT an OAVCT yet. Stays pending; the one
        -- approval check still needs the OAVCT photo + a valid date. Kept as a record once the OAVCT is in.
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS oavct_assist BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS oavct_assist_at TIMESTAMP WITH TIME ZONE;
        -- 3 Nov 2026: the registering phone's own secret key, so a retry after a lost answer finds ITS registration
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS client_ref VARCHAR(80);
        CREATE INDEX IF NOT EXISTS idx_drivers_referral_partner ON drivers (referral_partner);
        CREATE INDEX IF NOT EXISTS idx_drivers_syndicate ON drivers (syndicate);
      `);
      // Driver onboarding v2: full application fields + in-database document storage
      // + an admin password so the review dashboard works WITHOUT the Render-generated
      // ADMIN_SECRET (which is unreadable from outside the Render dashboard).
      await client.query(`
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS whatsapp VARCHAR(50);
        /* Online / offline.
         *
         * is_online is what the driver chose. last_seen_at is when his app last
         * spoke to us. Dispatch needs BOTH: a driver who switched himself on
         * this morning and whose battery died at noon is still "online" by his
         * own choice, and every ride offered to him is a ride nobody answers.
         * The truth is the AND of the two, which is why the timestamp is not
         * optional. */
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS is_online BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS went_online_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS city VARCHAR(120);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS vehicle_make VARCHAR(100);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS vehicle_model VARCHAR(100);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS vehicle_color VARCHAR(50);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS oavct_number VARCHAR(100);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS oavct_expiry DATE;
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS driver_documents (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
          doc_type VARCHAR(40) NOT NULL,
          mime VARCHAR(60) NOT NULL DEFAULT 'image/jpeg',
          image_data TEXT NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          UNIQUE(driver_id, doc_type)
        );
        CREATE INDEX IF NOT EXISTS idx_driver_documents_driver ON driver_documents (driver_id);
        -- 3 Nov 2026 (Jeffery: "every correction is logged"): who changed what on a
        -- registration - a photo, a field, a status - and when.
        ALTER TABLE driver_documents ADD COLUMN IF NOT EXISTS updated_by VARCHAR(80);
        CREATE TABLE IF NOT EXISTS driver_events (
          id SERIAL PRIMARY KEY,
          driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
          kind VARCHAR(30) NOT NULL,
          by VARCHAR(80),
          detail JSONB,
          at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_driver_events_driver ON driver_events (driver_id, at);
      `);
      // A ride ordered in Haiti is described in words, not coordinates: "Delmas 33,
      // devan famasi a". The table only had lat/lng, and they were NOT NULL, so a
      // request typed as an address could not be stored at all — the app fell back to
      // a WhatsApp handoff and nothing ever reached the driver screen. Keep the
      // coordinates for when the phone gives them, but let the written address be the
      // thing that travels, and stop the NOT NULL from rejecting a real order.
      await client.query(`
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS pickup_address TEXT;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS dropoff_address TEXT;
        ALTER TABLE ride_requests ALTER COLUMN pickup_lat DROP NOT NULL;
        ALTER TABLE ride_requests ALTER COLUMN pickup_lng DROP NOT NULL;
        ALTER TABLE ride_requests ALTER COLUMN dropoff_lat DROP NOT NULL;
        ALTER TABLE ride_requests ALTER COLUMN dropoff_lng DROP NOT NULL;
      `);
      /* Payments (Stage 1). Shaped around a SUBJECT rather than a ride, so the
         same table serves orders and tickets later and Stage 2 has one place to
         mirror into the central HaitiBiznis ledger. */
      await client.query(`
        CREATE TABLE IF NOT EXISTS payments (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          provider VARCHAR(40) NOT NULL DEFAULT 'solutionip',
          reference_id VARCHAR(80) NOT NULL UNIQUE,
          provider_ref VARCHAR(120),
          subject_type VARCHAR(20) NOT NULL DEFAULT 'ride',
          subject_id UUID,
          amount INTEGER NOT NULL,
          currency VARCHAR(3) NOT NULL DEFAULT 'HTG',
          method VARCHAR(20) NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'pending',
          payment_url TEXT,
          payer_phone VARCHAR(50),
          attempts INTEGER NOT NULL DEFAULT 0,
          last_checked_at TIMESTAMP WITH TIME ZONE,
          paid_at TIMESTAMP WITH TIME ZONE,
          last_response JSONB,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        /* The same flag on the payment row. A simulated settlement must be
           distinguishable from a real one FOREVER, not only while the ride
           it belongs to is still around. ⚠️ Added here, not beside the
           ride_requests flag above - this table is created further down the
           file, so altering it earlier fails on a fresh database. */
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT false;
        CREATE INDEX IF NOT EXISTS idx_payments_subject ON payments (subject_type, subject_id);
        CREATE INDEX IF NOT EXISTS idx_payments_status  ON payments (status);
        CREATE INDEX IF NOT EXISTS idx_payments_pending ON payments (status, last_checked_at);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid';
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS payment_id UUID REFERENCES payments(id);
      `);
      /* Ledger traceability, 16 Sep 2026.
         Jeffery asked whether every transaction can carry a user id, the
         platform, the service type and the gateway's own id. Three of those
         needed adding, and one needed FIXING:

         subject_id was UUID. MsouWout is Postgres and uses UUIDs, but
         MyPlopPlop, Tikè Lakay and the rest are MongoDB, whose ids are 24-char
         hex ObjectIds - they do not fit a UUID column at all. So the one table
         meant to serve the whole ecosystem could only ever have held rides.
         Widened to text before any real row exists, which is the cheap moment. */
      await client.query(`
        ALTER TABLE payments ALTER COLUMN subject_id TYPE VARCHAR(64) USING subject_id::text;
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS platform VARCHAR(30) NOT NULL DEFAULT 'msouwout';
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS user_id VARCHAR(64);
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
        CREATE INDEX IF NOT EXISTS idx_payments_platform ON payments (platform, subject_type);
        CREATE INDEX IF NOT EXISTS idx_payments_user     ON payments (user_id);
        CREATE INDEX IF NOT EXISTS idx_payments_provref  ON payments (provider_ref);
      `);
      /* Which providers and methods are on. Stored in service_config, the same
         table pricing and the admin password already use, so it is changed from
         an admin screen rather than by editing code and redeploying.
         Seeded once and never overwritten. */
      await client.query(`
        INSERT INTO service_config (key, value)
        VALUES ('payment_providers',
                '{"solutionip":{"enabled":true,"methods":{"moncash":true,"natcash":true,"kashpaw":true,"all":true}}}'::jsonb)
        ON CONFLICT (key) DO NOTHING;
      `);
      /* 🛑 16 Oct 2026: NO default admin password is seeded any more. The old
         seed put a plain-text password in this public file and it was never
         changed. The administrator sets his own through a one-time link
         (routes/adminAccount.js); services/adminAuth.retirePlaintext() wipes
         any plain-text value at boot. */
      await client.query(`UPDATE service_config SET value = '{}'::jsonb
                           WHERE key = 'admin_auth' AND value ? 'password'`);
      /* ═══ SHARED-MOTO EXTRA PASSENGERS ═════════════════════════════════
         Dr Laroche: a moto that picks up a second passenger leaves that
         person uncovered. The booking page has offered "Pasaje anplis
         (+50 HTG)" for months, but the server was never told a second person
         existed - so they paid and were not insured, and DASH received
         nothing for them.

         One row per extra passenger, hanging off the ride. ⛔ ON DELETE
         CASCADE: an extra passenger is part of a ride, never a record in
         their own right, and must not outlive it.

         🔑 coverage_active is written ONLY by the server, and only once the
         ride's payment is confirmed. Jeffery: "Activate their DASH coverage
         only after the server confirms payment." It is a separate column from
         the row existing, because being registered and being covered are two
         different facts and a passenger must never be told the second when
         only the first is true. */
      await client.query(`
        CREATE TABLE IF NOT EXISTS ride_extra_passengers (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          ride_id UUID NOT NULL REFERENCES ride_requests(id) ON DELETE CASCADE,
          name VARCHAR(255) NOT NULL,
          phone VARCHAR(50) NOT NULL,
          phone_key VARCHAR(20),
          fee INTEGER NOT NULL DEFAULT 50,
          dash_fee INTEGER NOT NULL DEFAULT 13,
          driver_fee INTEGER NOT NULL DEFAULT 27,
          msouwout_fee INTEGER NOT NULL DEFAULT 10,
          coverage_active BOOLEAN NOT NULL DEFAULT false,
          coverage_activated_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_extra_pax_ride ON ride_extra_passengers (ride_id);
        CREATE INDEX IF NOT EXISTS idx_extra_pax_phone ON ride_extra_passengers (phone_key);
      `);

      /* ═══ DASH's PARTNER STRUCTURES ═════════════════════════════════════
         Jeffery, 8 Oct, after sending dashhaiti.org/nos-structures:
         "The list in the app is fictif"; then 8 Oct: "I approve a simple
         admin screen so authorized personnel can update clinic availability,
         addresses, and phone numbers without modifying the code."

         Until now the fourteen structures were written into the HTML, which
         meant a clinic closing needed me. An injured passenger is sent to the
         nearest one on this list, so "the list is out of date" is not a
         cosmetic problem.

         🔑 `status` is a word, not a boolean. DASH's own page distinguishes
         "temporarily unavailable for security reasons" from a site that has
         closed for good, and a passenger being directed somewhere needs to
         know which. ⛔ A closed site is never deleted or hidden - it is shown
         greyed, because a structure that silently disappears looks exactly
         like one that never existed.

         🔑 lat/lng are nullable. DASH's page gives addresses, not
         coordinates; the locator falls back to the address when they are
         missing rather than dropping the clinic. Filling them in later is an
         edit, not a migration.                                              */
      await client.query(`
        CREATE TABLE IF NOT EXISTS dash_clinics (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          name VARCHAR(255) NOT NULL,
          address VARCHAR(400) NOT NULL DEFAULT '',
          phones VARCHAR(200) NOT NULL DEFAULT '',
          city VARCHAR(120) NOT NULL DEFAULT '',
          status VARCHAR(20) NOT NULL DEFAULT 'open',
          note VARCHAR(300) NOT NULL DEFAULT '',
          lat DOUBLE PRECISION,
          lng DOUBLE PRECISION,
          sort_order INTEGER NOT NULL DEFAULT 0,
          updated_by VARCHAR(80) NOT NULL DEFAULT '',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_dash_clinics_order ON dash_clinics (sort_order, name);
      `);

      /* The edit key DASH is given, so Dr Laroche can keep the list current
         without the console code that opens the whole of MsouWout.
         ⛔ Only a hash is stored. The key itself is shown once, when it is
         minted, and cannot be read back - the same rule as the instructor
         passwords on HaitiBiznis. */
      await client.query(`
        CREATE TABLE IF NOT EXISTS dash_access_keys (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          label VARCHAR(80) NOT NULL DEFAULT 'clinics',
          key_hash VARCHAR(128) NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          last_used_at TIMESTAMP WITH TIME ZONE,
          revoked_at TIMESTAMP WITH TIME ZONE
        );
        CREATE INDEX IF NOT EXISTS idx_dash_keys_label ON dash_access_keys (label);
      `);

      /* ═══ WHAT WENT WRONG ON SOMEBODY ELSE'S PHONE ══════════════════════
         Jeffery, 11 Oct: "NO MORE SILENT FAILURES. When something goes wrong,
         the system must explain the problem clearly and record enough
         information for you to diagnose it."

         Both of Jennifer's bugs this week were silent. The price never
         appeared and nothing said why; cancel did nothing and nothing said
         why. All either of us had was "it does not work", and I had to
         reconstruct her network conditions to find out.

         This is where the page writes down what actually failed, so the next
         one reaches me without her having to describe it.

         ⛔ WHAT IS DELIBERATELY NOT HERE: no passenger name, no address, no
         GPS position. A diagnostic channel that quietly becomes a tracking
         log is a different product from the one anybody agreed to. The phone
         number is optional and is only ever what the page already had.
         ⛔ Capped and trimmed below: an error loop on one phone must not fill
         the database. */
      await client.query(`
        CREATE TABLE IF NOT EXISTS client_errors (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          where_at VARCHAR(80) NOT NULL DEFAULT '',
          message VARCHAR(500) NOT NULL DEFAULT '',
          detail VARCHAR(2000) NOT NULL DEFAULT '',
          tracking_code VARCHAR(20),
          phone VARCHAR(50),
          platform VARCHAR(30) NOT NULL DEFAULT 'msouwout',
          app_version VARCHAR(40) NOT NULL DEFAULT '',
          user_agent VARCHAR(300) NOT NULL DEFAULT '',
          online BOOLEAN,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_client_errors_at ON client_errors (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_client_errors_where ON client_errors (where_at);
      `);

      /* ═══ WHAT THE SIMULATED RIDES ACTUALLY DID ════════════════════════
         Jeffery, 11 Oct, point 7: "Keep an audit record of simulated rides
         and their results, even when temporary test rides are deleted,
         without including them in real financial reports."

         Right now a test run leaves no trace: every ride is deleted at the
         end, so there is no way to answer "what did you actually run, and
         what happened?" except by taking my word for it. Given the week we
         have had, that is not good enough.

         🔑 A SEPARATE TABLE, ON PURPOSE. It cannot appear in a financial
         report because no money query knows it exists - the isolation is
         structural rather than another WHERE clause somebody must remember.
         It holds no money column at all: what happened, not what it cost. */
      await client.query(`
        CREATE TABLE IF NOT EXISTS test_ride_log (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          ride_id UUID,
          tracking_code VARCHAR(20),
          phone VARCHAR(50),
          ride_type VARCHAR(20),
          final_status VARCHAR(30),
          payment_status VARCHAR(30),
          payment_provider VARCHAR(30),
          driver_phone VARCHAR(50),
          booked_at TIMESTAMP WITH TIME ZONE,
          completed_at TIMESTAMP WITH TIME ZONE,
          archived_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          note VARCHAR(300) NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_test_ride_log_at ON test_ride_log (archived_at DESC);
        CREATE INDEX IF NOT EXISTS idx_test_ride_log_phone ON test_ride_log (phone);
      `);

      /* 5 Nov 2026, Jeffery: "Any approved driver whose OAVCT expires must automatically become unavailable for
         new rides and deliveries until a valid document is uploaded and verified." services/oavctWatch.js */
      await client.query(`
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS oavct_hold_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS oavct_notice VARCHAR(10);
      `);

      /* 5 Nov 2026, Jeffery: "If either server cannot verify the driver's availability, the system must
         refuse a new assignment." ONE row per driver while he holds a MyPlopPlop job (parcel or shop
         delivery). MyPlopPlop must obtain it here BEFORE its accept succeeds; a passenger accept is refused
         while it exists. services/jobLock.js. */
      await client.query(`
        CREATE TABLE IF NOT EXISTS driver_job_locks (
          driver_id UUID PRIMARY KEY REFERENCES drivers(id) ON DELETE CASCADE,
          source VARCHAR(20) NOT NULL DEFAULT 'mpp',
          job_id VARCHAR(64) NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);

      /* ═══ 4-5 Dec 2026 - Jeffery: fares, categories, partners ═════════════════
         Every column is ADDED with a default that reproduces today's behaviour,
         so this migration changes nothing until the console turns something on. */
      await client.query(`
        -- Every pricing change: who, when, old, new ("all changes are recorded").
        CREATE TABLE IF NOT EXISTS pricing_changes (
          id BIGSERIAL PRIMARY KEY,
          field VARCHAR(60) NOT NULL,
          old_value VARCHAR(40),
          new_value VARCHAR(40) NOT NULL,
          changed_by VARCHAR(80) NOT NULL DEFAULT 'unknown',
          source VARCHAR(30) NOT NULL DEFAULT 'admin',
          changed_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_pricing_changes_at ON pricing_changes (changed_at DESC);

        -- What the server priced, kept on the ride so a receipt or a report can show it.
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS ac_requested BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS fare_extras JSONB;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS surge_pct NUMERIC(5,2);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS fare_adjust_pct NUMERIC(5,2);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS ride_category VARCHAR(20);
        -- First-ride promotion: the fare before it, what was taken off, and whose code.
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS discount_amount INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS discount_partner VARCHAR(50);
        ALTER TABLE ride_requests ADD COLUMN IF NOT EXISTS passenger_partner VARCHAR(50);

        -- Vehicle categories a driver is APPROVED for (admin sets it; NULL = by vehicle type).
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS vehicle_categories TEXT[];
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS referral_partner_at TIMESTAMP WITH TIME ZONE;

        -- ONE partner system for every kind of business (car wash, radio, TV, podcast,
        -- digital media, influencer, other). Existing partners keep attribution_months
        -- NULL = no time limit, exactly as they were agreed.
        ALTER TABLE referral_partners ADD COLUMN IF NOT EXISTS partner_type VARCHAR(30) NOT NULL DEFAULT 'business';
        ALTER TABLE referral_partners ADD COLUMN IF NOT EXISTS discount_pct NUMERIC(5,2) NOT NULL DEFAULT 0;
        ALTER TABLE referral_partners ADD COLUMN IF NOT EXISTS attribution_months INTEGER;
        ALTER TABLE referral_partners ADD COLUMN IF NOT EXISTS payout_phone VARCHAR(50);
        ALTER TABLE referral_partners ADD COLUMN IF NOT EXISTS dashboard_token VARCHAR(64);
        ALTER TABLE referral_partners ADD COLUMN IF NOT EXISTS created_by VARCHAR(80);
        ALTER TABLE referral_partners ADD COLUMN IF NOT EXISTS notes VARCHAR(300);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_dash_token ON referral_partners (dashboard_token) WHERE dashboard_token IS NOT NULL;

        -- A PASSENGER linked to a partner, by phone number (so it survives installing the
        -- app). First partner wins; the row is never re-pointed.
        CREATE TABLE IF NOT EXISTS passenger_referrals (
          phone VARCHAR(50) PRIMARY KEY,
          partner_code VARCHAR(50) NOT NULL,
          source VARCHAR(20) NOT NULL DEFAULT 'qr',
          device_id VARCHAR(64),
          discount_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
          discount_ride_id UUID,
          discount_used_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          expires_at TIMESTAMP WITH TIME ZONE
        );
        CREATE INDEX IF NOT EXISTS idx_passenger_ref_partner ON passenger_referrals (partner_code);
        -- One first-ride discount per DEVICE as well as per number.
        CREATE TABLE IF NOT EXISTS promo_devices (
          device_id VARCHAR(64) PRIMARY KEY,
          phone VARCHAR(50) NOT NULL,
          ride_id UUID,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );

        -- A partner commission to the 2nd decimal ("calculated exactly, not rounded per ride").
        ALTER TABLE ride_earnings ADD COLUMN IF NOT EXISTS amount_exact NUMERIC(12,2);

        -- 16 Dec 2026 (Jeffery): which app each driver signs in with, so outdated phones can be found and updated.
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS app_outdated_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS app_version VARCHAR(24);
        ALTER TABLE drivers ADD COLUMN IF NOT EXISTS app_seen_at TIMESTAMP WITH TIME ZONE;

        -- 19 Dec 2026: shared address lookups (routes/geo.js) - the same text gives the same point on every device.
        CREATE TABLE IF NOT EXISTS geo_points (
          q_norm VARCHAR(160) PRIMARY KEY,
          lat DOUBLE PRECISION NOT NULL,
          lng DOUBLE PRECISION NOT NULL,
          label VARCHAR(200),
          source VARCHAR(20),
          hits INTEGER DEFAULT 0,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);

      console.log('Migrations applied (incl. logistics, DASH settlements, referral partners, driver onboarding v2, DASH clinics).');
}

module.exports = { initDatabase };
