// Signed-in session: tokens, the /api/me profile (roles + onboarding), the active role view, and the cart.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, auth } from './api';
import { useRealtime } from './realtime';
import { invalidateAll } from './use-api';

export type Role = 'customer' | 'farmer' | 'gig_worker' | 'admin';

export interface Me {
  user: { id: string; email: string; full_name: string; phone: string | null; email_verified_at: string | null; phone_verified_at: string | null; stripe_payouts_enabled: boolean;
    active_role: Role | null; w9_status: 'not_started' | 'submitted' | 'verified' };
  roles: Role[];
  onboarding: {
    customer?: { steps: { profile: boolean; address: boolean; payment_method: boolean }; complete: boolean; payment_method_label: string | null };
    farmer?: { steps: { farm_profile: boolean; payouts: boolean; food_safety: boolean; wps_attestation: boolean; liability_insurance: boolean; w9: boolean; farm_approved: boolean }; complete: boolean; can_accept_orders: boolean; can_post_shifts: boolean;
      farms: { id: string; name: string; usda_inspection_number: string | null; meat_verified: boolean; fsma_attested_at: string | null; cold_storage_attested_at: string | null; wps_attested_at: string | null; onboarding_status: 'pending_docs' | 'under_review' | 'approved' | 'rejected'; onboarding_note: string | null;
        docs: { doc_type: string; status: string; expires_at: string | null }[] }[] };
    gig_worker?: { steps: { vehicle: boolean; vin_verified: boolean; contractor_agreement: boolean; background: boolean; background_status: string; w9: boolean; emergency_contact: boolean; selfie_required: boolean; payouts: boolean; cooler: string; farm_labor: string }; complete: boolean;
      profile: { vehicle_type: string; vin: string | null; vehicle_verified: boolean; vehicle_verify_note: string | null; vehicle_make: string | null; vehicle_model: string | null; vehicle_year: number | null; checkr_invitation_url: string | null; emergency_contact_name: string | null; emergency_contact_phone: string | null; is_online: boolean; has_insulated_cooler: boolean; farm_labor_approved: boolean; background_status: string; rating: number; rating_count: number } | null };
  };
  unread_notifications: number;
  payments_provider: 'stripe' | 'ledger';
}

export interface Cart { farm_id: string | null; lines: Record<string, number> }

interface Session {
  status: 'loading' | 'signed_out' | 'signed_in';
  me: Me | null;
  reloadMe: () => Promise<void>;
  signIn: (tokens: { access_token: string; refresh_token: string; expires_in: number }) => Promise<void>;
  signOut: () => Promise<void>;
  cart: Cart;
  setQty: (farmId: string, itemId: string, qty: number) => void;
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
    auth.refresh().then((ok) => (ok ? reloadMe() : setStatus('signed_out')));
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
      const lines = c.farm_id === farm ? { ...c.lines } : {};
      if (qty <= 0) delete lines[item]; else lines[item] = qty;
      return { farm_id: Object.keys(lines).length ? farm : null, lines };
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
