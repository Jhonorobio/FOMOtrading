import { useState, useEffect } from 'react';
import { router } from 'expo-router';
import { View, Text, TextInput, Pressable, StyleSheet, ScrollView } from 'react-native';
import { Screen, Seg, Box, Notice } from '../../../components/ui';
import TrackerFeed from '../../../components/TrackerFeed';
import { api } from '../../../lib/api';
import { C } from '../../../lib/theme';

export default function TrackerScreen() {
  const [tab, setTab] = useState('all');
  const [config, setConfig] = useState(null);
  const [draft, setDraft] = useState({ calloutFomoMin: 2, calloutAxiomMin: 2, traderFomoMin: 1, traderAxiomMin: 1 });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null); // { kind, text }

  const loadConfig = async () => {
    try {
      const data = await api.trackerConfig();
      const c = data?.config ?? { calloutFomoMin: 2, calloutAxiomMin: 2, traderFomoMin: 1, traderAxiomMin: 1 };
      setConfig(c);
      setDraft({ ...c });
    } catch (err) {
      console.error('[tracker] load config failed:', err.message);
      setConfig({ calloutFomoMin: 2, calloutAxiomMin: 2, traderFomoMin: 1, traderAxiomMin: 1 });
      setDraft({ calloutFomoMin: 2, calloutAxiomMin: 2, traderFomoMin: 1, traderAxiomMin: 1 });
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
      const data = await api.setTrackerConfig({
        calloutFomoMin: Number(draft.calloutFomoMin),
        calloutAxiomMin: Number(draft.calloutAxiomMin),
        traderFomoMin: Number(draft.traderFomoMin),
        traderAxiomMin: Number(draft.traderAxiomMin),
      });
      setConfig(data?.config ?? draft);
      setMsg({ kind: 'ok', text: 'Configuración guardada' });
      setTimeout(() => setMsg(null), 3000);
    } catch (err) {
      setMsg({ kind: 'err', text: err?.message || 'Error guardando' });
      setTimeout(() => setMsg(null), 4000);
    } finally {
      setSaving(false);
    }
  }

  const c = config ?? draft;

  return (
    <Screen title="Tracker" right={!loading ? (
      <Pressable style={styles.rightBtn} onPress={() => setTab(tab === 'config' ? 'all' : 'config')}>
        <Text style={styles.rightText}>{tab === 'config' ? 'Volver' : 'Config'}</Text>
      </Pressable>
    ) : null}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.tabBar}>
          <Seg
            options={[
              { value: 'all', label: 'Todos' },
              { value: 'filtered', label: 'Filtrados' },
              { value: 'config', label: 'Config' },
            ]}
            value={tab}
            onChange={setTab}
          />
        </View>

        {msg && (
          <Notice kind={msg.kind} text={msg.text} />
        )}

        {tab === 'all' && <TrackerFeed mode="all" />}
        {tab === 'filtered' && <TrackerFeed mode="filtered" />}

        {tab === 'config' && (
          <View style={styles.configSection}>
            <Box>
              <Text style={styles.sectionTitle}>Filtros del Tracker</Text>
              <Text style={styles.sectionSub}>Estos valores se usan para decidir si un token pasa a &apos;Filtrados&apos;</Text>

              <View style={styles.inputRow}>
                <Text style={styles.inputLabel}>Callouts FOMO mín:</Text>
                <TextInput
                  style={styles.input}
                  value={String(draft.calloutFomoMin ?? '')}
                  onChangeText={(t) => setDraft({ ...draft, calloutFomoMin: t })}
                  keyboardType="numeric"
                  placeholder="2"
                />
              </View>

              <View style={styles.inputRow}>
                <Text style={styles.inputLabel}>Callouts Axiom mín:</Text>
                <TextInput
                  style={styles.input}
                  value={String(draft.calloutAxiomMin ?? '')}
                  onChangeText={(t) => setDraft({ ...draft, calloutAxiomMin: t })}
                  keyboardType="numeric"
                  placeholder="2"
                />
              </View>

              <View style={styles.inputRow}>
                <Text style={styles.inputLabel}>Traders FOMO mín:</Text>
                <TextInput
                  style={styles.input}
                  value={String(draft.traderFomoMin ?? '')}
                  onChangeText={(t) => setDraft({ ...draft, traderFomoMin: t })}
                  keyboardType="numeric"
                  placeholder="1"
                />
              </View>

              <View style={styles.inputRow}>
                <Text style={styles.inputLabel}>Traders Axiom mín:</Text>
                <TextInput
                  style={styles.input}
                  value={String(draft.traderAxiomMin ?? '')}
                  onChangeText={(t) => setDraft({ ...draft, traderAxiomMin: t })}
                  keyboardType="numeric"
                  placeholder="1"
                />
              </View>

              <Pressable
                style={[{ backgroundColor: C.paper }, saving && { opacity: 0.6 }]}
                onPress={saveConfig}
                disabled={saving}
              >
                <Text style={styles.saveText}>{saving ? 'Guardando…' : 'Guardar configuración'}</Text>
              </Pressable>
            </Box>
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
  inputRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, paddingHorizontal: 4 },
  inputLabel: { fontSize: 13, color: '#374151', width: 150 },
  input: { flex: 1, height: 40, borderColor: '#d1d5db', borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, color: '#0b0918' },
  saveText: { color: '#0b0918', fontWeight: '700', textAlign: 'center', fontSize: 15 },
  rightBtn: { paddingHorizontal: 12, paddingVertical: 6 },
  rightText: { fontSize: 13, color: '#0b0918', fontWeight: '600' },
});
