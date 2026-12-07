// Mirrors supabase/migrations/*_init.sql. Money is always integer cents.

export type UserRole = 'customer' | 'farmer' | 'gig_worker' | 'admin';
export type PricingUnit = 'each' | 'lb' | 'oz' | 'crate' | 'dozen';
export type OrderStatus =
  | 'pending'
  | 'preparing'
  | 'ready_for_pickup'
  | 'in_transit'
  | 'delivered'
  | 'cancelled';
export type FulfillmentMode = 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver';
export type ShiftPayType = 'hourly' | 'per_crate';
export type ShiftStatus = 'open' | 'claimed' | 'in_progress' | 'completed' | 'cancelled';
export type ItemCategory = 'meat' | 'produce' | 'dairy' | 'eggs' | 'livestock';
export type VehicleType = 'sedan' | 'suv' | 'pickup_truck' | 'refrigerated_van';
export type TaskType = 'harvest' | 'packing' | 'livestock_prep' | 'hybrid_pick_deliver';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface User {
  id: string;
  email: string;
  phone: string;
  full_name: string;
  role: UserRole;
  stripe_account_id: string | null;
  stripe_customer_id: string | null;
  is_verified: boolean;
  created_at: string;
  default_address?: string;
  default_location?: GeoPoint;
}

export interface Farm {
  id: string;
  owner_id: string;
  name: string;
  tagline: string;
  description: string;
  location: GeoPoint;
  address: string;
  usda_inspection_number: string | null;
  fsma_compliant: boolean;
  payout_commission_rate: number;
  supports_hybrid_pick: boolean;
  is_active: boolean;
}

export interface WorkerProfile {
  user_id: string;
  vehicle_type: VehicleType;
  has_insulated_cooler: boolean;
  cooler_verified_at: string | null;
  farm_labor_approved: boolean;
  current_location: GeoPoint;
  is_online: boolean;
  rating: number;
}

export interface InventoryItem {
  id: string;
  farm_id: string;
  name: string;
  category: ItemCategory;
  unit: PricingUnit;
  unit_price_cents: number;
  is_variable_weight: boolean;
  estimated_weight_lbs: number | null;
  requires_cold_chain: boolean;
  prep_lead_minutes: number;
  stock_quantity: number;
  is_available: boolean;
  emoji?: string;
  harvested_at?: string | null;
  /** Present when the item is one live animal (category 'livestock'). */
  animal?: LiveAnimal | null;
}

export type AnimalSpecies = 'goat' | 'lamb' | 'sheep' | 'cattle' | 'pig' | 'poultry';
export type AnimalStatus = 'available' | 'reserved' | 'in_processing' | 'sold';
export interface LiveAnimal {
  ear_tag: string;
  species: AnimalSpecies;
  breed: string;
  sex: string | null;
  age_months: number | null;
  live_weight_lbs: number;
  dressed_yield_pct: number;
  est_dressed_weight_lbs: number;
  price_basis: 'per_head' | 'per_lb_live';
  price_per_lb_live_cents: number | null;
  photo_upload_id: string | null;
  slaughter_path: 'custom_exempt' | 'usda_plant';
  allows_butcher_delivery: boolean;
  allows_live_pickup: boolean;
  status: AnimalStatus;
  reserved_order_id: string | null;
}

export interface Order {
  id: string;
  customer_id: string;
  farm_id: string;
  driver_id: string | null;
  status: OrderStatus;
  mode: FulfillmentMode;
  delivery_address: string;
  delivery_location: GeoPoint;
  scheduled_window_start: string | null;
  scheduled_window_end: string | null;
  subtotal_cents: number;
  delivery_fee_cents: number;
  service_fee_cents: number;
  tip_cents: number;
  /** Field-pick labor on hybrid orders; paid 100% to the worker. */
  pick_fee_cents: number;
  authorized_amount_cents: number;
  captured_amount_cents: number | null;
  distance_miles: number;
  requires_cold_chain: boolean;
  total_estimated_weight_lbs: number;
  stripe_payment_intent_id: string | null;
  pickup_qr_token: string | null;
  pickup_temperature_f: number | null;
  cooler_photo_url: string | null;
  delivery_photo_url: string | null;
  created_at: string;
  status_history: { status: OrderStatus; at: string }[];
}

export interface OrderItem {
  id: string;
  order_id: string;
  item_id: string;
  quantity: number;
  unit_price_cents: number;
  estimated_weight_lbs: number | null;
  final_weight_lbs: number | null;
  final_line_total_cents: number;
}

export interface FarmShift {
  id: string;
  farm_id: string;
  worker_id: string | null;
  title: string;
  task_type: TaskType;
  pay_type: ShiftPayType;
  rate_cents: number;
  estimated_hours: number;
  estimated_crates: number | null;
  crates_completed: number | null;
  requires_cooler_vehicle: boolean;
  requires_heavy_lifting: boolean;
  wps_confirmed: boolean;
  water_shade_confirmed: boolean;
  start_time: string;
  end_time: string;
  clock_in_at: string | null;
  clock_out_at: string | null;
  status: ShiftStatus;
  total_worker_payout_cents: number | null;
  platform_fee_cents: number | null;
}

export type LedgerKind = 'delivery_fee' | 'tip' | 'farm_wage' | 'farmer_payout' | 'platform';

export interface LedgerEntry {
  id: string;
  user_id: string | null; // null = platform
  kind: LedgerKind;
  amount_cents: number;
  source: { type: 'order' | 'shift'; id: string };
  stripe_transfer_id: string;
  created_at: string;
}
