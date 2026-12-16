// Pump.fun 6h paper replay bot: short-horizon momentum rotation.
//
// Idea: bonding-curve coins that are still attracting net buy flow while
// their price climbs tend to keep climbing for a few minutes. We track a
// rolling tape per mint (price samples + signed SOL flow), buy small clips
// into the strongest confirmed uptrends, and exit on a profit target, a
// stop, flow reversal, or a time limit. At most five positions at once,
// each clip sized well under the per-order reserve cap. Deterministic:
// decisions depend only on batch contents, never on wall clock or random.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Mark, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CLIP_SOL = 0.08; // per entry; capital is 10 SOL, max 5 open
const MAX_OPEN = 5;
const MIN_RESERVE_SOL = 1; // skip dust curves: fills and exits get ugly
const LOOKBACK_SLOTS = 300; // ~3 minutes of tape for the trend read
const MIN_TREND = 0.01; // price must be up at least 6% over the lookback
const MAX_TREND = 0.85; // already vertical: chasing usually ends badly
const MIN_NET_FLOW_SOL = 0.05; // net buys over the lookback, in SOL
const MIN_BUYERS = 1; // distinct buyers in the window
const TAKE_PROFIT = 0.22;
const STOP_LOSS = -0.13;
const MAX_HOLD_SLOTS = 2400; // ~16 minutes, then rotate out regardless
const COOLDOWN_SLOTS = 900; // no re-entry into a mint we just left
const SLIPPAGE_BPS = 600;

interface Sample {
  slot: number;
  price: number; // virtual quote per virtual token, scaled
}

interface Flow {
  slot: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
  buy: boolean;
}

interface Tape {
  samples: Sample[];
  flows: Flow[];
  reserveSol: number;
  lastSlot: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  costSol: number;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const cooldownUntil = new Map<string, number>();
const traded = new Set<string>();
let orderSeq = 0;

function priceOf(mark: Mark): number {
  const quote = Number(BigInt(mark.virtual_quote_reserves));
  const token = Number(BigInt(mark.virtual_token_reserves));
  return token > 0 ? quote / token : 0;
}

function tapeFor(mint: string): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = { samples: [], flows: [], reserveSol: 0, lastSlot: 0 };
    tapes.set(mint, tape);
  }
  return tape;
}

function prune(tape: Tape, slot: number): void {
  const floor = slot - LOOKBACK_SLOTS - 60;
  while (tape.samples.length > 2 && tape.samples[0].slot < floor) tape.samples.shift();
  while (tape.flows.length > 0 && tape.flows[0].slot < floor) tape.flows.shift();
}

function trendOf(tape: Tape, slot: number): number | null {
  const now = tape.samples[tape.samples.length - 1];
  if (!now || now.price <= 0) return null;
  let base: Sample | null = null;
  for (const sample of tape.samples) {
    if (sample.slot <= slot - LOOKBACK_SLOTS + 120) base = sample;
    else break;
  }
  if (!base || base.price <= 0 || base.slot > slot - 100) return null;
  return now.price / base.price - 1;
}

function flowOf(tape: Tape, slot: number): { net: number; buyers: number } {
  let net = 0;
  const buyers = new Set<string>();
  for (const flow of tape.flows) {
    if (flow.slot < slot - LOOKBACK_SLOTS) continue;
    net += flow.sol;
    if (flow.buy) buyers.add(flow.user);
  }
  return { net, buyers: buyers.size };
}

