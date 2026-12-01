import { Group, Skeleton, Text } from '@mantine/core';
import { RollingList } from '@ein/ui/components';
import { usePolledCommand } from '@ein/ui/hooks';
import { shq } from '@ein/ui/lib';
import { useSearchParams } from 'react-router-dom';
import type { DocumentFieldDef, DocumentPage } from '../../lib/api.ts';
import { formatValue } from '../../lib/fields.ts';

/** How many documents a card lists at most, rolling by when they do not all fit. */
const SHOWN = 50;

/**
 * `/cards/documents/view`: the documents a saved view (`view`) lists, in its order, each with the
 * values of the fields the view shows, rolling by when they do not all fit. Read again every few
 * minutes, so a view of what falls due follows the days.
 */
export default function DocumentViewCard() {
  const [params] = useSearchParams();
  const view = params.get('view') ?? '';
  const page = usePolledCommand<DocumentPage>(`documents --view ${shq(view)} --limit ${SHOWN}`, view !== '', 10 * 60_000);
  const views = usePolledCommand<{ slug: string; columns: string[] }[]>('document-views', view !== '', 60 * 60_000);
  const fields = usePolledCommand<DocumentFieldDef[]>('document-fields', view !== '', 60 * 60_000);

  if (!page.data) {
    if (!page.error) return <Skeleton height='60%' radius='md' />;
    return <Text size='sm' c='dimmed' ta='center' mt='lg'>This view cannot be read here.</Text>;
  }
  if (page.data.documents.length === 0) return <Text size='sm' c='dimmed' ta='center' mt='lg'>Nothing in this view</Text>;
  const columns = (views.data?.find((each) => each.slug === view)?.columns ?? [])
    .map((slug) => fields.data?.find((field) => field.slug === slug))
    .filter((field): field is DocumentFieldDef => Boolean(field));

  return (
    <RollingList gap='0.5em' style={{ fontSize: 'clamp(0.85rem, 4.4cqmin, 1.4rem)' }}>
      {page.data.documents.map((document) => (
        <Group key={document.path} gap='sm' wrap='nowrap' align='center'>
          <Text inherit lineClamp={1} style={{ flex: 1, minWidth: 0 }}>{document.title}</Text>
          {columns.map((field) => {
            const value = document.fields?.[field.slug];
            return value === undefined ? null : <Text key={field.slug} inherit size='0.8em' c='dimmed' style={{ flex: 'none' }}>{formatValue(value)}</Text>;
          })}
        </Group>
      ))}
    </RollingList>
  );
}
