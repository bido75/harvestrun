import { describe, expect, it } from 'vitest';
import { badgeId, checkTokenTime, displayName, farmBadges, parseBadgeId, PASS_TITLES, workerCapabilities, workerGate, type WorkerGateInput } from '@/domain/id-pass';
import { categoryOf, DEFAULT_NOTIFY_PREFS, inQuietHours, outboundChannels } from '@/domain/preferences';
import { stripImageMetadata } from '@/server/image-meta';
import { mintPassToken, readPassToken } from '@/server/id-pass-token';

const TODAY = '2026-12-08';
const cleared: WorkerGateInput = {
  background_status: 'clear', license_status: 'approved', license_expires_at: '2028-01-01', insurance_status: 'approved', insurance_expires_at: '2027-06-01',
  driving_suspended_at: null, payouts_enabled: true, account_suspended: false,
};

describe('pass wording and IDs', () => {
  it('never calls the gig worker pass an employee ID', () => {
    expect(PASS_TITLES.gig_worker).toBe('Verified Independent Partner Pass');
    expect(Object.values(PASS_TITLES).join(' ').toLowerCase()).not.toContain('employee');
  });
  it('formats and parses badge IDs', () => {
    expect(badgeId('gig_worker', 8492)).toBe('HR-W-8492');
    expect(badgeId('farmer', 1042)).toBe('HR-F-1042');
    expect(parseBadgeId('hr-c-5519')).toEqual({ role: 'customer', number: 5519 });
    expect(parseBadgeId('HR-X-1')).toBeNull();
  });
  it('shows people as first name + last initial', () => {
    expect(displayName('Marcus Bell')).toBe('Marcus B.');
    expect(displayName('  Ana  de la Cruz ')).toBe('Ana C.');
    expect(displayName('Cher')).toBe('Cher');
  });
});

describe('worker gate', () => {
  it('unlocks only with Checkr clear, licence, insurance and payouts', () => {
    expect(workerGate(cleared, TODAY)).toEqual({ unlocked: true, ring: 'active', missing: [], provisional: false });
    expect(workerGate({ ...cleared, payouts_enabled: false }, TODAY)).toMatchObject({ unlocked: false, ring: 'pending', missing: ['Stripe Connect payouts verified'] });
    expect(workerGate({ ...cleared, background_status: 'pending' }, TODAY).ring).toBe('pending');
  });
  it('unlocks a new worker provisionally while the background check is not needed yet', () => {
    for (const background_status of ['not_started', 'invitation_sent', 'pending']) {
      expect(workerGate({ ...cleared, background_status, background_provisional: true }, TODAY)).toEqual({ unlocked: true, ring: 'active', missing: [], provisional: true });
    }
    // An adverse report is never provisional.
    expect(workerGate({ ...cleared, background_status: 'consider', background_provisional: true }, TODAY)).toMatchObject({ unlocked: false, ring: 'suspended', provisional: false });
    // Past the threshold the pass needs the check again.
    expect(workerGate({ ...cleared, background_status: 'not_started', background_provisional: false }, TODAY).missing).toEqual(['Checkr background check is clear']);
  });
  it('goes red for suspended, adverse or expired documents', () => {
    expect(workerGate({ ...cleared, insurance_expires_at: '2026-12-07' }, TODAY).ring).toBe('suspended');
    expect(workerGate({ ...cleared, background_status: 'consider' }, TODAY).ring).toBe('suspended');
    expect(workerGate({ ...cleared, account_suspended: true }, TODAY).missing[0]).toBe('Account is suspended');
    expect(workerGate(null, TODAY)).toMatchObject({ unlocked: false, ring: 'pending' });
  });
  it('lists earned capability badges', () => {
    expect(workerCapabilities({ has_insulated_cooler: true, farm_labor_approved: true, vehicle_type: 'pickup_truck', vehicle_verified: true }))
      .toEqual(['Cold-Chain Certified ≤ 40°F', 'Pickup Truck / Trailer', 'Farm Labor & WPS Cleared', 'Livestock Hauler']);
    expect(workerCapabilities({ has_insulated_cooler: false, farm_labor_approved: false, vehicle_type: 'sedan', vehicle_verified: false })).toEqual([]);
    expect(farmBadges({ usda_inspection_number: 'USDA-EST-4492', meat_verified: true, custom_exempt: false, fsma: true, wps: false, liability_insured: true }))
      .toEqual(['USDA-EST-4492 Inspected', 'FSMA Verified', 'Liability Insurance Active']);
  });
});

