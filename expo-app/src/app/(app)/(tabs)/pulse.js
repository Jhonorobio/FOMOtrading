// Pulse Migrated tab — shows tokens migrated on Pulse (trenchers.ai).
// Polls the paper server's /api/pulse-migrated; the server is the only one hitting
// the external Pulse endpoint (every 700ms).
import { useState, useEffect } from 'react';
import { ScrollView } from 'react-native';
import { Screen, Notice } from '../../../components/ui';
import PulseFeed from '../../../components/PulseFeed';
import { api } from '../../../lib/api';

export default function PulseScreen() {
  const [config, setConfig] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const data = await api.pulseMigrated();
        if (!alive) return;
        setConfig(data);
        setLoading(false);
      } catch (err) {
        console.error('[pulse] load failed:', err.message);
        if (alive) setLoading(false);
      }
    };
    tick();
    return () => { alive = false; };
  }, []);

  const enabled = config?.ready ?? false;

  return (
    <Screen title="Pulse">
      <ScrollView contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
        {!loading && !enabled && (
          <Notice kind="err" text="Pulse endpoint no responde." />
        )}

        <PulseFeed />
      </ScrollView>
    </Screen>
  );
}
