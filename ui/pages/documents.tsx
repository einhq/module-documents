import {
  ActionIcon,
  Anchor,
  Autocomplete,
  Badge,
  Box,
  Button,
  Center,
  Checkbox,
  Group,
  Loader,
  Modal,
  MultiSelect,
  Paper,
  ScrollArea,
  SegmentedControl,
  Select,
  Stack,
  TagsInput,
  Text,
  Textarea,
  TextInput,
  UnstyledButton,
} from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { useDebouncedValue } from '@mantine/hooks';
import { EmptyState, ListFilterInput, PageBar, PageLoader, TablerIcon } from '@ein/ui/components';
import { useCommand, useLoadMoreSentinel, usePhone, useUrlParam } from '@ein/ui/hooks';
import { bumpDerivativeVersion, displayUrl, documentViewUrl, fileUrl, formatDate, shq, versionedUrl } from '@ein/ui/lib';
import { addToQueue, execCommand, mayWrite, notify } from '@ein/ui/signals';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentCard, DocumentFieldDef, DocumentLabel, DocumentPage, DocumentTag, DocumentView, FiledDocument, SuggestedValue } from '../../lib/api.ts';
import { formatValue, offeredFor } from '../../lib/fields.ts';
import { PageStrip } from '../components/PageStrip.tsx';

/** The page fills the window under the header, its own bar on top. */
export const handle = { fullBleed: true, title: 'Documents', pattern: 'mixed' };

const INBOX = '/archive/documents/inbox';

type View = 'inbox' | 'library';

/** The bar's round buttons: finger-sized on a phone, as the app header's are. */
const BAR_BUTTON = { size: 36, icon: 22 };

/** A command's answer, or null with a red note saying why it failed. */
async function run<T>(command: string): Promise<T | null> {
  try {
    return await execCommand<T>(command);
  } catch (error) {
    notify({ message: error instanceof Error ? error.message : String(error), color: 'red' });
    return null;
  }
}

/**
 * Photos picked as the pages of one paper, uploaded into a folder of their own in the inbox, which
 * makes them one document. They are named by their page, so the folder keeps the order they were
 * picked in; the folder is named after when they were taken, or picked.
 */
function uploadPages(files: File[]) {
  const pictures = files.filter((file) => file.type.startsWith('image/'));
  if (pictures.length === 0) return;
  const width = String(pictures.length).length;
  const pages = pictures.map((file, index) => {
    const ext = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')) : '';
    return new File([file], `Page ${String(index + 1).padStart(width, '0')}${ext}`, { type: file.type, lastModified: file.lastModified });
  });
  const at = new Date(Math.min(...pictures.map((file) => file.lastModified || Date.now())));
  const pad = (n: number) => String(n).padStart(2, '0');
  const name = `Photos ${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}.${pad(at.getMinutes())}.${pad(at.getSeconds())}`;
  // A new folder, never one there is: `mkdir` refuses a name that is taken, and the next number is tried.
  const folder = async () => {
    for (let n = 1;; n++) {
      const path = `${INBOX}/${name}${n > 1 ? ` (${n})` : ''}`;
      try {
        await execCommand(`mkdir ${shq(path)}`);
        return path;
      } catch (error) {
        if (n >= 20) throw error;
      }
    }
  };
  addToQueue(pages, folder, { label: 'the inbox' });
  notify({ message: `${pages.length === 1 ? 'The photo becomes a document' : `The ${pages.length} photos become one document`} in the inbox in a minute or two` });
}

/** A label's name by its slug, or the slug when there is no such label. */
const nameOf = (labels: DocumentLabel[] | null, slug?: string): string | undefined => slug && (labels?.find((label) => label.slug === slug)?.name ?? slug);

