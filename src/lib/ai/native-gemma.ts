// Bridge to on-device Gemma (Google AI Edge LiteRT-LM on Android/iOS). The native module is NOT
// part of Expo Go: it ships in a development build that includes a `HarvestRunGemma` Expo module
// (see docs/AI.md). When it is missing — Expo Go, web, desktop browsers — every call returns null
// and callers fall back to the server endpoint, then to deterministic/manual flows.
import { requireOptionalNativeModule } from 'expo';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

interface HarvestRunGemmaModule {
  /** Which on-device models are downloaded and loadable, e.g. ['gemma-4-e2b', 'functiongemma-270m']. */
  availableModels(): Promise<string[]>;
  /** Vision prompt over a local image URI; resolves to the model's raw text reply. */
  generateWithImage(model: string, prompt: string, imageUri: string): Promise<string>;
  /** Tool-calling prompt; resolves to raw JSON `{ "name": string, "arguments": object }` or ''. */
  callTool(model: string, prompt: string, toolsJson: string): Promise<string>;
  /** Download a .litertlm file over HTTPS into app storage. Emits onDownloadProgress {name, bytes, total}.
   *  wifiOnly binds the transfer to the current unmetered network, so it fails rather than using mobile data. */
  downloadModel(name: string, url: string, wifiOnly?: boolean): Promise<void>;
  deleteModel(name: string): Promise<boolean>;
  /** Load the model now (several seconds) so later calls fit the time budget. */
  warmUp(name: string): Promise<boolean>;
  addListener(event: 'onDownloadProgress', fn: (e: { name: string; bytes: number; total: number }) => void): { remove(): void };
}

const native = Platform.OS === 'web' ? null : requireOptionalNativeModule<HarvestRunGemmaModule>('HarvestRunGemma');

export const ON_DEVICE_TIMEOUT_MS = 3000;        // voice tool calls (spec budget)
export const ON_DEVICE_VISION_TIMEOUT_MS = 8000; // a photo through Gemma 4 E2B on a phone GPU takes a few seconds
export const DEVICE_MODELS = { vision: 'gemma-4-e2b', tools: 'functiongemma-270m' } as const;

export function hasNativeGemma() {
  return !!native;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]).catch(() => null);
}

let modelsCache: string[] | null = null;
async function hasModel(name: string) {
  if (!native) return false;
  modelsCache ??= (await withTimeout(native.availableModels(), 1000)) ?? [];
  return modelsCache.includes(name);
}

/** Run a vision prompt on-device. Null when unavailable, slow (> 3 s) or failing. */
export async function deviceVision(prompt: string, imageUri: string): Promise<{ text: string; model: string; latency_ms: number } | null> {
  if (!native || !(await hasModel(DEVICE_MODELS.vision))) return null;
  const started = Date.now();
  const text = await withTimeout(native.generateWithImage(DEVICE_MODELS.vision, prompt, imageUri), ON_DEVICE_VISION_TIMEOUT_MS);
  return text ? { text, model: DEVICE_MODELS.vision, latency_ms: Date.now() - started } : null;
}

/** Ask on-device FunctionGemma for a tool call. Null when unavailable, slow or failing. */
export async function deviceToolCall(prompt: string, tools: unknown[]): Promise<{ name: string; arguments: unknown; model: string; latency_ms: number } | null> {
  if (!native || !(await hasModel(DEVICE_MODELS.tools))) return null;
  const started = Date.now();
  const raw = await withTimeout(native.callTool(DEVICE_MODELS.tools, prompt, JSON.stringify(tools)), ON_DEVICE_TIMEOUT_MS);
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as { name?: string; arguments?: unknown };
    return j.name ? { name: j.name, arguments: j.arguments ?? {}, model: DEVICE_MODELS.tools, latency_ms: Date.now() - started } : null;
  } catch {
    return null;
  }
}

// --- Model management (settings screen) ------------------------------------------------------
export type DeviceModelName = (typeof DEVICE_MODELS)[keyof typeof DEVICE_MODELS];

export async function installedModels(): Promise<string[]> {
  if (!native) return [];
  modelsCache = (await native.availableModels().catch(() => [])) ?? [];
  return modelsCache;
}

/** Download a model (Wi-Fi recommended; Gemma 4 E2B is about 2.6 GB), then preload it. */
export async function downloadDeviceModel(name: DeviceModelName, url: string, onProgress?: (pct: number) => void, opts: { wifiOnly?: boolean } = {}): Promise<void> {
  if (!native) throw new Error('On-device AI needs the HarvestRun dev or store build');
  // A tap on Download undoes an earlier Remove, so automatic downloads may resume for this model.
  if (!opts.wifiOnly) await SecureStore.deleteItemAsync(optOutKey(name)).catch(() => {});
  const sub = native.addListener('onDownloadProgress', (e) => { if (e.name === name && e.total > 0) onProgress?.(Math.round((e.bytes / e.total) * 100)); });
  try {
    await native.downloadModel(name, url, !!opts.wifiOnly);
  } finally {
    sub.remove();
  }
  modelsCache = null;
  await native.warmUp(name).catch(() => false);
}

