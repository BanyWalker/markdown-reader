const paths = {
  book: 'M12 6c-3-2-6.4-2.4-10-1.5v14c3.6-.9 7-.5 10 1.5 3-2 6.4-2.4 10-1.5v-14C18.4 3.6 15 4 12 6Zm0 0v14',
  check: 'm5 12 4.5 4.5L19 7',
  sidebar: 'M4 4h16a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 4 4Zm5 0v16',
  files: 'M3 17V5a1 1 0 0 1 1-1h5l2.5 3H19a1 1 0 0 1 1 1v2M3 19l3-9h16l-3 9H3Z',
  recent: 'M3 11a9 9 0 1 1 1.8 6.5M3 5.5V11h5.5M12 7v5l3 2',
  pin: 'M7 3h10l-1.5 2v5l3 3v2h-13v-2l3-3V5L7 3Zm5 12v6',
  search: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM16 16l5 5',
  right: 'm9 6 6 6-6 6',
  collapse: 'm6 4 6 5 6-5M6 20l6-5 6 5',
  expand: 'm6 9 6-5 6 5M6 15l6 5 6-5',
  up: 'M12 20V4m-7 7 7-7 7 7',
  close: 'm6 6 12 12M6 18 18 6',
  plus: 'M5 12h14M12 5v14',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-9-5v5l3 2',
  document: 'M6 2.75h8l5 5v12a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.75V3.75A1 1 0 0 1 6 2.75ZM14 3v5h5M9 12h6m-6 4h4',
  reveal: 'M10 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2.5 3H20a2 2 0 0 1 2 2v1M14 21l7-7m-6 0h6v6',
  folder: 'M2.5 6A1.5 1.5 0 0 1 4 4.5h5l2.5 2.75H20a1.5 1.5 0 0 1 1.5 1.5V18a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 18Z'
};

export function ReaderMark({ size }: { size: number }) {
  return <svg className="reader-mark" viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
    <path fill="currentColor" d="M5.5 7.5c4.1.2 7.6 2.45 10.5 6.6 2.9-4.15 6.4-6.4 10.5-6.6v15.2c-1.25.05-2.5.3-3.7.74v-10c-2.6 1.8-4.9 4.6-6.8 8.05-1.9-3.45-4.2-6.25-6.8-8.05v10c-1.2-.44-2.45-.69-3.7-.74Z" />
  </svg>;
}

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg className={`icon icon-${name}`} viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}
