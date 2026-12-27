import { Box, Button, Paper } from '@mantine/core';
import { EmptyState, PageBar, PageLoader, TablerIcon } from '@ein/ui/components';
import { useCommand, usePhone } from '@ein/ui/hooks';
import { fileUrl, shq } from '@ein/ui/lib';
import type { DocumentCard } from '../../lib/api.ts';
import { DocumentView } from './DocumentView.tsx';

/**
 * A document as whoever opened its share link sees it: the document and a button to download it, its
 * searchable copy when it has one, and nothing of what the household says about it.
 */
export function SharedDocument({ path }: { path: string }) {
  const phone = usePhone();
  const { data: document, error } = useCommand<DocumentCard>(`document-show ${shq(path)}`);
  const stem = document?.name.replace(/\.[^.]+$/, '');
  return (
    <Paper
      radius={0}
      bg='var(--mrx-surface-base)'
      style={{ height: 'calc(100dvh - var(--app-shell-header-offset, 48px))', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
    >
      <PageBar
        title={document?.title ?? 'Document'}
        pattern='mixed'
        controls={document && (
          <Button
            component='a'
            href={fileUrl(document.searchable ?? document.path)}
            download={document.searchable ? `${stem}.pdf` : document.name}
            variant='light'
            size='sm'
            leftSection={<TablerIcon name='download' size={16} />}
          >
            Download
          </Button>
        )}
      />
      <Box style={{ flex: 1, minHeight: 0, overflow: phone ? 'auto' : undefined }}>
        {document
          ? <DocumentView document={document} compact={phone} />
          : error
          ? <EmptyState title='This document cannot be opened'>Ask the person who shared it to send you a new link.</EmptyState>
          : <PageLoader />}
      </Box>
    </Paper>
  );
}
