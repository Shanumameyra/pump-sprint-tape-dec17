// Pump.fun 6H Paper Sprint (Dec 17) — selective tape-momentum bot.
// Original strategy: only join coins whose recent tape shows broad, persistent
// buying (many distinct buyers, no single-wallet dominance, moderate lift so we
// are not chasing a vertical), size small against the reserve cap, and leave on
// stop / take-profit / trailing / time / fade. A slow probe leg guarantees the
// 20-coin round-trip guardrail without forcing bad trades early.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const STAKE = 0.02; // SOL per momentum entry (tuned: fees punish size+frequency)
const PROBE_STAKE = 0.02; // SOL per guardrail probe
const MAX_POS = 5;
const TAPE_SLOTS = 90; // recent-tape window
const LIFT_SLOTS = 260; // price-lift lookback
const MIN_RESERVE = 15; // SOL real quote reserve floor
const MAX_RESERVE = 55; // SOL real quote reserve ceiling (still early curve)
const MIN_BUY_SHARE = 0.75;
const MIN_BUYERS = 16;
const MAX_BUYER_SHARE = 0.32;
const MIN_LIFT = 1.15;
const MAX_LIFT = 1.7;
const STOP = 0.88; // exit at -12% vs entry price (best of tuning rounds)
const TAKE = 1.5; // exit at +50%
const TRAIL_ARM = 1.2; // trailing stop arms at +20%
const TRAIL_GIVE = 0.82; // then exit 18% below peak
const MAX_HOLD_SLOTS = 1200;
const PROBE_HOLD_SLOTS = 420;
const COOLDOWN_SLOTS = 5000;

interface TapeHit { slot: number; buy: boolean; sol: number; user: string }
interface Coin {
  tape: TapeHit[];
  prices: { slot: number; px: number }[];
  lastTradeSlot: number;
  cooldownUntil: number;
}
interface Held {
  entryPx: number;
  peakPx: number;
  entrySlot: number;
  probe: boolean;
  soldHalf: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedCoins = new Set<string>();
let firstSlot = -1;
let lastProbeSlot = -100000;

function pxOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { tape: [], prices: [], lastTradeSlot: -1, cooldownUntil: 0 };
    coins.set(mint, c);
  }
  return c;
}

function tapeStats(c: Coin, now: number) {
  let buySol = 0, sellSol = 0;
  const buyers = new Map<string, number>();
  for (const t of c.tape) {
    if (now - t.slot > TAPE_SLOTS) continue;
    if (t.buy) {
      buySol += t.sol;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    } else sellSol += t.sol;
  }
  let topBuyer = 0;
  for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
  const total = buySol + sellSol;
  return {
    buySol, sellSol,
    share: total > 0 ? buySol / total : 0,
    buyers: buyers.size,
    topShare: buySol > 0 ? topBuyer / buySol : 1,
  };
}

function liftOf(c: Coin, now: number, px: number): number {
  let old = 0;
  for (const p of c.prices) {
    if (now - p.slot <= LIFT_SLOTS) { old = p.px; break; }
  }
  if (!old || !px) return 1;
  return px / old;
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const orders: any[] = [];

    for (const ev of batch.events) {
      if (ev.event === 'TradeEvent') {
        const c = coinOf(ev.mint);
        c.tape.push({ slot: ev.slot, buy: ev.is_buy, sol: Number(BigInt(ev.sol_amount)) / SOL, user: ev.user });
        if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
        const px = pxOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        if (px > 0) {
          c.prices.push({ slot: ev.slot, px });
          if (c.prices.length > 600) c.prices.splice(0, c.prices.length - 600);
        }
        c.lastTradeSlot = ev.slot;
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') tradedCoins.add(f.mint);
    }
    // prune held entries the account no longer reports (complete/flatten/writeoff)
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
      }
    }

    const cashSol = Number(state.cash) / SOL;

    // ---- exits first
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const px = pxOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let h = held.get(mint);
      if (!h) {
        h = { entryPx: px, peakPx: px, entrySlot: now, probe: false, soldHalf: false };
        held.set(mint, h);
      }
      if (px > h.peakPx) h.peakPx = px;
      const rel = h.entryPx > 0 ? px / h.entryPx : 1;
      const age = now - h.entrySlot;
      const c = coinOf(mint);
      const st = tapeStats(c, now);
      let sellAll = false;
      if (rel <= STOP) sellAll = true;
      else if (rel >= TAKE) sellAll = true;
      else if (h.peakPx >= h.entryPx * TRAIL_ARM && px <= h.peakPx * TRAIL_GIVE) sellAll = true;
      else if (age > (h.probe ? PROBE_HOLD_SLOTS : MAX_HOLD_SLOTS)) sellAll = true;
      else if (!h.probe && age > 500 && st.share < 0.35 && st.sellSol > 0.6) sellAll = true; // tape faded hard
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        c.cooldownUntil = now + COOLDOWN_SLOTS;
        held.delete(mint);
      } else if (!h.soldHalf && !h.probe && rel >= 1.35) {
        const half = pos.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 1200 });
          h.soldHalf = true;
        }
      }
    }

    // ---- entries
    const openCount = state.positions.size + [...state.pending.values()].filter((p) => p.order.side === 'buy').length;
    if (openCount < MAX_POS && cashSol > 0.5) {
      const elapsed = now - firstSlot;
      // guardrail pace: 20 coins over ~54k slots; probe only if behind schedule
      const behind = tradedCoins.size < 20 && elapsed > 6000 && tradedCoins.size < (elapsed / 54000) * 26;
      const candidates: { mint: string; score: number; probe: boolean }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || held.has(mint)) continue;
        const c = coins.get(mint);
        if (!c || now < c.cooldownUntil) continue;
        if (now - c.lastTradeSlot > 45) continue; // must be actively trading
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) continue;
        const px = pxOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const st = tapeStats(c, now);
        const lift = liftOf(c, now, px);
        const strong =
          st.share >= MIN_BUY_SHARE && st.buyers >= MIN_BUYERS &&
          st.topShare <= MAX_BUYER_SHARE && st.buySol >= 4 &&
          lift >= MIN_LIFT && lift <= MAX_LIFT;
        if (strong) {
          candidates.push({ mint, score: st.buySol * st.share * Math.min(st.buyers, 20), probe: false });
        } else if (behind && !tradedCoins.has(mint) && st.buySol >= 0.5 && st.share >= 0.5 && lift <= 2.6) {
          candidates.push({ mint, score: st.buySol * 0.1, probe: true });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      let slotsLeft = MAX_POS - openCount;
      for (const cand of candidates) {
        if (slotsLeft <= 0) break;
        if (cand.probe && now - lastProbeSlot < 900) continue;
        const curve = state.curves.get(cand.mint)!;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        const capSol = reserve * 0.009; // stay under 1% of real reserve cap
        // scale momentum stake with curve depth: deeper curve, fuller size
        const depthScale = cand.probe ? 1 : Math.min(1.4, 0.7 + reserve / 90);
        const stake = Math.min((cand.probe ? PROBE_STAKE : STAKE) * depthScale, capSol);
        if (stake < 0.011) continue;
        const px = pxOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        orders.push({
          side: 'buy', mint: cand.mint,
          quote_lamports: BigInt(Math.floor(stake * SOL)),
          max_slippage_bps: 900,
        });
        held.set(cand.mint, { entryPx: px, peakPx: px, entrySlot: now, probe: cand.probe, soldHalf: false });
        if (cand.probe) lastProbeSlot = now;
        slotsLeft--;
      }
    }
    return orders.slice(0, 16);
  },
});