/** A document's row in the list: its title, and under it who it is from, its type and its date. */
function DocumentRow({ document, active, correspondents, types, columns, onOpen }: {
  document: DocumentCard;
  active: boolean;
  correspondents: DocumentLabel[] | null;
  types: DocumentLabel[] | null;
  /** The fields a saved view shows, each under the title as its name and value. */
  columns: DocumentFieldDef[];
  onOpen: () => void;
}) {
  const shown = columns.map((field) => document.fields?.[field.slug] === undefined ? null : `${field.name} ${formatValue(document.fields[field.slug])}`).filter(Boolean)
    .join(' · ');
  const own = [nameOf(correspondents, document.correspondent), nameOf(types, document.documentType), document.documentDate].filter(Boolean).join(' · ');
  const suggested = document.suggested;
  const guess = own ? '' : [
    nameOf(correspondents, suggested?.correspondent?.value),
    nameOf(types, suggested?.documentType?.value),
    suggested?.documentDate?.value,
  ].filter(Boolean).join(' · ');
  const detail = own || (guess && `Suggested: ${guess}`);
  return (
    <UnstyledButton
      onClick={onOpen}
      aria-current={active || undefined}
      style={{ display: 'block', width: '100%', padding: '8px 10px', borderRadius: 'var(--mantine-radius-sm)', background: active ? 'var(--mrx-surface-raised)' : undefined }}
    >
      <Text size='sm' truncate fw={active ? 600 : 400}>{document.title}</Text>
      <Text size='xs' c='dimmed' truncate>{detail || `Added ${formatDate(document.addedAt)}`}</Text>
      {shown && <Text size='xs' truncate>{shown}</Text>}
    </UnstyledButton>
  );
}

