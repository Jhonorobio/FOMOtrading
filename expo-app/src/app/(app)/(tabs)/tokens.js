import { useRouter } from 'expo-router';
import TelegramMessagesFeed from '../../../components/TelegramMessagesFeed';
import { Screen } from '../../../components/ui';

// Module-level ref to pass the selected token to the Trade tab
export const pendingTokenRef = { current: null };

export default function TokensScreen() {
  const router = useRouter();
  const onTokenPress = (t) => {
    pendingTokenRef.current = t;
    router.push('/(app)/(tabs)');
  };

  return (
    <Screen title="Tokens">
      <TelegramMessagesFeed onTokenPress={onTokenPress} />
    </Screen>
  );
}
