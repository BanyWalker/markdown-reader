import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Icon } from './Icon';
import type { Translation } from './i18n';
import type { TableOfContentsItem } from './markdown';

export type OutlineMode = 'closed' | 'preview' | 'open' | 'pinned';

interface OutlineProps {
  items: TableOfContentsItem[];
  activeId: string;
  mode: OutlineMode;
  setMode: (mode: OutlineMode) => void;
  toggleRef: RefObject<HTMLButtonElement | null>;
  onSelect: (id: string) => void;
  onClose: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
  onBackToTop: () => void;
  t: Translation;
}

// Derive indentation from the headings actually present, even if levels are skipped.
function buildSections(items: TableOfContentsItem[]) {
  const parents: TableOfContentsItem[] = [];
  return items.map((item, index) => {
    while (parents.length && parents.at(-1)!.level >= item.level) parents.pop();
    const ancestors = parents.map((parent) => parent.id);
    const branch = items[index + 1]?.level > item.level;
    if (branch) parents.push(item);
    return { ...item, ancestors, branch };
  });
}

const maxMarks = 15;

// Sample the whole document, always keeping the first, current and last heading.
function getMarks(items: TableOfContentsItem[], currentId?: string) {
  if (items.length <= maxMarks) return items;
  const step = (items.length - 1) / (maxMarks - 1);
  const current = items.findIndex((item) => item.id === currentId);
  const slot = current > 0 && current < items.length - 1
    ? Math.max(1, Math.min(maxMarks - 2, Math.round(current / step))) : -1;
  return Array.from({ length: maxMarks }, (_, index) =>
    items[index === slot ? current : Math.round(index * step)]);
}

