// Signed-in session: tokens, the /api/me profile (roles + onboarding), the active role view, and the cart.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, auth } from './api';
import { useRealtime } from './realtime';
import { invalidateAll } from './use-api';
import type { PassRole, Ring } from '@/domain/id-pass';
import type { CutSheet } from '@/domain/livestock';
import type { LivestockFulfillment } from '@/domain/pricing';

import type { TierStatus } from '@/components/compliance';

export type Role = 'customer' | 'farmer' | 'gig_worker' | 'admin';

export interface Me {
  user: { id: string; email: string; full_name: string; phone: string | null; email_verified_at: string | null; phone_verified_at: string | null; stripe_payouts_enabled: boolean; date_of_birth: string | null; state_code: string | null;
    active_role: Role | null; w9_status: 'not_started' | 'submitted' | 'verified' };
  roles: Role[];
  onboarding: {
    customer?: { steps: { profile: boolean; address: boolean; payment_method: boolean }; complete: boolean; payment_method_label: string | null };
    farmer?: { steps: { farm_profile: boolean; payouts: boolean; food_safety: boolean; wps_attestation: boolean; liability_insurance: boolean; w9: boolean; farm_approved: boolean; agreements: boolean }; agreements_outstanding: number; complete: boolean; can_accept_orders: boolean; can_post_shifts: boolean;
      farms: { id: string; name: string; usda_inspection_number: string | null; meat_verified: boolean; fsma_attested_at: string | null; cold_storage_attested_at: string | null; wps_attested_at: string | null; onboarding_status: 'pending_docs' | 'under_review' | 'approved' | 'rejected'; onboarding_note: string | null;
        docs: { doc_type: string; status: string; expires_at: string | null }[] }[] };
    gig_worker?: { steps: { vehicle: boolean; vin_verified: boolean; contractor_agreement: boolean; background: boolean; background_status: string; w9: boolean; emergency_contact: boolean; selfie_required: boolean; payouts: boolean; cooler: string; farm_labor: string;
      identity_basics: boolean; gov_id: string; gps_permission: boolean; equipment: string }; complete: boolean; tiers: TierStatus | null;
      profile: { vehicle_type: string; vin: string | null; vehicle_verified: boolean; vehicle_verify_note: string | null; vehicle_make: string | null; vehicle_model: string | null; vehicle_year: number | null; checkr_invitation_url: string | null; emergency_contact_name: string | null; emergency_contact_phone: string | null; is_online: boolean; has_insulated_cooler: boolean; farm_labor_approved: boolean; background_status: string; rating: number; rating_count: number;
        license_status?: string; insurance_status?: string; license_expires_at?: string | null; insurance_expires_at?: string | null; identity_status?: string; equipment_status?: string } | null };
  };
  unread_notifications: number;
  payments_provider: 'stripe' | 'ledger';
  /** Avatar ring and which Digital ID Pass the avatar opens (null for admin-only accounts). */
  id_pass: { role: PassRole | null; roles: PassRole[]; ring: Ring | null; avatar_upload_id: string | null; pending_avatar: boolean } | null;
  checkout_defaults: { default_fulfillment_mode: 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver' | null; default_tip_cents: number | null } | null;
}

/** Buyer choices for live animals in the cart: one fulfillment for the order, a cut sheet per animal. */
export interface CartLivestock { fulfillment: LivestockFulfillment; bill_of_sale_accepted: boolean; cut_sheets: Record<string, CutSheet> }
export interface Cart { farm_id: string | null; lines: Record<string, number>; livestock?: CartLivestock | null }

interface Session {
  status: 'loading' | 'signed_out' | 'signed_in';
  me: Me | null;
  reloadMe: () => Promise<void>;
  signIn: (tokens: { access_token: string; refresh_token: string; expires_in: number }) => Promise<void>;
  signOut: () => Promise<void>;
  cart: Cart;
  setQty: (farmId: string, itemId: string, qty: number) => void;
  /** Lock one animal (by its listing id) into the cart with the buyer's fulfillment choice and cut sheet. */
  selectAnimal: (farmId: string, itemId: string, choice: { fulfillment: LivestockFulfillment; bill_of_sale_accepted: boolean; cut_sheet: CutSheet | null }) => void;
  setCart: (c: Cart) => void;
  clearCart: () => void;
}

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Session['status']>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const [cart, setCart] = useState<Cart>({ farm_id: null, lines: {} });

  const reloadMe = useCallback(async () => {
    try {
      setMe(await api.get<Me>('/api/me'));
      setStatus('signed_in');
    } catch {
      if (!auth.accessToken()) { setMe(null); setStatus('signed_out'); }
    }
  }, []);

  useEffect(() => {
    void auth.refresh().then((ok) => (ok ? reloadMe() : setStatus('signed_out')));
    return auth.onChange((signedIn) => { if (!signedIn) { setMe(null); setStatus('signed_out'); } });
  }, [reloadMe]);

  // Keep the access token fresh (15 min lifetime) while the app is open.
  useEffect(() => {
    if (status !== 'signed_in') return;
    const t = setInterval(() => auth.refresh(), 12 * 60_000);
    return () => clearInterval(t);
  }, [status]);

  useRealtime(status === 'signed_in');

  const value = useMemo<Session>(() => ({
    status, me, reloadMe,
    signIn: async (t) => { await auth.set(t); await reloadMe(); invalidateAll(); },
    signOut: async () => { await api.post('/api/auth/logout').catch(() => {}); await auth.set(null); setCart({ farm_id: null, lines: {} }); },
    cart,
    setQty: (farm, item, qty) => setCart((c) => {
      // One farm per order: switching farms starts a fresh cart.
      const same = c.farm_id === farm;
      const lines = same ? { ...c.lines } : {};
      if (qty <= 0) delete lines[item]; else lines[item] = qty;
      let livestock = same ? c.livestock ?? null : null;
      if (livestock && qty <= 0 && livestock.cut_sheets[item]) {
        const cut_sheets = { ...livestock.cut_sheets }; delete cut_sheets[item];
        livestock = { ...livestock, cut_sheets };
      }
      return { farm_id: Object.keys(lines).length ? farm : null, lines, livestock: Object.keys(lines).length ? livestock : null };
    }),
    selectAnimal: (farm, item, choice) => setCart((c) => {
      const same = c.farm_id === farm;
      const lines = { ...(same ? c.lines : {}), [item]: 1 };
      const prev = same ? c.livestock : null;
      const cut_sheets = { ...(prev && prev.fulfillment === choice.fulfillment ? prev.cut_sheets : {}) };
      if (choice.cut_sheet) cut_sheets[item] = choice.cut_sheet; else delete cut_sheets[item];
      return { farm_id: farm, lines, livestock: { fulfillment: choice.fulfillment, bill_of_sale_accepted: choice.bill_of_sale_accepted, cut_sheets } };
    }),
    setCart,
    clearCart: () => setCart({ farm_id: null, lines: {} }),
  }), [status, me, reloadMe, cart]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const s = useContext(Ctx);
  if (!s) throw new Error('useSession must be used inside SessionProvider');
  return s;
}

export const hasRole = (me: Me | null, r: Role) => !!me && (me.roles.includes(r) || me.roles.includes('admin'));
