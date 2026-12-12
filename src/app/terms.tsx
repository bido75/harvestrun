import { InlineLink, LegalText, PublicPage } from '@/components/marketing-consent';
import { Card, Loading, Notice, P, Screen } from '@/components/ui';
import { useApi } from '@/lib/use-api';

type Doc = { title: string; version: string; body_markdown: string; draft: boolean };

/** /terms: public terms of service. Text messaging terms live on /sms-terms. */
export default function Terms() {
  const { data: doc, error } = useApi<Doc>('/api/legal/terms', 0);
  return (
    <Screen>
      <PublicPage title="Terms of Service">
        <P>Text messages from HarvestRun are covered by our <InlineLink href="/sms-terms">SMS Terms</InlineLink>.</P>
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
