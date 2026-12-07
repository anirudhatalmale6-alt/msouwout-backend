/* ===========================================================================
   The payment service.

   Jeffery, 16 Sep 2026: "I want the payment flow to be designed as part of the
   HaitiBiznis ecosystem, not as a standalone solution for MsouWout."

   So nothing below knows what a ride is. A payment is taken against a SUBJECT
   — a ride today, an order or a ticket tomorrow — and providers are registered
   in one place. Adding Stripe means adding one object to PROVIDERS; it means
   changing nothing else and no database migration.

   Two facts about the gateway shape the whole design, and both were checked
   against the live code rather than assumed:

   1. There is NO webhook. SolutionIP never calls us back. The only way to learn
      a payment succeeded is to ask it. So the server polls, and a passenger who
      closes the app mid-payment still ends up with a ride marked paid.

   2. The browser is never believed. MyPlopPlop's card checkout is a warning:
      it redirects to a fixed Stripe link and then asks a DIFFERENT provider
      whether the money arrived, so a card order there can never be confirmed.
      Here, only a provider's own answer can set a payment to 'paid'.
   =========================================================================== */

const pool = require('../db/pool');

const SOLUTIONIP_URL = process.env.SOLUTIONIP_URL || 'https://plopplop.solutionip.app';
const CLIENT_ID = process.env.SOLUTIONIP_CLIENT_ID || 'pp_1ohu5zz2tcx';

/* The gateway refuses anything under 20 HTG. Worth knowing as a real number:
   it is what makes a genuine end-to-end test cost about 20 gourdes a run
   instead of the price of a ride. */
/* How long a gateway payment link is still worth handing back. Short
   enough that it cannot be expired, long enough to absorb a double tap
   and a slow connection. */
const REUSE_WINDOW_MIN = 10;
const MIN_HTG = 20;
/* Stripe's floor, in gourdes, with a little room above the measured 66 so a
   movement in the exchange rate does not start refusing payments. Overridable
   without a deploy. */
const CARD_MIN_HTG = Number(process.env.CARD_MIN_HTG) || 75;

/* How long to keep asking about a payment nobody finished. Roughly 30 minutes
   at the poll interval below, after which it becomes 'expired' — not 'failed',
   because we genuinely do not know. */
const MAX_ATTEMPTS = 60;
const POLL_EVERY_MS = 30 * 1000;

/* --- providers -----------------------------------------------------------
   Each provider implements create() and verify(). Keep them dumb: they talk to
   their gateway and normalise the answer. They do not touch the database.

   Stripe was deliberately NOT stubbed here, because a provider that exists
   but cannot take money surfaces as a payment option that silently fails. It
   is real now - added 8 Oct with the same restricted key and the same amount
   check that already carry cards on Tike Lakay - and it still offers no
   method at all unless the key is set.
   ------------------------------------------------------------------------- */
const stripe = require('./stripe');

