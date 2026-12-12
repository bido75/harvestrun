import { Text } from 'react-native';
import { InlineLink, PublicPage, useProgram } from '@/components/marketing-consent';
import { Card, H3, Loading, P, Screen } from '@/components/ui';

const B = ({ children }: { children: string }) => <Text style={{ fontWeight: '800' }}>{children}</Text>;

/** /sms-terms: the SMS program terms carriers check for (program, frequency, rates, STOP/HELP, support, liability). */
export default function SmsTerms() {
  const { data: p } = useProgram();
  return (
    <Screen>
      <PublicPage title="HarvestRun Texts: SMS Terms">
        {!p ? <Loading /> : (
          <Card>
            <H3>Program</H3>
            <P><B>HarvestRun Texts</B> sends (1) order and delivery updates for HarvestRun orders, and (2) only if you separately opt in, offers, seasonal farm drops and new-farm alerts.</P>
            <H3>How to opt in</H3>
            <P>Check the optional text-message box when you create an account, at checkout, on <InlineLink href="/sms-opt-in">/sms-opt-in</InlineLink>, or in Profile › Preferences. You can also text <B>JOIN</B> to {p.sms_number ?? 'our HarvestRun number'} for offers. Consent is not a condition of purchase.</P>
            <H3>Message frequency</H3>
            <P>Order and delivery texts: frequency varies by order. Offers and farm drops: {p.sms_frequency}.</P>
            <H3>Costs</H3>
            <P><B>Message and data rates may apply.</B></P>
            <H3>Opt out and help</H3>
            <P><B>Reply STOP to cancel at any time.</B> You&apos;ll get one confirmation text and no more messages. <B>Reply HELP for help.</B> Reply START to resubscribe.</P>
            <P>Support: {p.support_email} · {p.support_phone}</P>
            <H3>Carriers</H3>
            <P>Carriers are not liable for delayed or undelivered messages.</P>
            <H3>Privacy</H3>
            <P>{p.privacy_sms_clause} See our <InlineLink href="/privacy">Privacy Policy</InlineLink>.</P>
            <P small muted>Operated by {p.legal_name}, {p.postal_address}.</P>
          </Card>
        )}
      </PublicPage>
    </Screen>
  );
}