/** Save the library's filters as a view: its name, whose it is, its sort, the fields it shows and whether it is pinned. */
function SaveView({ opened, onClose, filters, fields, onSaved }: {
  opened: boolean;
  onClose: () => void;
  /** The `document-view` flags of the filters on screen. */
  filters: string[];
  fields: DocumentFieldDef[];
  onSaved: (view: DocumentView) => void;
}) {
  const [name, setName] = useState('');
  const [mine, setMine] = useState(false);
  const [pin, setPin] = useState(true);
  const [sort, setSort] = useState('date');
  const [columns, setColumns] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const view = await run<DocumentView>(
      [
        `document-view ${shq(name.trim())}`,
        ...filters,
        mine ? '--mine' : '',
        sort === 'date' ? '' : `--sort ${shq(sort)}`,
        columns.length ? `--columns ${shq(columns.join(','))}` : '',
        pin ? '--pin' : '',
      ].filter(Boolean).join(' '),
    );
    setBusy(false);
    if (view) {
      onSaved(view);
      onClose();
    }
  };
  const sorts = [
    { value: 'date', label: 'Its own date, newest first' },
    ...fields.flatMap((
      field,
    ) => [{ value: `${field.slug}:asc`, label: `${field.name}, lowest or soonest first` }, { value: `${field.slug}:desc`, label: `${field.name}, highest or latest first` }]),
  ];
  return (
    <Modal opened={opened} onClose={onClose} title='Save as a view'>
      <Stack gap='sm'>
        <TextInput label='Name' placeholder='Due this month' value={name} onChange={(event) => setName(event.currentTarget.value)} data-autofocus />
        <Select label='Sorted by' value={sort} onChange={(value) => setSort(value ?? 'date')} data={sorts} />
        <MultiSelect
          label='Shows'
          placeholder='Fields under each title'
          value={columns}
          onChange={setColumns}
          data={fields.map((field) => ({ value: field.slug, label: field.name }))}
        />
        <Checkbox label="Mine alone, not the household's" checked={mine} onChange={(event) => setMine(event.currentTarget.checked)} />
        <Checkbox label='In my sidebar' checked={pin} onChange={(event) => setPin(event.currentTarget.checked)} />
        <Group justify='flex-end'>
          <Button loading={busy} disabled={!name.trim()} onClick={() => void save()}>Save</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/**
 * The list beside the open document: the inbox, or the library narrowed to a correspondent, a type
 * or a tag, under a filter whose words also find documents by what their text is about; or as a
 * saved view lists it, with the fields it shows. The library's filters can be saved as a view.
 */
function DocumentList({ view, onView, selected, onOpen, refreshed, correspondents, types, tags, fields, onLoaded }: {
  view: View;
  onView: (view: View) => void;
  selected: string;
  onOpen: (path: string) => void;
  refreshed: number;
  correspondents: DocumentLabel[] | null;
  types: DocumentLabel[] | null;
  tags: DocumentTag[] | null;
  fields: DocumentFieldDef[];
  onLoaded: (documents: DocumentCard[]) => void;
}) {
  const [text, setText] = useUrlParam('q');
  const [correspondent, setCorrespondent] = useUrlParam('correspondent');
  const [type, setType] = useUrlParam('type');
  const [tag, setTag] = useUrlParam('tag');
  const [saved, setSaved] = useUrlParam('saved');
  const views = useCommand<DocumentView[]>('document-views');
  const [saving, setSaving] = useState(false);
  const current = views.data?.find((each) => each.slug === saved);
  const columns = (current?.columns ?? []).map((slug) => fields.find((field) => field.slug === slug)).filter((field): field is DocumentFieldDef => Boolean(field));
  const filters = [
    correspondent ? `--correspondent ${shq(correspondent)}` : '',
    type ? `--type ${shq(type)}` : '',
    tag ? `--tag ${shq(tag)}` : '',
    text.trim() ? `--words ${shq(text.trim())}` : '',
  ].filter(Boolean);
  const pin = async (pinned: boolean) => {
    if (!current) return;
    if (await run<DocumentView>(`document-view ${shq(current.slug)} ${pinned ? '--pin' : '--unpin'}`)) {
      void views.refetch();
      notify({ message: pinned ? 'In your sidebar' : 'Out of your sidebar', color: 'green' });
    }
  };
  const [words] = useDebouncedValue(text.trim(), 300);
  const [documents, setDocuments] = useState<DocumentCard[]>([]);
  const [next, setNext] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  // Which question the documents on screen answer, so a slow answer to an older one is dropped.
  const asked = useRef('');

  const command = saved ? ['documents', `--view ${shq(saved)}`, words ? shq(words) : ''].filter(Boolean).join(' ') : [
    'documents',
    view === 'inbox' ? '--inbox' : '--filed',
    view === 'library' && correspondent ? `--correspondent ${shq(correspondent)}` : '',
    view === 'library' && type ? `--type ${shq(type)}` : '',
    view === 'library' && tag ? `--tag ${shq(tag)}` : '',
    words ? shq(words) : '',
  ].filter(Boolean).join(' ');

  const read = useCallback(async (after?: string) => {
    const question = command;
    asked.current = question;
    setLoading(true);
    const page = await run<DocumentPage>(after ? `${question} --after ${shq(after)}` : question);
    if (asked.current !== question) return;
    if (page) {
      setDocuments((shown) => after ? [...shown, ...page.documents] : page.documents);
      setNext(page.next);
    }
    setLoading(false);
  }, [command]);

  useEffect(() => {
    void read();
  }, [read, refreshed]);
  useEffect(() => onLoaded(documents), [documents, onLoaded]);

  const sentinel = useLoadMoreSentinel(Boolean(next), loading, () => void read(next));
  const options = (labels: DocumentLabel[] | null, all: string) => [
    { value: '', label: all },
    ...(labels ?? []).filter((label) => label.count > 0).map((label) => ({ value: label.slug, label: `${label.name} (${label.count})` })),
  ];

  return (
    <Stack gap='xs' h='100%'>
      <SegmentedControl
        size='xs'
        value={saved ? 'saved' : view}
        onChange={(value) => {
          if (value === 'saved') return setSaved(views.data?.[0]?.slug ?? '');
          setSaved('');
          onView(value as View);
        }}
        data={[
          { value: 'inbox', label: 'Inbox' },
          { value: 'library', label: 'Library' },
          ...((views.data?.length ?? 0) > 0 ? [{ value: 'saved', label: 'Views' }] : []),
        ]}
      />
      {saved && (
        <Group gap={6} wrap='nowrap'>
          <Select
            size='xs'
            style={{ flex: 1 }}
            aria-label='Saved view'
            value={saved}
            onChange={(value) => setSaved(value ?? '')}
            data={(views.data ?? []).map((each) => ({ value: each.slug, label: each.mine ? `${each.name} (mine)` : each.name }))}
          />
          {current && (
            <ActionIcon
              variant='subtle'
              aria-label={current.pinned ? 'Take it out of my sidebar' : 'Put it in my sidebar'}
              onClick={() => void pin(!current.pinned)}
            >
              <TablerIcon name={current.pinned ? 'pinned-off' : 'pin'} size={16} />
            </ActionIcon>
          )}
        </Group>
      )}
      <ListFilterInput value={text} onChange={setText} what='documents' size='sm' />
      {view === 'library' && !saved && (
        <Group gap={6} grow>
          <Select size='xs' aria-label='Correspondent' value={correspondent} onChange={(value) => setCorrespondent(value ?? '')} data={options(correspondents, 'Anyone')} />
          <Select size='xs' aria-label='Type' value={type} onChange={(value) => setType(value ?? '')} data={options(types, 'Any type')} />
          {(tags?.length ?? 0) > 0 && (
            <Select
              size='xs'
              aria-label='Tag'
              value={tag}
              onChange={(value) => setTag(value ?? '')}
              data={[{ value: '', label: 'Any tag' }, ...(tags ?? []).map((each) => ({ value: each.name, label: `${each.name} (${each.count})` }))]}
            />
          )}
          <ActionIcon variant='subtle' aria-label='Save as a view' onClick={() => setSaving(true)} style={{ flex: '0 0 auto' }}>
            <TablerIcon name='bookmark-plus' size={16} />
          </ActionIcon>
        </Group>
      )}
      <SaveView
        opened={saving}
        onClose={() => setSaving(false)}
        filters={filters}
        fields={fields}
        onSaved={(made) => {
          void views.refetch();
          setSaved(made.slug);
          notify({ message: `Saved ${made.name}`, color: 'green' });
        }}
      />
      <ScrollArea type='auto' scrollbars='y' offsetScrollbars='y' style={{ flex: 1, minHeight: 0 }}>
        {loading && documents.length === 0
          ? (
            <Center py='lg'>
              <Loader size='sm' />
            </Center>
          )
          : documents.length === 0
          ? (
            <Text size='sm' c='dimmed' p='sm'>
              {words || correspondent || type || tag ? 'No documents match' : view === 'inbox' ? 'The inbox is empty' : 'Nothing is filed yet'}
            </Text>
          )
          : (
            <Stack gap={2}>
              {documents.map((document) => (
                <DocumentRow
                  key={document.path}
                  document={document}
                  active={document.path === selected}
                  correspondents={correspondents}
                  types={types}
                  columns={columns}
                  onOpen={() => onOpen(document.path)}
                />
              ))}
              {next && (
                <Center ref={sentinel} py='sm'>
                  <Loader size='xs' />
                </Center>
              )}
            </Stack>
          )}
      </ScrollArea>
    </Stack>
  );
}

/**
 * The document itself: a PDF in the browser's own reader, or the PDF a Word, OpenDocument or RTF
 * file was made into; a picture as its largest rendition; text as text. On a phone, whose browser
 * may not show a PDF inside a page, its first page and a button that opens it.
 */
function DocumentView({ document, compact }: { document: DocumentCard; compact: boolean }) {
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

type Draft = { title: string; correspondent: string; type: string; date: string; tags: string[]; asn: string; note: string; values: Record<string, string> };

/** What its text suggests for a field the document has no value of yet. */
const suggestionOf = (document: DocumentCard, field: 'correspondent' | 'documentType' | 'documentDate'): SuggestedValue | undefined =>
  document[field] ? undefined : document.suggested?.[field];

/** Where a suggestion came from, under its field. */
const whence = (suggestion: SuggestedValue | undefined, labels: DocumentLabel[] | null): string | undefined => {
  if (!suggestion) return undefined;
  if (suggestion.by === 'rule') return `Suggested by its rule (${suggestion.because})`;
  if (suggestion.by === 'name') return `Suggested: ${nameOf(labels, suggestion.value)} is named in the text`;
  if (suggestion.by === 'similar') return `Suggested: like ${suggestion.because}${suggestion.sure ? '' : ', check it'}`;
  return `Suggested by the text: “${suggestion.because}”${suggestion.sure ? '' : ', check it'}`;
};

/** A field's value as the form shows it: its own, else what its text suggests. */
const valueOf = (document: DocumentCard, slug: string): string => {
  const own = document.fields?.[slug];
  if (own !== undefined) return formatValue(own);
  const suggested = document.suggested?.fields?.[slug];
  return suggested ? formatValue(suggested.value) : '';
};

const draftOf = (document: DocumentCard, correspondents: DocumentLabel[] | null, types: DocumentLabel[] | null, fields: DocumentFieldDef[]): Draft => ({
  title: document.title === document.name.replace(/\.[^.]+$/, '') ? '' : document.title,
  correspondent: nameOf(correspondents, document.correspondent ?? suggestionOf(document, 'correspondent')?.value) ?? '',
  type: nameOf(types, document.documentType ?? suggestionOf(document, 'documentType')?.value) ?? '',
  date: document.documentDate ?? suggestionOf(document, 'documentDate')?.value ?? '',
  tags: document.tags,
  asn: document.asn === undefined ? '' : String(document.asn),
  note: document.note ?? '',
  values: Object.fromEntries(fields.map((field) => [field.slug, valueOf(document, field.slug)])),
});

/** A field's input, by its kind: a choice or a yes or no picked, anything else written. */
function FieldInput({ field, value, suggested, onChange }: {
  field: DocumentFieldDef;
  value: string;
  suggested?: string;
  onChange: (value: string) => void;
}) {
  const description = suggested ? `Suggested by the text: “${suggested}”` : undefined;
  if (field.kind === 'yesno' || field.kind === 'choice') {
    const options = field.kind === 'yesno' ? ['yes', 'no'] : field.options;
    return (
      <Select
        label={field.name}
        description={description}
        value={value || null}
        onChange={(picked) => onChange(picked ?? '')}
        data={options}
        clearable
      />
    );
  }
  const placeholder =
    { money: `1 250,00${field.currency ? ` ${field.currency}` : ''}`, date: 'YYYY-MM-DD', number: '0', document: '/archive/documents/…', text: '' }[field.kind];
  return <TextInput label={field.name} description={description} placeholder={placeholder} value={value} onChange={(event) => onChange(event.currentTarget.value)} />;
}

/**
 * What is known about the open document, to change: its title, correspondent, type, date, tags,
 * archive serial number and note. A field it has no value of yet holds what its text suggests,
 * said under it, so saving or filing takes it. A new correspondent or type is made of a name no one
 * has yet.
 * In the inbox, File saves and files it; in the library, Save files it again, so it moves when
 * what names its folder changes.
 */
function DocumentForm({ document, correspondents, types, tags, fields, onSaved }: {
  document: DocumentCard;
  correspondents: DocumentLabel[] | null;
  types: DocumentLabel[] | null;
  tags: DocumentTag[] | null;
  fields: DocumentFieldDef[];
  onSaved: (path: string, filed: boolean) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(document, correspondents, types, fields));
  const [busy, setBusy] = useState<'save' | 'file' | null>(null);
  // What is written stays through a reading of the document that says nothing new, as after its pages were changed.
  const known = JSON.stringify(draftOf(document, correspondents, types, fields));
  useEffect(() => setDraft(JSON.parse(known)), [known]);
  // The fields offered for the type the form says, and those the document has values of.
  const typeSlug = (types ?? []).find((label) => label.name.toLowerCase() === draft.type.trim().toLowerCase())?.slug;
  const offered = fields.filter((field) => offeredFor(field, typeSlug) || document.fields?.[field.slug] !== undefined);
  const put = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((now) => ({ ...now, [key]: value }));
  const dateWrong = draft.date.trim() !== '' && !/^\d{4}-\d{2}(-\d{2})?$/.test(draft.date.trim());
  const asnWrong = draft.asn.trim() !== '' && draft.asn.trim() !== 'next' && !/^\d+$/.test(draft.asn.trim());

  const save = async (file: boolean) => {
    setBusy(file ? 'file' : 'save');
    const set = [
      `document-set ${shq(document.path)}`,
      `--title ${shq(draft.title)}`,
      `--correspondent ${shq(draft.correspondent)}`,
      `--type ${shq(draft.type)}`,
      `--date ${shq(draft.date.trim())}`,
      `--tags ${shq(draft.tags.join(','))}`,
      `--asn ${shq(draft.asn.trim())}`,
      `--note ${shq(draft.note)}`,
      // A field changed, or filled in by a suggestion; one the type no longer offers keeps its value.
      ...offered
        .filter((field) => draft.values[field.slug] !== (document.fields?.[field.slug] === undefined ? '' : formatValue(document.fields[field.slug])))
        .map((field) => `--field ${shq(`${field.slug}=${draft.values[field.slug] ?? ''}`)}`),
    ].join(' ');
    const saved = await run<DocumentCard>(set);
    let path = saved?.path;
    if (saved && (file || !saved.inbox)) {
      const filed = await run<FiledDocument[]>(`document-file ${shq(saved.path)}`);
      path = filed?.[0]?.path;
    }
    setBusy(null);
    if (path) onSaved(path, file);
  };

  return (
    <Stack gap='sm'>
      <TextInput label='Title' placeholder={document.name} value={draft.title} onChange={(event) => put('title', event.currentTarget.value)} />
      <Autocomplete
        label='Correspondent'
        description={whence(suggestionOf(document, 'correspondent'), correspondents) ?? 'Who sent it, or whom it was sent to'}
        placeholder='A name, new or known'
        value={draft.correspondent}
        onChange={(value) => put('correspondent', value)}
        data={(correspondents ?? []).map((label) => label.name)}
      />
      <Autocomplete
        label='Type'
        description={whence(suggestionOf(document, 'documentType'), types)}
        placeholder='Invoice, Receipt, Letter…'
        value={draft.type}
        onChange={(value) => put('type', value)}
        data={(types ?? []).map((label) => label.name)}
      />
      <TextInput
        label='Date'
        description={whence(suggestionOf(document, 'documentDate'), null) ?? 'Its own date: YYYY-MM-DD, or YYYY-MM when only the month is known'}
        placeholder='YYYY-MM-DD'
        value={draft.date}
        error={dateWrong ? 'A day or a month, such as 2025-09-05 or 2025-09' : undefined}
        onChange={(event) => put('date', event.currentTarget.value)}
      />
      <TagsInput label='Tags' value={draft.tags} onChange={(value) => put('tags', value)} data={(tags ?? []).map((tag) => tag.name)} clearable />
      <TextInput
        label='Archive serial number'
        description='The number on the paper copy, if it is kept'
        value={draft.asn}
        error={asnWrong ? 'A whole number' : undefined}
        onChange={(event) => put('asn', event.currentTarget.value)}
        rightSectionWidth={64}
        rightSection={
          <Button size='compact-xs' variant='subtle' onClick={() => put('asn', 'next')} disabled={draft.asn === 'next'}>
            Next
          </Button>
        }
      />
      {offered.map((field) => (
        <FieldInput
          key={field.slug}
          field={field}
          value={draft.values[field.slug] ?? ''}
          suggested={document.fields?.[field.slug] === undefined ? document.suggested?.fields?.[field.slug]?.line : undefined}
          onChange={(value) => put('values', { ...draft.values, [field.slug]: value })}
        />
      ))}
      <Textarea label='Note' autosize minRows={2} maxRows={6} value={draft.note} onChange={(event) => put('note', event.currentTarget.value)} />
      <Group justify='flex-end' gap='xs'>
        {document.inbox
          ? (
            <>
              <Button variant='default' loading={busy === 'save'} disabled={busy !== null || dateWrong || asnWrong} onClick={() => void save(false)}>Save</Button>
              <Button
                loading={busy === 'file'}
                disabled={busy !== null || dateWrong || asnWrong}
                leftSection={<TablerIcon name='folder-check' size={16} />}
                onClick={() => void save(true)}
              >
                File
              </Button>
            </>
          )
          : <Button loading={busy === 'save'} disabled={busy !== null || dateWrong || asnWrong} onClick={() => void save(false)}>Save</Button>}
      </Group>
      <Text size='xs' c='dimmed' style={{ overflowWrap: 'anywhere' }}>
        {document.path} · <Anchor href={fileUrl(document.path)} download={document.name} size='xs'>Download</Anchor>
        {document.searchable && (
          <>
            {' · '}
            <Anchor href={fileUrl(document.searchable)} download={`${document.name.replace(/\.[^.]+$/, '')} (searchable).pdf`} size='xs'>
              Searchable PDF
            </Anchor>
          </>
        )}
      </Text>
      {document.splitFrom && (
        <Text size='xs' c='dimmed' style={{ overflowWrap: 'anywhere' }}>
          Cut from{' '}
          <Anchor href={fileUrl(document.splitFrom)} target='_blank' size='xs'>{document.splitFrom.slice(document.splitFrom.lastIndexOf('/') + 1)}</Anchor>, kept until all the
          documents cut from it are filed
        </Text>
      )}
      {document.photos && (
        <Text size='xs' c='dimmed' style={{ overflowWrap: 'anywhere' }}>
          Made of {document.photos.length === 1 ? 'a photo' : `${document.photos.length} photos`}, kept until it is filed:{' '}
          {document.photos.map((photo, index) => (
            <span key={photo}>
              {index > 0 && ', '}
              <Anchor href={fileUrl(photo)} target='_blank' size='xs'>{photo.slice(photo.lastIndexOf('/') + 1)}</Anchor>
            </span>
          ))}
        </Text>
      )}
    </Stack>
  );
}

/** The open document, its pages under it while they are changed, beside what is known about it, or above it where the page is narrow. */
function DocumentDetail({ document, compact, pages, side }: { document: DocumentCard; compact: boolean; pages: ReactNode; side: ReactNode }) {
  return (
    <Box
      style={{
        display: 'flex',
        flexDirection: compact ? 'column' : 'row',
        height: '100%',
        minHeight: 0,
        overflow: compact ? 'auto' : undefined,
        gap: 'var(--mantine-spacing-md)',
      }}
      p={compact ? 0 : 'md'}
    >
      <Paper
        withBorder
        radius='md'
        style={{ flex: compact ? '0 0 auto' : 1, minWidth: 0, minHeight: compact ? undefined : 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
      >
        <Box style={{ flex: compact ? '0 0 auto' : 1, minHeight: 0 }}>
          <DocumentView document={document} compact={compact} />
        </Box>
        {pages}
      </Paper>
      <ScrollArea type='auto' scrollbars='y' style={{ flex: compact ? '0 0 auto' : '0 0 340px', minHeight: 0 }}>
        <Box pr={compact ? 0 : 'sm'}>{side}</Box>
      </ScrollArea>
    </Box>
  );
}

/**
 * `/documents`: the inbox of what was just scanned, uploaded or downloaded, and the library of
 * what has been filed, as a list beside the open document and what is known about it. Files
 * dropped on the page, or picked with Upload, go to the inbox. `?document=` opens one, as a
 * search hit or a link to a file under /archive/documents does.
 */
export default function DocumentsPage() {
  useSignals();
  const phone = usePhone();
  const [selected, setSelected] = useUrlParam('document');
  const [viewParam, setView] = useUrlParam('view');
  const [refreshed, setRefreshed] = useState(0);
  const correspondents = useCommand<DocumentLabel[]>('correspondents');
  const types = useCommand<DocumentLabel[]>('document-types');
  const tags = useCommand<DocumentTag[]>('document-tags');
  const fieldDefs = useCommand<DocumentFieldDef[]>('document-fields');
  const fields = useMemo(() => (fieldDefs.data ?? []).filter((field) => !field.problem), [fieldDefs.data]);
  const [listed, setListed] = useState<DocumentCard[]>([]);
  const [shown, setShown] = useState<DocumentCard | null>(null);
  const pagesInput = useRef<HTMLInputElement>(null);
  // The document whose pages are being changed.
  const [paging, setPaging] = useState('');

  const view: View = viewParam === 'library' || (!viewParam && selected && !selected.startsWith(`${INBOX}/`)) ? 'library' : 'inbox';
  const fromList = useMemo(() => listed.find((document) => document.path === selected), [listed, selected]);

  // The open document as the list has it, else asked for on its own (a link, a search hit).
  useEffect(() => {
    if (!selected) return setShown(null);
    if (fromList) return setShown(fromList);
    let current = true;
    void run<DocumentCard>(`document-show ${shq(selected)}`).then((document) => current && setShown(document));
    return () => {
      current = false;
    };
  }, [selected, fromList, refreshed]);

  const refresh = () => {
    setRefreshed((n) => n + 1);
    void correspondents.refetch();
    void types.refetch();
    void tags.refetch();
  };

  const saved = (path: string, filed: boolean) => {
    if (filed) {
      // The next document waiting, so a stack of post is worked through one after another.
      const at = listed.findIndex((document) => document.path === selected);
      const following = listed.filter((document) => document.path !== selected)[Math.max(0, at)];
      notify({ message: `Filed in ${path.slice(0, path.lastIndexOf('/'))}`, color: 'green' });
      setSelected(following?.path ?? '');
    } else {
      setSelected(path);
      notify({ message: 'Saved', color: 'green' });
    }
    refresh();
  };

  // Its bytes are others at the same address, and what was made of the old ones is made again.
  const pagesChanged = (path: string) => {
    bumpDerivativeVersion(path);
    setPaging('');
    setSelected(path);
    refresh();
  };
  const canPage = shown !== null && mayWrite.value && shown.mimetype === 'application/pdf';

  const list = (
    <DocumentList
      view={view}
      onView={(next) => setView(next)}
      selected={selected}
      onOpen={setSelected}
      refreshed={refreshed}
      correspondents={correspondents.data}
      types={types.data}
      tags={tags.data}
      fields={fields}
      onLoaded={setListed}
    />
  );
  const detail = shown
    ? (
      <DocumentDetail
        key={shown.path}
        document={shown}
        compact={phone}
        pages={canPage && paging === shown.path && <PageStrip document={shown} onClose={() => setPaging('')} onChanged={pagesChanged} />}
        side={<DocumentForm document={shown} correspondents={correspondents.data} types={types.data} tags={tags.data} fields={fields} onSaved={saved} />}
      />
    )
    : (
      <EmptyState title={view === 'inbox' ? 'Pick a document from the inbox' : 'Pick a document'}>
        Upload documents, or have a scanner save them to {INBOX}, and say who they are from, what they are and when, then file them.
      </EmptyState>
    );

  return (
    <Paper
      radius={0}
      bg='var(--mrx-surface-base)'
      style={{ height: 'calc(100dvh - var(--app-shell-header-offset, 48px))', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
    >
      <PageBar
        title={shown && phone
          ? (
            <Group gap='xs' wrap='nowrap'>
              <ActionIcon variant='subtle' size={BAR_BUTTON.size} onClick={() => setSelected('')} aria-label='Back to the list'>
                <TablerIcon name='arrow-left' size={BAR_BUTTON.icon} />
              </ActionIcon>
              <Text inherit truncate>{shown.title}</Text>
            </Group>
          )
          : 'Documents'}
        pattern='mixed'
        controls={shown?.inbox && !phone && <Badge variant='light' color='orange'>In the inbox</Badge>}
        actions={{
          upload: mayWrite.value
            ? {
              path: INBOX,
              name: 'the inbox',
              onUploaded: () => {
                setView('inbox');
                refresh();
              },
            }
            : undefined,
          items: [
            canPage
              ? {
                label: 'Pages',
                icon: 'files',
                button: true,
                active: paging === shown.path,
                onClick: () => setPaging(paging === shown.path ? '' : shown.path),
              }
              : undefined,
            mayWrite.value ? { label: 'Photos of one document', icon: 'camera', onClick: () => pagesInput.current?.click() } : undefined,
            shown && !phone ? { label: 'Close the document', icon: 'x', onClick: () => setSelected('') } : undefined,
          ].filter((item): item is NonNullable<typeof item> => Boolean(item)),
        }}
      />
      <input
        ref={pagesInput}
        type='file'
        accept='image/*'
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = '';
          uploadPages(files);
        }}
      />
      <Box style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        {phone ? <Box p='md' style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{shown ? detail : list}</Box> : (
          <>
            <Box w={340} h='100%' p='md' pr={0} style={{ flex: '0 0 340px', overflow: 'hidden' }}>
              <Paper h='100%' p='sm' radius='md' withBorder>{list}</Paper>
            </Box>
            <Box style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{detail}</Box>
          </>
        )}
      </Box>
    </Paper>
  );
}
