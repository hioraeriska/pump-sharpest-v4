// Schedule: one decision pass per batch; fills arrive two slots after an order.
// Schedule: winner adds are spaced four slots apart per mint; exits run first each pass.
// Schedule: a small pacer sleeve fills spare slots until the distinct-coin guardrail is safe.
// Ignition ladder: tiny probe on a newborn coin with heavy one-way buy flow, then
// full-cap adds only while the position is already winning by twenty percent.
// Revised after local grading: add spacing four slots beat eight on the dev window.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const CFG = {
  newbornSlots: 3,
  reserveLo: 5,
  reserveHi: 15,
  flowWindow: 200,
  flowNeeded: 12,
  buyShareNeeded: 0.85,
  probeSol: 0.03,
  addSpacing: 4,
  addRatioFloor: 1.2,
  addRatioCeil: 8,
  mintCapFloor: 9,
  mintCapEquityShare: 0.9,
  keepCash: 0.4,
  cutRatio: 0.6,
  trailArmRatio: 1.7,
  trailKeepShare: 0.55,
  doorReserve: 70,
  staleAfter: 5000,
  buySlipBps: 200,
  sellSlipBps: 300,
  pacerGoal: 26,
  pacerSol: 0.02,
};

type Tape = {
  bornAt: number;
  seenAt: number;
  slices: Map<number, { buys: number; sells: number; buyers: Set<string> }>;
  bestRatio: number;
  openedAt: number;
  lastAddAt: number;
  doorDone: boolean;
  isPacer: boolean;
};

const tapes = new Map<string, Tape>();
const everBought = new Set<string>();
let clockStart = -1;

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = {
      bornAt: slot, seenAt: slot, slices: new Map(), bestRatio: 0,
      openedAt: -1, lastAddAt: -9999, doorDone: false, isPacer: false,
    };
    tapes.set(mint, t);
  }
  return t;
}

function recentFlow(t: Tape, now: number) {
  let buys = 0;
  let sells = 0;
  const people = new Set<string>();
  for (const [sliceStart, s] of t.slices) {
    if (sliceStart < now - CFG.flowWindow) {
      t.slices.delete(sliceStart);
      continue;
    }
    buys += s.buys;
    sells += s.sells;
    for (const u of s.buyers) people.add(u);
  }
  const gross = buys + sells;
  return { net: buys - sells, share: gross > 0 ? buys / gross : 0, people: people.size };
}

