import { LeadCaptureCard, PublicPage } from '@/components/marketing-consent';
import { P, Screen } from '@/components/ui';

/** /subscribe: public "get updates" form (customers, farmers and gig workers). */
export default function Subscribe() {
  return (
    <Screen>
      <PublicPage title="Get HarvestRun updates">
        <P>Hear first about farm drops near you, new farms joining, and paid delivery or farm-shift work in your area. Every box is optional.</P>
        <LeadCaptureCard source="subscribe_page" title="Stay in the loop" />
      </PublicPage>
    </Screen>
  );
}
