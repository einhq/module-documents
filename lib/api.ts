/**
 * What the documents commands answer, for the commands themselves, the module's pages and any
 * module that reads them. Free of imports.
 */

/** A document as a list shows it: the file, where it is, and what is known about it. */
export type DocumentCard = {
  path: string;
  /** The file's name. */
  name: string;
  /** What it is called: its `title`, or its name without the extension. */
  title: string;
  mimetype?: string;
  /** A picture's size in pixels, as its metadata says, which decides the renditions it has. */
  width?: number;
  height?: number;
  /** Changes when its bytes do: for the addresses of what is made of it, which stay the same when its pages are changed. */
  version?: string;
  /** Waiting in the inbox, not filed yet. */
  inbox: boolean;
  /** The correspondent's slug, the name of its file in `correspondents/` without `.yaml`. */
  correspondent?: string;
  /** The type's slug, the name of its file in `types/` without `.yaml`. */
  documentType?: string;
  /** The document's own date, YYYY-MM-DD, or YYYY-MM when only the month is known. */
  documentDate?: string;
  tags: string[];
  /** Its archive serial number, the one on the paper copy's sticker. */
  asn?: number;
  note?: string;
  /** When the file was added, as an ISO timestamp. */
  addedAt: string;
  /** What its text suggests, once it is read. */
  suggested?: DocumentSuggestions;
  /** Its searchable PDF, a scan's or a picture's text laid over it, when one has been made. */
  searchable?: string;
  /** The photos it was made of, kept in the inbox until it is filed. */
  photos?: string[];
  /** The batch scan it was cut from, kept until all the documents cut from it are filed. */
  splitFrom?: string;
  /** Its fields' values, by the field's slug. */
  fields?: Record<string, FieldValue>;
};

/** A saved view of the library: a filter, a sort and the fields shown, the household's or one's own. */
export type DocumentView = {
  slug: string;
  path: string;
  name: string;
  /** One's own, in `~/.documents/views`, rather than the household's. */
  mine: boolean;
  filter: {
    inbox?: boolean;
    /** A correspondent's slug. */
    correspondent?: string;
    /** A type's slug. */
    type?: string;
    tag?: string;
    /** The documents' own dates, from and to: a day, a month, or `today`, `today+30`, `today-7`. */
    from?: string;
    to?: string;
    words?: string;
    /** Filters on fields, as `documents --field` takes them: `due<=today+30`, `amount>1000`, `!paid`. */
    fields?: string[];
  };
  /** What it is sorted by, `date` or a field's slug; the documents' own dates, newest first, otherwise. */
  sort?: { by: string; dir: 'asc' | 'desc' };
  /** The fields its list shows, by slug. */
  columns: string[];
  /** In the caller's own sidebar. */
  pinned: boolean;
  /** What is wrong with its file. */
  problem?: string;
};

/** A field a document may carry, as its file in `/archive/documents/fields/` defines it. */
export type DocumentFieldDef = {
  slug: string;
  path: string;
  name: string;
  kind: 'text' | 'number' | 'money' | 'date' | 'yesno' | 'document' | 'choice';
  /** The types of document it is offered for, by slug; every document when empty. */
  types: string[];
  /** A choice's options. */
  options: string[];
  /** The currency of a money value that names none. */
  currency?: string;
  /** The labels its value stands beside in a text, the most telling first. */
  find: string[];
  /** What is wrong with its file. */
  problem?: string;
};

/** What a suggestion of a field is: its value, what found it, how well, and whether it is sure enough to set by itself. */
export type SuggestedValue = {
  /** A correspondent's or type's slug, or a date as `documentDate` is written. */
  value: string;
  /** A rule of the label's file, its name or other name in the text, the filed documents most like this one, or the text's own date. */
  by: 'rule' | 'name' | 'similar' | 'text';
  score: number;
  sure: boolean;
  /** What it was found by: the line a date stands on, the document it is like. */
  because?: string;
};

/** An amount of money, and its currency when one is known. */
export type MoneyValue = { amount: number; currency?: string };
/** A field's value: a text, a choice, a date (YYYY-MM-DD) or a document's path; a number; yes or no; money. */
export type FieldValue = string | number | boolean | MoneyValue;

/** A field's value suggested by a document's text, and the line it was read off. */
export type SuggestedFieldValue = { value: FieldValue; line: string };