describe('pass token', () => {
  it('round-trips, carries no personal data and is bound to its signature', () => {
    const t = mintPassToken('HR-W-1001', 'gig_worker', 1_800_000_000);
    expect(readPassToken(t.token)).toMatchObject({ badge: 'HR-W-1001', role: 'gig_worker', iat: 1_800_000_000, exp: 1_800_000_060 });
    expect(readPassToken(t.token.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A')))).toBeNull();
    expect(readPassToken(`hr1.${t.token.split('.').slice(1).join('.')}`)).toBeNull();
  });
  it('accepts a code for 60 seconds with 5 seconds of skew', () => {
    expect(checkTokenTime(1000, 1060, 1030)).toBe('valid');
    expect(checkTokenTime(1000, 1060, 1065)).toBe('valid');
    expect(checkTokenTime(1000, 1060, 1066)).toBe('expired');
    expect(checkTokenTime(1000, 1060, 990)).toBe('not_yet_valid');
  });
});

describe('notification preferences', () => {
  const at = (iso: string) => new Date(iso);
  it('maps kinds to groups, and never mutes safety alerts', () => {
    expect(categoryOf('order_ready')).toBe('orders');
    expect(categoryOf('shift_urgent')).toBe('shifts');
    expect(outboundChannels('safety_sos', { ...DEFAULT_NOTIFY_PREFS, sms_order_updates: false, quiet_hours_start: '00:00', quiet_hours_end: '23:59' }, at('2026-12-08T12:00:00Z'), 'UTC'))
      .toEqual({ push: true, sms: true });
  });
  it('honours channel switches', () => {
    expect(outboundChannels('order_ready', { ...DEFAULT_NOTIFY_PREFS, sms_order_updates: false }, at('2026-12-08T15:00:00Z'), 'UTC')).toEqual({ push: true, sms: false });
    expect(outboundChannels('shift_posted', { ...DEFAULT_NOTIFY_PREFS, push_shift_alerts: false }, at('2026-12-08T15:00:00Z'), 'UTC')).toEqual({ push: false, sms: true });
    expect(outboundChannels('order_ready', null, at('2026-12-08T15:00:00Z'), 'UTC')).toEqual({ push: true, sms: true });
  });
  it('holds texts in quiet hours across midnight, in the person’s time zone', () => {
    const q = { quiet_hours_start: '22:00', quiet_hours_end: '07:00' };
    // 03:30 UTC = 22:30 in New York (EST): inside.
    expect(inQuietHours(q, at('2026-12-08T03:30:00Z'), 'America/New_York')).toBe(true);
    // 13:00 UTC = 08:00 in New York: outside.
    expect(inQuietHours(q, at('2026-12-08T13:00:00Z'), 'America/New_York')).toBe(false);
    expect(inQuietHours({ quiet_hours_start: '09:00', quiet_hours_end: '17:00' }, at('2026-12-08T12:00:00Z'), 'UTC')).toBe(true);
    expect(outboundChannels('order_ready', { ...DEFAULT_NOTIFY_PREFS, ...q }, at('2026-12-08T03:30:00Z'), 'America/New_York')).toEqual({ push: true, sms: false });
  });
});

describe('photo metadata stripping', () => {
  it('drops EXIF from JPEG and keeps image data', () => {
    const exif = Buffer.from('Exif\0\0GPS 39.6 N');
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif]);
    const app0 = Buffer.from([0xff, 0xe0, 0, 4, 1, 2]);
    const scan = Buffer.concat([Buffer.from([0xff, 0xda, 0, 2]), Buffer.from([9, 9, 9]), Buffer.from([0xff, 0xd9])]);
    const out = stripImageMetadata(Buffer.concat([Buffer.from([0xff, 0xd8]), app0, app1, scan]), 'image/jpeg');
    expect(out).toEqual(Buffer.concat([Buffer.from([0xff, 0xd8]), app0, scan]));
  });
  it('drops eXIf and text chunks from PNG', () => {
    const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]); };
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = chunk('IHDR', Buffer.alloc(13, 1)), idat = chunk('IDAT', Buffer.alloc(5, 2)), iend = chunk('IEND', Buffer.alloc(0));
    const out = stripImageMetadata(Buffer.concat([sig, ihdr, chunk('eXIf', Buffer.from('GPS')), chunk('tEXt', Buffer.from('Author\0me')), idat, iend]), 'image/png');
    expect(out).toEqual(Buffer.concat([sig, ihdr, idat, iend]));
  });
  it('drops EXIF and XMP chunks from WEBP and fixes the header', () => {
    const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32LE(data.length); return Buffer.concat([Buffer.from(type), len, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
    const vp8x = chunk('VP8X', Buffer.from([0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const img = chunk('VP8 ', Buffer.alloc(6, 3));
    const body = Buffer.concat([vp8x, img, chunk('EXIF', Buffer.from('GPS data')), chunk('XMP ', Buffer.from('<x/>'))]);
    const head = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    head.writeUInt32LE(body.length + 4, 4);
    const out = stripImageMetadata(Buffer.concat([head, body]), 'image/webp');
    expect(out.includes(Buffer.from('GPS data'))).toBe(false);
    expect(out.readUInt32LE(4)).toBe(out.length - 8);
    expect(out[20] & 0x0c).toBe(0);
  });
  it('refuses a corrupt JPEG', () => {
    expect(() => stripImageMetadata(Buffer.from([0xff, 0xd8, 0x00, 0x00, 0x00]), 'image/jpeg')).toThrow();
  });
});
