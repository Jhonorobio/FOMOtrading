// Photon Graduados tab — shows tokens graduated from Photon memescope col3,
// with inline filter config (no separate page).
import { useState, useEffect } from 'react';
import { ScrollView, Pressable, Text, TextInput, StyleSheet, View } from 'react-native';
import { Screen, Box, Notice } from '../../../components/ui';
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
  const [config, setConfig] = useState(null);
  const [draft, setDraft] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const data = await api.photonGrads();
        if (!alive) return;
        setConfig(data);
        const filters = data?.status?.filters?.col3 ?? {};
        const d = {};
        for (const f of FIELDS) {
          const v = filters[f.key];
          d[f.key] = { min: v?.min ?? '', max: v?.max ?? '' };
        }
        setDraft(d);
      } catch (err) {
        console.error('[photon] load failed:', err.message);
      } finally {
        if (alive) setLoading(false);
      }
    };
    tick();
    return () => { alive = false; };
  }, []);

  const enabled = config?.enabled ?? false;

  const saveFilters = async () => {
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
      const data = await api.setPhotonGradsConfig({ filters: { col3: filters } });
      setMsg({ kind: 'ok', text: 'Filtros guardados' });
      setEditing(false);
      setTimeout(() => setMsg(null), 3000);
      return data;
    } catch (err) {
      setMsg({ kind: 'err', text: err?.message || 'Error guardando filtros' });
      setTimeout(() => setMsg(null), 4000);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Screen title="Photon Grads">
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {loading ? (
          <View style={styles.loading}>
            <Text style={styles.loadingText}>Cargando…</Text>
          </View>
        ) : (
          <>
            {msg && <Notice kind={msg.kind} text={msg.text} />}

            {!enabled && (
              <Notice kind="err" text="Photon Graduados está desactivado en el servidor." />
            )}

            {/* Inline filter config — toggleable */}
            <View style={styles.cfgHeader} onPress={() => setEditing((v) => !v)}>
              <Text style={styles.cfgTitle}>
                {editing ? '▼ ' : '▲ '}Filtros de Photon Graduados (col3)
              </Text>
              <Text style={styles.cfgHint}>
                Se envían al servidor al consultar Photon memescope · {editing ? 'Ocultar' : 'Configurar'}
              </Text>
            </View>

            {editing && (
              <Box pad={false} style={styles.cfgBox}>
                {FIELDS.map((f) => (
                  <View key={f.key} style={styles.cfgRow}>
                    <Text style={styles.cfgLabel}>{f.label}</Text>
                    <View style={styles.cfgInputs}>
                      <TextInput
                        style={styles.cfgInput}
                        value={draft[f.key]?.min ?? ''}
                        onChangeText={(t) => setDraft({ ...draft, [f.key]: { ...draft[f.key], min: t.replace(/[^0-9.]/g, '') } })}
                        keyboardType="numeric"
                        placeholder={f.placeholder}
                      />
                      <Text style={styles.cfgTo}>a</Text>
                      <TextInput
                        style={styles.cfgInput}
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
                  onPress={saveFilters}
                  disabled={saving}
                >
                  <Text style={styles.cfgSave}>{saving ? 'Guardando…' : 'Guardar filtros'}</Text>
                </Pressable>
              </Box>
            )}

            <PhotonFeed />
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { paddingHorizontal: 12, paddingBottom: 24 },
  loading: { padding: 22, alignItems: 'center' },
  loadingText: { color: C.text2, fontSize: 14 },
  cfgHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 8, marginBottom: 8 },
  cfgTitle: { fontSize: 15, fontWeight: '700', color: '#0b0918' },
  cfgHint: { fontSize: 11, color: C.text3, marginTop: 2 },
  cfgBox: { backgroundColor: C.bg2, borderRadius: 10, borderWidth: 1, borderColor: C.line, padding: 12, marginBottom: 16 },
  cfgRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, paddingHorizontal: 4 },
  cfgLabel: { fontSize: 13, color: '#374151', flex: 2, marginRight: 8 },
  cfgInputs: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 3 },
  cfgInput: { flex: 1, height: 40, borderColor: '#d1d5db', borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, color: '#0b0918' },
  cfgTo: { fontSize: 13, color: C.text3, width: 16, textAlign: 'center' },
  cfgSave: { color: '#0b0918', fontWeight: '700', textAlign: 'center', fontSize: 15 },
});