function ingest(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const tape = tapeFor(event.mint);
    const sol = Number(BigInt(event.sol_amount)) / LAMPORTS;
    tape.flows.push({
      slot: event.slot,
      sol: event.is_buy ? sol : -sol,
      user: event.user,
      buy: event.is_buy,
    });
    // Marks only cover held/pending mints, so the tape price and reserve
    // for candidates come from each trade's post-trade reserves.
    const vQuote = Number(BigInt(event.virtual_quote_reserves));
    const vToken = Number(BigInt(event.virtual_token_reserves));
    if (vToken > 0 && vQuote > 0) {
      tape.samples.push({ slot: event.slot, price: vQuote / vToken });
    }
    tape.reserveSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
    tape.lastSlot = event.slot;
    prune(tape, batch.slot);
  }
  for (const mark of batch.marks) {
    const tape = tapeFor(mark.mint);
    const price = priceOf(mark);
    if (price > 0) tape.samples.push({ slot: mark.slot, price });
    tape.reserveSol = Number(BigInt(mark.real_quote_reserves)) / LAMPORTS;
    tape.lastSlot = Math.max(tape.lastSlot, mark.slot);
    prune(tape, batch.slot);
  }
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      pendingBuy.delete(fill.mint);
      if (fill.status === 'filled') {
        const tape = tapes.get(fill.mint);
        const last = tape?.samples[tape.samples.length - 1];
        held.set(fill.mint, {
          entrySlot: batch.slot,
          entryPrice: last?.price ?? 0,
          costSol: Number(BigInt(fill.quote_lamports)) / LAMPORTS,
        });
        traded.add(fill.mint);
      }
    } else {
      pendingSell.delete(fill.mint);
      if (fill.status === 'filled') {
        held.delete(fill.mint);
        cooldownUntil.set(fill.mint, batch.slot + COOLDOWN_SLOTS);
      }
    }
  }
  // Reconcile with the account snapshot: drop anything the harness closed.
  const open = new Set(batch.account.positions.map((p) => p.mint));
  for (const mint of [...held.keys()]) {
    if (!open.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
  }
}

function exits(batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const position of batch.account.positions) {
    const mint = position.mint;
    if (pendingSell.has(mint)) continue;
    const info = held.get(mint);
    const tape = tapes.get(mint);
    const last = tape?.samples[tape.samples.length - 1];
    let reason = false;
    if (info && last && info.entryPrice > 0) {
      const move = last.price / info.entryPrice - 1;
      if (move >= TAKE_PROFIT || move <= STOP_LOSS) reason = true;
      if (batch.slot - info.entrySlot >= MAX_HOLD_SLOTS) reason = true;
      if (move > 0.05 && tape && flowOf(tape, batch.slot).net < -0.4) reason = true;
    } else if (!info) {
      reason = true; // unknown position: flatten it, keep the book clean
    }
    if (!reason) continue;
    pendingSell.add(mint);
    orders.push({
      side: 'sell',
      mint,
      token_amount: position.token_amount,
      max_slippage_bps: SLIPPAGE_BPS,
      client_id: `x${++orderSeq}`,
    });
  }
  return orders;
}

function entries(batch: Batch, slotsFree: number): OrderInput[] {
  if (slotsFree <= 0) return [];
  const cashSol = Number(BigInt(batch.account.cash_lamports)) / LAMPORTS;
  if (cashSol < CLIP_SOL + 0.05) return [];
  const scored: Array<{ mint: string; score: number }> = [];
  for (const [mint, tape] of tapes) {
    if (held.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > batch.slot) continue;
    if (tape.reserveSol < MIN_RESERVE_SOL) continue;
    if (batch.slot - tape.lastSlot > 300) continue; // tape went quiet
    const trend = trendOf(tape, batch.slot);
    if (trend === null || trend < MIN_TREND || trend > MAX_TREND) continue;
    const flow = flowOf(tape, batch.slot);
    if (flow.net < MIN_NET_FLOW_SOL || flow.buyers < MIN_BUYERS) continue;
    // Prefer fresh distinct coins until the 20-coin guardrail is covered.
    const freshBonus = traded.has(mint) ? 0 : 0.5;
    scored.push({ mint, score: trend * 2 + Math.min(flow.net, 4) * 0.15 + freshBonus });
  }
  scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  for (const pick of scored.slice(0, slotsFree)) {
    const tape = tapes.get(pick.mint);
    if (!tape) continue;
    // Stay under 100 bps of real reserve with headroom for the latency gap.
    const capSol = tape.reserveSol * 0.008;
    const clip = Math.min(CLIP_SOL, capSol);
    if (clip < 0.011) continue;
    pendingBuy.add(pick.mint);
    orders.push({
      side: 'buy',
      mint: pick.mint,
      quote_lamports: BigInt(Math.floor(clip * LAMPORTS)),
      max_slippage_bps: SLIPPAGE_BPS,
      client_id: `b${++orderSeq}`,
    });
  }
  return orders;
}

await runBot({
  onBatch: (_state, batch: Batch) => {
    ingest(batch);
    const sellOrders = exits(batch);
    const openAfter = batch.account.positions.length - sellOrders.length + pendingBuy.size;
    const buyOrders = entries(batch, MAX_OPEN - openAfter);
    return [...sellOrders, ...buyOrders].slice(0, 16);
  },
});
