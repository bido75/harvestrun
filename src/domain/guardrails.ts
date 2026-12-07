// SPEC §4.4 food-safety and legal guardrails. Each returns null when allowed,
// or a human-readable reason when blocked. The SQL migration enforces the same rules.
import type { FarmShift, InventoryItem, Order, OrderStatus, WorkerProfile } from './types';

export const MAX_COLD_CHAIN_TEMP_F = 40;
export const BULK_ORDER_WEIGHT_LBS = 40;
const BULK_VEHICLES = new Set(['suv', 'pickup_truck', 'refrigerated_van']);

export class GuardrailError extends Error {
  constructor(
    message: string,
    public status = 422,
  ) {
    super(message);
  }
}

export function assertAllowed(reason: string | null, status = 422) {
  if (reason) throw new GuardrailError(reason, status);
}

export function canPublishItem(
  item: Pick<InventoryItem, 'category'>,
  farm: { usda_inspection_number: string | null },
): string | null {
  if (item.category === 'meat' && !farm.usda_inspection_number?.trim()) {
    return 'Meat can only be listed for retail with a verified USDA inspection number. Custom-exempt slaughter is for the owner’s household only.';
  }
  return null;
}

export function canClaimOrder(
  order: Pick<Order, 'requires_cold_chain' | 'total_estimated_weight_lbs' | 'mode' | 'driver_id' | 'status'>,
  worker: WorkerProfile,
): string | null {
  if (order.driver_id) return 'Another worker already claimed this delivery.';
  if (!['pending', 'preparing', 'ready_for_pickup'].includes(order.status)) {
    return 'This order is no longer available.';
  }
  if (order.requires_cold_chain && !worker.has_insulated_cooler) {
    return 'Cold-chain order: an insulated cooler with ice packs is required.';
  }
  if (order.total_estimated_weight_lbs > BULK_ORDER_WEIGHT_LBS && !BULK_VEHICLES.has(worker.vehicle_type)) {
    return `Bulk order (over ${BULK_ORDER_WEIGHT_LBS} lbs): an SUV, pickup truck or refrigerated van is required.`;
  }
  if (order.mode === 'hybrid_pick_deliver' && !worker.farm_labor_approved) {
    return 'Pick & Deliver gigs need Farm Labor approval.';
  }
  return null;
}

export function canClaimShift(
  shift: Pick<FarmShift, 'status' | 'requires_cooler_vehicle' | 'worker_id'>,
  worker: WorkerProfile,
): string | null {
  if (shift.status !== 'open' || shift.worker_id) return 'This shift was already claimed.';
  if (!worker.farm_labor_approved) return 'Farm shifts need Farm Labor approval.';
  if (shift.requires_cooler_vehicle && !worker.has_insulated_cooler) {
    return 'This shift needs an insulated cooler vehicle.';
  }
  return null;
}

export function checkColdChainTemp(tempF: number | null | undefined): string | null {
  if (tempF === null || tempF === undefined || Number.isNaN(tempF)) return 'Log the cooler temperature.';
  if (tempF > MAX_COLD_CHAIN_TEMP_F) {
    return `Cooler is ${tempF}°F. It must be at or below ${MAX_COLD_CHAIN_TEMP_F}°F before pickup.`;
  }
  return null;
}

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['preparing', 'ready_for_pickup', 'cancelled'],
  preparing: ['ready_for_pickup', 'cancelled'],
  ready_for_pickup: ['in_transit'],
  in_transit: ['delivered'],
  delivered: [],
  cancelled: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): string | null {
  return TRANSITIONS[from].includes(to) ? null : `Cannot move an order from ${from} to ${to}.`;
}

export const ORDER_STEPS: { status: OrderStatus; label: string }[] = [
  { status: 'pending', label: 'Order & Ownership Confirmed' },
  { status: 'preparing', label: 'Harvesting / Butchering & Weighing' },
  { status: 'ready_for_pickup', label: 'Ready for Pickup (QR Generated)' },
  { status: 'in_transit', label: 'In Transit (≤ 40°F Verified)' },
  { status: 'delivered', label: 'Delivered (Photo Proof)' },
];
