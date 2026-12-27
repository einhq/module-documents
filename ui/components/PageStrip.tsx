import { ActionIcon, Alert, Box, Button, Center, Checkbox, Group, Loader, Modal, ScrollArea, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { DragDropContext, Draggable, Droppable, type DropResult } from '@hello-pangea/dnd';
import { TablerIcon } from '@ein/ui/components';
import { fileUrl, shq, versionedUrl } from '@ein/ui/lib';
import { execCommand, notify } from '@ein/ui/signals';
import { LINK_LEFT, PHOTO_LINK_LEFT } from '../lib/link-left.ts';
import { type CSSProperties, useEffect, useState } from 'react';
import type { DocumentCard, DocumentPage, DocumentPages, MergedDocument, PageSheet, SplitDocument } from '../../lib/api.ts';

/** The side of the square a page is shown in, upright or lying down, in pixels. */
const SIDE = 120;

/** A page as the strip has it: its number in the document as it is, its turn, and whether it goes. */
type StripPage = { page: number; turn: number; removed: boolean };

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** A page's picture, cut out of the sheet and turned as asked. */
function Picture({ sheet, url, page, turn }: { sheet: PageSheet; url: string; page: number; turn: number }) {
  const { width, height } = sheet.pages[page - 1];
  // The sheet's tiles are larger than shown, so they stay sharp on a dense screen.
  const scale = SIDE / Math.max(sheet.tile.width, sheet.tile.height);
  const column = (page - 1) % sheet.columns;
  const row = Math.floor((page - 1) / sheet.columns);
  return (
    <Box
      style={{
        width: width * scale,
        height: height * scale,
        backgroundImage: `url("${url}")`,
        backgroundPosition: `-${column * sheet.tile.width * scale}px -${row * sheet.tile.height * scale}px`,
        backgroundSize: `${sheet.columns * sheet.tile.width * scale}px auto`,
        transform: turn ? `rotate(${turn}deg)` : undefined,
        boxShadow: '0 0 0 1px var(--mantine-color-default-border)',
      }}
    />
  );
}

/** Pick documents whose pages come after the open one's: those in the inbox, or what words find anywhere. */
function PickDocuments({ document, opened, onClose, onMerged }: {
  document: DocumentCard;
  opened: boolean;
  onClose: () => void;
  onMerged: (path: string) => void;
}) {
  const [text, setText] = useState('');
  const [words] = useDebouncedValue(text.trim(), 300);
  const [found, setFound] = useState<DocumentCard[] | null>(null);
  const [picked, setPicked] = useState<DocumentCard[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!opened) return;
    let current = true;
    void execCommand<DocumentPage>(words ? `documents ${shq(words)}` : 'documents --inbox').then(
      (page) => current && setFound(page.documents.filter((each) => each.mimetype === 'application/pdf' && each.path !== document.path)),
      (error) => current && notify({ message: messageOf(error), color: 'red' }),
    );
    return () => {
      current = false;
    };
  }, [opened, words, document.path]);
  useEffect(() => {
    if (!opened) return;
    setText('');
    setPicked([]);
  }, [opened]);

  const merge = async () => {
    setBusy(true);
    try {
      const made = await execCommand<MergedDocument>(`document-merge ${[document, ...picked].map((each) => shq(each.path)).join(' ')}`);
      notify({ message: `${made.from.length} documents are one now; as they were, they are in the trash`, color: 'green' });
      if (made.photoLinksLeft) notify({ message: PHOTO_LINK_LEFT, color: 'yellow' });
      onClose();
      onMerged(made.path);
    } catch (error) {
      notify({ message: messageOf(error), color: 'red' });
    }
    setBusy(false);
  };

  // What is picked stays in sight whatever is looked for next, in the order it was picked.
  const listed = [...picked, ...(found ?? []).filter((each) => !picked.some((one) => one.path === each.path))];
  return (
    <Modal opened={opened} onClose={onClose} title='Add pages of other documents'>
      <Stack gap='sm'>
        <Text size='sm' c='dimmed'>
          Their pages come after those of {document.title}, in the order you pick them, and they become one document with it.
        </Text>
        <TextInput
          aria-label='Find documents'
          placeholder='Find documents, or pick from the inbox'
          value={text}
          onChange={(event) => setText(event.currentTarget.value)}
          data-autofocus
        />
        <ScrollArea.Autosize mah='45vh' type='auto'>
          {found === null
            ? (
              <Center py='md'>
                <Loader size='sm' />
              </Center>
            )
            : listed.length === 0
            ? <Text size='sm' c='dimmed'>{words ? 'No PDF matches' : 'No other PDF is in the inbox'}</Text>
            : (
              <Stack gap={8}>
                {listed.map((each) => {
                  const at = picked.findIndex((one) => one.path === each.path);
                  return (
                    <Checkbox
                      key={each.path}
                      checked={at >= 0}
                      onChange={() => setPicked((now) => at >= 0 ? now.filter((one) => one.path !== each.path) : [...now, each])}
                      label={at >= 0 && picked.length > 1 ? `${at + 1}. ${each.title}` : each.title}
                      description={each.inbox ? 'In the inbox' : [each.correspondent, each.documentDate].filter(Boolean).join(' · ') || undefined}
                    />
                  );
                })}
              </Stack>
            )}
        </ScrollArea.Autosize>
        <Group justify='flex-end'>
          <Button loading={busy} disabled={picked.length === 0} onClick={() => void merge()}>Make them one document</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/**
 * A PDF's pages side by side, to turn, remove, drag into another order and cut into several documents,
 * or to add another document's after them. Nothing changes until Save; the document as it was then
 * goes to the trash.
 */
export function PageStrip({ document, onClose, onChanged }: {
  document: DocumentCard;
  onClose: () => void;
  /** The document now at `path`, its pages others than before. */
  onChanged: (path: string) => void;
}) {
  const [sheet, setSheet] = useState<PageSheet | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pages, setPages] = useState<StripPage[]>([]);
  /** The pages a new document begins with, by their number in the document as it is. */
  const [cuts, setCuts] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(false);

  const asIs = (count: number): StripPage[] => Array.from({ length: count }, (_, index) => ({ page: index + 1, turn: 0, removed: false }));
  const reset = () => {
    setPages(asIs(sheet?.pages.length ?? 0));
    setCuts([]);
  };

  useEffect(() => {
    let current = true;
    setSheet(null);
    setProblem(null);
    void execCommand<DocumentPages>(`document-pages ${shq(document.path)}`).then((answer) => {
      if (!current || !answer.sheet) return;
      if (answer.sheet.pages.length < answer.count) {
        return setProblem(`It has ${answer.count} pages, more than can be shown here; change them with document-pages in the terminal.`);
      }
      setSheet(answer.sheet);
      setPages(asIs(answer.count));
      setCuts([]);
    }, (error) => current && setProblem(messageOf(error)));
    return () => {
      current = false;
    };
  }, [document.path, document.version]);

  const left = pages.filter((each) => !each.removed);
  const turned = left.filter((each) => each.turn !== 0);
  const reordered = left.some((each, index) => index > 0 && each.page < left[index - 1].page);
  const changed = turned.length > 0 || reordered || left.length < pages.length;
  // A cut before a page that is removed, or that comes first now, parts nothing.
  const before = left.flatMap((each, index) => index > 0 && cuts.includes(each.page) ? [index + 1] : []);
  const put = (page: number, change: Partial<StripPage>) => setPages((now) => now.map((each) => each.page === page ? { ...each, ...change } : each));

  const drop = ({ source, destination }: DropResult) => {
    if (!destination || destination.index === source.index) return;
    setPages((now) => {
      const next = [...now];
      next.splice(destination.index, 0, ...next.splice(source.index, 1));
      return next;
    });
  };

  const save = async () => {
    setSaving(true);
    let path = document.path;
    let saved = false;
    try {
      if (changed) {
        const flags = [
          turned.length ? `--rotate ${turned.map((each) => `${each.page}:${each.turn}`).join(',')}` : '',
          left.length < pages.length ? `--delete ${pages.filter((each) => each.removed).map((each) => each.page).join(',')}` : '',
          reordered ? `--order ${left.map((each) => each.page).join(',')}` : '',
        ].filter(Boolean).join(' ');
        const changed = await execCommand<DocumentPages>(`document-pages ${shq(path)} ${flags}`);
        if (changed.linksLeft) notify({ message: LINK_LEFT, color: 'yellow' });
        saved = true;
      }
      if (before.length) {
        const cut = await execCommand<SplitDocument>(`document-split ${shq(path)} --before ${before.join(',')}`);
        if (cut.parts.length === 0) throw new Error(`it was not cut: ${cut.skipped}`);
        path = cut.parts[0].path;
        notify({ message: `Cut into ${cut.parts.length} documents`, color: 'green' });
      } else notify({ message: 'Pages changed; the document as it was is in the trash', color: 'green' });
      onChanged(path);
    } catch (error) {
      notify({ message: messageOf(error), color: 'red' });
      // The pages were changed and the cut failed: what is shown is the document as it is now.
      if (saved) onChanged(path);
    }
    setSaving(false);
  };

  const url = sheet ? versionedUrl(fileUrl(sheet.path), document) : '';
  const button = (label: string, icon: string, onClick: () => void, color?: string) => (
    <Tooltip label={label} openDelay={400}>
      <ActionIcon size='sm' variant='subtle' color={color ?? 'gray'} aria-label={label} disabled={saving} onClick={onClick}>
        <TablerIcon name={icon} size={15} />
      </ActionIcon>
    </Tooltip>
  );
  const hint = before.length
    ? `Becomes ${before.length + 1} documents`
    : changed
    ? `${left.length} of ${pages.length} ${pages.length === 1 ? 'page' : 'pages'} kept`
    : 'Drag a page to move it';

  return (
    <Stack gap={6} p='xs' style={{ borderTop: '1px solid var(--mantine-color-default-border)', background: 'var(--mrx-surface-base)' }}>
      <Group gap='xs' justify='space-between' wrap='nowrap'>
        <Text size='sm' c='dimmed' truncate>{sheet ? hint : 'Pages'}</Text>
        <Group gap={6} wrap='nowrap' style={{ flex: '0 0 auto' }}>
          <Button
            size='compact-sm'
            variant='subtle'
            leftSection={<TablerIcon name='file-plus' size={15} />}
            disabled={saving || !sheet || changed || before.length > 0}
            title={changed || before.length > 0 ? 'Save or undo the changes first' : undefined}
            onClick={() => setAdding(true)}
          >
            Add pages
          </Button>
          {(changed || cuts.length > 0) && <Button size='compact-sm' variant='default' disabled={saving} onClick={reset}>Undo</Button>}
          <Button size='compact-sm' loading={saving} disabled={left.length === 0 || (!changed && before.length === 0)} onClick={() => void save()}>Save</Button>
          {button('Close the pages', 'x', onClose)}
        </Group>
      </Group>
      {problem && <Alert color='red' p='xs'>{problem}</Alert>}
      {!sheet && !problem && (
        <Center h={SIDE + 40}>
          <Loader size='sm' />
        </Center>
      )}
      {sheet && (
        <DragDropContext onDragEnd={drop}>
          <Droppable droppableId='pages' direction='horizontal' isDropDisabled={saving}>
            {(provided) => (
              <Box ref={provided.innerRef} {...provided.droppableProps} style={{ display: 'flex', overflowX: 'auto', paddingBottom: 6 }}>
                {pages.map(({ page, turn, removed }, index) => {
                  const cut = !removed && left[0]?.page !== page && cuts.includes(page);
                  return (
                    <Draggable key={page} draggableId={String(page)} index={index} isDragDisabled={saving}>
                      {(drag, snapshot) => (
                        <Box
                          ref={drag.innerRef}
                          {...drag.draggableProps}
                          data-page={page}
                          style={{
                            ...drag.draggableProps.style as CSSProperties,
                            flex: '0 0 auto',
                            padding: '4px 6px',
                            borderLeft: `2px dashed ${cut ? 'var(--mantine-primary-color-filled)' : 'transparent'}`,
                            background: snapshot.isDragging ? 'var(--mrx-surface-raised)' : undefined,
                            borderRadius: snapshot.isDragging ? 'var(--mantine-radius-sm)' : undefined,
                          }}
                        >
                          <Center {...drag.dragHandleProps} aria-label={`Page ${page}`} w={SIDE} h={SIDE} style={{ opacity: removed ? 0.25 : 1 }}>
                            <Picture sheet={sheet} url={url} page={page} turn={turn} />
                          </Center>
                          <Group gap={0} justify='center' wrap='nowrap' mt={4}>
                            {removed ? button(`Keep page ${page}`, 'arrow-back-up', () => put(page, { removed: false })) : (
                              <>
                                {left[0]?.page !== page &&
                                  button(
                                    cut ? `Do not cut before page ${page}` : `Begin a new document with page ${page}`,
                                    'scissors',
                                    () => setCuts((now) => cut ? now.filter((each) => each !== page) : [...now, page]),
                                    cut ? 'blue' : undefined,
                                  )}
                                {button(`Turn page ${page} left`, 'rotate-2', () => put(page, { turn: (turn + 270) % 360 }))}
                                <Text size='xs' c='dimmed' miw={18} ta='center'>{page}</Text>
                                {button(`Turn page ${page} right`, 'rotate-clockwise-2', () => put(page, { turn: (turn + 90) % 360 }))}
                                {button(`Remove page ${page}`, 'trash', () => put(page, { removed: true }))}
                              </>
                            )}
                          </Group>
                        </Box>
                      )}
                    </Draggable>
                  );
                })}
                {provided.placeholder}
              </Box>
            )}
          </Droppable>
        </DragDropContext>
      )}
      <PickDocuments document={document} opened={adding} onClose={() => setAdding(false)} onMerged={onChanged} />
    </Stack>
  );
}
