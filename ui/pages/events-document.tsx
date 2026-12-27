import { Box, Group, Text, ThemeIcon } from '@mantine/core';
import { TablerIcon } from '@ein/ui/components';
import { Link, useSearchParams } from 'react-router-dom';

/**
 * One `events-documents` entry, as Home's events and a dashboard's Coming up draw it: the
 * document's title, whether it is due or expires, and a bill's amount, linking to the document.
 * Everything it shows is in its query (`document`, `title`, `what`, `amount`), so it runs nothing;
 * the page beside it says when.
 */
export default function EventsDocumentEntry() {
  const [params] = useSearchParams();
  const amount = params.get('amount');
  return (
    <Box component={Link} to={`/documents?document=${encodeURIComponent(params.get('document') ?? '')}`} style={{ textDecoration: 'none', color: 'inherit' }}>
      <Group gap='xs' wrap='nowrap' style={{ minWidth: 0 }}>
        <ThemeIcon size={30} radius='xl' variant='light' color='blue' style={{ flex: 'none' }}>
          <TablerIcon name='file-text' size={16} />
        </ThemeIcon>
        <Text size='sm' lineClamp={2} style={{ minWidth: 0 }}>
          {params.get('title')} <Text span c='dimmed' inherit>· {params.get('what') === 'due' ? 'Due' : 'Expires'}{amount ? ` · ${amount}` : ''}</Text>
        </Text>
      </Group>
    </Box>
  );
}
