import { LegalText, PublicPage, useProgram } from '@/components/marketing-consent';
import { Card, H3, Loading, Notice, P, Screen } from '@/components/ui';
import { useApi } from '@/lib/use-api';

type Doc = { title: string; version: string; body_markdown: string; draft: boolean };

/** /privacy: public privacy policy, plus the text-messaging section carriers require. */
export default function Privacy() {
  const { data: doc, error } = useApi<Doc>('/api/legal/privacy', 0);
  const { data: p } = useProgram();
  return (
    <Screen>
      <PublicPage title="Privacy Policy">
        <Card>
          <H3>Text messaging and mobile information</H3>
          {p ? <P>{p.privacy_sms_clause}</P> : <Loading />}
          <P small>When you opt in to HarvestRun texts or emails we record your name, contact details, ZIP code, interests, the exact consent wording you saw, the time, page, IP address and browser. We keep these consent records for at least 5 years, even after you opt out or close your account, as proof of your choice. Reply STOP to any text or use the unsubscribe link in any email to opt out.</P>
        </Card>
        {error ? <Notice>{error}</Notice> : !doc ? <Loading /> : (
          <Card>
            <P small muted>Version {doc.version}</P>
            <LegalText markdown={doc.body_markdown} />
          </Card>
        )}
      </PublicPage>
    </Screen>
  );
}
