// Live inputs for the delivery pricing engine: how busy the zone around a farm is right now.
// Counts only (no customer or worker data leaves this module), so it runs in service context.
import { calculatePeakMultiplier, OFF_PEAK, type PeakResult } from '@/domain/delivery-pricing';
import { asService, one } from '../db';
import { log } from '../http';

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
         coalesce((select adverse_weather from pricing_zone_flags where zone = 'default'), false) as adverse_weather`,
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
