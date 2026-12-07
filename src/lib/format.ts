export { formatCents as money } from '@/domain/pricing';

export function timeRange(startIso: string, endIso: string) {
  const fmt = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const s = new Date(startIso);
  const day = s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  return `${day}, ${fmt(s)} – ${fmt(new Date(endIso))}`;
}

export function ago(iso: string) {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  return `${Math.round(mins / 60)}h ago`;
}

export const TASK_LABEL = {
  harvest: 'Harvesting',
  packing: 'Packing',
  livestock_prep: 'Livestock Prep',
  hybrid_pick_deliver: 'Hybrid Pick & Deliver',
} as const;

export const MODE_LABEL = {
  express_delivery: 'On-Demand Express',
  scheduled_batch: 'Neighborhood Batch (4–7 PM)',
  hybrid_pick_deliver: 'Pick & Deliver',
} as const;

export const STATUS_LABEL = {
  pending: 'Pending',
  preparing: 'Preparing',
  ready_for_pickup: 'Ready for pickup',
  in_transit: 'In transit',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
  disputed: 'Under review',
} as const;
