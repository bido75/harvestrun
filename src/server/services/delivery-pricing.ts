// Live inputs for the delivery pricing engine: how busy the zone around a farm is right now.
// Counts only (no customer or worker data leaves this module), so it runs in service context.
import { isReason } from '@/domain/admin';
import { calculatePeakMultiplier, DELIVERY_PRICING, OFF_PEAK, PEAK_WINDOWS, peakWindowAt, type PeakResult } from '@/domain/delivery-pricing';
import { asService, geoJson, many, one } from '../db';
import { invalid } from '../errors';
import { log } from '../http';
import { adminAudit } from './admin-audit';

/** Same radius the gig board uses to tell workers about a new delivery. */
export const ZONE_RADIUS_MILES = 15;

export async function zoneMetricsNear(farm: { lat: number; lng: number }, at = new Date()) {
  return asService(async (c) => {
    const r = await one<{ open_gigs: number; online_drivers: number; adverse_weather: boolean }>(c,
      `select
         (select count(*)::int from orders o join farms f on f.id = o.farm_id
           where o.driver_id is null and o.batch_route_id is null and o.mode in ('express_delivery', 'hybrid_pick_deliver')
             and o.status in ('pending', 'preparing', 'ready_for_pickup')
             and st_dwithin(f.location, st_makepoint($1, $2)::geography, $3)) as open_gigs,
         (select count(*)::int from worker_profiles w
           where w.is_online and w.current_location is not null
             and st_dwithin(w.current_location, st_makepoint($1, $2)::geography, $3)) as online_drivers,
         coalesce((select adverse_weather and (expires_at is null or expires_at > now()) from pricing_zone_flags where zone = 'default'), false) as adverse_weather`,
      [farm.lng, farm.lat, ZONE_RADIUS_MILES * 1609.344]);
    return { at, openGigs: r?.open_gigs ?? 0, onlineDrivers: r?.online_drivers ?? 0, adverseWeather: !!r?.adverse_weather };
  });
}

/** Peak multiplier for on-demand delivery from this farm. Falls back to off-peak (1.00x) if metrics fail: never overcharge on an error. */
export async function peakFor(farm: { lat: number; lng: number }, at = new Date()): Promise<PeakResult> {
  try {
    return calculatePeakMultiplier(await zoneMetricsNear(farm, at));
  } catch (e) {
    log('warn', { msg: 'peak multiplier unavailable; pricing off-peak', error: String(e) });
    return OFF_PEAK;
  }
}

type WeatherRow = { adverse_weather: boolean; expires_at: string | null; note: string | null; updated_at: string; updated_by: string | null; updated_by_name: string | null };

async function weatherRow() {
  return asService((c) => one<WeatherRow>(c,
    `select z.adverse_weather and (z.expires_at is null or z.expires_at > now()) as adverse_weather, z.expires_at, z.note, z.updated_at, z.updated_by, u.full_name as updated_by_name
       from pricing_zone_flags z left join users u on u.id = z.updated_by where z.zone = 'default'`));
}

/** Admin view: the weather switch, the current schedule window, and the live on-demand multiplier at each active farm. */
export async function pricingStatus(at = new Date()) {
  const weather = await weatherRow();
  const farms = await asService((c) => many<{ id: string; name: string; location: { lat: number; lng: number } }>(c,
    `select id, name, ${geoJson('location')} as location from farms
      where is_active and suspended_at is null and onboarding_status = 'approved' order by name limit 50`));
  const live = [];
  for (const f of farms) {
    const p = await peakFor(f.location, at);
    live.push({ farm_id: f.id, farm_name: f.name, multiplier: p.multiplier, is_peak: p.isPeakActive, breakdown: p.breakdown });
  }
  return {
    weather: weather ?? { adverse_weather: false, expires_at: null, note: null, updated_at: null, updated_by: null, updated_by_name: null },
    schedule: { active_window: peakWindowAt(at), windows: PEAK_WINDOWS },
    rates: { weather_bonus: DELIVERY_PRICING.WEATHER_BONUS, schedule_bonus: DELIVERY_PRICING.SCHEDULE_BONUS, max_multiplier: DELIVERY_PRICING.MAX_MULTIPLIER },
    farms: live,
  };
}

/**
 * Turn the adverse-weather surcharge (+0.10x on on-demand delivery, never on batches) on or off.
 * On can carry an auto-off after N hours. Every change needs a reason code and is written to the admin audit log.
 */
export async function setAdverseWeather(adminId: string, p: { on: boolean; hours?: number | null; reason_code: string; note?: string | null }, ip: string) {
  if (!isReason('pricing_weather', p.reason_code)) throw invalid('Choose a reason code', { group: 'pricing_weather' });
  if (p.on && p.reason_code === 'conditions_cleared') throw invalid('"Conditions cleared" is a reason for turning the surcharge off');
  const expires = p.on && p.hours ? new Date(Date.now() + p.hours * 3_600_000) : null;
  await asService(async (c) => {
    const before = await one<{ adverse_weather: boolean; expires_at: string | null }>(c,
      "select adverse_weather, expires_at from pricing_zone_flags where zone = 'default' for update");
    await c.query(
      `insert into pricing_zone_flags (zone, adverse_weather, expires_at, note, updated_by, updated_at) values ('default', $1, $2, $3, $4, now())
       on conflict (zone) do update set adverse_weather = excluded.adverse_weather, expires_at = excluded.expires_at, note = excluded.note,
                                        updated_by = excluded.updated_by, updated_at = now()`,
      [p.on, expires, p.note ?? null, adminId]);
    await adminAudit(c, { adminId, action: p.on ? 'pricing.weather_on' : 'pricing.weather_off', targetType: 'pricing_zone', targetId: 'default',
      reasonCode: p.reason_code, note: p.note, prev: before ?? null, next: { adverse_weather: p.on, expires_at: expires?.toISOString() ?? null }, ip });
  }, adminId);
  return pricingStatus();
}
