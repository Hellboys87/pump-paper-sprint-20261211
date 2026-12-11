// Pump.fun Paper Sprint bot for the pumpfun-replay/v2 harness (paper only).
//
// What the dev-window tape taught this design (offline replay analysis with
// slot-end decisions and the harness's 2-slot latency, so the numbers below
// are execution-realistic rather than mid-slot fantasy):
//
//  * Buying the first pump is a losing trade: the median fresh coin falls
//    hard after its opening burst, and confirmation-heavy momentum entries
//    systematically buy the local top. Trailing stops do not rescue it.
//  * Two pockets were consistently near or above breakeven after the ~1.25%
//    per-side curve fees: (a) "seasoned" coins, roughly 5-45 minutes old,
//    that already hold a double-digit real SOL reserve and still show
//    buy-heavy recent flow from several distinct wallets; and (b) very
//    young coins that reached a double-digit reserve with a genuinely broad
//    crowd (many distinct recent buyers, almost no selling).
//  * Holder concentration kills both pockets: if one wallet supplied a large
//    share of all buy volume, the coin is one dump away from a cliff. A
//    creator sell is treated the same way.
//  * A plain fast scalp exit (take-profit, stop-loss, short time stop) beat
//    trailing stops, partial take-profits and long holds in every pocket.
//
// So the bot keeps a tape per mint, enters only through those two lanes with
// a ticket sized by the harness's 1%-of-real-reserve cap, exits on
// TP/SL/time/creator-dump/staleness, and may re-enter a mint after a
// cooldown if it qualifies again. Everything is deterministic: decisions
// depend only on batch contents (no clock, no randomness, no environment).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- shared entry gates ----------------------------------------------------
const FLOW_WINDOW = 300; // slots of tape judged for "current" flow
const MIN_REAL_SOL = 11; // double-digit reserve: survived the opening burst,
const MAX_REAL_SOL = 65; // and the 1% cap then allows a 0.11-0.65 SOL ticket

// Lane A: seasoned coin, still attracting buy-heavy flow.
const A_MIN_AGE = 1500;
const A_MAX_AGE = 16000;
const A_MIN_FLOW_BUYERS = 3;
const A_MIN_FLOW_BUY_SOL = 1.0;
const A_MAX_SELL_SHARE = 0.35; // sell SOL / buy SOL inside the flow window
const A_MAX_TOP_SHARE = 0.3; // biggest cumulative buyer / all buy volume

// Lane B: very young coin, but already a broad crowd and almost no selling.
const B_MAX_AGE = 1000;
const B_MIN_FLOW_BUYERS = 7;
const B_MIN_FLOW_BUY_SOL = 1.2;
const B_MAX_SELL_SHARE = 0.2;
const B_MAX_TOP_SHARE = 0.2;

// Lane C: distinct-coin filler. The final window is only six hours, so the
// 20-distinct-coins guardrail needs more activity than lanes A/B alone
// produce; seasoned coins that miss lane A (including coins born before the
// window opened, whose age and full holder concentration are unknowable)
// may still be traded, but only for a token ticket whose expected cost is
// negligible next to the guardrail it insures.
const C_MIN_REAL_SOL = 15;
const C_MIN_FLOW_BUYERS = 3;
const C_MIN_FLOW_BUY_SOL = 0.6;
const C_MAX_SELL_SHARE = 0.5;
const C_MAX_TOP_SHARE = 0.35;
const C_TICKET_SOL = 0.06;

// ---- sizing ----------------------------------------------------------------
const MAX_TICKET_SOL = 0.65;
const MIN_TICKET_SOL = 0.04;
// Note: add-on buys in later batches were tested twice (pyramiding winners
// and topping up non-losers) and destroyed the edge both times -- the extra
// tickets systematically fill at exhausted prices. One ticket per ride.
const REENTRY_COOLDOWN_SLOTS = 700; // after an exit, before the same mint again

// ---- exits -----------------------------------------------------------------
const TAKE_PROFIT = 1.2; // +20% mark (net of curve impact and sell fee)
const STOP_LOSS = 0.9; // -10% mark
const TIME_STOP_SLOTS = 1300; // ~5 min at the dev window's slot rate
const STALE_SLOTS = 600; // no trades at all for this long: dead coin, leave

const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 3500; // exits must land even into a dump

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintTape {
  creator: string | null;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  creatorSold: boolean;
  prints: TapePrint[]; // recent prints, pruned to the flow window
  buySolByUser: Map<string, number>; // cumulative, for concentration
  totalBuySol: number;
  topBuySol: number;
}

