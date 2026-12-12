import { router } from 'expo-router';
import { Text, View } from 'react-native';
import { LeadCaptureCard } from '@/components/marketing-consent';
import { Button, Card, Columns, Grid, H3, P, Row, Screen } from '@/components/ui';
import { colors } from '@/constants/theme';

const POINTS = [
  ['🛒', 'Shop local farms', 'Produce, eggs, dairy and butchered meat from farms near you, delivered the same day or in a neighborhood batch.'],
  ['🚜', 'Sell from your farm', 'List what you grow or raise. Gig workers pick up and deliver, or come help on paid farm shifts.'],
  ['🚚', 'Earn on your schedule', 'Deliver farm orders or pick up farm shifts near you. 100% of tips go to you.'],
] as const;

/** /welcome: public landing page with the lead capture form (signed-out web visitors land here). */
export default function Welcome() {
  return (
    <Screen>
      <Columns ratio={1.1}
        left={(
          <View style={{ gap: 16 }}>
            <Text accessibilityRole="header" style={{ fontSize: 34, fontWeight: '900', color: colors.primaryDark, letterSpacing: -0.6 }}>Fresh from local farms, delivered by neighbors</Text>
            <P>HarvestRun is an on-demand farm-to-door marketplace. Order from farms near you, and a local gig worker picks it up and brings it to your door.</P>
            <Row wrap>
              <Button title="Create an account" onPress={() => router.navigate('/sign-in')} />
              <Button variant="secondary" title="Sign in" onPress={() => router.navigate('/sign-in')} />
            </Row>
            <Grid min={220}>
              {POINTS.map(([emoji, title, body]) => (
                <Card key={title}><H3>{emoji} {title}</H3><P small muted>{body}</P></Card>
              ))}
            </Grid>
          </View>
        )}
        right={<LeadCaptureCard source="landing" title="Get first pick of the harvest" intro="Not ready to sign up? Leave your details and choose how we can reach you." />}
      />
    </Screen>
  );
}
