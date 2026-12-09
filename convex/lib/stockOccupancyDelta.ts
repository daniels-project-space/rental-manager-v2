export type StockOccupancyWindow = {
  itemId: string;
  start: number;
  end: number;
  quantity: number;
};

type OccupancyChange = [previous: number, proposed: number];

/** Additional stock needed while the original allocation remains held. Inputs
 * are physical pools and half-open UTC windows with turnaround already included. */
export function positiveStockOccupancyDelta(
  previous: readonly StockOccupancyWindow[],
  proposed: readonly StockOccupancyWindow[],
): StockOccupancyWindow[] {
  const pools = new Map<string, Map<number, OccupancyChange>>();
  function record(windows: readonly StockOccupancyWindow[], side: 0 | 1) {
    for (const { itemId, start, end, quantity } of windows) {
      if (typeof itemId !== "string" || !itemId.trim() || !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) || end <= start || !Number.isSafeInteger(quantity) || quantity <= 0) {
        throw Error("Invalid physical stock window.");
      }
      let events = pools.get(itemId);
      if (!events) {
        events = new Map();
        pools.set(itemId, events);
      }
      for (const [at, change] of [[start, quantity], [end, -quantity]]) {
        const event: OccupancyChange = events.get(at) ?? [0, 0];
        event[side] += change;
        if (!Number.isSafeInteger(event[side])) throw Error("Invalid physical stock quantity.");
        events.set(at, event);
      }
    }
  }
  record(previous, 0);
  record(proposed, 1);

  const additional: StockOccupancyWindow[] = [];
  for (const itemId of [...pools.keys()].sort()) {
    const events = pools.get(itemId)!;
    const times = [...events.keys()].sort((left, right) => left - right);
    let previousQuantity = 0;
    let proposedQuantity = 0;
    for (let index = 0; index < times.length - 1; index++) {
      const start = times[index];
      const end = times[index + 1];
      const [previousChange, proposedChange] = events.get(start)!;
      previousQuantity += previousChange;
      proposedQuantity += proposedChange;
      if (!Number.isSafeInteger(previousQuantity) || previousQuantity < 0 ||
          !Number.isSafeInteger(proposedQuantity) || proposedQuantity < 0) {
        throw Error("Invalid physical stock quantity.");
      }
      const quantity = proposedQuantity - previousQuantity;
      if (quantity <= 0) continue;
      const last = additional.at(-1);
      if (last?.itemId === itemId && last.end === start && last.quantity === quantity) last.end = end;
      else additional.push({ itemId, start, end, quantity });
    }
  }
  return additional;
}