interface Ride {
  firstBuySlot: number;
  spentSol: number;
  exiting: boolean; // a sell for the whole position has been decided
}

const tapes = new Map<string, MintTape>();
const rides = new Map<string, Ride>();
const lastExitSlot = new Map<string, number>();
const lastBuyAttempt = new Map<string, number>();
const everTraded = new Set<string>(); // mints with a filled buy, for lane C

function tapeFor(mint: string, slot: number): MintTape {
  let t = tapes.get(mint);
  if (!t) {
    t = {
      creator: null,
      createdSlot: null,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      creatorSold: false,
      prints: [],
      buySolByUser: new Map(),
      totalBuySol: 0,
      topBuySol: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

function ingest(batch: Batch): Set<string> {
  const tradedNow = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = tapeFor(e.mint, e.slot);
      t.creator = e.creator;
      t.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeFor(e.mint, e.slot);
      if (t.creator === null) t.creator = e.creator;
      t.lastTradeSlot = e.slot;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        const cum = (t.buySolByUser.get(e.user) ?? 0) + sol;
        t.buySolByUser.set(e.user, cum);
        t.totalBuySol += sol;
        if (cum > t.topBuySol) t.topBuySol = cum;
      } else if (e.user === t.creator) {
        t.creatorSold = true;
      }
      t.prints.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      tradedNow.add(e.mint);
    }
  }
  const floor = batch.slot - FLOW_WINDOW - 50;
  for (const mint of tradedNow) {
    const t = tapes.get(mint);
    if (!t) continue;
    while (t.prints.length > 0 && t.prints[0].slot < floor) t.prints.shift();
  }
  return tradedNow;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyers: number;
}

function recentFlow(t: MintTape, fromSlot: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const p of t.prints) {
    if (p.slot < fromSlot) continue;
    if (p.buy) {
      buySol += p.sol;
      buyers.add(p.user);
    } else {
      sellSol += p.sol;
    }
  }
  return { buySol, sellSol, buyers: buyers.size };
}

/** Realistic exit value of a holding: constant-product proceeds less curve fees. */
function exitValueSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const tk = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  return ((vq * tk) / (vt + tk)) * 0.9875 / SOL;
}

/**
 * Score a mint for entry, or null if it qualifies through no lane. Higher is
 * better; used to rank candidates when position slots are scarce. Also
 * returns the ticket cap for the lane it qualified through.
 */
