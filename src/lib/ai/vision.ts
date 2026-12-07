// Photo checks: on-device Gemma 4 E2B when the build has the native module and the model is
// downloaded, otherwise the server (local or hosted Gemma), otherwise "unavailable" and the manual
// checks apply.
import { equipmentPrompt, inspectionSchema, verdictFor, type Inspection, type Verdict } from '@/domain/ai/inspection';
import { crossCheckPrompt, crossCheckSchema, crossCheckVerdict, type CheckRow, type CrossCheck, type CrossCheckVerdict, type PickupManifest } from '@/domain/pickup';
import { api, ApiError } from '../api';
import { deviceVision } from './native-gemma';

export interface InspectionOutcome { decision_id: string | null; verdict: Verdict; result: Inspection | null; source: 'device' | 'server' | 'fallback' }

function parseJson(text: string): unknown {
  const s = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  try { return JSON.parse(s); } catch { return null; }
}

export type CrossCheckSource = 'device' | 'server' | 'fallback';
export interface CrossCheckOutcome {
  decision_id: string | null; verdict: CrossCheckVerdict; result: CrossCheck | null; checks: CheckRow[]; discrepancies: string[];
  source: CrossCheckSource; fallback_reason?: string | null;
}

/**
 * One-snap cross-check of the pickup photo against the sealed manifest from the QR. Order:
 * on-device Gemma 4 E2B (8 s budget) → server Gemma (local or hosted) → 'unavailable', which
 * switches the screen to the manual cross-check checklist. Never throws for a model problem.
 */
export async function crossCheckPickupPhoto(p: { manifest: PickupManifest; uploadId: string; localUri: string }): Promise<CrossCheckOutcome> {
  const { manifest } = p;
  const dev = await deviceVision(crossCheckPrompt(manifest), p.localUri);
  if (dev) {
    const parsed = crossCheckSchema.safeParse(parseJson(dev.text));
    if (parsed.success) {
      // The server re-judges the raw answer against the stored manifest and logs it; the pickup gate reads that log.
      const logged = await api.post<CrossCheckOutcome>('/api/v1/ai/inspect-pickup', { order_id: manifest.order_id, upload_id: p.uploadId, device_result: parsed.data, model: dev.model, latency_ms: dev.latency_ms }).catch(() => null);
      if (logged) return logged;
      const local = crossCheckVerdict(parsed.data, manifest);
      return { decision_id: null, ...local, result: parsed.data, source: 'device' };
    }
  }
  try {
    return await api.post<CrossCheckOutcome>('/api/v1/ai/inspect-pickup', { order_id: manifest.order_id, upload_id: p.uploadId });
  } catch (e) {
    if (e instanceof ApiError) return { decision_id: null, ...crossCheckVerdict(null, manifest), result: null, source: 'fallback', fallback_reason: e.message };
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
