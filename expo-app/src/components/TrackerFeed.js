// Tracker feed — shows monitored tokens from specific Telegram channels.
// Mode: 'all' (all monitored) | 'filtered' (only those passing filters)
import { useEffect, useState } from 'react';
import { View, Text, Pressable, StyleSheet, ScrollView, ActivityIndicator, Linking, Clipboard } from 'react-native';
import { router } from 'expo-router';
import { api } from '../lib/api';
import { C } from '../lib/theme';
import { formatCompactUsd } from '../lib/format';
import { setPendingRef } from '../lib/tokenRefStore';
import { SectionHeader, Notice } from './ui';
import Avatar from './Avatar';

const POLL_MS = 2000;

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

export default function TrackerFeed({ mode = 'all' }) {
  const [tokens, setTokens] = useState(null);
  const [error, setError] = useState('');
  const [copyMsg, setCopyMsg] = useState(null); // { address, time }

  useEffect(() => {
    let alive = true;
    let timer;
    const tick = async () => {
      try {
        const d = mode === 'filtered' ? await api.trackerFiltered() : await api.trackerAll();
        if (!alive) return;
        setTokens(d.tokens ?? []);
        setError('');
      } catch (e) {
        if (alive) setError(e?.message || 'No se pudo cargar el tracker');
      } finally {
        if (alive) timer = setTimeout(tick, POLL_MS);
      }
    };
    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [mode]);

  const list = (tokens || []).slice().sort((a, b) => (b.detectedAt || 0) - (a.detectedAt || 0));

  const onTokenPress = (t) => {
    setPendingRef(`solana:${t.address}`);
    router.navigate('/index');
  };

  const openOnFomo = async (t) => {
    const url = `https://fomo.family/tokens/solana/${t.address}`;
    try { await Linking.openURL(url); } catch {}
  };

  const copyAddress = async (address) => {
    try {
      await Clipboard.setString(address);
      setCopyMsg({ address, time: Date.now() });
      setTimeout(() => setCopyMsg(null), 2000);
    } catch {}
  };

  const title = mode === 'filtered' ? 'Filtrados' : 'Todos los monitoreados';

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={k.scroll}>
      <SectionHeader title={title} count={list.length} />

      {error ? <Notice kind="err" text={error} /> : null}

      {copyMsg && (
        <Notice kind="ok" text={`Copiado: ${copyMsg.address.slice(0, 6)}…${copyMsg.address.slice(-4)}`} />
      )}

      {tokens == null && !error && (
        <View style={k.loading}>
          <ActivityIndicator color={C.paper} />
        </View>
      )}

      {tokens != null && list.length === 0 && !error && (
        <View style={k.empty}>
          <Text style={k.emptyTitle}>Sin tokens</Text>
          <Text style={k.emptySub}>
            {mode === 'filtered'
              ? 'Ningún token cumple los filtros todavía (MC >= $5k, edad <= 5h, FOMO >= 8 o Axiom >= 5)'
              : 'Esperando tokens de los canales monitoreados...'}
          </Text>
        </View>
      )}

      {list.map((t) => (
        <View key={t.id} style={k.card}>
          <Pressable style={k.cardMain} onPress={() => onTokenPress(t)}>
            <Avatar symbol={t.symbol || '?'} chainId="solana" address={t.address} size={34} imageUrl={t.logo} />
            <View style={k.cardInfo}>
              <View style={k.symbolRow}>
                <Text style={k.cardSymbol}>{t.symbol || t.address.slice(0, 8)}</Text>
                {t.ageMinutes != null ? (
                  <Text style={k.cardAge}>{t.ageMinutes}m</Text>
                ) : null}
              </View>
              <Text numberOfLines={1} style={k.cardName}>{t.name || 'Token desconocido'}</Text>
              <View style={k.cardMeta}>
                <Text style={k.cardTime}>{formatTime(t.detectedAt)}</Text>
                {t.fomoTraders > 0 ? (
                  <Text style={k.cardFomo}>FOMO: {t.fomoTraders}</Text>
                ) : null}
                {t.kolTraders > 0 ? (
                  <Text style={k.cardKol}>KOL: {t.kolTraders}</Text>
                ) : null}
                {t.pumpTraders > 0 ? (
                  <Text style={k.cardPump}>Pump: {t.pumpTraders}</Text>
                ) : null}
                {t.axiomTraders > 0 ? (
                  <Text style={k.cardAxiomTraders}>AxiomT: {t.axiomTraders}</Text>
                ) : null}
                {(t.calloutFomo > 0 || t.calloutAxiom > 0 || t.calloutTwitter > 0 || t.calloutTwitter10k > 0) ? (
                  <Text style={k.cardCallouts}>
                    Calls: {[
                      t.calloutFomo > 0 ? `F:${t.calloutFomo}` : null,
                      t.calloutAxiom > 0 ? `A:${t.calloutAxiom}` : null,
                      t.calloutTwitter > 0 ? `T:${t.calloutTwitter}` : null,
                      t.calloutTwitter10k > 0 ? `T10k:${t.calloutTwitter10k}` : null,
                    ].filter(Boolean).join(' ')}
                  </Text>
                ) : null}
              </View>
            </View>
            <View style={k.cardStats}>
              <Text style={k.cardStatLabel}>Market cap</Text>
              <Text style={k.cardStatValue}>{t.marketCapUsd ? formatCompactUsd(t.marketCapUsd) : '—'}</Text>
              {t.entryMarketCapUsd && t.entryMarketCapUsd !== t.marketCapUsd ? (
                <Text style={k.cardEntry}>Entry: {formatCompactUsd(t.entryMarketCapUsd)}</Text>
              ) : null}
              {t.mcChangePct != null ? (
                <Text style={[k.cardChange, { color: t.mcChangePct >= 0 ? C.green : C.red }]}>
                  {t.mcChangePct >= 0 ? '+' : ''}{t.mcChangePct.toFixed(1)}%
                </Text>
              ) : null}
            </View>
          </Pressable>
          <Pressable style={({ pressed }) => [k.linkBtn, pressed && k.pressed]} onPress={() => openOnFomo(t)}>
            <Text style={k.linkText}>↗</Text>
          </Pressable>
          <Pressable style={({ pressed }) => [k.copyBtn, pressed && k.pressed]} onPress={() => copyAddress(t.address)}>
            <Text style={k.linkText}>📋</Text>
          </Pressable>
        </View>
      ))}

      <Text style={k.foot}>Tokens monitoreados · precios en vivo · se actualiza cada 2s</Text>
    </ScrollView>
  );
}