const optOutKey = (name: string) => `gemma_optout_${name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
const isOptedOut = async (name: string) => (await SecureStore.getItemAsync(optOutKey(name)).catch(() => null)) === '1';

/** Remove a model and remember the choice, so the automatic download doesn't bring it back. */
export async function removeDeviceModel(name: DeviceModelName) {
  if (!native) return;
  await native.deleteModel(name);
  await SecureStore.setItemAsync(optOutKey(name), '1').catch(() => {});
  modelsCache = null;
}

/** Preload the vision model in the background after launch so the first pickup photo check is fast. */
export async function warmUpDeviceModels() {
  if (native && (await hasModel(DEVICE_MODELS.vision))) await native.warmUp(DEVICE_MODELS.vision).catch(() => false);
}

// --- Automatic download ------------------------------------------------------------------
// Model weights are too large to ship inside the APK (Gemma 4 E2B is about 2.6 GB), so the app
// fetches them by itself the first time a farmer or worker signs in on Wi-Fi. Nobody has to tap
// anything. Until a model is on the phone, every feature uses the server (hosted Gemma), then the
// deterministic fallback.
export type AutoDownloadState = { name: string; pct: number; error?: string } | null;
let autoState: AutoDownloadState = null;
let autoRunning = false;
const autoFailed = new Set<string>();
const autoListeners = new Set<(s: AutoDownloadState) => void>();
const setAuto = (s: AutoDownloadState) => { autoState = s; autoListeners.forEach((f) => f(s)); };

export const autoDownloadState = () => autoState;
export function onAutoDownload(fn: (s: AutoDownloadState) => void) {
  autoListeners.add(fn);
  return () => { autoListeners.delete(fn); };
}

const UNMETERED = new Set([Network.NetworkStateType.WIFI, Network.NetworkStateType.ETHERNET]);
async function onWifi() {
  const n = await Network.getNetworkStateAsync().catch(() => null);
  return !!n?.isConnected && !!n.type && UNMETERED.has(n.type);
}

/**
 * Download any offered on-device model that is missing, one at a time, only on Wi-Fi. Safe to call
 * repeatedly: it does nothing while a download runs, and a model that failed is not retried until
 * the app restarts. `list` returns the server's /api/v1/ai/device-models answer.
 */
export async function autoDownloadDeviceModels(list: () => Promise<{ models: { name: string; url: string }[] }>) {
  if (!native || autoRunning) return;
  autoRunning = true;
  try {
    if (!(await onWifi())) return;
    const { models } = await list();
    const have = await installedModels();
    // Vision first: it powers the pickup and cooler photo checks.
    const optedOut = new Set((await Promise.all(models.map(async (m) => ((await isOptedOut(m.name)) ? m.name : null)))).filter(Boolean));
    const todo = models
      .filter((m) => m.url.startsWith('https://') && !have.includes(m.name) && !autoFailed.has(m.name) && !optedOut.has(m.name))
      .sort((a, b) => (a.name === DEVICE_MODELS.vision ? -1 : b.name === DEVICE_MODELS.vision ? 1 : 0));
    for (const m of todo) {
      if (!(await onWifi())) break;
      setAuto({ name: m.name, pct: 0 });
      try {
        await downloadDeviceModel(m.name as DeviceModelName, m.url, (pct) => setAuto({ name: m.name, pct }), { wifiOnly: true });
        setAuto(null);
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        // Wi-Fi dropped: not a failure. The listener restarts the download when Wi-Fi comes back.
        if (/wi-?fi|NOT_ON_WIFI|network/i.test(msg)) { setAuto(null); break; }
        autoFailed.add(m.name);
        setAuto({ name: m.name, pct: 0, error: msg });
      }
    }
  } catch {
    // Offline or the server is down: try again on the next launch or Wi-Fi change.
  } finally {
    autoRunning = false;
  }
}

/** Re-run the automatic download whenever the phone joins Wi-Fi. Returns an unsubscribe function. */
export function watchWifiForDeviceModels(list: () => Promise<{ models: { name: string; url: string }[] }>) {
  if (!native) return () => {};
  autoDownloadDeviceModels(list).catch(() => {});
  const sub = Network.addNetworkStateListener((e) => { if (e.isConnected && e.type && UNMETERED.has(e.type)) autoDownloadDeviceModels(list).catch(() => {}); });
  return () => sub.remove();
}