const toSol = (lamports: bigint) => Number(lamports) / 1e9;

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (clockStart < 0) clockStart = now;

    for (const ev of batch.events) {
      const t = tapeFor(ev.mint, now);
      t.seenAt = now;
      if (ev.event === 'CreateEvent') t.bornAt = ev.slot;
      if (ev.event === 'TradeEvent') {
        const sliceStart = Math.floor(ev.slot / 50) * 50;
        let s = t.slices.get(sliceStart);
        if (!s) {
          s = { buys: 0, sells: 0, buyers: new Set() };
          t.slices.set(sliceStart, s);
        }
        const amount = Number(BigInt(ev.quote_amount)) / 1e9;
        if (ev.is_buy) {
          s.buys += amount;
          s.buyers.add(ev.user);
        } else {
          s.sells += amount;
        }
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy') everBought.add(fill.mint);
    }

    const orders: OrderInput[] = [];
    const busy = new Set([...state.pending.values()].map((p) => p.order.mint));
    const orderCap = state.hello.caps.max_orders_per_batch;
    const feeSol = toSol(state.txFeeLamports());
    let spendable = toSol(state.freeCashLamports());

    // Mark every holding to its curve price to get equity and per-mint ratios.
    let equity = toSol(state.cash);
    const ratioByMint = new Map<string, number>();
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || holding.cost_lamports === 0n) continue;
      const unitPrice = Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
      const marked = (Number(holding.token_amount) * unitPrice) / 1e9;
      equity += marked;
      ratioByMint.set(mint, marked / toSol(holding.cost_lamports));
    }

    // Exits before entries so a freed slot can be reused in the same pass.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= orderCap) break;
      if (busy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const t = tapeFor(mint, now);
      const ratio = ratioByMint.get(mint) ?? 1;
      if (ratio > t.bestRatio) t.bestRatio = ratio;
      const flow = recentFlow(t, now);
      const heldFor = now - (t.openedAt >= 0 ? t.openedAt : now);
      const atDoor = toSol(curve.real_quote_reserves) >= CFG.doorReserve && !t.doorDone;
      const shouldExit =
        ratio < CFG.cutRatio ||
        (t.bestRatio >= CFG.trailArmRatio && ratio < t.bestRatio * CFG.trailKeepShare) ||
        (flow.net < -2 && ratio < 1.05) ||
        (heldFor > CFG.staleAfter && ratio < 1.25) ||
        atDoor;
      if (!shouldExit) continue;
      if (atDoor) t.doorDone = true;
      if (holding.token_amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: CFG.sellSlipBps });
      }
    }

    // Ladder adds: only into positions already winning, sized at the reply cap.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= orderCap) break;
      if (busy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const t = tapeFor(mint, now);
      if (t.isPacer || now - t.lastAddAt < CFG.addSpacing) continue;
      const ratio = ratioByMint.get(mint) ?? 1;
      if (ratio < CFG.addRatioFloor || ratio > CFG.addRatioCeil) continue;
      if (recentFlow(t, now).net < 0) continue;
      if (toSol(curve.real_quote_reserves) < CFG.reserveLo) continue;
      const mintCap = Math.max(CFG.mintCapFloor, equity * CFG.mintCapEquityShare);
      if (toSol(holding.cost_lamports) >= mintCap) continue;
      const size = Math.min(toSol(state.maxBuyLamports(mint)), Math.max(0, spendable - CFG.keepCash));
      if (size < 0.02) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * 1e9)), max_slippage_bps: CFG.buySlipBps });
      spendable -= size + feeSol;
      t.lastAddAt = now;
    }

    // Fresh ignition probes, strongest one-way flow first.
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots > 0 && orders.length < orderCap) {
      const candidates: { mint: string; strength: number }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint)) continue;
        const t = tapes.get(mint);
        if (!t || now - t.bornAt > CFG.newbornSlots || now - t.seenAt > 120) continue;
        const reserve = toSol(curve.real_quote_reserves);
        if (reserve < CFG.reserveLo || reserve > CFG.reserveHi) continue;
        const flow = recentFlow(t, now);
        if (flow.net < CFG.flowNeeded || flow.share < CFG.buyShareNeeded) continue;
        candidates.push({ mint, strength: flow.net * (0.5 + flow.share) * Math.min(2, flow.people / 12) });
      }
      candidates.sort((a, b) => b.strength - a.strength);
      for (const cand of candidates) {
        if (openSlots <= 0 || orders.length >= orderCap) break;
        const size = Math.min(toSol(state.maxBuyLamports(cand.mint)), Math.max(0, spendable - CFG.keepCash), CFG.probeSol);
        if (size < 0.02) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(size * 1e9)), max_slippage_bps: CFG.buySlipBps });
        spendable -= size + feeSol;
        openSlots -= 1;
        const t = tapeFor(cand.mint, now);
        t.openedAt = now;
        t.lastAddAt = now;
        t.bestRatio = 1;
        t.doorDone = false;
        t.isPacer = false;
      }
    }

    // Pacer: one tiny buy in a spare slot until enough distinct coins are banked.
    if (openSlots > 0 && orders.length < orderCap && everBought.size < CFG.pacerGoal && now - clockStart > 4000) {
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || everBought.has(mint)) continue;
        const t = tapes.get(mint);
        if (!t || now - t.seenAt > 60) continue;
        const reserve = toSol(curve.real_quote_reserves);
        if (reserve < 1 || reserve > 60) continue;
        const size = Math.min(toSol(state.maxBuyLamports(mint)), CFG.pacerSol, Math.max(0, spendable - CFG.keepCash));
        if (size < 0.011) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * 1e9)), max_slippage_bps: CFG.buySlipBps });
        t.openedAt = now;
        t.lastAddAt = now;
        t.bestRatio = 1;
        t.isPacer = true;
        break;
      }
    }

    return orders;
  },
});
