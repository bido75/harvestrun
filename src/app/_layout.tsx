import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppShell } from '@/components/app-shell';
import '@/lib/background-location'; // registers the background trip task before the app renders
import { warmUpDeviceModels } from '@/lib/ai/native-gemma';
import { SessionProvider } from '@/lib/session';
import { colors } from '@/constants/theme';

// Preload on-device Gemma (if downloaded) so the first photo check fits its time budget.
warmUpDeviceModels().catch(() => {});

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <SessionProvider>
        <StatusBar style="light" />
        <AppShell>
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }} />
        </AppShell>
      </SessionProvider>
    </SafeAreaProvider>
  );
}
