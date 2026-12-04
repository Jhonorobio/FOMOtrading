// Photon Graduados feed — tokens graduated from Photon memescope col3.
// Source: GET /api/photon-grads (server poller).
import { useEffect, useState } from 'react';
import { View, Text, Pressable, StyleSheet, ScrollView, ActivityIndicator, Linking } from 'react-native';
import { router } from 'expo-router';
import { api } from '../lib/api';
import { C } from '../lib/theme';
import { formatCompactUsd } from '../lib/format';
import { SectionHeader, Notice } from './ui';
import Avatar from './Avatar';

const POLL_MS = 5000;

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit' }) + ' ' +
    d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}

export default function PhotonFeed() {
  const [tokens, setTokens] = useState(null);
  const [error, setError] = useState('');
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let alive = true;
    let timer;
    const tick = async () => {
      try {
        const d = await api.photonGrads();
        if (!alive) return;
        setTokens(d.tokens ?? []);
        setEnabled(d.enabled ?? false);
        setError('');
      } catch (e) {
        if (alive) setError(e?.message || 'No se pudo cargar Photon Graduados');
      } finally {
        if (alive) timer = setTimeout(tick, POLL_MS);
      }
    };
    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const list = (tokens || []).slice().filter((t) => t.visible !== false).sort((a, b) => (b.firstSeenAt || 0) - (a.firstSeenAt || 0));

  const onTokenPress = (t) => {
    router.push(`/(app)/(tabs)/index?ref=${encodeURIComponent(`solana:${t.address}`)}`);
  };

  const openOnPhoton = async (t) => {
    const url = `https://photon-sol.tinyastro.io/en/lp/${t.address}`;
    try { await Linking.openURL(url); } catch {}
  };

  const openOnFomo = async (t) => {
    const url = `https://fomo.family/tokens/solana/${t.address}`;
    try { await Linking.openURL(url); } catch {}
  };

  const title = `Photon Graduados${enabled ? '' : ' (desactivado en servidor)'}`;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={k.scroll}>
      <SectionHeader title={title} count={list.length} />

      {!enabled && (
        <Notice kind="err" text="Photon Graduados está desactivado en el servidor." />
      )}

      {error ? <Notice kind="err" text={error} /> : null}

      {tokens == null && !error && (
        <View style={k.loading}>
          <ActivityIndicator color={C.paper} />
        </View>
      )}

      {tokens != null && list.length === 0 && !error && (
        <View style={k.empty}>
          <Text style={k.emptyTitle}>Sin graduados</Text>
          <Text style={k.emptySub}>
            Esperando tokens que se gradúen en Photon memescope...
          </Text>
        </View>
      )}

      {list.map((t) => (
        <View key={t.address} style={k.card}>
          <Pressable style={k.cardMain} onPress={() => onTokenPress(t)}>
            <Avatar symbol={t.symbol || '?'} chainId="solana" address={t.address} size={34} imageUrl={t.logo} />
            <View style={k.cardInfo}>
              <View style={k.symbolRow}>
                <Text style={k.cardSymbol}>{t.symbol || t.address.slice(0, 8)}</Text>
                {t.visible === false && <Text style={k.cardAge}>left</Text>}
              </View>
              <Text numberOfLines={1} style={k.cardName}>{t.name || 'Token desconocido'}</Text>
              <View style={k.cardMeta}>
                <Text style={k.cardTime}>{formatTime(t.createdAt)}</Text>
                {t.holders != null && t.holders > 0 ? (
                  <Text style={k.cardFomo}>Holders: {t.holders}</Text>
                ) : null}
                {t.buys != null && t.buys > 0 ? (
                  <Text style={k.cardKol}>Buys: {t.buys}</Text>
                ) : null}
                {t.sells != null && t.sells > 0 ? (
                  <Text style={k.cardPump}>Sells: {t.sells}</Text>
                ) : null}
                {t.marketCap != null ? (
                  <Text style={k.cardAxiomTraders}>MC: {formatCompactUsd(t.marketCap)}</Text>
                ) : null}
                {t.volume != null && t.volume > 0 ? (
                  <Text style={k.cardCallouts}>Vol: {formatCompactUsd(t.volume)}</Text>
                ) : null}
              </View>
            </View>
          </Pressable>
          <View style={k.cardActions}>
            <Pressable style={({ pressed }) => [k.linkBtn, pressed && k.pressed]} onPress={() => openOnPhoton(t)}>
              <Text style={k.linkText}>Photon</Text>
            </Pressable>
            <Pressable style={({ pressed }) => [k.linkBtn, pressed && k.pressed]} onPress={() => openOnFomo(t)}>
              <Text style={k.linkText}>FOMO</Text>
            </Pressable>
            <Pressable style={({ pressed }) => [k.linkBtn, pressed && k.pressed]} onPress={() => onTokenPress(t)}>
              <Text style={k.linkText}>Trade</Text>
            </Pressable>
          </View>
        </View>
      ))}

      <Text style={k.foot}>Tokens graduados de Photon memescope · se actualiza cada 5s</Text>
    </ScrollView>
  );
}

const k = StyleSheet.create({
  scroll: { paddingHorizontal: 12, paddingBottom: 24 },
  loading: { padding: 22, alignItems: 'center' },
  empty: { alignItems: 'center', paddingVertical: 40 },
  emptyTitle: { fontSize: 16, fontWeight: '700', color: C.text, marginBottom: 6 },
  emptySub: { fontSize: 13, color: C.text2, textAlign: 'center', paddingHorizontal: 24 },
  foot: { fontSize: 11, color: C.text3, textAlign: 'center', paddingHorizontal: 12 },
  card: { backgroundColor: C.bg2, borderRadius: 10, marginVertical: 6, padding: 10, borderWidth: 1, borderColor: C.line },
  cardMain: { flexDirection: 'row', alignItems: 'center' },
  cardInfo: { flex: 1, marginLeft: 10 },
  cardActions: { flexDirection: 'row', gap: 6, marginTop: 8 },
  symbolRow: { flexDirection: 'row', alignItems: 'baseline' },
  cardSymbol: { fontSize: 15, fontWeight: '700', color: C.text },
  cardAge: { fontSize: 11, color: C.text3, marginLeft: 4 },
  cardName: { fontSize: 12, color: C.text2, marginTop: 2 },
  cardMeta: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 },
  cardTime: { fontSize: 11, color: C.text3 },
  cardFomo: { fontSize: 11, color: C.green },
  cardKol: { fontSize: 11, color: C.paper },
  cardPump: { fontSize: 11, color: C.red },
  cardAxiomTraders: { fontSize: 11, color: C.paper },
  cardCallouts: { fontSize: 11, color: C.text2 },
  linkBtn: { width: 44, height: 28, borderRadius: 6, alignItems: 'center', justifyContent: 'center', backgroundColor: C.bg3 },
  linkText: { fontSize: 10, fontWeight: '700', color: C.text },
});
