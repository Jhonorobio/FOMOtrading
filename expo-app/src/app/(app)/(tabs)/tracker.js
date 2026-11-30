import { useState } from 'react';
import { router } from 'expo-router';
import { View } from 'react-native';
import TrackerFeed from '../../../components/TrackerFeed';
import { Screen, Seg } from '../../../components/ui';

export default function TrackerScreen() {
  const [tab, setTab] = useState('all');

  return (
    <Screen title="Tracker">
      <View style={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: 4 }}>
        <Seg
          options={[
            { value: 'all', label: 'Todos' },
            { value: 'filtered', label: 'Filtrados' },
          ]}
          value={tab}
          onChange={setTab}
        />
      </View>
      {tab === 'all' && <TrackerFeed mode="all" />}
      {tab === 'filtered' && <TrackerFeed mode="filtered" />}
    </Screen>
  );
}