const PROVIDERS = {
  /* ═══ CARDS ════════════════════════════════════════════════════════════
     Jeffery, 8 Oct: "Proceed with integrating Stripe card payments into
     MsouWout. Keep MonCash and NatCash available, and maintain server-side
     payment confirmation before starting any ride."

     The comment below used to say Stripe was deliberately not stubbed because
     a provider that cannot take money is a trap. That was right, and it is
     why this one is real: same service, same restricted key and the same
     amount check already carrying card payments on Tike Lakay.

     🔑 It appears in `methods` only when the key is actually set. With no key
     the card button never reaches the payment screen at all, rather than
     appearing and failing - which is the trap the old comment described. */
  stripe: {
    name: 'stripe',
    get methods() { return stripe.configured() ? ['card'] : []; },

    async create({ reference_id, amount, return_url, payer_phone }) {
      /* 🚨 STRIPE HAS ITS OWN MINIMUM, AND IT IS NOT OURS.
         Measured against the live account, not guessed: 20 HTG is refused
         ("20.00 G converts to approximately $0.15"), 50 HTG is refused at
         $0.38, 70 HTG is accepted. Stripe's rule is "at least 50 cents" in
         the settlement currency, so the gourde threshold moves with the
         exchange rate - today it sits near 66.

         MIN_HTG here is 20, which is right for a wallet and wrong for a card.
         Without this check the server would happily create a session and the
         passenger would meet Stripe's own error on the payment page, with no
         idea that MonCash would have worked. Refused here instead, in words
         that tell them what to do. */
      if (amount < CARD_MIN_HTG) {
        return { ok: false,
          error: 'Kat kredi mande omwen ' + CARD_MIN_HTG + ' HTG. Pou yon ti ' +
                 'montan, chwazi MonCash oswa NatCash.',
          raw: { below_card_minimum: true, amount, minimum: CARD_MIN_HTG } };
      }
      const sess = await stripe.createCheckout({
        amount, currency: 'HTG',
        label: 'MsouWout — kous ' + reference_id,
        reference: reference_id,
        successUrl: return_url,
        cancelUrl: return_url,
        metadata: { platform: 'msouwout', phone: String(payer_phone || '') }
      });
      if (!sess.ok) return { ok: false, error: sess.error || 'Stripe refused', raw: sess.raw || {} };
      return { ok: true, payment_url: sess.url, provider_ref: sess.id, raw: sess.raw || {} };
    },

    /* 🚨 NEEDS THE SESSION ID AND THE AMOUNT, which is why verify() is now
       given the whole payment row rather than just our reference. Stripe
       cannot be asked "was reference X paid"; it is asked about a session,
       and the answer has to be checked against what we charged. A session
       completed for a different figure is not this ride being paid for. */
    async verify({ provider_ref, amount }) {
      if (!provider_ref) {
        return { ok: false, error: 'no Stripe session recorded for this payment' };
      }
      const out = await stripe.confirmCheckout(provider_ref, amount, 'HTG');
      if (!out.ok) return { ok: false, error: out.error || 'Stripe unreachable', raw: out.raw || {} };
      if (out.stripe_paid && !out.amount_matches) {
        /* ⛔ NOT an error and NOT a payment. Left pending and logged loudly,
           exactly as the ticket flow does, so a wrong amount can never start
           a ride. */
        console.error('[STRIPE] ' + provider_ref + ' was paid for ' + out.amount_total +
          ' ' + out.currency + ' but we charged ' + amount + ' HTG. NOT marking it paid.');
        return { ok: true, paid: false, provider_ref,
                 raw: Object.assign({ amount_mismatch: true }, out.raw || {}) };
      }
      return { ok: true, paid: out.paid, provider_ref: out.payment_intent || provider_ref,
               amount: out.amount_total, method: 'card', raw: out.raw || {} };
    }
  },

  solutionip: {
    name: 'solutionip',
    /* Named as the gateway names them. 'all' lets the payer choose on the
       gateway's own page.

       🚨 25 Sep: KashPaw removed on Jeffery's instruction. It is also the right
       call for a second reason he may not know - the gateway's WITHDRAWAL
       endpoint only pays out to moncash or natcash, so a driver paid through
       KashPaw could be collected from and never paid.

       ⚠️ 'carte' (Square) exists at the gateway and is NOT enabled here. It
       converts the amount to USD at their rate and takes the payment on a
       Square page, which is a different product from a Haitian wallet. It gets
       switched on when Jeffery says so, not because it is available. */
    methods: ['moncash', 'natcash', 'all'],

    async create({ reference_id, amount, method, return_url }) {
      const r = await fetch(`${SOLUTIONIP_URL}/api/paiement-marchand`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: CLIENT_ID,
          refference_id: reference_id,   // their spelling, not a typo of ours
          montant: amount,
          payment_method: method,
          /* 🚨 23 Sep: after paying, the passenger was dumped on the gateway's
             own thank-you page - paymplopplop.com, with an advert and a survey
             on it. "We cant have that because its confusing."
             SolutionIP's reply mentioned setting ONE return URL on the account.
             That would have been wrong for us: the SAME client_id serves
             MsouWout, MyPlopPlop, Tike Lakay and 48HoursReady, so one account
             URL sends a ticket buyer to a ride tracking page.
             They take it PER REQUEST as well - haitibiznis-backend has been
             sending return_url on this very endpoint all along. This adapter
             simply never passed it. Omitted, not unsupported. */
          return_url
        })
      });
      const data = await r.json();
      if (data.status !== true) {
        return { ok: false, error: data.message || 'Payment creation refused', raw: data };
      }
      return {
        ok: true,
        payment_url: data.url,
        provider_ref: data.transaction_id || null,
        raw: data
      };
    },

    async verify({ reference_id }) {
      const r = await fetch(`${SOLUTIONIP_URL}/api/paiement-verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: CLIENT_ID, refference_id: reference_id })
      });
      const data = await r.json();
      if (data.status !== true) {
        /* Not the same as "not paid". The gateway could not answer, so we keep
           the payment pending and ask again rather than calling it failed. */
        return { ok: false, error: data.message || 'Verification refused', raw: data };
      }
      return {
        ok: true,
        paid: data.trans_status === 'ok',
        provider_ref: data.id_transaction || null,
        amount: data.montant,
        method: data.method,
        raw: data
      };
    }
  },

  /* ═══ THE SIMULATED GATEWAY ════════════════════════════════════════════
     Jeffery, 9 Oct: "Use simulated transactions and a safe test environment
     to identify problems without requiring us to spend money on every test."

     🔑 THIS IS NOT A STUB THAT SKIPS THE WORK. The whole point is that a test
     payment travels the SAME road as a real one: the same payments row, the
     same reference, the same checkPayment, the same applyToSubject, the same
     ledger call. The only thing that changes is who answers "has it been
     paid" - this object instead of SolutionIP or Stripe. Everything the money
     path does afterwards is exercised for real, which is precisely the part
     my earlier end-to-end runs had to skip.

     ⛔ IT IS NOT IN `methods`, SO NOBODY CAN ASK FOR IT. providerForMethod()
     can never return it and no payment screen can offer it. It is reached
     only by startPayment deciding, from the database, that the ride being
     paid for is a test ride. A real customer has no way to reach this code.

     ⚠️ It reports paid on the FIRST check rather than instantly at creation,
     so the pending → paid transition, the poller and the idempotent claim all
     still happen. A payment that is born paid would prove none of that. */
  simulated: {
    name: 'simulated',
    methods: [],

    async create({ reference_id, amount, method, return_url }) {
      return {
        ok: true,
        /* No gateway page to send anybody to. The return URL is handed back
           unchanged so the browser flow is identical to a real payment. */
        payment_url: return_url || null,
        provider_ref: 'SIM-' + reference_id,
        raw: { simulated: true, amount, method_requested: method,
               note: 'No money moved. See services/testmode.js.' }
      };
    },

    async verify({ reference_id, amount }) {
      return {
        ok: true,
        paid: true,
        provider_ref: 'SIM-' + reference_id,
        amount,
        method: 'simulated',
        raw: { simulated: true, note: 'No money moved.' }
      };
    }
  }
};

function getProvider(name) {
  return PROVIDERS[name] || null;
}

/* --- which providers are switched on -------------------------------------
   Stored in service_config('payment_providers'), not in this file, so a
   provider or a single method can be turned off from an admin screen without
   a code change or a redeploy. Shape:

     { "solutionip": { "enabled": true,
                       "methods": { "moncash": true, "natcash": false, ... } } }

   Cached briefly: this is read on every payment, but switching MonCash off
   during an outage should take effect in seconds, not on the next restart.
   ------------------------------------------------------------------------- */
let cfgCache = null, cfgAt = 0;
const CFG_TTL_MS = 30 * 1000;

async function providerConfig({ fresh } = {}) {
  if (!fresh && cfgCache && (Date.now() - cfgAt) < CFG_TTL_MS) return cfgCache;
  try {
    const q = await pool.query(
      `SELECT value FROM service_config WHERE key = 'payment_providers'`);
    cfgCache = (q.rows[0] && q.rows[0].value) || {};
  } catch (err) {
    /* If the config cannot be read, fall back to "everything registered is on"
       rather than refusing all payments because of a settings lookup. */
    console.error('payment provider config unreadable:', err.message);
    cfgCache = {};
  }
  cfgAt = Date.now();
  return cfgCache;
}

function invalidateProviderConfig() { cfgCache = null; cfgAt = 0; }

function isEnabled(cfg, providerName, method) {
  const c = cfg[providerName];
  if (c === undefined) return true;          // registered but never configured
  if (c.enabled === false) return false;
  if (c.methods && c.methods[method] === false) return false;
  return true;
}

/* Which methods a caller may offer. Asked of the providers AND the config, so
   the apps show exactly what is currently switched on. */
async function availableMethods() {
  const cfg = await providerConfig();
  return Object.values(PROVIDERS).flatMap(p =>
    p.methods
      .filter(m => isEnabled(cfg, p.name, m))
      .map(m => ({ provider: p.name, method: m })));
}

/* Every method this build knows about, on or off. For the admin screen, which
   has to be able to show you a switch for something currently switched off. */
function allMethods() {
  return Object.values(PROVIDERS).flatMap(p =>
    p.methods.map(m => ({ provider: p.name, method: m })));
}

async function providerForMethod(method) {
  const cfg = await providerConfig();
  return Object.values(PROVIDERS).find(
    p => p.methods.includes(method) && isEnabled(cfg, p.name, method)) || null;
}

async function setProviderConfig(next) {
  await pool.query(
    `INSERT INTO service_config (key, value, updated_at)
     VALUES ('payment_providers', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
    [JSON.stringify(next)]);
  invalidateProviderConfig();
  return providerConfig({ fresh: true });
}

/* A reference the gateway will accept and we can find again.
 *
 * The first version of this reused the ride tracking-code shape — a base-36
 * millisecond plus four random characters — and a test generating 3000 of them
 * in one loop produced a duplicate, exactly as the load test did for tracking
 * codes. Inside a single millisecond the timestamp contributes nothing, so all
 * the protection came from those four characters: about 1.7 million
 * combinations, which the birthday bound makes a coin flip well before 3000.
 *
 * reference_id is UNIQUE, so a collision is not a cosmetic problem: the insert
 * throws and the passenger cannot pay. Hence crypto randomness, ten characters
 * of it, AND the retry in startPayment — belt and braces, because this one has
 * already bitten once on this project. */
const crypto = require('crypto');
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';  // no I, L, O, U — read aloud over the phone

function newReference(prefix) {
  const bytes = crypto.randomBytes(10);
  let out = '';
  for (let i = 0; i < 10; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `${prefix || 'MW'}-${out}`;
}

/* --- the operations the rest of the app uses ----------------------------- */

/**
 * Start a payment. Records it BEFORE sending the payer anywhere, so a payment
 * that succeeds while the app is closed is still something we know to ask about.
 */
async function startPayment({ subject_type, subject_id, amount, method, payer_phone,
                              currency, platform, user_id, metadata, return_url,
                              fresh }) {
  const cur = (currency || 'HTG').toUpperCase();
  const amt = Math.ceil(Number(amount));

  if (!Number.isFinite(amt) || amt <= 0) {
    return { ok: false, code: 'bad_amount', error: 'A positive amount is required' };
  }
  if (cur === 'HTG' && amt < MIN_HTG) {
    return { ok: false, code: 'below_minimum',
             error: `The gateway will not take less than ${MIN_HTG} HTG` };
  }
  /* ═══ IS THIS A TEST RIDE? ═════════════════════════════════════════════
     🔑 ASKED OF THE DATABASE, NEVER OF THE CALLER. Nothing in the request can
     make a payment simulated; the only thing that can is the ride already
     being flagged, which happened at booking time from a telephone number in
     a reserved block that cannot be dialled. So a real customer cannot get a
     free ride, and a mistake in the browser cannot produce one either.
     See services/testmode.js and the note on is_test in db/init.js. */
  let isTest = false;
  if (subject_type === 'ride' && subject_id) {
    try {
      const t = await pool.query(
        'SELECT COALESCE(is_test,false) AS t FROM ride_requests WHERE id = $1',
        [String(subject_id)]);
      isTest = !!(t.rows[0] && t.rows[0].t);
    } catch (e) {
      /* ⛔ FAIL CLOSED. If we cannot tell, it is a real payment. The wrong
         way round would be settling a real fare with nothing. */
      isTest = false;
    }
  }

  const provider = isTest ? PROVIDERS.simulated : await providerForMethod(method);
  if (!provider) {
    const on = (await availableMethods()).map(m => m.method);
    const known = allMethods().some(m => m.method === method);
    return known
      ? { ok: false, code: 'method_disabled',
          error: `${method} is switched off. Available: ${on.join(', ') || 'none'}` }
      : { ok: false, code: 'bad_method',
          error: `Unknown payment method. Available: ${on.join(', ') || 'none'}` };
  }

  /* Tapping Pay twice must not start two payments.
   *
   * Without this, a passenger on a slow connection who taps again gets a
   * SECOND gateway transaction for the same ride - two payment pages, and a
   * real chance of paying twice. If there is already a live attempt for the
   * same subject at the same amount and method, hand back that one.
   *
   * 🚨 28 Sep - THIS IS WHY "SHE IS NOT ABLE TO PAY".
   * I wrote here that this was "deliberately NOT keyed on time: a payment page
   * opened four minutes ago is still the page the passenger is looking at."
   * That reasoning is right for four minutes and WRONG for four hours. A
   * MonCash token EXPIRES. The row stays 'pending' for ever - nobody finished
   * it, so nothing ever moves it - so every later tap handed the passenger the
   * SAME long-dead gateway link and a page that would not take her money.
   * Jennifer's ride had a pending attempt on it from the day before.
   *
   * So the window is bounded. Inside it, reuse still does its real job of
   * stopping a double tap becoming two transactions. Outside it, she gets a
   * fresh token, because an expired link is not "the page she is looking at" -
   * it is a dead end that looks exactly like a broken product. */
  /* 🚨🚨 3 Oct, Jennifer on the NatCash page: "when she taps next she gets an
     error message", over and over. The reuse window is TEN MINUTES, and a
     wallet transaction can die long before that - it is spent the moment it is
     attempted. So her first attempt failed, and every retry inside the window
     handed her back THE SAME DEAD TRANSACTION. The retry could never work.

     `fresh` is how the app says "she has seen this page fail, give her a new
     one". ⛔ It is NOT a way around the double-charge guard: before abandoning
     the old attempt we ASK THE GATEWAY whether it was in fact paid, and if it
     was we return that instead of taking her money twice. */
  if (subject_id) {
    const live = await pool.query(
      `SELECT * FROM payments
        WHERE subject_type = $1 AND subject_id = $2
          AND status = 'pending' AND amount = $3 AND method = $4
          AND payment_url IS NOT NULL
          AND created_at > NOW() - make_interval(mins => $5)
        ORDER BY created_at DESC LIMIT 1`,
      [subject_type || 'ride', String(subject_id), amt, method, REUSE_WINDOW_MIN]);
    if (live.rows.length) {
      const old = live.rows[0];
      if (!fresh) return { ok: true, payment: old, reused: true };

      /* She asked for a new page. Settle the old one first. */
      /* 16 Oct 2026: through checkPayment - the ONE place that may say
         "paid" - so the amount is checked and the RIDE is marked paid too.
         This used to set the payment row to paid by itself: the ride stayed
         "unpaid" and she was asked to pay a second time. */
      let settled = null;
      try { settled = await checkPayment(old); } catch (e) { settled = null; }
      if (settled && settled.ok && settled.payment && settled.payment.status === 'paid') {
        return { ok: true, payment: settled.payment, reused: true, already_paid: true };
      }
      /* Not paid. Take the LINK away so it can never be handed to her again,
         and fall through to a genuinely new transaction.

         ⛔ The row deliberately STAYS 'pending'. The poller below only watches
         pending rows, so marking this 'abandoned' would mean that if she did
         go back and pay the old link after all, nothing would ever notice and
         she would be charged without being credited. Clearing payment_url is
         enough: the reuse query above requires it to be present. */
      await pool.query(
        `UPDATE payments SET payment_url=NULL, updated_at=NOW() WHERE id=$1`,
        [old.id]);
    }
  }

  /* reference_id is UNIQUE. Even with crypto randomness, the right response to
     a collision is to take another reference rather than to fail the payment —
     23505 is Postgres's unique-violation code. */
  let payment = null, reference_id = null;
  for (let attempt = 0; attempt < 5 && !payment; attempt++) {
    reference_id = newReference('MW');
    try {
      const ins = await pool.query(
        `INSERT INTO payments (provider, reference_id, subject_type, subject_id,
                               amount, currency, method, status, payer_phone,
                               platform, user_id, metadata, is_test)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11::jsonb,$12)
         RETURNING *`,
        [provider.name, reference_id, subject_type || 'ride',
         subject_id ? String(subject_id) : null,
         amt, cur, method, payer_phone || null,
         platform || 'msouwout', user_id || null,
         JSON.stringify(metadata || {}),
         /* Marked on the payment row too, so a simulated settlement stays
            distinguishable from a real one long after the ride is gone. */
         isTest]
      );
      payment = ins.rows[0];
    } catch (err) {
      if (err && err.code === '23505') continue;
      throw err;
    }
  }
  if (!payment) {
    return { ok: false, code: 'reference_collision',
             error: 'Could not allocate a payment reference' };
  }

  let created;
  try {
    created = await provider.create({ reference_id, amount: amt, method, return_url });
  } catch (err) {
    await pool.query(
      `UPDATE payments SET status='failed', last_response=$2, updated_at=NOW() WHERE id=$1`,
      [payment.id, JSON.stringify({ error: String(err && err.message || err) })]
    );
    return { ok: false, code: 'provider_unreachable', error: 'Payment service unavailable' };
  }

  if (!created.ok) {
    await pool.query(
      `UPDATE payments SET status='failed', last_response=$2, updated_at=NOW() WHERE id=$1`,
      [payment.id, JSON.stringify(created.raw || {})]
    );
    return { ok: false, code: 'provider_refused', error: created.error };
  }

  const upd = await pool.query(
    `UPDATE payments
        SET payment_url=$2, provider_ref=$3, last_response=$4, updated_at=NOW()
      WHERE id=$1 RETURNING *`,
    [payment.id, created.payment_url, created.provider_ref,
     JSON.stringify(created.raw || {})]
  );

  return { ok: true, payment: upd.rows[0] };
}

/* ═══ 7 Dec 2026 - Jennifer's ride MW-CJ7YVWU: "the moncash payment wont go through" ═══
   A MonCash attempt that was never finished left the RIDE at payment_status 'pending' for good: the
   payment row went to 'expired' after 30 min, but nothing told the ride, so the tracking page kept
   saying "N ap tcheke peman an… Pa peye yon dezyèm fwa" with no button - she could not try again.
   Now the ride is handed back ('unpaid' -> the page offers MonCash/NatCash again):
     - when its attempt ends 'expired' or 'failed', and
     - as soon as MonCash's own link is dead: the gateway's MonCash token lives 10 minutes, so once
       SolutionIP still answers "not paid" 12 minutes after the link was made, that link can no longer
       be paid. The attempt itself is still checked to the end; if it ever does go through, it is
       applied as before.
   Only the ride whose CURRENT attempt is this one is touched (payment_id), never a newer attempt. */
const LINK_DEAD_MIN = 12;
async function releaseRide(payment, why) {
  if (!payment || payment.subject_type !== 'ride' || !payment.subject_id) return 0;
  const r = await pool.query(
    `UPDATE ride_requests SET payment_status='unpaid', updated_at=NOW()
      WHERE id::text=$1 AND payment_status='pending' AND payment_id::text=$2`,
    [String(payment.subject_id), String(payment.id)]);
  if (r.rowCount) console.log('[PAYMENT] ' + payment.reference_id + ' not completed (' + why + ') - ride handed back so the passenger can pay again');
  return r.rowCount;
}
/* rides stuck on an attempt that already ended (e.g. before this fix) */
async function healStuckRides() {
  const r = await pool.query(
    `UPDATE ride_requests r SET payment_status='unpaid', updated_at=NOW()
       FROM payments p
      WHERE r.payment_status='pending' AND r.payment_id::text = p.id::text
        AND p.status IN ('expired','failed')
      RETURNING r.tracking_code`);
  if (r.rowCount) console.log('[PAYMENT] handed back ' + r.rowCount + ' ride(s) stuck on an ended attempt: ' + r.rows.map(x => x.tracking_code).join(', '));
  return r.rowCount;
}

/**
 * Ask the provider about one payment and record the answer.
 * This is the ONLY function that may set a payment to 'paid'.
 */
async function checkPayment(payment) {
  const provider = getProvider(payment.provider);
  if (!provider) return { ok: false, error: `No provider named ${payment.provider}` };

  let res;
  try {
    /* The whole row, not just the reference. SolutionIP reads only
       reference_id and ignores the rest; Stripe needs the session id it gave
       us and the amount we charged. */
    res = await provider.verify({ reference_id: payment.reference_id,
                                  provider_ref: payment.provider_ref,
                                  amount: payment.amount });
  } catch (err) {
    res = { ok: false, error: String(err && err.message || err), raw: {} };
  }

  const attempts = payment.attempts + 1;

  /* Could not get an answer: count the attempt, keep it pending, try later.
     Only give up once, and say 'expired' rather than 'failed' — we do not
     actually know that the passenger did not pay. */
  if (!res.ok) {
    const status = attempts >= MAX_ATTEMPTS ? 'expired' : 'pending';
    const out = await pool.query(
      `UPDATE payments SET attempts=$2, last_checked_at=NOW(), status=$3,
              last_response=$4, updated_at=NOW()
         WHERE id=$1 RETURNING *`,
      [payment.id, attempts, status, JSON.stringify(res.raw || { error: res.error })]
    );
    if (status === 'expired') await releaseRide(out.rows[0], 'expired');
    return { ok: true, payment: out.rows[0], changed: status !== payment.status };
  }

  /* 🛑 16 Oct 2026: SolutionIP's "ok" was taken without looking at HOW MUCH
     was paid. The same gateway account serves four platforms and its client id
     is public, so a reference paid with less than we charged must never count
     as paid (on MyPlopPlop a 20 HTG payment once completed a 50,000 HTG
     top-up). Less than we charged, or no readable amount: it stays unpaid and
     is logged loudly for a person to look at. (Stripe checks its own amount;
     the simulated gateway reports exactly what we charged.) */
  if (res.paid && payment.provider === 'solutionip') {
    const got = Number(res.amount);
    if (!(Number.isFinite(got) && got + 0.5 >= Number(payment.amount))) {
      console.error('[PAYMENT AMOUNT MISMATCH] ' + payment.reference_id + ': gateway says ' + res.amount +
        ', we charged ' + payment.amount + ' - NOT marked paid');
      const out = await pool.query(
        `UPDATE payments SET attempts=$2, last_checked_at=NOW(), last_response=$3, updated_at=NOW()
           WHERE id=$1 RETURNING *`,
        [payment.id, attempts, JSON.stringify(Object.assign({ amount_mismatch: true, charged: payment.amount }, res.raw || {}))]
      );
      return { ok: true, payment: out.rows[0], changed: false, amount_mismatch: true };
    }
  }

  if (res.paid) {
    /* 16 Oct 2026: "paid" happens ONCE per payment. Two checks at the same
       moment (poller + passenger's return) used to both run applyToSubject. */
    const out = await pool.query(
      `UPDATE payments SET status='paid', paid_at=COALESCE(paid_at, NOW()),
              provider_ref=COALESCE($3, provider_ref), attempts=$2,
              last_checked_at=NOW(), last_response=$4, updated_at=NOW()
         WHERE id=$1 AND status <> 'paid' RETURNING *`,
      [payment.id, attempts, res.provider_ref, JSON.stringify(res.raw || {})]
    );
    if (!out.rows.length) {
      const cur = await pool.query('SELECT * FROM payments WHERE id=$1', [payment.id]);
      return { ok: true, payment: cur.rows[0], changed: false };
    }
    const paid = out.rows[0];
    await applyToSubject(paid);
    return { ok: true, payment: paid, changed: true };
  }

  const status = attempts >= MAX_ATTEMPTS ? 'expired' : 'pending';
  const out = await pool.query(
    `UPDATE payments SET attempts=$2, last_checked_at=NOW(), status=$3,
            last_response=$4, updated_at=NOW()
       WHERE id=$1 RETURNING *`,
    [payment.id, attempts, status, JSON.stringify(res.raw || {})]
  );
  if (status === 'expired') await releaseRide(out.rows[0], 'expired');
  else if (payment.provider === 'solutionip' && payment.created_at &&
           Date.now() - new Date(payment.created_at).getTime() > LINK_DEAD_MIN * 60000) {
    await releaseRide(out.rows[0], 'MonCash link dead after ' + LINK_DEAD_MIN + ' min');
  }
  return { ok: true, payment: out.rows[0], changed: status !== payment.status };
}

/**
 * Tell whatever was being paid for that it has been paid.
 *
 * Kept separate from checkPayment so that the day a ticket or a shop order is
 * paid through this same service, only this function grows a branch — and so
 * that Stage 2 has exactly one place to also write the central ledger entry.
 */
async function applyToSubject(payment) {
  if (payment.status !== 'paid' || !payment.subject_id) return;

  if (payment.subject_type === 'ride') {
    /* 🛑 16 Oct 2026 - ONE RIDE, ONE PAYMENT. Jeffery: "partial payments,
       duplicate payment confirmations, payment retries, and canceled
       transactions". The ride is marked paid by ONE conditional update. A
       second, different payment for a ride already paid (an old link paid
       after a new one) is recorded as OWED BACK in full; a payment that lands
       on a ride already cancelled or expired is owed back too, and earns
       nobody anything. Nothing here sends money - it is written down so a
       person settles it (SolutionIP cannot refund). */
    const won = await pool.query(
      `UPDATE ride_requests
          SET payment_status='paid', payment_id=$2,
              payment_method=$3, updated_at=NOW()
        WHERE id=$1 AND (payment_status IS DISTINCT FROM 'paid' OR payment_id = $2)
      RETURNING status`,
      [payment.subject_id, payment.id, payment.method]
    );
    if (!won.rows.length) {
      await pool.query(
        `UPDATE ride_requests
            SET refund_due = COALESCE(refund_due, 0) + $2, refund_status = 'owed',
                refund_note = TRIM(COALESCE(refund_note, '') || ' ' || $3), updated_at = NOW()
          WHERE id = $1`,
        [payment.subject_id, Math.round(Number(payment.amount) || 0),
         'Duplicate payment ' + payment.reference_id + ' (' + payment.amount + ' HTG) - owed back.']);
      console.error('[PAYMENT DUPLICATE] ' + payment.reference_id + ' paid a ride that was already paid - ' +
        payment.amount + ' HTG recorded as owed back');
      return;
    }
    const rideStatus = String(won.rows[0].status || '').toLowerCase();
    if (rideStatus === 'cancelled' || rideStatus === 'expired' || rideStatus === 'no_driver') {
      await pool.query(
        `UPDATE ride_requests
            SET refund_due = GREATEST(COALESCE(refund_due, 0), $2), refund_status = 'owed',
                refund_note = TRIM(COALESCE(refund_note, '') || ' ' || $3), updated_at = NOW()
          WHERE id = $1 AND COALESCE(refund_status, '') <> 'refunded'`,
        [payment.subject_id, Math.round(Number(payment.amount) || 0),
         'Paid after the ride was ' + rideStatus + ' (' + payment.reference_id + ') - owed back.']);
      console.error('[PAYMENT LATE] ' + payment.reference_id + ' arrived after the ride was ' + rideStatus +
        ' - ' + payment.amount + ' HTG recorded as owed back');
      return;
    }

    /* ═══ THE EXTRA PASSENGERS ARE NOW COVERED, AND NOT BEFORE ═══════════
       Jeffery, 8 Oct: "Activate their DASH coverage only after the server
       confirms payment."

       This is that moment, and it is the ONLY one: the gateway has told us
       the money arrived. Being registered on the ride and being covered are
       two different facts, which is why coverage_active is its own column and
       why only this line may set it.

       ⛔ AWAITED, unlike the ledger call below. splitFor() counts the
       passengers whose coverage is active, so if this had not finished first
       the ride would be recorded with DASH owed nothing for them, and the
       unique constraint on (ride_id, recipient_type) would make that wrong
       figure permanent. */
    try {
      const cov = await pool.query(
        `UPDATE ride_extra_passengers
            SET coverage_active = true, coverage_activated_at = NOW()
          WHERE ride_id = $1 AND coverage_active = false
        RETURNING id`, [payment.subject_id]);
      if (cov.rows.length) {
        console.warn(`[DASH] coverage activated for ${cov.rows.length} extra ` +
                     `passenger(s) on ride ${payment.subject_id}`);
      }
    } catch (e) {
      console.error('[DASH] could not activate extra-passenger coverage:', e.message);
    }

    /* 🚨 A ride earns only when it is BOTH completed and paid, and those two
       facts arrive from different places: the driver presses Fini, and this
       poller hears back from the gateway. recordForRide used to be called from
       completion ALONE - so if the money confirmed AFTER the ride finished,
       the entitlement was never written and nothing retried it until the next
       server restart.

       Calling it here too means it runs on whichever of the two happens LAST,
       which is the only moment the condition can actually become true. Safe to
       run twice: (ride_id, recipient_type) is unique, and on a ride that is
       not finished yet this records nothing and returns.

       Not awaited, and swallowed: a ledger fault must never turn a successful
       payment into an error the passenger sees. */
    require('./earnings').recordForRide(payment.subject_id)
      .then(out => { if (out && out.recorded) {
        console.warn(`[EARNINGS] recorded ${out.recorded} entitlement(s) on payment for ${out.ride}`); } })
      .catch(e => console.error('[EARNINGS] could not record after payment:', e.message));
  }
  /* Stage 2: mirror into the HaitiBiznis Transaction ledger here, with
     subject_type/subject_id as the reference back. One place, not many. */
}

/** Find a payment by our reference or by what it was paid for. */
async function getPayment({ reference_id, id }) {
  const q = reference_id
    ? await pool.query('SELECT * FROM payments WHERE reference_id=$1', [reference_id])
    : await pool.query('SELECT * FROM payments WHERE id=$1', [id]);
  return q.rows[0] || null;
}

/* Newest payments, optionally narrowed. Parameterised, never interpolated -
   these filters come straight off a query string. */
async function recentPayments({ limit = 20, subject_type = null, platform = null } = {}) {
  const where = [];
  const args = [];
  if (subject_type) { args.push(subject_type); where.push(`subject_type = $${args.length}`); }
  if (platform)     { args.push(platform);     where.push(`platform = $${args.length}`); }
  args.push(Math.min(Number(limit) || 20, 100));
  const q = await pool.query(
    `SELECT * FROM payments
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at DESC LIMIT $${args.length}`, args);
  return q.rows;
}

async function paymentsForSubject(subject_type, subject_id) {
  const q = await pool.query(
    `SELECT * FROM payments WHERE subject_type=$1 AND subject_id=$2
      ORDER BY created_at DESC`, [subject_type, String(subject_id)]);
  return q.rows;
}

/**
 * The poller. Started once by the server.
 *
 * Without this, the whole thing depends on the passenger returning to the app
 * with the page still open — which, on a Haitian phone on mobile data, is the
 * case we should expect to fail rather than the one we should design for.
 */
let timer = null;
function startPoller({ everyMs } = {}) {
  if (timer) return timer;
  const interval = everyMs || POLL_EVERY_MS;

  /* once at start (rides already stuck), then on every tick */
  healStuckRides().catch((e) => console.error('heal stuck rides failed:', e.message));
  timer = setInterval(async () => {
    try {
      await healStuckRides().catch((e) => console.error('heal stuck rides failed:', e.message));
      const due = await pool.query(
        `SELECT * FROM payments
          WHERE status='pending' AND attempts < $1
          ORDER BY last_checked_at NULLS FIRST
          LIMIT 20`, [MAX_ATTEMPTS]);
      for (const p of due.rows) {
        try { await checkPayment(p); }
        catch (err) { console.error('payment poll failed', p.reference_id, err.message); }
      }
    } catch (err) {
      /* Never let a polling failure take the server down. */
      console.error('payment poller error:', err.message);
    }
  }, interval);

  if (timer.unref) timer.unref();
  return timer;
}

function stopPoller() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = {
  startPayment, checkPayment, getPayment, paymentsForSubject, recentPayments,
  availableMethods, allMethods, providerForMethod, newReference,
  providerConfig, setProviderConfig, invalidateProviderConfig,
  startPoller, stopPoller, healStuckRides, releaseRide,
  /* Exported so the ledger hook inside it can be exercised directly. It is the
     single point where a ride becomes paid, and the ordering it now guards -
     payment landing after completion - is not reachable any other way without
     standing up a fake gateway. */
  applyToSubject,
  MIN_HTG, CARD_MIN_HTG, MAX_ATTEMPTS, PROVIDERS
};
