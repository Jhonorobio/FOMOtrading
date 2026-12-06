// Pulse Migrated feed — tokens migrated on Pulse (trenchers.ai).
// Source: GET /api/pulse-migrated on the paper server — it is the only caller of the
// external endpoint (polls https://pulse-production.trenchers.ai/pulse/migrated every 700ms).
import { useEffect, useState } from 'react';
import { View, Text, Pressable, StyleSheet, ScrollView, ActivityIndicator, Linking } from 'react-native';
import { router } from 'expo-router';
import { api } from '../lib/api';
import { C } from '../lib/theme';
import { formatCompactUsd } from '../lib/format';
import { SectionHeader, Notice } from './ui';
import Avatar from './Avatar';

const POLL_MS = 700;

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

export default function PulseFeed() {
  const [tokens, setTokens] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    let timer;
    const tick = async () => {
      try {
        const d = await api.pulseMigrated();
        if (!alive) return;
        // Filter: only tokens with LP burned
        const filtered = (d.states ?? []).filter((t) => t.lp_burned === true);
        setTokens(filtered);
        setError('');
      } catch (e) {
        if (alive) setError(e?.message || 'No se pudo cargar Pulse');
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

  const list = (tokens || [])
    .slice()
    .sort((a, b) => new Date(b.migrated_at || b.detected_at || 0) - new Date(a.migrated_at || a.detected_at || 0));

  const onTokenPress = (t) => {
    router.push(`/(app)/(tabs)/index?ref=${encodeURIComponent(`solana:${t.mint}`)}`);
  };

  const openOnPulse = async (t) => {
    // Pulse doesn't have a direct token page URL pattern we can reliably link to,
    // so we fall back to DexScreener or just open the main pool if available.
    const url = t.main_pool ? `https://dexscreener.com/solana/${t.main_pool}` : `https://dexscreener.com/solana/${t.mint}`;
    try { await Linking.openURL(url); } catch {}
  };

  const openOnFomo = async (t) => {
    const url = `https://fomo.family/tokens/solana/${t.mint}`;
    try { await Linking.openURL(url); } catch {}
  };

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={k.scroll}>
      <SectionHeader title="Pulse Migrated (LP burned)" count={list.length} />

      {error ? <Notice kind="err" text={error} /> : null}

      {tokens == null && !error && (
        <View style={k.loading}>
          <ActivityIndicator color={C.paper} />
        </View>
      )}

      {tokens != null && list.length === 0 && !error && (
        <View style={k.empty}>
          <Text style={k.emptyTitle}>Sin tokens con LP quemado</Text>
          <Text style={k.emptySub}>
            Todos los tokens migrados tienen LP sin quemar o aún no hay datos.
          </Text>
        </View>
      )}

      {list.map((t) => (
        <View key={t.mint} style={k.card}>
          <Pressable style={k.cardMain} onPress={() => onTokenPress(t)}>
            <Avatar symbol={t.symbol || '?'} chainId="solana" address={t.mint} size={34} imageUrl={t.image_url} />
            <View style={k.cardInfo}>
              <View style={k.symbolRow}>
                <Text style={k.cardSymbol}>{t.symbol || t.mint.slice(0, 8)}</Text>
                {t.source && (
                  <Text style={k.cardAge}>{t.source}</Text>
                )}
              </View>
              <Text numberOfLines={1} style={k.cardName}>{t.name || 'Token desconocido'}</Text>
              <View style={k.cardMeta}>
                <Text style={k.cardTime}>{formatTime(t.migrated_at || t.last_trade_at)}</Text>
                {t.pro_traders_count != null && t.pro_traders_count > 0 ? (
                  <Text style={k.cardFomo}>Pro: {t.pro_traders_count}</Text>
                ) : null}
                {t.kol_count != null && t.kol_count > 0 ? (
                  <Text style={k.cardKol}>KOL: {t.kol_count}</Text>
                ) : null}
                {t.holder_count != null && t.holder_count > 0 ? (
                  <Text style={k.cardPump}>Holders: {t.holder_count}</Text>
                ) : null}
                {t.market_cap_usd != null ? (
                  <Text style={k.cardAxiomTraders}>MC: {formatCompactUsd(t.market_cap_usd)}</Text>
                ) : null}
                {t.volume_24h_usd != null && t.volume_24h_usd > 0 ? (
                  <Text style={k.cardCallouts}>Vol24h: {formatCompactUsd(t.volume_24h_usd)}</Text>
                ) : null}
              </View>
            </View>
          </Pressable>
          <View style={k.cardActions}>
            <Pressable style={({ pressed }) => [k.linkBtn, pressed && k.pressed]} onPress={() => openOnPulse(t)}>
              <Text style={k.linkText}>Dex</Text>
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

      <Text style={k.foot}>Solo LP quemado · se actualiza cada 700ms</Text>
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
