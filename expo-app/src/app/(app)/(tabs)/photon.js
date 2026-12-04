// Photon Graduados tab — shows tokens graduated from Photon memescope col3,
// with inline filter config (same pattern as Tracker).
import { useState, useEffect } from 'react';
import { View, Text, TextInput, Pressable, StyleSheet, ScrollView } from 'react-native';
import { Screen, Seg, Box, Notice } from '../../../components/ui';
import PhotonFeed from '../../../components/PhotonFeed';
import { api } from '../../../lib/api';
import { C } from '../../../lib/theme';

const FIELDS = [
  { key: 'mktCap', label: 'Market cap mín (miles $)', placeholder: '30' },
  { key: 'holders', label: 'Holders mín', placeholder: '10' },
  { key: 'tpHolders', label: 'TP holders mín', placeholder: '60' },
  { key: 'bundlePct', label: 'Bundle % mín', placeholder: '10' },
  { key: 'buys', label: 'Compras mín', placeholder: '' },
  { key: 'age', label: 'Edad mín (min)', placeholder: '' },
  { key: 'freshPct', label: 'Fresh % mín', placeholder: '' },
  { key: 'bundleHolders', label: 'Bundle holders mín', placeholder: '' },
  { key: 'topHolders', label: 'Top holders % mín', placeholder: '' },
];

export default function PhotonScreen() {
  const [tab, setTab] = useState('feed');
  const [draft, setDraft] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null); // { kind, text }

  const loadConfig = async () => {
    try {
      const data = await api.photonGrads();
      const filters = data?.status?.filters?.col3 ?? {};
      const d = {};
      for (const f of FIELDS) {
        const v = filters[f.key];
        d[f.key] = { min: v?.min ?? '', max: v?.max ?? '' };
      }
      setDraft(d);
    } catch (err) {
      console.error('[photon] load config failed:', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    (async () => await loadConfig())();
  }, []);

  async function saveConfig() {
    setSaving(true);
    try {
      const filters = {};
      for (const f of FIELDS) {
        const { min, max } = draft[f.key] ?? {};
        const pair = {};
        if (min !== '') pair.min = min;
        if (max !== '') pair.max = max;
        if (pair.min || pair.max) filters[f.key] = pair;
      }
      await api.setPhotonGradsConfig({ filters: { col3: filters } });
      setMsg({ kind: 'ok', text: 'Filtros guardados' });
      setTimeout(() => setMsg(null), 3000);
    } catch (err) {
      setMsg({ kind: 'err', text: err?.message || 'Error guardando' });
      setTimeout(() => setMsg(null), 4000);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Screen title="Photon Grads">
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.tabBar}>
          <Seg
            options={[
              { value: 'feed', label: 'Feed' },
              { value: 'config', label: 'Config' },
            ]}
            value={tab}
            onChange={setTab}
          />
        </View>

        {msg && <Notice kind={msg.kind} text={msg.text} />}

        {tab === 'feed' && <PhotonFeed />}

        {tab === 'config' && (
          <View style={styles.configSection}>
            {loading ? (
              <View style={styles.loading}>
                <Text style={styles.loadingText}>Cargando configuración…</Text>
              </View>
            ) : (
              <Box>
                <Text style={styles.sectionTitle}>Filtros de Photon Graduados (col3)</Text>
                <Text style={styles.sectionSub}>
                  Estos valores se envían al servidor y se usan al consultar Photon memescope.
                </Text>

                {FIELDS.map((f) => (
                  <View key={f.key} style={styles.inputRow}>
                    <Text style={styles.inputLabel}>{f.label}</Text>
                    <View style={styles.inputs}>
                      <TextInput
                        style={styles.input}
                        value={draft[f.key]?.min ?? ''}
                        onChangeText={(t) => setDraft({ ...draft, [f.key]: { ...draft[f.key], min: t.replace(/[^0-9.]/g, '') } })}
                        keyboardType="numeric"
                        placeholder={f.placeholder}
                      />
                      <Text style={styles.toText}>a</Text>
                      <TextInput
                        style={styles.input}
                        value={draft[f.key]?.max ?? ''}
                        onChangeText={(t) => setDraft({ ...draft, [f.key]: { ...draft[f.key], max: t.replace(/[^0-9.]/g, '') } })}
                        keyboardType="numeric"
                        placeholder={f.placeholder}
                      />
                    </View>
                  </View>
                ))}

                <Pressable
                  style={[{ backgroundColor: C.paper }, saving && { opacity: 0.6 }]}
                  onPress={saveConfig}
                  disabled={saving}
                >
                  <Text style={styles.saveText}>{saving ? 'Guardando…' : 'Guardar filtros'}</Text>
                </Pressable>
              </Box>
            )}
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { paddingHorizontal: 12, paddingBottom: 24 },
  tabBar: { paddingHorizontal: 12, paddingTop: 8, paddingBottom: 4 },
  configSection: { paddingHorizontal: 12, paddingTop: 8 },
  sectionTitle: { fontSize: 16, fontWeight: '700', color: '#0b0918', marginBottom: 4 },
  sectionSub: { fontSize: 12, color: '#6b7280', marginBottom: 12 },
  loading: { padding: 22, alignItems: 'center' },
  loadingText: { color: C.text2, fontSize: 14 },
  inputRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, paddingHorizontal: 4 },
  inputLabel: { fontSize: 13, color: '#374151', flex: 2, marginRight: 8 },
  inputs: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 3 },
  input: { flex: 1, height: 40, borderColor: '#d1d5db', borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, color: '#0b0918' },
  toText: { fontSize: 13, color: C.text3, width: 16, textAlign: 'center' },
  saveText: { color: '#0b0918', fontWeight: '700', textAlign: 'center', fontSize: 15 },
});
