// Push-to-talk copilot. Speech → text uses the browser's speech recognition on web, or the phone
// keyboard's dictation mic (works offline on iOS and most Android keyboards) inside Expo Go.
// Text → tool call tries, in order: on-device FunctionGemma (dev build), the server model,
// then the deterministic grammar. The result is only a proposal; the screen asks to confirm.
import { useCallback, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { TOOLS_BY_ROLE, parseCommand, toolDefinitions, validateToolCall, type ToolCall } from '@/domain/ai/voice-tools';
import { api, ApiError } from '../api';
import { deviceToolCall } from './native-gemma';

type Source = 'device' | 'server' | 'grammar';
type Recognition = { lang: string; interimResults: boolean; continuous: boolean; start(): void; stop(): void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null; onend: (() => void) | null; onerror: (() => void) | null };

function speechCtor(): (new () => Recognition) | null {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export async function interpretCommand(role: 'farmer' | 'gig_worker', text: string): Promise<{ call: ToolCall | null; source: Source }> {
  const allowed = TOOLS_BY_ROLE[role];
  const dev = await deviceToolCall(text, toolDefinitions(allowed));
  const fromDevice = dev ? validateToolCall(dev.name, dev.arguments, allowed) : null;
  if (fromDevice) return { call: fromDevice, source: 'device' };
  try {
    const r = await api.post<{ call: ToolCall | null; source: 'server' | 'fallback' }>('/api/v1/ai/voice-command', { transcript: text, role });
    const call = r.call ? validateToolCall(r.call.tool, r.call.args, allowed) : null;
    return { call, source: r.source === 'server' ? 'server' : 'grammar' };
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return { call: parseCommand(text, allowed), source: 'grammar' }; // offline or server error
  }
}

export function useVoiceCommand(role: 'farmer' | 'gig_worker') {
  const [transcript, setTranscript] = useState('');
  const [listening, setListening] = useState(false);
  const rec = useRef<Recognition | null>(null);
  const Ctor = speechCtor();

  const listen = useCallback(() => {
    if (!Ctor) return;
    if (listening) { rec.current?.stop(); return; }
    const r = new Ctor();
    r.lang = 'en-US'; r.interimResults = true; r.continuous = false;
    r.onresult = (e) => setTranscript(Array.from(e.results).map((x) => x[0].transcript).join(' '));
    r.onend = () => setListening(false);
    r.onerror = () => setListening(false);
    rec.current = r;
    setListening(true);
    r.start();
  }, [Ctor, listening]);

  return { transcript, setTranscript, listening, canListen: !!Ctor, listen, interpret: (text = transcript) => interpretCommand(role, text) };
}
