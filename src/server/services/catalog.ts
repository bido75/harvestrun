// Farm discovery and inventory management.
import type { InventoryItem, ItemCategory, FulfillmentMode, GeoPoint } from '@/domain/types';
import { estimatedDressedLbs } from '@/domain/pricing';
import { asUser, geoJson, many, one, type Db } from '../db';
import { conflict, invalid, notFound } from '../errors';
import { assertOwnUpload } from './uploads';
import { audit } from '../http';

const FARM_PUBLIC = `f.id, f.owner_id, f.name, f.tagline, f.description, f.address, f.service_radius_miles, f.operating_hours, f.pickup_instructions,
  f.usda_inspection_number, app.farm_meat_verified(f.id) as meat_verified, (f.can_sell_produce and f.suspended_at is null) as can_sell_produce,
  f.fsma_attested_at is not null as fsma_compliant, f.cold_storage_attested_at is not null as cold_storage, f.wps_attested_at is not null as wps_attested,
  f.supports_express, f.supports_batch, f.supports_hybrid_pick, f.payout_commission_rate, f.is_active, ${geoJson('f.location')} as location`;

/** Inventory rows with the live-animal record (if any) folded in as `animal`. */
const ITEM_SELECT = `select i.*, case when la.item_id is null then null else
    (to_jsonb(la) - 'item_id' - 'farm_id') || jsonb_build_object('est_dressed_weight_lbs', round(la.live_weight_lbs * la.dressed_yield_pct / 100, 1)) end as animal
  from inventory_items i left join livestock_animals la on la.item_id = i.id`;
/** Customers see an animal only while it is still on the pasture and unclaimed. */
const ANIMAL_FOR_SALE = `(la.item_id is null or la.status = 'available')`;

type Row = InventoryItem & { animal: (InventoryItem['animal'] & Record<string, unknown>) | null };
function normalize(rows: Row[]): InventoryItem[] {
  // numeric columns arrive as strings from pg inside jsonb only when cast; keep numbers numbers.
  return rows.map((r) => (r.animal ? { ...r, animal: { ...r.animal, live_weight_lbs: Number(r.animal.live_weight_lbs), dressed_yield_pct: Number(r.animal.dressed_yield_pct), est_dressed_weight_lbs: Number(r.animal.est_dressed_weight_lbs) } } : r));
}