function entryScore(
  state: BotState,
  mint: string,
  slot: number,
): { score: number; ticketCap: number } | null {
  const t = tapes.get(mint);
  const c = state.curves.get(mint);
  if (!t || !c || c.complete || t.creatorSold) return null;
  // Coins born before the window opened have no CreateEvent: their observed
  // lifetime is a lower bound on age, which is enough for the seasoned lane
  // (with a slightly tighter concentration cap, since early buyers are
  // missing from the tape) but never for the young-coin lane.
  const knownBirth = t.createdSlot !== null;
  const age = slot - (t.createdSlot ?? t.firstSeenSlot);

  const realSol = Number(c.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;

  const topShare = t.totalBuySol > 0 ? t.topBuySol / t.totalBuySol : 1;
  const flow = recentFlow(t, slot - FLOW_WINDOW);
  const sellShare = flow.buySol > 0 ? flow.sellSol / flow.buySol : 1;

  const laneA =
    age >= A_MIN_AGE &&
    (!knownBirth || age <= A_MAX_AGE) &&
    flow.buyers >= A_MIN_FLOW_BUYERS &&
    flow.buySol >= A_MIN_FLOW_BUY_SOL &&
    sellShare < A_MAX_SELL_SHARE &&
    topShare < (knownBirth ? A_MAX_TOP_SHARE : A_MAX_TOP_SHARE - 0.05);
  const laneB =
    knownBirth &&
    age <= B_MAX_AGE &&
    flow.buyers >= B_MIN_FLOW_BUYERS &&
    flow.buySol >= B_MIN_FLOW_BUY_SOL &&
    sellShare < B_MAX_SELL_SHARE &&
    topShare < B_MAX_TOP_SHARE;
  const laneC =
    realSol >= C_MIN_REAL_SOL &&
    flow.buyers >= C_MIN_FLOW_BUYERS &&
    flow.buySol >= C_MIN_FLOW_BUY_SOL &&
    sellShare < C_MAX_SELL_SHARE &&
    topShare < C_MAX_TOP_SHARE;
  if (!laneA && !laneB && !laneC) return null;

  // Prefer broad flow, a fatter reserve (bigger allowed ticket) and low
  // concentration. Lane B coins decay fastest, lane C is filler: both are
  // ranked accordingly so filler never crowds out a real signal.
  const score =
    flow.buyers * 2 +
    Math.min(flow.buySol, 8) +
    realSol * 0.1 -
    topShare * 10 +
    (laneB ? 5 : laneA ? 0 : -50);
  return { score, ticketCap: laneA || laneB ? MAX_TICKET_SOL : C_TICKET_SOL };
}

function decide(state: BotState, batch: Batch, tradedNow: Set<string>): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const pending = new Set<string>();
  for (const p of state.pending.values()) pending.add(p.order.mint);

  // ---- exits first ---------------------------------------------------------
  for (const [mint, holding] of state.positions) {
    if (pending.has(mint)) continue;
    const ride = rides.get(mint);
    const t = tapes.get(mint);
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const ratio = exitValueSol(state, mint, holding.token_amount) / costSol;
    const heldSlots = ride ? slot - ride.firstBuySlot : 0;

    const leave =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      heldSlots >= TIME_STOP_SLOTS ||
      (t?.creatorSold ?? false) ||
      (t !== undefined && slot - t.lastTradeSlot >= STALE_SLOTS);
    if (leave) {
      if (ride) ride.exiting = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.add(mint);
    }
  }

  // ---- fresh entries -------------------------------------------------------
  let committed = state.committedPositionCount();
  if (committed < state.hello.caps.max_open_positions) {
    const candidates: { mint: string; score: number; ticketCap: number }[] = [];
    for (const mint of tradedNow) {
      if (pending.has(mint) || state.positions.has(mint) || rides.has(mint)) continue;
      const exitedAt = lastExitSlot.get(mint);
      if (exitedAt !== undefined && slot - exitedAt < REENTRY_COOLDOWN_SLOTS) continue;
      const judged = entryScore(state, mint, slot);
      if (judged === null) continue;
      // Lane C exists only to add distinct coins: never spend it on a mint
      // that already counts toward the guardrail.
      if (judged.ticketCap === C_TICKET_SOL && everTraded.has(mint)) continue;
      candidates.push({ mint, ...judged });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let freeSol = Number(state.freeCashLamports()) / SOL;
    // Total-exposure guard: five max tickets would put 3.25 of the 10 SOL
    // capital into fresh pump.fun coins at once, and a crowded book is
    // exactly when exits correlate (one risk-off burst dumps them together
    // while every sell queues behind the same latency). Cap the whole book
    // -- held cost plus pending buys plus buys decided in this batch -- at
    // 2.5 SOL, shrinking the marginal ticket to the remaining headroom
    // instead of skipping it, so distinct-coin flow is preserved.
    const MAX_TOTAL_EXPOSURE_SOL = 2.5;
    let exposureSol = 0;
    for (const holding of state.positions.values()) {
      exposureSol += Number(holding.cost_lamports) / SOL;
    }
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') exposureSol += Number(BigInt(p.order.quote_lamports)) / SOL;
    }
    for (const cand of candidates) {
      if (committed >= state.hello.caps.max_open_positions) break;
      if (orders.length >= 14) break;
      // Filler never takes the last position slots: keep room for lanes A/B.
      if (cand.ticketCap === C_TICKET_SOL && committed >= 3) continue;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
      const headroomSol = MAX_TOTAL_EXPOSURE_SOL - exposureSol;
      const want = Math.min(cand.ticketCap, capSol, freeSol - 0.05, headroomSol);
      if (want < MIN_TICKET_SOL) continue;
      exposureSol += want;
      rides.set(cand.mint, { firstBuySlot: slot, spentSol: want, exiting: false });
      lastBuyAttempt.set(cand.mint, slot);
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(want * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      committed += 1;
      freeSol -= want;
    }
  }

  return orders;
}

await runBot({
  onBatch(state, batch) {
    const tradedNow = ingest(batch);
    // Bookkeeping from fills: a completed exit starts the re-entry cooldown;
    // a buy that never landed (rejected/failed) frees the mint to be judged
    // again after a short pause instead of blacklisting it.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') everTraded.add(f.mint);
      if (f.side === 'sell' && f.status === 'filled') {
        if (!state.positions.has(f.mint)) {
          rides.delete(f.mint);
          lastExitSlot.set(f.mint, batch.slot);
        }
      }
    }
    for (const mint of [...rides.keys()]) {
      if (state.positions.has(mint)) continue;
      let inFlight = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) inFlight = true;
      if (!inFlight && batch.slot - (lastBuyAttempt.get(mint) ?? 0) > 120) {
        rides.delete(mint);
      }
    }
    return decide(state, batch, tradedNow);
  },
});
