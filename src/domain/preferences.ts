// Notification and default preferences. Pure: notify() on the server, the profile screen and tests share it.

export type NotifyCategory = 'orders' | 'shifts' | 'compliance' | 'payouts' | 'safety';

/** Which preference group a notification kind belongs to. Safety alerts can't be switched off. */
export function categoryOf(kind: string): NotifyCategory | null {
  if (kind === 'safety_sos') return 'safety';
  if (['order_ready', 'order_claimed', 'new_order', 'driver_eta', 'substitution', 'cold_chain_alert', 'prep_delay', 'redispatch', 'order_update', 'refund'].includes(kind)) return 'orders';
  if (['shift_posted', 'shift_urgent', 'clock_event', 'shift_update'].includes(kind)) return 'shifts';
  if (['compliance_expiring', 'compliance_revoked', 'selfie_required', 'compliance', 'verification'].includes(kind)) return 'compliance';
  if (kind === 'payout') return 'payouts';
  return null;
}

export interface NotifyPrefs {
  push_order_updates: boolean; sms_order_updates: boolean;
  push_shift_alerts: boolean; sms_shift_alerts: boolean;
  push_compliance: boolean; sms_compliance: boolean;
  push_payouts: boolean; sms_payouts: boolean;
  quiet_hours_start: string | null; quiet_hours_end: string | null;
}

export const DEFAULT_NOTIFY_PREFS: NotifyPrefs = {
  push_order_updates: true, sms_order_updates: true,
  push_shift_alerts: true, sms_shift_alerts: true,
  push_compliance: true, sms_compliance: true,
  push_payouts: true, sms_payouts: false,
  quiet_hours_start: null, quiet_hours_end: null,
};

const KEYS: Record<Exclude<NotifyCategory, 'safety'>, [keyof NotifyPrefs, keyof NotifyPrefs]> = {
  orders: ['push_order_updates', 'sms_order_updates'],
  shifts: ['push_shift_alerts', 'sms_shift_alerts'],
  compliance: ['push_compliance', 'sms_compliance'],
  payouts: ['push_payouts', 'sms_payouts'],
};

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + (m || 0);
};

/** Minutes past midnight at `now` in an IANA time zone (falls back to UTC for an unknown zone). */
export function localMinutes(now: Date, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour12: false, hour: '2-digit', minute: '2-digit' }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    return h * 60 + m;
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
}

/** True inside [start, end), including windows that cross midnight (22:00–07:00). */
export function inQuietHours(prefs: Pick<NotifyPrefs, 'quiet_hours_start' | 'quiet_hours_end'>, now: Date, timeZone: string) {
  if (!prefs.quiet_hours_start || !prefs.quiet_hours_end) return false;
  const s = minutes(prefs.quiet_hours_start), e = minutes(prefs.quiet_hours_end), t = localMinutes(now, timeZone);
  if (s === e) return false;
  return s < e ? t >= s && t < e : t >= s || t < e;
}

/**
 * Channels an urgent notification goes out on beyond the in-app inbox (which always gets it).
 * Quiet hours hold back texts only; push still arrives silently on the lock screen. Safety alerts ignore both.
 */
export function outboundChannels(kind: string, prefs: NotifyPrefs | null, now: Date, timeZone: string): { push: boolean; sms: boolean } {
  const cat = categoryOf(kind);
  if (cat === 'safety' || !prefs) return { push: true, sms: true };
  const [pushKey, smsKey] = cat ? KEYS[cat] : [null, null];
  const push = pushKey ? !!prefs[pushKey] : true;
  let sms = smsKey ? !!prefs[smsKey] : true;
  if (sms && inQuietHours(prefs, now, timeZone)) sms = false;
  return { push, sms };
}

export const RADIUS_CHOICES = [5, 10, 15, 25, 35, 50] as const;
export type GigTypes = 'deliveries' | 'farm_shifts' | 'both';
/** Tip chips at checkout (cents); the default-tip preference picks one of these. */
export const TIP_CHOICES = [0, 300, 500, 800] as const;
