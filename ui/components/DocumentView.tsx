import { Box, Button, Center, Stack, Text } from '@mantine/core';
import { PageLoader, TablerIcon } from '@ein/ui/components';
import { displayUrl, documentViewUrl, fileUrl, versionedUrl } from '@ein/ui/lib';
import { useEffect, useState } from 'react';
import type { DocumentCard } from '../../lib/api.ts';

/**
 * The document itself: a PDF in the browser's own reader, or the PDF a Word, OpenDocument or RTF
 * file was made into; a picture as its largest rendition; text as text. On a phone, whose browser
 * may not show a PDF inside a page, its first page and a button that opens it.
 */
export function DocumentView({ document, compact }: { document: DocumentCard; compact: boolean }) {
  const mimetype = document.mimetype ?? '';
  const [pdf, setPdf] = useState<string | null | undefined>(undefined);
  const [text, setText] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);
  const [picture, setPicture] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setPdf(undefined);
    setText(null);
    setBroken(false);
    setPicture(0);
    // A scan's or a picture's searchable copy, whose text can be selected, before the original.
    const url = document.searchable ? fileUrl(document.searchable) : documentViewUrl(document.path, mimetype, true);
    if (url) {
      // The original and its searchable copy are there; a converted PDF exists only once the media pipeline made it.
      const there = url === fileUrl(document.path) || (document.searchable !== undefined && url === fileUrl(document.searchable));
      const shown = versionedUrl(url, document);
      if (there) setPdf(shown);
      else void fetch(shown, { method: 'HEAD', signal: controller.signal }).then((response) => setPdf(response.ok ? shown : null), () => {});
    } else {
      setPdf(null);
      if (mimetype.startsWith('text/')) {
        void fetch(fileUrl(document.path), { headers: { Range: 'bytes=0-262143' }, signal: controller.signal })
          .then((response) => response.ok ? response.text() : '')
          .then(setText, () => {});
      }
    }
    return () => controller.abort();
  }, [document.path, document.version, document.searchable, mimetype]);

  const firstPage = (
    <img
      src={versionedUrl(displayUrl(document.path, 'document', true), document)}
      alt={document.title}
      onError={() => setBroken(true)}
      style={{ maxWidth: '100%', maxHeight: '60vh', background: 'white', display: broken ? 'none' : undefined }}
    />
  );

  if (pdf === undefined) return <PageLoader />;
  if (pdf && compact) {
    return (
      <Stack align='center' p='md'>
        {firstPage}
        <Button component='a' href={pdf} target='_blank' rel='noopener' variant='light' leftSection={<TablerIcon name='file-text' size={16} />}>Open the document</Button>
      </Stack>
    );
  }
  if (pdf) return <Box component='iframe' src={pdf} title={document.title} style={{ width: '100%', height: '100%', border: 0, background: 'white' }} />;
  if (mimetype.startsWith('image/') && picture < 2) {
    // Its largest rendition, else the file itself while there is none yet; a HEIC the browser cannot show is neither.
    return (
      <Center h='100%' p='md'>
        <img
          key={picture}
          src={picture === 0
            ? displayUrl(document.path, 'photo', true, document.width && document.height ? { width: document.width, height: document.height } : undefined)
            : fileUrl(document.path)}
          alt={document.title}
          onError={() => setPicture((tried) => tried + 1)}
          style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
        />
      </Center>
    );
  }
  if (text !== null) {
    return (
      <Box
        component='pre'
        p='lg'
        m={0}
        style={{ height: '100%', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 'var(--mantine-font-size-sm)' }}
      >
        {text}
      </Box>
    );
  }
  return (
    <Stack align='center' justify='center' h='100%' p='md'>
      {!broken && firstPage}
      {broken && <TablerIcon name='file' size={48} color='var(--mrx-text-tertiary)' />}
      <Text size='sm' c='dimmed'>This document cannot be shown here.</Text>
      <Button component='a' href={fileUrl(document.path)} download={document.name} variant='light' leftSection={<TablerIcon name='download' size={16} />}>Download</Button>
    </Stack>
  );
}