const k = StyleSheet.create({
  scroll: { paddingHorizontal: 12, paddingBottom: 24 },
  loading: { padding: 22, alignItems: 'center' },
  empty: { alignItems: 'center', padding: 22 },
  emptyTitle: { color: C.text, fontSize: 15, fontWeight: '700' },
  emptySub: { color: C.text3, fontSize: 13, marginTop: 4, textAlign: 'center' },
  card: { flexDirection: 'row', alignItems: 'flex-start', backgroundColor: C.bg2, borderWidth: 1, borderColor: C.line, borderRadius: 10, padding: 10, gap: 10, marginBottom: 6 },
  cardMain: { flex: 1, flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  cardInfo: { flex: 1, minWidth: 0 },
  symbolRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  cardSymbol: { color: C.text, fontSize: 15, fontWeight: '700' },
  cardAge: { color: C.text3, fontSize: 11, fontWeight: '600' },
  cardName: { color: C.text2, fontSize: 11, marginTop: 1 },
  cardMeta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 4 },
  cardTime: { color: C.text3, fontSize: 10 },
  cardFomo: { color: C.warning, fontSize: 10, marginTop: 2, fontWeight: '600' },
  cardKol: { color: '#f59e0b', fontSize: 10, marginTop: 2, fontWeight: '600' },
  cardPump: { color: C.green, fontSize: 10, marginTop: 2, fontWeight: '600' },
  cardAxiomTraders: { color: C.paper, fontSize: 10, marginTop: 2, fontWeight: '600' },
  cardCallouts: { color: C.text, fontSize: 10, marginTop: 2, fontWeight: '600' },
  cardStats: { alignItems: 'flex-end', minWidth: 60 },
  cardStatLabel: { color: C.text3, fontSize: 9, textTransform: 'uppercase', marginBottom: 2 },
  cardStatValue: { color: C.text, fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  cardEntry: { color: C.text3, fontSize: 10, marginTop: 2 },
  cardChange: { fontSize: 10, marginTop: 2, fontWeight: '700', fontVariant: ['tabular-nums'] },
  linkBtn: { width: 28, height: 28, borderRadius: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: C.bg3, marginTop: 2 },
  copyBtn: { width: 28, height: 28, borderRadius: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: C.bg3, marginTop: 2, marginLeft: 6 },
  linkText: { color: C.text2, fontSize: 14 },
  foot: { color: C.text3, fontSize: 11, textAlign: 'center', marginTop: 10 },
  pressed: { transform: [{ scale: 0.98 }], opacity: 0.9 },
});