export function badges(f: { meat_verified: boolean; usda_inspection_number: string | null; fsma_compliant: boolean; supports_hybrid_pick: boolean; cold_storage: boolean }, items: Pick<InventoryItem, 'animal'>[] = []) {
  const b: string[] = [];
  if (f.meat_verified) b.push(`USDA Inspected · ${f.usda_inspection_number}`);
  if (items.some((i) => i.animal?.slaughter_path === 'custom_exempt')) b.push('Custom-Exempt Live Animal Eligible');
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
    const items = normalize(await many<Row>(c, `${ITEM_SELECT} where i.farm_id = any($1::uuid[]) and i.is_available and i.archived_at is null and i.stock_quantity > 0 and ${ANIMAL_FOR_SALE} order by i.name`, [rows.map((r) => r.id)]));
    const ratings = await many<{ target_id: string; avg: number; n: number }>(c, `select target_id, round(avg(rating)::numeric, 1) as avg, count(*)::int n from reviews where target_type = 'farm' and target_id = any($1::uuid[]) group by target_id`, [rows.map((r) => r.id)]);
    return rows.map((f) => {
      const its = items.filter((i) => i.farm_id === f.id && (i.category === 'meat' ? f.meat_verified : f.can_sell_produce));
      const rating = ratings.find((r) => r.target_id === f.id);
      return {
        ...f,
        badges: badges(f as never, its),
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
    const items = normalize(await many<Row>(
      c,
      `${ITEM_SELECT} where i.farm_id = $1 and i.archived_at is null ${isOwner ? '' : `and i.is_available and ${ANIMAL_FOR_SALE}`} order by i.category, i.name`,
      [farmId],
    ));
    const visible = isOwner ? items : items.filter((i) => i.category === 'meat' ? f.meat_verified : f.can_sell_produce !== false);
    return { ...f, badges: badges(f as never, visible), items: visible, is_owner: isOwner };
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
  if (input.category === 'livestock') throw invalid('List live animals from the herd manager (ear tag, breed and live weight)');
  if (itemId && (await asUser(userId, (c) => one(c, 'select 1 from livestock_animals where item_id = $1', [itemId])))) throw invalid('Edit live animals from the herd manager');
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

export async function patchItem(userId: string, itemId: string, patch: { is_available?: boolean; stock_quantity?: number; unit_price_cents?: number; archived?: boolean; harvested_now?: boolean }) {
  return asUser(userId, async (c) => {
    const animal = await one<{ status: string; reserved_order_id: string | null }>(c, 'select status, reserved_order_id from livestock_animals where item_id = $1', [itemId]);
    if (animal && (patch.stock_quantity != null || patch.is_available != null)) throw invalid('Use the animal status (Available / Reserved / In processing) instead');
    if (animal?.reserved_order_id && patch.archived) throw conflict('This animal belongs to an open order');
    const row = await one(
      c,
      `update inventory_items set is_available = coalesce($2, is_available), stock_quantity = coalesce($3, stock_quantity),
         unit_price_cents = coalesce($4, unit_price_cents), archived_at = case when $5 then now() else archived_at end,
         harvested_at = case when $6 then now() else harvested_at end, updated_at = now()
       where id = $1 and app.owns_farm(farm_id) returning *`,
      [itemId, patch.is_available ?? null, patch.stock_quantity ?? null, patch.unit_price_cents ?? null, !!patch.archived, !!patch.harvested_now],
    );
    if (!row) throw notFound('Item');
    return row;
  });
}

// ---------------------------------------------------------------------------
// Live herd manager
// ---------------------------------------------------------------------------
export interface AnimalInput {
  ear_tag: string; species: 'goat' | 'lamb' | 'sheep' | 'cattle' | 'pig' | 'poultry'; breed: string; sex?: string | null; age_months?: number | null;
  live_weight_lbs: number; dressed_yield_pct?: number; price_basis: 'per_head' | 'per_lb_live'; price_cents: number; photo_upload_id?: string | null;
  slaughter_path: 'custom_exempt' | 'usda_plant'; allows_butcher_delivery: boolean; allows_live_pickup: boolean; description?: string | null;
}

const SPECIES_EMOJI = { goat: '🐐', lamb: '🐑', sheep: '🐑', cattle: '🐄', pig: '🐖', poultry: '🐓' } as const;

async function animalItem(c: Db, itemId: string) {
  const r = await one<Row>(c, `${ITEM_SELECT} where i.id = $1`, [itemId]);
  if (!r) throw notFound('Animal');
  return normalize([r])[0];
}

/**
 * Create or edit one live animal. It is stored as a 'livestock' inventory item (stock 1, priced per
 * head; a $/lb live-weight price is turned into the head price here) plus its livestock record.
 */
export async function saveAnimal(userId: string, farmId: string, input: AnimalInput, itemId: string | undefined, ip: string) {
  const yieldPct = input.dressed_yield_pct ?? 47;
  const headPrice = input.price_basis === 'per_lb_live' ? Math.round(input.price_cents * input.live_weight_lbs) : input.price_cents;
  const name = `${input.breed.trim()}${input.sex ? ` ${input.sex.trim()}` : ''} · Tag #${input.ear_tag.trim().toUpperCase()}`;
  return asUser(userId, async (c) => {
    if (!(await one(c, 'select 1 from farms where id = $1 and owner_id = $2', [farmId, userId]))) throw notFound('Farm');
    if (input.photo_upload_id) await assertOwnUpload(c, userId, input.photo_upload_id, ['livestock_photo']);
    const dup = await one(c, 'select 1 from livestock_animals where farm_id = $1 and lower(ear_tag) = lower($2) and item_id is distinct from $3::uuid', [farmId, input.ear_tag.trim(), itemId ?? null]);
    if (dup) throw conflict(`Ear tag #${input.ear_tag} is already listed on this farm`);
    let id = itemId;
    if (id) {
      const cur = await one<{ status: string }>(c, 'select status from livestock_animals where item_id = $1 and farm_id = $2', [id, farmId]);
      if (!cur) throw notFound('Animal');
      if (cur.status !== 'available') throw conflict('Only an available animal can be edited');
      await c.query(`update inventory_items set name = $2, description = $3, emoji = $4, unit_price_cents = $5, estimated_weight_lbs = $6, updated_at = now() where id = $1`,
        [id, name, input.description ?? null, SPECIES_EMOJI[input.species], headPrice, input.live_weight_lbs]);
    } else {
      const row = await one<{ id: string }>(c,
        `insert into inventory_items (farm_id, name, description, emoji, category, unit, unit_price_cents, is_variable_weight, estimated_weight_lbs,
            requires_cold_chain, prep_lead_minutes, stock_quantity, is_available)
         values ($1, $2, $3, $4, 'livestock', 'each', $5, false, $6, false, 90, 1, true) returning id`,
        [farmId, name, input.description ?? null, SPECIES_EMOJI[input.species], headPrice, input.live_weight_lbs]);
      id = row!.id;
    }
    await c.query(
      `insert into livestock_animals (item_id, farm_id, ear_tag, species, breed, sex, age_months, live_weight_lbs, dressed_yield_pct, price_basis, price_per_lb_live_cents,
          photo_upload_id, slaughter_path, allows_butcher_delivery, allows_live_pickup)
       values ($1,$2,upper($3),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       on conflict (item_id) do update set ear_tag = excluded.ear_tag, species = excluded.species, breed = excluded.breed, sex = excluded.sex, age_months = excluded.age_months,
          live_weight_lbs = excluded.live_weight_lbs, dressed_yield_pct = excluded.dressed_yield_pct, price_basis = excluded.price_basis, price_per_lb_live_cents = excluded.price_per_lb_live_cents,
          photo_upload_id = coalesce(excluded.photo_upload_id, livestock_animals.photo_upload_id), slaughter_path = excluded.slaughter_path,
          allows_butcher_delivery = excluded.allows_butcher_delivery, allows_live_pickup = excluded.allows_live_pickup, updated_at = now()`,
      [id, farmId, input.ear_tag.trim(), input.species, input.breed.trim(), input.sex?.trim() || null, input.age_months ?? null, input.live_weight_lbs, yieldPct, input.price_basis,
       input.price_basis === 'per_lb_live' ? input.price_cents : null, input.photo_upload_id ?? null, input.slaughter_path, input.allows_butcher_delivery, input.allows_live_pickup]);
    await audit(c, userId, itemId ? 'livestock.update' : 'livestock.create', 'inventory_item', id!, { ear_tag: input.ear_tag, est_dressed_lbs: estimatedDressedLbs(input.live_weight_lbs, yieldPct) }, ip);
    return animalItem(c, id!);
  });
}

/** Farmer's manual toggle. An animal tied to an order moves only with that order (place, prep, ready, cancel). */
export async function setAnimalStatus(userId: string, itemId: string, status: 'available' | 'reserved' | 'in_processing', ip: string) {
  return asUser(userId, async (c) => {
    const a = await one<{ farm_id: string; status: string; reserved_order_id: string | null }>(c,
      'select farm_id, status, reserved_order_id from livestock_animals where item_id = $1 and app.owns_farm(farm_id) for update', [itemId]);
    if (!a) throw notFound('Animal');
    if (a.reserved_order_id) throw conflict('This animal belongs to an open order; it moves with that order');
    if (a.status === 'sold') throw conflict('This animal was already sold');
    await c.query('update livestock_animals set status = $2, updated_at = now() where item_id = $1', [itemId, status]);
    // Only an available animal is for sale; stock is 1 while it is on offer.
    await c.query('update inventory_items set is_available = $2, stock_quantity = case when $2 then 1 else stock_quantity end, updated_at = now() where id = $1', [itemId, status === 'available']);
    await audit(c, userId, 'livestock.status', 'inventory_item', itemId, { from: a.status, to: status }, ip);
    return animalItem(c, itemId);
  });
}
