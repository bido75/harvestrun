// Cancellation fee rules by order stage (deterministic, integer cents). These are HarvestRun's
// default policy; change the constants here, never in the services.
//
// Customer cancels:
//   pending / substitution_pending  -> free; the card hold is released.
//   preparing                       -> 20% of the food subtotal (minimum $3) to the farm for prep and butchering.
//   ready_for_pickup                -> 50% of the food subtotal to the farm (perishables are packed),
//                                      plus 50% of the delivery fee to the worker if one is already assigned.
//   in_transit or later             -> no cancellation; open a dispute after delivery instead.
// Farm or admin cancels: always free for the customer (full release or refund).

export const CANCELLATION = {
  PREPARING_RATE: 0.2,
  PREPARING_MIN_CENTS: 300,
  READY_RATE: 0.5,
  DRIVER_ASSIGNED_DELIVERY_SHARE: 0.5,
} as const;

export interface CancellationFee {
  allowed: boolean;
  fee_cents: number;
  farmer_cents: number;
  worker_cents: number;
  reason: string;
}

export function cancellationFee(o: {
  status: string;
  by: 'customer' | 'farm' | 'admin';
  subtotal_cents: number;
  delivery_fee_cents: number;
  pick_fee_cents?: number;
  driver_assigned: boolean;
}): CancellationFee {
  const none = (reason: string, allowed = true): CancellationFee => ({ allowed, fee_cents: 0, farmer_cents: 0, worker_cents: 0, reason });
  if (!['pending', 'substitution_pending', 'preparing', 'ready_for_pickup'].includes(o.status)) return none('This order can no longer be cancelled', false);
  if (o.by !== 'customer') return none('Cancelled by the farm or HarvestRun: no fee');
  if (o.status === 'pending' || o.status === 'substitution_pending') return none('Cancelled before the farm started: no fee');
  if (o.status === 'preparing') {
    const farmer = Math.min(o.subtotal_cents, Math.max(CANCELLATION.PREPARING_MIN_CENTS, Math.round(o.subtotal_cents * CANCELLATION.PREPARING_RATE)));
    return { allowed: true, fee_cents: farmer, farmer_cents: farmer, worker_cents: 0, reason: 'The farm already started preparing your order' };
  }
  const farmer = Math.round(o.subtotal_cents * CANCELLATION.READY_RATE);
  const worker = o.driver_assigned ? Math.round((o.delivery_fee_cents + (o.pick_fee_cents ?? 0)) * CANCELLATION.DRIVER_ASSIGNED_DELIVERY_SHARE) : 0;
  return { allowed: true, fee_cents: farmer + worker, farmer_cents: farmer, worker_cents: worker, reason: 'Your order was already packed' + (worker ? ' and a driver was on the way' : '') };
}
