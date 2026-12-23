/**
 * Saved views of the library: a filter, a sort and the fields to show, kept under a name to reach
 * again from the Documents page, the sidebar or a dashboard.
 *
 * A view is a YAML file: the household's in `/archive/documents/views/`, everyone's to read and
 * use, and one's own in `~/.documents/views/`, which shadows a household view of the same name.
 *
 * ```yaml
 * name: Due within a month
 * filter: { type: invoice, fields: ['due>=today', 'due<=today+30'] }
 * sort: { by: due, dir: asc }
 * columns: [amount, due]
 * ```
 *
 * `filter` takes `inbox`, `correspondent` and `type` (slugs), `tag`, `from` and `to` (the documents'
 * own dates), `words`, and `fields`, filters on fields as `documents --field` takes them, where a
 * date may be `today`, `today+30` or `today-7`. `sort.by` is `date` (the documents' own) or a
 * field. Pinned, a view is an entry of one's own sidebar (`~/.ui/nav.json`), under Documents.
 */
import { basename, dirname } from '@std/path';
import { parse, stringify } from '@std/yaml';
import { type Command, shq } from '@ein/client';
import type { DocumentView } from './api.ts';
import { parseFilter, relativeDate } from './fields.ts';
import { DocumentError, type ListOptions, readText, slugOf, VIEWS, writeText } from './store.ts';

/** Where one's own views are, in one's home. */
const OWN_VIEWS = '.documents/views';
/** One's own sidebar, which `ui-nav` lays over everyone's. */
const OWN_NAV = '.ui/nav.json';
/** Where a pinned view stands in the sidebar: in Documents' section, after it. */
const PIN = { section: 'browse', icon: 'filter', order: 58.5 };

const homeOf = (cmd: Command): string => {
  const home = cmd.env.HOME?.trim();
  if (!home) throw new DocumentError("no home to keep one's own views in");
  return home.replace(/\/+$/, '');
};

const pinId = (slug: string) => `documents.view.${slug}`;

const run = async (cmd: Command, line: string): Promise<void> => {
  const done = await cmd.execute(line);
  if (done.code !== 0) throw new DocumentError(done.stderr.trim() || `${line.split(' ')[0]} failed`);
};

/** The sidebar entries of one's own navigation, and the rest of it as it is. */
const readNav = async (cmd: Command): Promise<{ path: string; nav: Record<string, unknown> }> => {
  const path = `${homeOf(cmd)}/${OWN_NAV}`;
  try {
    const nav = JSON.parse(await readText(cmd, path));
    return { path, nav: nav && typeof nav === 'object' && !Array.isArray(nav) ? nav : {} };
  } catch {
    return { path, nav: {} };
  }
};

const strings = (raw: unknown): string[] => Array.isArray(raw) ? raw.map(String).map((each) => each.trim()).filter(Boolean) : [];
const text = (raw: unknown): string | undefined => typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;

/** A view from its file's parsed YAML, with what is wrong with it. */
const viewOf = (slug: string, path: string, mine: boolean, raw: unknown, pinned: Set<string>): DocumentView => {
  const spec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const filter = spec.filter && typeof spec.filter === 'object' ? spec.filter as Record<string, unknown> : {};
  const sort = spec.sort && typeof spec.sort === 'object' ? spec.sort as Record<string, unknown> : {};
  const view: DocumentView = {
    slug,
    path,
    name: text(spec.name) ?? slug,
    mine,
    filter: {
      ...(filter.inbox === true ? { inbox: true } : {}),
      ...(text(filter.correspondent) ? { correspondent: text(filter.correspondent) } : {}),
      ...(text(filter.type) ? { type: text(filter.type) } : {}),
      ...(text(filter.tag) ? { tag: text(filter.tag) } : {}),
      ...(text(filter.from) ? { from: text(filter.from) } : {}),
      ...(text(filter.to) ? { to: text(filter.to) } : {}),
      ...(text(filter.words) ? { words: text(filter.words) } : {}),
      ...(strings(filter.fields).length ? { fields: strings(filter.fields) } : {}),
    },
    ...(text(sort.by) ? { sort: { by: text(sort.by)!, dir: sort.dir === 'asc' ? 'asc' as const : 'desc' as const } } : {}),
    columns: strings(spec.columns),
    pinned: pinned.has(pinId(slug)),
  };
  const wrong = view.filter.fields?.map(parseFilter).find((each) => 'problem' in each);
  if (wrong && 'problem' in wrong) view.problem = wrong.problem;
  return view;
};

const readViews = async (cmd: Command, folder: string, mine: boolean, pinned: Set<string>): Promise<DocumentView[]> => {
  const entries = await cmd.sys.vfs.children(cmd.access, folder).catch(() => []);
  return await Promise.all(
    entries.filter((entry) => entry.node.type === 'file' && entry.name.endsWith('.yaml')).map(async (entry) => {
      const path = `${folder}/${entry.name}`;
      let raw: unknown;
      try {
        raw = parse(await readText(cmd, path));
      } catch {
        raw = undefined;
      }
      return viewOf(basename(entry.name, '.yaml'), path, mine, raw, pinned);
    }),
  );
};

