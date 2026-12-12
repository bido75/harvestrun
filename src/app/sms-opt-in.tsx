import { Text, View } from 'react-native';
import { InlineLink, LeadCaptureCard, PublicPage, useProgram } from '@/components/marketing-consent';
import { Card, H3, Loading, P, Screen } from '@/components/ui';
import { colors } from '@/constants/theme';

/** /sms-opt-in: public page for HarvestRun texts. This is the URL given to carrier reviewers. */
export default function SmsOptIn() {
  const { data: p } = useProgram();
  return (
    <Screen>
      <PublicPage title="Get HarvestRun texts">
        <P>HarvestRun connects you with local farms. Neighbors deliver your order, or you pick it up. Sign up below to get texts from HarvestRun. Every box is optional and you can buy without checking any of them.</P>
        <LeadCaptureCard source="sms_opt_in_page" title="Sign up for texts" smsFirst showInterestedAs={false}
          intro="Pick what you want: offers and seasonal farm drops, order and delivery updates, or both." />
        {!p ? <Loading /> : (
          <Card>
            <H3>What you&apos;ll get</H3>
            <P small><Text style={{ fontWeight: '700' }}>Offers & farm drops:</Text> fresh harvests near you, new farms and the occasional discount. {p.sms_frequency}.</P>
            <P small><Text style={{ fontWeight: '700' }}>Order & delivery updates:</Text> confirmations, driver on the way, delivered, substitutions. Frequency varies by order.</P>
            <P small muted>Example offer: “{p.sample_messages.marketing}”</P>
            <P small muted>Example update: “{p.sample_messages.transactional}”</P>
            <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 8, gap: 4 }}>
              {p.sms_number ? <P small>Or text <Text style={{ fontWeight: '800' }}>JOIN</Text> to {p.sms_number} to get offers.</P> : <P small>Or text <Text style={{ fontWeight: '800' }}>JOIN</Text> to our HarvestRun number to get offers.</P>}
              <P small>Message and data rates may apply. Reply <Text style={{ fontWeight: '800' }}>STOP</Text> to cancel at any time. Reply <Text style={{ fontWeight: '800' }}>HELP</Text> for help, or contact {p.support_email} / {p.support_phone}.</P>
              <P small>Consent is not a condition of purchase. We never sell or share your number or text consent. <InlineLink href="/sms-terms">SMS Terms</InlineLink> · <InlineLink href="/privacy">Privacy Policy</InlineLink></P>
            </View>
          </Card>
        )}
      </PublicPage>
    </Screen>
  );
}
