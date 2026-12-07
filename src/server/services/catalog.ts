// Farm discovery and inventory management.
import type { InventoryItem, ItemCategory, FulfillmentMode, GeoPoint } from '@/domain/types';
import { asUser, geoJson, many, one } from '../db';
import { invalid, notFound } from '../errors';
import { audit } from '../http';

const FARM_PUBLIC = `f.id, f.owner_id, f.name, f.tagline, f.description, f.address, f.service_radius_miles, f.operating_hours, f.pickup_instructions,
  f.usda_inspection_number, app.farm_meat_verified(f.id) as meat_verified, (f.can_sell_produce and f.suspended_at is null) as can_sell_produce,
  f.fsma_attested_at is not null as fsma_compliant, f.cold_storage_attested_at is not null as cold_storage, f.wps_attested_at is not null as wps_attested,
  f.supports_express, f.supports_batch, f.supports_hybrid_pick, f.payout_commission_rate, f.is_active, ${geoJson('f.location')} as location`;

export function badges(f: { meat_verified: boolean; usda_inspection_number: string | null; fsma_compliant: boolean; supports_hybrid_pick: boolean; cold_storage: boolean }) {
  const b: string[] = [];
  if (f.meat_verified) b.push(`USDA Inspected · ${f.usda_inspection_number}`);
  if (f.fsma_compliant) b.push('FSMA Produce Verified');
  if (f.cold_storage) b.push('Cold-Chain Storage');
  if (f.supports_hybrid_pick) b.push('Pick & Deliver');
  return b;
}

export async function discover(userId: string, q: { lat: number; lng: number; radius_miles: number; category?: ItemCategory; mode?: FulfillmentMode }) {
  return asUser(userId, async (c) => {
    const rows = await many<Record<string, unknown> & { id: string }>(
      c,
      `select ${FARM_PUBLIC}, r.distance_miles
         from app.farms_within_radius($1, $2, $3, $4::item_category, $5::fulfillment_mode) r join farms f on f.id = r.farm_id
        where f.suspended_at is null
        order by r.distance_miles`,
      [q.lat, q.lng, q.radius_miles, q.category ?? null, q.mode ?? null],
    );
    const items = await many<InventoryItem>(c, `select * from inventory_items where farm_id = any($1::uuid[]) and is_available and archived_at is null and stock_quantity > 0 order by name`, [rows.map((r) => r.id)]);
    const ratings = await many<{ target_id: string; avg: number; n: number }>(c, `select target_id, round(avg(rating)::numeric, 1) as avg, count(*)::int n from reviews where target_type = 'farm' and target_id = any($1::uuid[]) group by target_id`, [rows.map((r) => r.id)]);
    return rows.map((f) => {
      const its = items.filter((i) => i.farm_id === f.id && (i.category === 'meat' ? f.meat_verified : f.can_sell_produce));
      const rating = ratings.find((r) => r.target_id === f.id);
      return {
        ...f,
        badges: badges(f as never),
        categories: [...new Set(its.map((i) => i.category))],
        min_prep_minutes: its.length ? Math.min(...its.map((i) => i.prep_lead_minutes)) : null,
        items: its,
        rating: rating ? { average: rating.avg, count: rating.n } : null,
      };
    });
  });
}

export async function farmDetail(userId: string, farmId: string, origin?: GeoPoint) {
  return asUser(userId, async (c) => {
    const f = await one<Record<string, unknown> & { owner_id: string; meat_verified: boolean }>(
      c,
      `select ${FARM_PUBLIC}, case when $2::float8 is null then null else round((st_distance(f.location, st_makepoint($3, $2)::geography) / 1609.344)::numeric, 1) end as distance_miles
         from farms f where f.id = $1`,
      [farmId, origin?.lat ?? null, origin?.lng ?? null],
    );
    if (!f) throw notFound('Farm');
    const isOwner = f.owner_id === userId;
    const items = await many<InventoryItem>(
      c,
      `select * from inventory_items where farm_id = $1 and archived_at is null ${isOwner ? '' : 'and is_available'} order by category, name`,
      [farmId],
    );
    return { ...f, badges: badges(f as never), items: isOwner ? items : items.filter((i) => i.category === 'meat' ? f.meat_verified : f.can_sell_produce !== false), is_owner: isOwner };
  });
}

export interface ItemInput {
  name: string;
  description?: string | null;
  emoji?: string | null;
  category: ItemCategory;
  unit: InventoryItem['unit'];
  unit_price_cents: number;
  is_variable_weight: boolean;
  estimated_weight_lbs?: number | null;
  requires_cold_chain?: boolean;
  prep_lead_minutes: number;
  stock_quantity: number;
  is_available: boolean;
}

export async function saveItem(userId: string, farmId: string, input: ItemInput, itemId: string | undefined, ip: string) {
  if (input.is_variable_weight && !(input.estimated_weight_lbs && input.estimated_weight_lbs > 0)) throw invalid('Variable-weight items need an estimated weight');
  const cold = input.requires_cold_chain ?? ['meat', 'dairy', 'eggs'].includes(input.category);
  const vals = [input.name.trim(), input.description ?? null, input.emoji ?? null, input.category, input.is_variable_weight ? 'lb' : input.unit,
    input.unit_price_cents, input.is_variable_weight, input.is_variable_weight ? input.estimated_weight_lbs : null, cold,
    input.prep_lead_minutes, input.stock_quantity, input.is_available];
  return asUser(userId, async (c) => {
    if (!(await one(c, 'select 1 from farms where id = $1 and owner_id = $2', [farmId, userId]))) throw notFound('Farm');
    const row = itemId
      ? await one(c, `update inventory_items set name=$3, description=$4, emoji=$5, category=$6, unit=$7, unit_price_cents=$8, is_variable_weight=$9,
            estimated_weight_lbs=$10, requires_cold_chain=$11, prep_lead_minutes=$12, stock_quantity=$13, is_available=$14
          where id = $1 and farm_id = $2 and archived_at is null returning *`, [itemId, farmId, ...vals])
      : await one(c, `insert into inventory_items (farm_id, name, description, emoji, category, unit, unit_price_cents, is_variable_weight,
            estimated_weight_lbs, requires_cold_chain, prep_lead_minutes, stock_quantity, is_available) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`, [farmId, ...vals]);
    if (!row) throw notFound('Item');
    await audit(c, userId, itemId ? 'inventory.update' : 'inventory.create', 'inventory_item', (row as { id: string }).id, { is_available: input.is_available }, ip);
    return row;
  });
}

export async function patchItem(userId: string, itemId: string, patch: { is_available?: boolean; stock_quantity?: number; unit_price_cents?: number; archived?: boolean }) {
  return asUser(userId, async (c) => {
    const row = await one(
      c,
      `update inventory_items set is_available = coalesce($2, is_available), stock_quantity = coalesce($3, stock_quantity),
         unit_price_cents = coalesce($4, unit_price_cents), archived_at = case when $5 then now() else archived_at end
       where id = $1 and app.owns_farm(farm_id) returning *`,
      [itemId, patch.is_available ?? null, patch.stock_quantity ?? null, patch.unit_price_cents ?? null, !!patch.archived],
    );
    if (!row) throw notFound('Item');
    return row;
  });
}