/** What is suggested for a document from its text, when it lands in the inbox. */
export type DocumentSuggestions = {
  correspondent?: SuggestedValue;
  documentType?: SuggestedValue;
  documentDate?: SuggestedValue;
  /** Fields' values, by the field's slug, read beside the labels each field names. */
  fields?: Record<string, SuggestedFieldValue>;
  /** When they were made, as an ISO timestamp. */
  at: string;
};

/** A page of documents, and where the next one starts when there are more. */
export type DocumentPage = {
  documents: DocumentCard[];
  next?: string;
  /** What the same words find among the other types, when a type was asked for: how many, and the best of them. */
  otherTypes?: { count: number; best: Pick<DocumentCard, 'path' | 'title' | 'mimetype' | 'documentType' | 'documentDate'>[] };
};

/** A correspondent or a document type: its slug, its file, what it is called, and other names for it. */
export type DocumentLabel = {
  slug: string;
  path: string;
  name: string;
  aliases: string[];
  /** How many documents name it, of those the caller can read. */
  count: number;
  /** The rule its file gives for a text that is its: `{ kind: 'any', value: 'thamesway tw-88' }`. */
  match?: { kind: 'any' | 'all' | 'exact' | 'regex' | 'fuzzy'; value: string };
  /** What is wrong with its file's rule, which is then not used. */
  problem?: string;
};

/** What `document-suggest` found for a document. */
export type SuggestedDocument = { path: string; suggested?: DocumentSuggestions; problem?: string };

/** A tag and how many documents carry it. */
export type DocumentTag = { name: string; count: number };

/** A page `document-scan` made of a photo: where the page lay in it as fractions, clockwise from the top left (null when it filled the photo), the quarter turns and degrees it was turned by, counter-clockwise, and its size in pixels. */
export type ScannedPage = { corners: [number, number][] | null; turns: number; skew: number; width: number; height: number };

/** What `document-scan` made of photos: the document, a page for each photo, or why none was made. */
export type ScannedDocument = { path?: string; pictures: string[]; pages: ScannedPage[]; skipped?: string };

/** What `document-split` did with a PDF: the separator pages it found or was given, the parts it cut, with their pages and archive serial numbers, or why it cut none. */
export type SplitDocument = {
  path: string;
  /** How many pages the PDF has. */
  pages: number;
  separators: number[];
  parts: { path: string; pages: number[]; asn?: number }[];
  /** The archive serial number a sticker gave the PDF itself, when it holds one document. */
  asn?: number;
  /** The PDF's entry in the caller's trash, when it was cut outside the inbox and is not kept. */
  trashed?: string;
  /** Why no part was cut: one document, the media service, an archive serial number taken. */
  skipped?: string;
  /** What went wrong with an archive serial number a sticker gave. */
  problems?: string[];
};

/**
 * A PDF's pages drawn small on one picture: page `i`, from 0, is at the top left of the tile in column
 * `i % columns` and row `i / columns` rounded down, in the size `pages` gives it. The first 500 are drawn.
 */
export type PageSheet = { path: string; columns: number; tile: { width: number; height: number }; pages: { width: number; height: number }[] };

/** What `document-pages` says of a PDF: how many pages it has, and their pictures; or, after a change, the new PDF and where the old one is. */
export type DocumentPages = {
  path: string;
  count: number;
  sheet?: PageSheet;
  /** The PDF as it was before the change: its entry in the caller's trash. */
  trashed?: string;
  /** How many share links open the document no more, as whoever changed it may not move them. */
  linksLeft?: number;
};

/** What `document-merge` made: the PDF, its page count, the documents in it, and their entry in the caller's trash. */
export type MergedDocument = {
  path: string;
  count: number;
  from: string[];
  trashed: string;
  /** How many share links open nothing more, as the photos they opened, which the documents were made of, went to the trash. */
  photoLinksLeft?: number;
};

/**
 * What `documents-repair` found open to whoever is not signed in: how many files and folders, how many
 * documents told whoever has their share link what is said of them (`told`), and whether both are mended now.
 */
export type DocumentsRepairAnswer = { open: number; told: number; applied: boolean };

/** What `document-file` did with a document. */
export type FiledDocument = {
  from: string;
  path: string;
  /** How many share links open it no more, as whoever filed it may not let them into its folder. */
  linksLeft?: number;
  /** How many share links open nothing more, as the photos they opened, which it was made of, went to the trash. */
  photoLinksLeft?: number;
};
