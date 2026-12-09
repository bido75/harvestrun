// Shapes returned by the API (kept separate from server code so the client bundle never imports it).
import type { CutSheet } from '@/domain/livestock';
import type { LivestockFulfillment } from '@/domain/pricing';
import type { InventoryItem } from '@/domain/types';

export interface Point { lat: number; lng: number }
export interface Farm {
  id: string; owner_id: string; name: string; tagline: string | null; description: string | null; address: string; location: Point;
  distance_miles: number | null; badges: string[]; meat_verified: boolean; supports_express: boolean; supports_batch: boolean; supports_hybrid_pick: boolean;
  operating_hours: string | null; pickup_instructions: string | null; service_radius_miles: number; items: (InventoryItem & { description?: string | null; archived_at?: string | null })[];
  categories?: string[]; min_prep_minutes?: number | null; rating?: { average: number; count: number } | null; is_owner?: boolean;
}
export interface OrderItem { id: string; item_id: string; name: string; emoji: string | null; unit: string; category: string; quantity: number; unit_price_cents: number;
  is_variable_weight: boolean; estimated_weight_lbs: number | null; final_weight_lbs: number | null; final_line_total_cents: number;
  substitution_status: 'none' | 'proposed' | 'approved' | 'rejected_refunded'; substitution_kind: 'swap' | 'adjust' | 'remove' | null; substitution_note: string | null;
  substitute_name: string | null; substitute_emoji: string | null; proposed_quantity: number | null; proposed_weight_lbs: number | null; proposed_line_total_cents: number | null;
  original_line_total_cents: number | null; substitution_expires_at: string | null;
  /** Live-animal lines. */
  cut_sheet?: CutSheet | null; processing_fee_cents?: number; est_dressed_weight_lbs?: number | null; final_dressed_weight_lbs?: number | null; animal_price_cents?: number | null;
  ear_tag?: string | null; species?: string | null; breed?: string | null; slaughter_path?: 'custom_exempt' | 'usda_plant' | null; live_weight_lbs?: number | null }
export interface BillOfSale { buyer_name: string; buyer_address: string; farm_name: string; ear_tags: string[]; fulfillment: LivestockFulfillment; accepted_at: string; statement: string }
export interface OrderEvent { id: number; type: string; actor_id: string | null; data: Record<string, unknown>; created_at: string }
export interface Order {
  id: string; order_number?: number; customer_id: string; farm_id: string; driver_id: string | null; status: string; mode: 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver';
  delivery_address: string; delivery_location: Point; delivery_notes: string | null; scheduled_window_start: string | null; scheduled_window_end: string | null;
  subtotal_cents: number; delivery_fee_cents: number; pick_fee_cents: number; service_fee_cents: number; tip_cents: number; tax_cents: number; tax_source: 'none' | 'stripe_tax'; cancellation_fee_cents: number;
  authorized_amount_cents: number; captured_amount_cents: number | null; refunded_amount_cents: number; distance_miles: number; distance_source: 'mapbox' | 'estimate';
  eta_minutes: number | null; requires_cold_chain: boolean; total_estimated_weight_lbs: number; pickup_temperature_f: number | null;
  cooler_photo_upload_id: string | null; delivery_photo_upload_id: string | null; claim_expires_at: string | null; claim_acknowledged_at: string | null;
  driver_location: Point | null; driver_location_at: string | null; ready_at: string | null; picked_up_at: string | null; delivered_at: string | null;
  cancelled_at: string | null; cancel_reason: string | null; created_at: string; farm_name: string; farm_address: string; pickup_instructions: string | null;
  farm_location: Point; customer_name: string; driver_name: string | null; pickup_qr_token?: string;
  items?: OrderItem[]; events?: OrderEvent[]; payment?: { provider: string; status: string; amount_authorized_cents: number; amount_captured_cents: number; amount_refunded_cents: number } | null;
  livestock_fulfillment?: LivestockFulfillment | null; requires_livestock_hauler?: boolean; bill_of_sale?: BillOfSale | null;
  package_count?: number | null; farmer_verified_temp_f?: number | null; pickup_crosscheck?: 'ai' | 'manual' | null;
  my_reviews?: { target_type: string; rating: number }[]; viewer?: { is_customer: boolean; is_farmer: boolean; is_driver: boolean };
}
export interface Quote {
  subtotal_cents: number; variable_subtotal_cents: number; delivery_fee_cents: number; pick_fee_cents: number; service_fee_cents: number; tip_cents: number;
  total_cents: number; hold_buffer_cents: number; authorized_amount_cents: number; distance_miles: number; distance_source: 'mapbox' | 'estimate'; eta_minutes: number;
  requires_cold_chain: boolean; delivery_address: string; tax_cents?: number;
  livestock_fulfillment: LivestockFulfillment | null; requires_livestock_hauler: boolean; processing_fee_cents: number; haul_fee_cents: number;
  pricing?: { multiplier: number; is_peak: boolean; peak_window: string | null; breakdown: { scheduleBonus: number; demandBonus: number; weatherBonus: number } | null };
  delivery_options?: DeliveryOption[];
}
export interface DeliveryOption { mode: 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver'; delivery_fee_cents: number; pick_fee_cents?: number; multiplier: number; is_peak: boolean }
export interface Address { id: string; label: string; address: string; gate_notes: string | null; is_default: boolean; location: Point }
export interface Shift {
  id: string; farm_id: string; worker_id: string | null; title: string; description: string | null; task_type: 'harvest' | 'packing' | 'livestock_prep' | 'hybrid_pick_deliver';
  pay_type: 'hourly' | 'per_crate'; rate_cents: number; estimated_hours: number; estimated_crates: number | null; requires_cooler_vehicle: boolean; requires_heavy_lifting: boolean; requires_equipment?: boolean;
  start_time: string; end_time: string; status: string; claim_expires_at: string | null; total_worker_payout_cents: number | null; platform_fee_cents: number | null;
  farm_name: string; farm_address: string; farm_location: Point; worker_name: string | null; miles_away?: number | null; blocked_reason?: string | null; cancel_reason?: string | null;
  timecard?: { clock_in_at: string; clock_in_distance_m: number; clock_out_at: string | null; clock_out_distance_m: number | null; crates_logged: number | null;
    approved_hours: number | null; approved_crates: number | null; approved_at: string | null; adjustment_note: string | null } | null;
}
export interface Wallet {
  pending: number; settled: number; failed: number; payouts_ready: boolean; provider: string; by_kind?: { deliveries: number; shifts: number; tips: number };
  entries: { id: string; kind: string; amount_cents: number; status: string; last_error: string | null; created_at: string; settled_at: string | null; farm_name: string | null; shift_title: string | null; order_id: string | null }[];
}
