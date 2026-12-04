// Photon Graduados tab — shows tokens graduated from Photon memescope col3.
import { useState, useEffect } from 'react';
import { ScrollView, Pressable, Text, StyleSheet } from 'react-native';
import { Screen, Notice } from '../../../components/ui';
import { router } from 'expo-router';
import PhotonFeed from '../../../components/PhotonFeed';
import { api } from '../../../lib/api';

export default function PhotonScreen() {
  const [config, setConfig] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const data = await api.photonGrads();
        if (!alive) return;
        setConfig(data);
      } catch (err) {
        console.error('[photon] load failed:', err.message);
      } finally {
        if (alive) setLoading(false);
      }
    };
    tick();
    return () => {
      alive = false;
    };
  }, []);

  const enabled = config?.enabled ?? false;

  return (
    <Screen title="Photon Grads" right={
      <Pressable style={styles.rightBtn} onPress={() => router.push('/(app)/(tabs)/photon-config')}>
        <Text style={styles.rightText}>Config</Text>
      </Pressable>
    }>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
        {!loading && !enabled && (
          <Notice kind="err" text="Photon Graduados está desactivado en el servidor." />
        )}

        <PhotonFeed />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  rightBtn: { paddingHorizontal: 12, paddingVertical: 6 },
  rightText: { fontSize: 13, color: '#0b0918', fontWeight: '600' },
});