export function Outline(props: OutlineProps) {
  const { mode, setMode, toggleRef, items, activeId, onSelect, onClose, inputRef, onBackToTop, t } = props;
  const hoverTimer = useRef<number | undefined>(undefined);
  const panelRef = useRef<HTMLElement>(null);
  const [lastMode, setLastMode] = useState(mode);
  const panelMode = mode === 'closed' ? lastMode : mode;
  const pinned = panelMode === 'pinned';
  const showPanel = panelMode !== 'closed';
  const [previewId, setPreviewId] = useState('');

  function clearHoverTimer() {
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  }

  useLayoutEffect(() => clearHoverTimer, [mode]);

  useLayoutEffect(() => {
    // Keep the panel at its previous position until its exit transitions finish.
    // Reopening cancels this cleanup and lets CSS reverse the transition in place.
    const transitions = mode === 'closed' ? panelRef.current?.getAnimations() : null;
    if (!transitions?.length) {
      setLastMode(mode);
      return;
    }
    let cancelled = false;
    void Promise.allSettled(transitions.map((animation) => animation.finished)).then(() => {
      if (!cancelled) setLastMode('closed');
    });
    return () => { cancelled = true; };
  }, [mode]);

  const [query, setQuery] = useState('');
  const pinOrigin = useRef<DOMRect | null>(null);
  const pinLabel = pinned ? t.unpinOutline : t.pinOutline;
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const listRef = useRef<HTMLOListElement>(null);
  const sections = useMemo(() => showPanel ? buildSections(items) : [], [items, showPanel]);
  const filter = query.trim().toLocaleLowerCase();
  const visible = useMemo(() => sections.filter((section) => filter
    ? section.text.toLocaleLowerCase().includes(filter)
    : !section.ancestors.some((id) => collapsed.has(id))), [sections, collapsed, filter]);

  const active = sections.find((section) => section.id === activeId) ?? sections[0];
  const currentId = showPanel && !filter
    ? active?.ancestors.find((id) => collapsed.has(id)) ?? active?.id
    : activeId || items[0]?.id;
  const marks = getMarks(showPanel ? visible : items, currentId);
  const focusId = marks.find((item) => item.id === currentId)?.id ?? marks[0]?.id;
  const foldable = useMemo(() => {
    const branches = sections.filter((section) => section.branch);
    // Keep the document title open when folding a multi-section outline.
    const hasRoot = sections.every((section, index) => !index || section.ancestors.length > 0);
    return hasRoot && branches.length > 1 ? branches.slice(1) : branches;
  }, [sections]);
  const folded = foldable.every((section) =>
    collapsed.has(section.id) || section.ancestors.some((id) => collapsed.has(id)));
  const foldLabel = folded ? t.expandAll : t.collapseAll;

  useLayoutEffect(() => {
    const from = pinOrigin.current;
    const panel = panelRef.current;
    pinOrigin.current = null;
    if (!pinned || !from || !panel || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const to = panel.getBoundingClientRect();
    const move = panel.animate(
      [{ translate: `${from.right - to.right}px ${from.top - to.top}px` }, { translate: '0 0' }],
      { duration: 210, easing: 'cubic-bezier(.2,.8,.2,1)' }
    );
    return () => move.cancel();
  }, [pinned, panelRef]);

  useLayoutEffect(() => {
    if (!showPanel) {
      setQuery('');
      setPreviewId('');
      setCollapsed((previous) => previous.size ? new Set() : previous);
    }
  }, [showPanel]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (filter) list.scrollTop = 0;
    else list.querySelector('[aria-current]')?.scrollIntoView({ block: 'center' });
  }, [showPanel, currentId, filter]);

  useLayoutEffect(() => {
    if (previewId) listRef.current?.querySelector('.preview')?.scrollIntoView({ block: 'center' });
  }, [showPanel, previewId, currentId]);

  function toggle(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleKey(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing) return;
    const input = inputRef.current;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (query) {
        setQuery('');
        input?.focus();
      } else if (pinned) {
        (event.target as HTMLElement).blur();
      } else onClose();
      return;
    }
    if (event.target === input && event.key === 'Enter' && visible.length) {
      event.preventDefault();
      onSelect(visible[0].id);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('.outline-link') ?? []);
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0 && event.target !== input) return;
    event.preventDefault();
    if (event.key === 'ArrowDown') buttons[index + 1]?.focus();
    else if (index === 0) input?.focus();
    else (index < 0 ? buttons.at(-1) : buttons[index - 1])?.focus();
  }

  if (!showPanel && !items.length) return null;
  return <div className="outline-shell" data-mode={mode} data-pinned={pinned}
    onPointerEnter={clearHoverTimer}
    onPointerLeave={() => {
      clearHoverTimer();
      if (mode === 'preview') hoverTimer.current = window.setTimeout(() => setMode('closed'), 140);
    }}>
    {mode !== 'pinned' && items.length > 0 ? <div className="outline-toggle" role="group"
      aria-label={t.documentOutline} aria-keyshortcuts="Alt+3"
      onBlur={() => setPreviewId('')} onPointerLeave={() => setPreviewId('')}>
      {marks.map((item, index) => <button key={index} type="button" className="outline-mark"
        ref={item.id === focusId ? toggleRef : null}
        aria-label={item.text} aria-current={item.id === currentId ? 'location' : undefined}
        data-level={item.level} data-preview={item.id === previewId}
        tabIndex={item.id === focusId ? 0 : -1}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const next = index + (event.key === 'ArrowDown' ? 1 : -1);
          if (!marks[next]) return;
          const button = event.currentTarget.parentElement?.children[next] as HTMLButtonElement;
          button.focus({ preventScroll: true });
          setPreviewId(marks[next].id);
          setMode('open');
        }}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'mouse' || event.buttons) return;
          setPreviewId(item.id);
          if (mode === 'closed' && hoverTimer.current === undefined) {
            hoverTimer.current = window.setTimeout(() => setMode('preview'), showPanel ? 0 : 80);
          }
        }}
        onClick={() => {
          clearHoverTimer();
          setPreviewId('');
          onSelect(item.id);
        }} />)}
    </div> : null}
    {showPanel && <nav ref={panelRef} className="outline" aria-label={t.documentOutline} inert={mode === 'closed'} onKeyDown={handleKey}
      onFocus={() => { if (mode === 'preview') setMode('open'); }}>
      <div className="outline-header">
        <strong>{t.documentOutline}</strong>
        <button className="icon-button outline-top" type="button" title={t.backToTop} aria-label={t.backToTop} onClick={onBackToTop}><Icon name="up" size={16} /></button>
        {foldable.length ? <button className="icon-button" type="button" disabled={Boolean(filter)}
          title={foldLabel} aria-label={foldLabel} onClick={() => setCollapsed(folded ? new Set() : new Set(foldable.map((item) => item.id)))}>
          <Icon name={folded ? 'expand' : 'collapse'} />
        </button> : null}
        <button className="icon-button outline-pin" type="button" aria-pressed={pinned}
          aria-label={pinLabel} title={pinLabel} onClick={() => {
            if (pinned) return onClose();
            pinOrigin.current = panelRef.current?.getBoundingClientRect() ?? null;
            setMode('pinned');
          }}>
          <Icon name="pin" size={17} />
        </button>
        <button className="icon-button" type="button" aria-label={t.close} title={t.close} onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <div className="outline-search">
        <Icon name="search" size={16} />
        <input ref={inputRef} value={query} onChange={(event) => setQuery(event.target.value)}
          aria-label={t.searchHeadings} aria-keyshortcuts="Control+Shift+O"
          placeholder={t.searchHeadings} title={`${t.searchHeadings} (Ctrl+Shift+O)`} />
        {query ? <button type="button" aria-label={t.clearSearch} onClick={() => { setQuery(''); inputRef.current?.focus(); }}><Icon name="close" size={15} /></button>
          : <kbd aria-hidden="true">Ctrl+Shift+O</kbd>}
      </div>
      {visible.length ? <ol ref={listRef} className="outline-list">
        {visible.map((section) => {
          const depth = section.ancestors.length;
          const expanded = !collapsed.has(section.id);
          const current = section.id === currentId;
          return <li key={section.id} className={`outline-row${current ? ' current' : ''}${section.id === previewId ? ' preview' : ''}`}
            data-depth={depth} style={{ paddingLeft: 6 + (filter ? 0 : depth * 16) }}>
            {section.branch && !filter ? <button className="outline-fold" type="button" aria-expanded={expanded}
              aria-label={`${expanded ? t.collapseHeading : t.expandHeading} ${section.text}`} onClick={() => toggle(section.id)}>
              <Icon name="right" size={14} />
            </button> : null}
            <button type="button" className="outline-link" title={section.text}
              aria-current={current ? 'location' : undefined} onClick={() => onSelect(section.id)}>
              {filter ? <span className="outline-level">H{section.level}</span> : !section.branch ? <span className="outline-dot" /> : null}
              <span>{section.text}</span>
            </button>
          </li>;
        })}
      </ol> : <p className="nav-empty" role="status">{filter ? t.noMatch : t.headingsAppearHere}</p>}
    </nav>}
  </div>;
}
