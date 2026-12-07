import { CameraView, useCameraPermissions } from 'expo-camera';
import { useState } from 'react';
import { Platform, View } from 'react-native';
import { Button, Field, P } from './ui';

/** Scans the farm's pickup QR with the camera; typing the code is the fallback (web, denied camera). */
export function QrScanner({ onCode }: { onCode: (code: string) => void }) {
  const [perm, requestPerm] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [manual, setManual] = useState('');
  const canScan = Platform.OS !== 'web' || typeof navigator !== 'undefined';
  return (
    <View style={{ gap: 8 }}>
      {scanning && perm?.granted ? (
        <View style={{ height: 260, borderRadius: 12, overflow: 'hidden' }}>
          <CameraView style={{ flex: 1 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={(r) => { setScanning(false); onCode(r.data); }} />
        </View>
      ) : null}
      {canScan ? (
        <Button small variant="secondary" title={scanning ? 'Stop camera' : '📷 Scan the farm’s QR'} onPress={async () => {
          if (scanning) return setScanning(false);
          const p = perm?.granted ? perm : await requestPerm();
          if (p.granted) setScanning(true);
        }} />
      ) : null}
      {perm && !perm.granted && !perm.canAskAgain ? <P small muted>Camera access is off. Type the code shown under the farm’s QR instead.</P> : null}
      <Field label="…or enter the pickup code" value={manual} onChangeText={setManual} autoCapitalize="none" autoCorrect={false} />
      {manual.length >= 20 ? <Button small title="Use this code" onPress={() => onCode(manual.trim())} /> : null}
    </View>
  );
}