/** Every view the caller has: their own, then the household's they do not shadow, each by name. */
export const listViews = async (cmd: Command): Promise<DocumentView[]> => {
  const { nav } = await readNav(cmd);
  const pinned = new Set((Array.isArray(nav.sidebar) ? nav.sidebar : []).map((entry: { id?: unknown }) => String(entry?.id ?? '')));
  const own = await readViews(cmd, `${homeOf(cmd)}/${OWN_VIEWS}`, true, pinned);
  const household = (await readViews(cmd, VIEWS, false, pinned)).filter((view) => !own.some((mine) => mine.slug === view.slug));
  return [...own, ...household].sort((a, b) => a.name.localeCompare(b.name));
};

/** The view `given` names, by its slug or its name, ignoring case. */
export const findView = (views: DocumentView[], given: string): DocumentView | undefined => {
  const folded = given.trim().toLocaleLowerCase();
  return views.find((view) => view.slug === given.trim()) ?? views.find((view) => view.name.toLocaleLowerCase() === folded || view.slug === slugOf(given));
};

/** What a view asks of the library, as `listDocuments` takes it, today's dates put in. */
export const viewOptions = (view: DocumentView, today = new Date().toISOString().slice(0, 10)): Omit<ListOptions, 'limit'> => {
  if (view.problem) throw new DocumentError(`${view.name}: ${view.problem}`);
  const fields = (view.filter.fields ?? []).map((each) => {
    const filter = parseFilter(each);
    if ('problem' in filter) throw new DocumentError(filter.problem);
    return filter.value === undefined ? filter : { ...filter, value: relativeDate(filter.value, today) };
  });
  return {
    ...(view.filter.inbox ? { inbox: true } : { filed: true }),
    ...(view.filter.correspondent ? { correspondent: view.filter.correspondent } : {}),
    ...(view.filter.type ? { documentType: view.filter.type } : {}),
    ...(view.filter.tag ? { tag: view.filter.tag } : {}),
    ...(view.filter.from ? { from: relativeDate(view.filter.from, today) } : {}),
    ...(view.filter.to ? { to: relativeDate(view.filter.to, today) } : {}),
    ...(view.filter.words ? { text: view.filter.words } : {}),
    ...(fields.length ? { fields } : {}),
    ...(view.sort ? { sort: view.sort } : {}),
  };
};

/** What `document-view` keeps: a view's name, filter, sort and columns, and whether it is one's own. */
type ViewSpec = Pick<DocumentView, 'name' | 'filter' | 'columns'> & { sort?: DocumentView['sort']; mine: boolean };

/** Keep `spec` as a view, replacing the caller's or the household's of that name; the view as it is now. */
export const saveView = async (cmd: Command, spec: ViewSpec): Promise<DocumentView> => {
  const known = findView(await listViews(cmd), spec.name);
  const slug = known && known.mine === spec.mine ? known.slug : slugOf(spec.name);
  const folder = spec.mine ? `${homeOf(cmd)}/${OWN_VIEWS}` : VIEWS;
  if (spec.mine) await run(cmd, `mkdir -p ${shq(folder)}`);
  const written = {
    name: spec.name.trim(),
    ...(Object.keys(spec.filter).length ? { filter: spec.filter } : {}),
    ...(spec.sort ? { sort: spec.sort } : {}),
    ...(spec.columns.length ? { columns: spec.columns } : {}),
  };
  const view = viewOf(slug, `${folder}/${slug}.yaml`, spec.mine, written, new Set());
  if (view.problem) throw new DocumentError(`${view.name}: ${view.problem}`);
  await writeText(cmd, view.path, stringify(written));
  return { ...view, pinned: known?.slug === slug ? known.pinned : false };
};

/** Take the view away, and its entry from the caller's sidebar. */
export const removeView = async (cmd: Command, view: DocumentView): Promise<void> => {
  if (view.pinned) await pinView(cmd, view, false);
  await cmd.sys.vfs.unlink(cmd.access, view.path, view.path.slice(0, view.path.lastIndexOf('/')));
};

/** Put the view in the caller's own sidebar, under Documents, or take it out. */
export const pinView = async (cmd: Command, view: DocumentView, pin: boolean): Promise<DocumentView> => {
  const { path, nav } = await readNav(cmd);
  const sidebar = (Array.isArray(nav.sidebar) ? nav.sidebar : []).filter((entry: { id?: unknown }) => entry?.id !== pinId(view.slug));
  if (pin) sidebar.push({ id: pinId(view.slug), ...PIN, label: view.name, to: `/documents?saved=${encodeURIComponent(view.slug)}`, signedIn: true });
  const next = { ...nav, sidebar };
  if (!sidebar.length) delete (next as Record<string, unknown>).sidebar;
  // Written as the shell's own arranging writes it, a JSON file of the caller's, gone when nothing is left in it.
  await run(
    cmd,
    Object.keys(next).length ? `mkdir -p ${shq(dirname(path))} && printf '%s\\n' ${shq(JSON.stringify(next, null, 2))} > ${shq(path)}` : `rm -f ${shq(path)}`,
  );
  return { ...view, pinned: pin };
};
