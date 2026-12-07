// Pickup photo inspection: on-device Gemma 4 E2B when the dev build has it (3 s budget), otherwise
// the server vision model (5 s budget), otherwise "unavailable" and the manual checks apply.
import { equipmentPrompt, inspectionPrompt, inspectionSchema, verdictFor, type Inspection, type Verdict } from '@/domain/ai/inspection';
import { api, ApiError } from '../api';
import { deviceVision } from './native-gemma';

export interface InspectionOutcome { decision_id: string | null; verdict: Verdict; result: Inspection | null; source: 'device' | 'server' | 'fallback' }

function parseJson(text: string): unknown {
  const s = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  try { return JSON.parse(s); } catch { return null; }
}

export async function inspectPickupPhoto(p: { orderId: string; uploadId: string; localUri: string; requiresColdChain: boolean; items: { name: string; category?: string }[] }): Promise<InspectionOutcome> {
  const prompt = inspectionPrompt({ requires_cold_chain: p.requiresColdChain, has_meat: p.items.some((i) => i.category === 'meat'), items: p.items.map((i) => i.name) });
  const dev = await deviceVision(prompt, p.localUri);
  if (dev) {
    const parsed = inspectionSchema.safeParse(parseJson(dev.text));
    if (parsed.success) {
      // Log the on-device result server-side (best effort; works offline without it).
      const logged = await api.post<InspectionOutcome>('/api/v1/ai/inspect-pickup', { order_id: p.orderId, upload_id: p.uploadId, device_result: parsed.data, model: dev.model, latency_ms: dev.latency_ms }).catch(() => null);
      return logged ?? { decision_id: null, verdict: verdictFor(parsed.data), result: parsed.data, source: 'device' };
    }
  }
  try {
    return await api.post<InspectionOutcome>('/api/v1/ai/inspect-pickup', { order_id: p.orderId, upload_id: p.uploadId });
  } catch (e) {
    if (e instanceof ApiError) return { decision_id: null, verdict: 'unavailable', result: null, source: 'fallback' };
    throw e;
  }
}

/** Onboarding cooler pre-screen: device Gemma 4 E2B first, then the server model. Never blocks on errors. */
export async function inspectEquipmentPhoto(p: { uploadId: string; localUri: string }): Promise<InspectionOutcome> {
  const dev = await deviceVision(equipmentPrompt(), p.localUri);
  if (dev) {
    const parsed = inspectionSchema.safeParse(parseJson(dev.text));
    if (parsed.success) {
      const logged = await api.post<InspectionOutcome>('/api/v1/ai/inspect-equipment', { upload_id: p.uploadId, device_result: parsed.data, model: dev.model, latency_ms: dev.latency_ms }).catch(() => null);
      return logged ?? { decision_id: null, verdict: verdictFor(parsed.data), result: parsed.data, source: 'device' };
    }
  }
  try {
    return await api.post<InspectionOutcome>('/api/v1/ai/inspect-equipment', { upload_id: p.uploadId });
  } catch (e) {
    if (e instanceof ApiError) return { decision_id: null, verdict: 'unavailable', result: null, source: 'fallback' };
    throw e;
  }
}

export const overrideDecision =(decisionId: string, action: 'accepted' | 'overridden' | 'rejected', reason?: string) =>
  api.post('/api/v1/ai/decisions', { decision_id: decisionId, action, reason: reason ?? null });
