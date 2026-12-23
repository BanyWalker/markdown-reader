import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { PhysicalPosition, PhysicalSize } from '@tauri-apps/api/dpi';
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { availableMonitors, getCurrentWindow } from '@tauri-apps/api/window';
import { renderMarkdown, renderPlainText, trimLinkPunctuation, type TableOfContentsItem } from './markdown';
import { renderVisualPreviews } from './previews';
import { Outline, type OutlineMode } from './Outline';
import { Icon, ReaderMark } from './Icon';
import { createDirectoryLoader, type DirectoryResult, type PendingDirectory } from './directoryLoader';
import { accentColors, type Accent, getSavedLanguage, languageStorageKey, translations, type Language, type Translation } from './i18n';

type Theme = 'light' | 'dark' | 'wood' | 'white';
type ViewMode = 'reading' | 'source';
type HistoryKind = 'file' | 'directory';
type SidebarTab = 'directory' | 'recent';

interface HistoryEntry {
  path: string;
  name: string;
  kind: HistoryKind;
  accessedAt: number;
}

interface Toast {
  message: string;
  kind: 'error' | 'info';
}

interface TextSelectionState {
  text: string;
  left: number;
  top: number;
}

interface ScrollPosition {
  filePath: string;
  modifiedAt: number;
  scrollTop: number;
  progress: number;
  mode?: ViewMode;
  anchorId?: string;
  anchorOffset?: number;
  sourceLine?: number;
  updatedAt: number;
}

interface DocumentTab {
  id: string;
  file: MarkdownFile;
  draftContent: string;
}

interface DirectoryProject {
  directoryPath: string;
  files: MarkdownFile[];
  pending: PendingDirectory[];
  revealActiveDirectory: boolean;
}

function applyDirectoryResults(project: DirectoryProject, results: Map<PendingDirectory, DirectoryResult>): DirectoryProject {
  const ready = project.pending.flatMap((request) => results.get(request) ?? []);
  if (!ready.length) return project;

  // A nested document can be opened directly while its ancestors are still loading.
  const files = new Map(ready.flatMap((result) => result.files).map((file) => [normalizeFilePath(file.filePath), file]));
  const children = new Map(ready.flatMap((result) => result.children).map((child) => [normalizeFilePath(child.path), child]));
  const pending = project.pending.filter((request) => !results.has(request));
  for (const request of project.pending) children.delete(normalizeFilePath(request.path));
  for (const file of project.files) {
    files.delete(normalizeFilePath(file.filePath));
    if (children.size) children.delete(normalizeFilePath(file.directoryPath));
  }
  return {
    ...project,
    files: files.size ? [...project.files, ...files.values()] : project.files,
    pending: [...pending, ...children.values()]
  };
}

interface TabContextMenu {
  tabId: string | null;
  x: number;
  y: number;
}

type PendingDocumentAction = () => void | Promise<void>;

const minimumFontSize = 15;
const maximumFontSize = 21;
const scrollPositionStorageKey = 'md-reader-scroll-positions-v1';
const maximumScrollPositions = 500;
const maximumScrollPositionAge = 180 * 24 * 60 * 60 * 1000;
const directoryIndentSize = 15;
const directoryIconOffset = 21;
const directoryExpansionStorageKey = 'md-reader-directory-expansions-v1';
const externalFileCheckIntervalMs = 1500;
const directoryRefreshDelayMs = 400;
const windowStateStorageKey = 'md-reader-window-state-v1';
const sessionStateStorageKey = 'md-reader-session-v1';
const sidebarWidthStorageKey = 'md-reader-sidebar-width-v1';
const sidebarHiddenKey = 'md-reader-sidebar-hidden';
const outlinePinnedKey = 'md-reader-outline-pinned';
const minimumSidebarWidth = 220;
const maximumSidebarWidth = 480;
const minimumWindowWidth = 900;
const minimumWindowHeight = 640;
// Keep the selection copy action available for a later UI iteration without
// showing the floating button in the current release.
const showSelectionCopyButton = false;
const accentStorageKey = 'md-reader-accent';
const themeOrder: Theme[] = ['white', 'dark', 'light', 'wood'];
const encodingLabels: Record<string, string> = {
  'UTF-8': 'UTF-8',
  'GBK': 'GBK / GB18030',
  'UTF-16LE': 'UTF-16 LE',
  'UTF-16BE': 'UTF-16 BE',
  'UTF-32LE': 'UTF-32 LE',
  'UTF-32BE': 'UTF-32 BE',
  'Big5': 'Big5',
  'Shift_JIS': 'Shift-JIS',
  'EUC-JP': 'EUC-JP',
  'EUC-KR': 'EUC-KR',
  'windows-1252': 'Windows-1252'
};

function getSavedTheme(): Theme {
  const savedTheme = localStorage.getItem('md-reader-theme');
  if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'wood' || savedTheme === 'white') {
    return savedTheme;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'white';
}

function getSavedFontSize() {
  const savedFontSize = Number(localStorage.getItem('md-reader-font-size') ?? 17);
  return Number.isFinite(savedFontSize)
    ? Math.min(maximumFontSize, Math.max(minimumFontSize, savedFontSize))
    : 17;
}

function getSavedHistory(): HistoryEntry[] {
  try {
    const history = JSON.parse(localStorage.getItem('md-reader-history') ?? '[]') as HistoryEntry[];
    return Array.isArray(history)
      ? history.filter((entry) => entry?.path && entry?.name && (entry.kind === 'file' || entry.kind === 'directory'))
      : [];
  } catch {
    return [];
  }
}

function normalizeFilePath(filePath: string) {
  return filePath.replace(/\//g, '\\').toLowerCase();
}

type DirectoryExpansionState = Record<string, Record<string, boolean>>;

function getSavedDirectoryExpansions(): DirectoryExpansionState {
  try {
    const parsed = JSON.parse(localStorage.getItem(directoryExpansionStorageKey) ?? '{}') as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).flatMap(([directoryPath, expansion]) => {
      if (!expansion || typeof expansion !== 'object' || Array.isArray(expansion)) return [];
      const validExpansion = Object.fromEntries(Object.entries(expansion).filter(([, expanded]) => typeof expanded === 'boolean'));
      return [[directoryPath, validExpansion] as const];
    }));
  } catch {
    return {};
  }
}

function saveDirectoryExpansions(directoryPath: string, expansion: Record<string, boolean>) {
  if (!directoryPath) return;
  const saved = getSavedDirectoryExpansions();
  const normalizedPath = normalizeFilePath(directoryPath);
  const next = { ...saved, [normalizedPath]: expansion };
  const limited = Object.fromEntries(Object.entries(next).slice(-50));
  localStorage.setItem(directoryExpansionStorageKey, JSON.stringify(limited));
}

function getSavedScrollPositions(): Record<string, ScrollPosition> {
  try {
    const parsed = JSON.parse(localStorage.getItem(scrollPositionStorageKey) ?? '{}') as Record<string, ScrollPosition>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const expirationTime = Date.now() - maximumScrollPositionAge;
    return Object.fromEntries(Object.entries(parsed).filter(([, position]) => (
      position
      && typeof position.filePath === 'string'
      && Number.isFinite(position.updatedAt)
      && position.updatedAt >= expirationTime
      && Number.isFinite(position.scrollTop)
      && Number.isFinite(position.progress)
    )));
  } catch {
    return {};
  }
}

function formatTime(timestamp: number, language: Language, includeYear = false) {
  return new Intl.DateTimeFormat(language, {
    ...(includeYear ? { year: 'numeric' } : {}),
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(timestamp);
}

interface SourceHeading {
  id: string;
  line: number;
  offset: number;
  top: number;
}

// The current section starts at the last heading above the reading line.
function headingAtLine<T>(items: T[], top: (item: T) => number, line: number) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (top(items[mid]) <= line) low = mid + 1;
    else high = mid;
  }
  return items[Math.max(0, low - 1)];
}

async function writeClipboardText(text: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back to the legacy copy command when clipboard permissions are unavailable.
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  if (!copied) throw new Error('Clipboard write failed.');
}

interface SavedWindowState {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
  fullscreen: boolean;
}

interface SavedSessionState {
  tabPaths: string[];
  directoryPaths: string[];
  activeFilePath: string | null;
  viewMode: ViewMode;
  sidebarTab: SidebarTab;
}

function getSavedSessionState(): SavedSessionState | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(sessionStateStorageKey) ?? 'null') as Partial<SavedSessionState> | null;
    if (!parsed || !Array.isArray(parsed.tabPaths)) return null;
    const tabPaths = parsed.tabPaths
      .filter((path): path is string => typeof path === 'string' && path.trim().length > 0)
      .slice(0, 50);
    const directoryPaths = Array.isArray(parsed.directoryPaths)
      ? parsed.directoryPaths
        .filter((path): path is string => typeof path === 'string' && path.trim().length > 0)
        .slice(0, 50)
      : [];
    const activeFilePath = typeof parsed.activeFilePath === 'string' && parsed.activeFilePath.trim().length > 0
      ? parsed.activeFilePath
      : null;
    const viewMode = parsed.viewMode === 'source' ? 'source' : 'reading';
    const sidebarTab = parsed.sidebarTab === 'recent' ? 'recent' : 'directory';
    return { tabPaths, directoryPaths, activeFilePath, viewMode, sidebarTab };
  } catch {
    return null;
  }
}

function getSavedWindowState(): SavedWindowState | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(windowStateStorageKey) ?? 'null') as Partial<SavedWindowState> | null;
    const x = parsed?.x;
    const y = parsed?.y;
    const width = parsed?.width;
    const height = parsed?.height;
    const maximized = parsed?.maximized;
    const fullscreen = parsed?.fullscreen;
    if (typeof x !== 'number' || typeof y !== 'number'
      || typeof width !== 'number' || typeof height !== 'number'
      || !Number.isFinite(x) || !Number.isFinite(y)
      || !Number.isFinite(width) || !Number.isFinite(height)
      || width < minimumWindowWidth || height < minimumWindowHeight
      || width > 16000 || height > 16000
      || typeof maximized !== 'boolean' || typeof fullscreen !== 'boolean') return null;
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      maximized,
      fullscreen
    };
  } catch {
    return null;
  }
}

function getSavedSidebarWidth(): number | null {
  const saved = localStorage.getItem(sidebarWidthStorageKey);
  if (saved === null) return null;
  const savedWidth = Number(saved);
  return Number.isFinite(savedWidth)
    ? Math.min(maximumSidebarWidth, Math.max(minimumSidebarWidth, Math.round(savedWidth)))
    : null;
}

function getDefaultSidebarWidth() {
  return Math.round(Math.min(360, Math.max(240, window.innerWidth * 0.2)));
}

function windowStateIsVisible(state: SavedWindowState, monitors: Awaited<ReturnType<typeof availableMonitors>>) {
  const right = state.x + state.width;
  const bottom = state.y + state.height;
  return monitors.some((monitor) => {
    const workAreaRight = monitor.workArea.position.x + monitor.workArea.size.width;
    const workAreaBottom = monitor.workArea.position.y + monitor.workArea.size.height;
    const overlapWidth = Math.min(right, workAreaRight) - Math.max(state.x, monitor.workArea.position.x);
    const overlapHeight = Math.min(bottom, workAreaBottom) - Math.max(state.y, monitor.workArea.position.y);
    return overlapWidth >= 64 && overlapHeight >= 64;
  });
}

export default function App() {
  const runningInTauri = Boolean((window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
  const [tabs, setTabs] = useState<DocumentTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [directoryProjects, setDirectoryProjects] = useState<DirectoryProject[]>([]);
  const [directoryLoader] = useState(() => createDirectoryLoader(
    ({ path, openedFilePath }) => invoke<MarkdownDirectory>('load_reader_directory_level', {
      directoryPath: path, openedFilePath
    }),
    (results) => {
      const byRequest = new Map(results.map((result) => [result.request, result]));
      setDirectoryProjects((projects) => projects.map((project) => applyDirectoryResults(project, byRequest)));
      const skipped = results.reduce((count, result) => count + result.skippedFiles, 0);
      if (skipped) showToast(translations[getSavedLanguage()].skippedFiles(skipped));
    }
  ));
  const [history, setHistory] = useState<HistoryEntry[]>(getSavedHistory);
  const [theme, setTheme] = useState<Theme>(getSavedTheme);
  const [accent, setAccent] = useState<Accent>(() => {
    const saved = localStorage.getItem(accentStorageKey);
    return accentColors.find((color) => color === saved) ?? 'teal';
  });
  const [language, setLanguage] = useState<Language>(getSavedLanguage);
  const [viewMode, setViewMode] = useState<ViewMode>('reading');
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('directory');
  const [sidebarHidden, setSidebarHidden] = useState(() => localStorage.getItem(sidebarHiddenKey) === 'true');
  const [outlineMode, setOutlineMode] = useState<OutlineMode>(() =>
    localStorage.getItem(outlinePinnedKey) === 'true' ? 'pinned' : 'closed');
  const outlinePinned = outlineMode === 'pinned';
  const floatingOutline = outlineMode === 'open' || outlineMode === 'preview';
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  const searchHeadingRef = useRef<HTMLInputElement>(null);
  const outlineToggleRef = useRef<HTMLButtonElement>(null);
  const outlineAnchorRef = useRef<{ element: Element; top: number } | null>(null);
  const settingsToggleRef = useRef<HTMLButtonElement>(null);
  const [sidebarWidth, setSidebarWidth] = useState(() => getSavedSidebarWidth() ?? getDefaultSidebarWidth());
  const [isSidebarResizing, setIsSidebarResizing] = useState(false);
  const [fontSize, setFontSize] = useState(getSavedFontSize);
  const [isOpening, setIsOpening] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [textSelection, setTextSelection] = useState<TextSelectionState | null>(null);
  const [activeHeading, setActiveHeading] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [showUnsavedDialog, setShowUnsavedDialog] = useState(false);
  const [showConflictDialog, setShowConflictDialog] = useState(false);
  const [conflictTabId, setConflictTabId] = useState<string | null>(null);
  const [pendingUnsavedTabId, setPendingUnsavedTabId] = useState<string | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<TabContextMenu | null>(null);
  const [isFindOpen, setIsFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const readingPaneRef = useRef<HTMLElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const activeTabElementRef = useRef<HTMLDivElement>(null);
  const sourceEditorRef = useRef<HTMLTextAreaElement>(null);
  const scrollPositionsRef = useRef<Record<string, ScrollPosition>>(getSavedScrollPositions());
  const scrollSaveTimerRef = useRef<number | null>(null);
  const externalFileCheckTimerRef = useRef<number | null>(null);
  const refreshingCurrentViewRef = useRef(false);
  const refreshingTabIdsRef = useRef<Set<string>>(new Set());
  const conflictQueueRef = useRef<string[]>([]);
  const activeConflictTabIdRef = useRef<string | null>(null);
  const pendingDocumentActionRef = useRef<PendingDocumentAction | null>(null);
  const restoredDocumentRef = useRef<string | null>(null);
  const tabsRef = useRef<DocumentTab[]>([]);
  const activeTabIdRef = useRef<string | null>(null);
  const closeTabQueueRef = useRef<string[]>([]);
  const sourceHeadingsRef = useRef<SourceHeading[]>([]);
  const programmaticHeadingRef = useRef<string | null>(null);
  const programmaticHeadingTimerRef = useRef<number | null>(null);
  const startupInitializationRef = useRef(false);
  const sessionStateReadyRef = useRef(false);
  const directoryProjectsRef = useRef<DirectoryProject[]>([]);
  const directoryRefreshTimersRef = useRef<Map<string, number>>(new Map());
  const refreshingDirectoryPathsRef = useRef<Set<string>>(new Set());
  const pendingDirectoryRefreshesRef = useRef<Set<string>>(new Set());
  const sidebarWidthRef = useRef(sidebarWidth);
  const sidebarResizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const saveWindowStateRef = useRef<(() => Promise<void>) | null>(null);

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const t = translations[language];
  const themeLabels: Record<Theme, string> = {
    light: t.themeLight,
    dark: t.themeDark,
    wood: t.themeWood,
    white: t.themeWhite
  };
  const file = activeTab?.file ?? null;
  const draftContent = activeTab?.draftContent ?? '';
  const isDirty = Boolean(activeTab && draftContent !== activeTab.file.content);
  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;
  directoryProjectsRef.current = directoryProjects;
  const minimumWorkspaceWidth = outlinePinned && file ? 616 : 480;
  const sidebarLimit = Math.max(minimumSidebarWidth, Math.min(maximumSidebarWidth, windowWidth - minimumWorkspaceWidth));
  const leftWidth = sidebarHidden ? 0 : Math.min(sidebarWidth, sidebarLimit);
  sidebarWidthRef.current = leftWidth;

  function updateSidebarWidth(nextWidth: number, persist = false) {
    const next = Math.min(sidebarLimit, Math.max(minimumSidebarWidth, Math.round(nextWidth)));
    sidebarWidthRef.current = next;
    if (persist) localStorage.setItem(sidebarWidthStorageKey, String(next));
    setSidebarWidth((current) => current === next ? current : next);
  }

  function handleSidebarResizePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    sidebarResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: sidebarWidthRef.current
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setIsSidebarResizing(true);
  }

  function handleSidebarResizePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const resize = sidebarResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    updateSidebarWidth(resize.startWidth + event.clientX - resize.startX);
  }

  function finishSidebarResize(event: ReactPointerEvent<HTMLDivElement>) {
    const resize = sidebarResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    sidebarResizeRef.current = null;
    localStorage.setItem(sidebarWidthStorageKey, String(sidebarWidthRef.current));
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    setIsSidebarResizing(false);
  }

  function handleSidebarResizeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 40 : 16;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      updateSidebarWidth(sidebarWidthRef.current + (event.key === 'ArrowLeft' ? -step : step), true);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      updateSidebarWidth(event.key === 'Home' ? minimumSidebarWidth : maximumSidebarWidth, true);
    }
  }

  function setDraftContent(next: string | ((current: string) => string)) {
    const updated = tabsRef.current.map((tab) => tab.id === activeTabIdRef.current
      ? { ...tab, draftContent: typeof next === 'function' ? next(tab.draftContent) : next }
      : tab);
    tabsRef.current = updated;
    setTabs(updated);
  }

  function enqueueConflict(tabId: string) {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab || tab.draftContent === tab.file.content) return;
    if (activeConflictTabIdRef.current === tabId || conflictQueueRef.current.includes(tabId)) return;
    conflictQueueRef.current.push(tabId);
    if (activeConflictTabIdRef.current) return;
    const nextTabId = conflictQueueRef.current.shift();
    if (!nextTabId) return;
    activeConflictTabIdRef.current = nextTabId;
    setConflictTabId(nextTabId);
    setShowConflictDialog(true);
  }

  function resolveConflict() {
    activeConflictTabIdRef.current = null;
    let nextTabId: string | null = null;
    while (conflictQueueRef.current.length) {
      const candidate = conflictQueueRef.current.shift();
      if (!candidate) continue;
      const tab = tabsRef.current.find((item) => item.id === candidate);
      if (tab && tab.draftContent !== tab.file.content) {
        nextTabId = candidate;
        break;
      }
    }
    activeConflictTabIdRef.current = nextTabId;
    setConflictTabId(nextTabId);
    setShowConflictDialog(Boolean(nextTabId));
  }

  const rendered = useMemo(() => {
    if (!file) return null;
    return file.isPlainText
      ? renderPlainText(draftContent)
      : renderMarkdown(draftContent, file.directoryPath, language);
  }, [draftContent, file, language]);

  // Keep the markup object stable between unrelated state updates (for example,
  // current heading updates). Otherwise React rewrites innerHTML,
  // replaces the text nodes, and the browser loses the native selection range.
  const renderedMarkup = useMemo(() => ({ __html: rendered?.html ?? '' }), [rendered?.html]);

  function changeOutlineMode(next: OutlineMode) {
    const pane = readingPaneRef.current;
    const article = articleRef.current;
    if (outlinePinned !== (next === 'pinned') && pane && article && pane.scrollTop > 0) {
      // Keep the first visible block in place as the text wraps to the new width.
      const x = article.getBoundingClientRect().left + 4;
      const y = pane.getBoundingClientRect().top + 32;
      const element = document.elementsFromPoint(x, y).find((node) => node !== article && article.contains(node))
        ?? getActiveReadingHeading(pane);
      if (element) outlineAnchorRef.current = { element, top: element.getBoundingClientRect().top };
    }
    setOutlineMode(next);
  }

  useLayoutEffect(() => {
    const anchor = outlineAnchorRef.current;
    outlineAnchorRef.current = null;
    if (anchor?.element.isConnected) {
      readingPaneRef.current?.scrollBy({ top: anchor.element.getBoundingClientRect().top - anchor.top, behavior: 'instant' });
    }
  }, [outlinePinned]);

  function closeOutline() {
    changeOutlineMode('closed');
    // Unpinning mounts the trigger again after this render.
    window.requestAnimationFrame(() => outlineToggleRef.current?.focus({ preventScroll: true }));
  }

  function focusOutlineSearch() {
    if (!file) return;
    setSettingsOpen(false);
    if (!outlinePinned) setOutlineMode('open');
    window.requestAnimationFrame(() => {
      searchHeadingRef.current?.focus({ preventScroll: true });
      searchHeadingRef.current?.select();
    });
  }

  useEffect(() => {
    const resize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  useEffect(() => { localStorage.setItem(sidebarHiddenKey, String(sidebarHidden)); }, [sidebarHidden]);
  useEffect(() => { localStorage.setItem(outlinePinnedKey, String(outlinePinned)); }, [outlinePinned]);
  useLayoutEffect(() => {
    setOutlineMode((mode) => mode === 'pinned' ? mode : 'closed');
  }, [activeTabId]);

  useEffect(() => {
    if (!settingsOpen && !floatingOutline) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (!event.target.closest('.settings-popover')) setSettingsOpen(false);
      if (floatingOutline && !event.target.closest('.outline-shell')) setOutlineMode('closed');
    };
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  }, [settingsOpen, floatingOutline]);

  function showToast(message: string, kind: Toast['kind'] = 'info') {
    setToast({ message, kind });
    window.setTimeout(() => setToast(null), 3600);
  }

  const updateTextSelection = useCallback(() => {
    const article = articleRef.current;
    const pane = readingPaneRef.current;
    const selection = window.getSelection();
    if (!article || !pane || !selection || selection.isCollapsed || !selection.rangeCount) {
      setTextSelection(null);
      return;
    }

    const isInsideArticle = (node: Node | null) => {
      if (!node) return false;
      const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
      return Boolean(element && article.contains(element));
    };
    const text = selection.toString();
    if (!text.trim() || !isInsideArticle(selection.anchorNode) || !isInsideArticle(selection.focusNode)) {
      setTextSelection(null);
      return;
    }

    const range = selection.getRangeAt(0);
    const rangeRect = range.getBoundingClientRect();
    const rects = Array.from(range.getClientRects());
    const rect = rangeRect.width || rangeRect.height ? rangeRect : rects.at(-1);
    if (!rect || (!rect.width && !rect.height)) {
      setTextSelection(null);
      return;
    }

    const buttonWidth = 72;
    const buttonHeight = 32;
    const edge = 8;
    const gap = 7;
    let left = rect.right + gap;
    if (left + buttonWidth > window.innerWidth - edge) left = rect.left - buttonWidth - gap;
    left = Math.min(Math.max(edge, left), Math.max(edge, window.innerWidth - buttonWidth - edge));
    let top = rect.top - buttonHeight - gap;
    if (top < edge) top = rect.bottom + gap;
    top = Math.min(Math.max(edge, top), Math.max(edge, window.innerHeight - buttonHeight - edge));

    setTextSelection((current) => current?.text === text && current.left === left && current.top === top
      ? current
      : { text, left, top });
  }, []);

  async function copySelectedText() {
    const selection = textSelection;
    if (!selection) return;
    try {
      await writeClipboardText(selection.text);
      setTextSelection(null);
      showToast(t.copied);
    } catch {
      showToast(t.copyFailed, 'error');
    }
  }

  function recordHistory(entry: Omit<HistoryEntry, 'accessedAt'>) {
    setHistory((current) => {
      const next = [{ ...entry, accessedAt: Date.now() }, ...current.filter((item) => item.path !== entry.path)].slice(0, 20);
      localStorage.setItem('md-reader-history', JSON.stringify(next));
      return next;
    });
  }

  function persistScrollPositions() {
    const entries = Object.entries(scrollPositionsRef.current)
      .filter(([, position]) => position.updatedAt >= Date.now() - maximumScrollPositionAge)
      .sort(([, first], [, second]) => second.updatedAt - first.updatedAt)
      .slice(0, maximumScrollPositions);
    scrollPositionsRef.current = Object.fromEntries(entries);
    localStorage.setItem(scrollPositionStorageKey, JSON.stringify(scrollPositionsRef.current));
  }

  function getActiveSourceHeading() {
    const pane = readingPaneRef.current;
    const positions = sourceHeadingsRef.current;
    if (!pane || !positions.length) return;
    if (programmaticHeadingRef.current) {
      const selected = positions.find((item) => item.id === programmaticHeadingRef.current);
      if (selected) return selected;
    }
    if (pane.scrollTop > 0 && pane.scrollTop >= pane.scrollHeight - pane.clientHeight - 1) return positions.at(-1);
    return headingAtLine(positions, (item) => item.top, pane.scrollTop + 84);
  }

  function findHeading(id: string) {
    const element = document.getElementById(id);
    return element && articleRef.current?.contains(element)
      ? element
      : articleRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
  }

  function getActiveReadingHeading(pane: HTMLElement) {
    const headings = rendered?.headings;
    if (!headings?.length) return;
    if (programmaticHeadingRef.current) return findHeading(programmaticHeadingRef.current);
    const scrollable = pane.scrollHeight - pane.clientHeight;
    if (scrollable > 0 && pane.scrollTop >= scrollable - 1) return findHeading(headings.at(-1)!.id);

    // Only measure the headings needed to locate the current reading line.
    const line = pane.getBoundingClientRect().top + 84;
    const active = headingAtLine(headings, (item) => findHeading(item.id)?.getBoundingClientRect().top ?? Infinity, line);
    return findHeading(active.id);
  }

  function saveCurrentScrollPosition() {
    const pane = readingPaneRef.current;
    if (!pane || !file || !rendered) return;
    const scrollableHeight = pane.scrollHeight - pane.clientHeight;
    let activeId: string | undefined;
    let anchorOffset: number | undefined;
    let sourceLine: number | undefined;

    if (viewMode === 'reading') {
      const active = getActiveReadingHeading(pane);
      activeId = active?.id;
      if (active) anchorOffset = active.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    } else {
      const active = getActiveSourceHeading();
      activeId = active?.id;
      sourceLine = active?.line;
      anchorOffset = active ? active.top - pane.scrollTop : undefined;
    }

    scrollPositionsRef.current[normalizeFilePath(file.filePath)] = {
      filePath: file.filePath,
      modifiedAt: file.modifiedAt,
      scrollTop: pane.scrollTop,
      progress: scrollableHeight > 0 ? pane.scrollTop / scrollableHeight : 0,
      mode: viewMode,
      ...(activeId ? { anchorId: activeId } : {}),
      ...(anchorOffset !== undefined ? { anchorOffset } : {}),
      ...(sourceLine !== undefined ? { sourceLine } : {}),
      updatedAt: Date.now()
    };
    persistScrollPositions();
  }

  function scheduleScrollPositionSave() {
    if (scrollSaveTimerRef.current !== null) window.clearTimeout(scrollSaveTimerRef.current);
    scrollSaveTimerRef.current = window.setTimeout(() => {
      scrollSaveTimerRef.current = null;
      saveCurrentScrollPosition();
    }, 250);
  }

  function activateTabNow(tabId: string) {
    if (scrollSaveTimerRef.current !== null) {
      window.clearTimeout(scrollSaveTimerRef.current);
      scrollSaveTimerRef.current = null;
    }
    saveCurrentScrollPosition();
    restoredDocumentRef.current = null;
    activeTabIdRef.current = tabId;
    setActiveTabId(tabId);
    setActiveHeading('');
  }

  function openTabNow(readerFile: MarkdownFile, shouldRecord = false) {
    const id = normalizeFilePath(readerFile.filePath);
    const existing = tabsRef.current.find((tab) => tab.id === id);
    if (existing) {
      activateTabNow(existing.id);
    } else {
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
      saveCurrentScrollPosition();
      const updated = [...tabsRef.current, { id, file: readerFile, draftContent: readerFile.content }];
      tabsRef.current = updated;
      setTabs(updated);
      activeTabIdRef.current = id;
      setActiveTabId(id);
      restoredDocumentRef.current = null;
      setActiveHeading('');
    }
    if (shouldRecord) recordHistory({ path: readerFile.filePath, name: readerFile.fileName, kind: 'file' });
  }

  function requestDocumentChange(action: PendingDocumentAction, targetTabId = activeTabId) {
    const target = tabsRef.current.find((tab) => tab.id === targetTabId);
    if (!target || target.draftContent === target.file.content) {
      void action();
      return;
    }
    pendingDocumentActionRef.current = action;
    setPendingUnsavedTabId(target.id);
    setShowUnsavedDialog(true);
  }

  function selectFile(readerFile: MarkdownFile, shouldRecord = false) {
    const id = normalizeFilePath(readerFile.filePath);
    if (id === activeTabId) return;
    openTabNow(readerFile, shouldRecord);
  }

  async function revealInExplorer(path: string) {
    try {
      await revealItemInDir(path);
    } catch {
      showToast(t.cannotRevealFile, 'error');
    }
  }

  function upsertDirectoryProject(directoryPath: string, files: MarkdownFile[], revealActiveDirectory: boolean, pending: PendingDirectory[] = []) {
    const id = normalizeFilePath(directoryPath);
    setDirectoryProjects((current) => {
      const parentProject = current
        .filter((project) => isDirectoryWithin(directoryPath, project.directoryPath))
        .sort((first, second) => normalizeFilePath(first.directoryPath).length - normalizeFilePath(second.directoryPath).length)[0];
      let next: DirectoryProject[];

      if (parentProject) {
        const mergedFiles = mergeDirectoryFiles(parentProject.files, files, directoryPath);
        const mergedPending = parentProject.pending.filter(({ path }) => normalizeFilePath(path) !== id && !isDirectoryWithin(path, directoryPath));
        const parentId = normalizeFilePath(parentProject.directoryPath);
        next = current
          .filter((project) => !isDirectoryWithin(project.directoryPath, parentProject.directoryPath))
          .map((project) => normalizeFilePath(project.directoryPath) === parentId
            ? { ...project, files: mergedFiles, pending: [...mergedPending, ...pending], revealActiveDirectory: project.revealActiveDirectory || revealActiveDirectory }
            : project);
      } else {
        const withoutChildren = current.filter((project) => !isDirectoryWithin(project.directoryPath, directoryPath));
        const existing = withoutChildren.find((project) => normalizeFilePath(project.directoryPath) === id);
        next = existing ? withoutChildren.map((project) => normalizeFilePath(project.directoryPath) === id
          ? { ...project, files, pending, revealActiveDirectory: project.revealActiveDirectory || revealActiveDirectory }
          : project)
          : [...withoutChildren, { directoryPath, files, pending, revealActiveDirectory }];
      }
      directoryProjectsRef.current = next;
      return next;
    });
  }

  async function refreshDirectoryProject(directoryPath: string) {
    const id = normalizeFilePath(directoryPath);
    const project = directoryProjectsRef.current.find((item) => normalizeFilePath(item.directoryPath) === id);
    if (!project) return;
    if (refreshingDirectoryPathsRef.current.has(id)) {
      pendingDirectoryRefreshesRef.current.add(id);
      return;
    }

    refreshingDirectoryPathsRef.current.add(id);
    try {
      const directory = await invoke<MarkdownDirectory>('load_reader_directory', { directoryPath: project.directoryPath });
      if (!directoryProjectsRef.current.some((item) => normalizeFilePath(item.directoryPath) === id)) return;
      upsertDirectoryProject(project.directoryPath, directory.files, project.revealActiveDirectory);
    } catch {
      // Keep the last successful directory tree while a folder is being changed or is unavailable.
    } finally {
      refreshingDirectoryPathsRef.current.delete(id);
      if (pendingDirectoryRefreshesRef.current.delete(id)) scheduleDirectoryRefresh(project.directoryPath);
    }
  }

  function scheduleDirectoryRefresh(directoryPath: string) {
    const id = normalizeFilePath(directoryPath);
    const existingTimer = directoryRefreshTimersRef.current.get(id);
    if (existingTimer !== undefined) window.clearTimeout(existingTimer);
    directoryRefreshTimersRef.current.set(id, window.setTimeout(() => {
      directoryRefreshTimersRef.current.delete(id);
      void refreshDirectoryProject(directoryPath);
    }, directoryRefreshDelayMs));
  }

  function openSingleFile(readerFile: MarkdownFile, shouldRecord = true) {
    setSidebarTab('directory');
    openTabNow(readerFile, shouldRecord);
    const { directoryPath, filePath } = readerFile;
    const id = normalizeFilePath(filePath);
    if (directoryProjectsRef.current.some((project) => project.files.some((item) => normalizeFilePath(item.filePath) === id))) return;
    upsertDirectoryProject(directoryPath, [readerFile], true, [{ path: directoryPath, openedFilePath: filePath }]);
  }

  function saveSessionState(viewModeOverride = viewMode, sidebarTabOverride = sidebarTab) {
    if (!sessionStateReadyRef.current) return;
    localStorage.setItem(sessionStateStorageKey, JSON.stringify({
      tabPaths: tabsRef.current.map((tab) => tab.file.filePath),
      directoryPaths: directoryProjectsRef.current.map((project) => project.directoryPath),
      activeFilePath: tabsRef.current.find((tab) => tab.id === activeTabIdRef.current)?.file.filePath ?? null,
      viewMode: viewModeOverride,
      sidebarTab: sidebarTabOverride
    } satisfies SavedSessionState));
  }

  async function restoreSessionState() {
    const saved = getSavedSessionState();
    if (!saved) return;

    const uniqueDirectoryPaths = Array.from(new Set(saved.directoryPaths.map(normalizeFilePath)))
      .map((normalizedPath) => saved.directoryPaths.find((path) => normalizeFilePath(path) === normalizedPath))
      .filter((path): path is string => Boolean(path));
    for (const directoryPath of uniqueDirectoryPaths) {
      try {
        const directory = await invoke<MarkdownDirectory>('load_reader_directory', { directoryPath });
        upsertDirectoryProject(directory.directoryPath, directory.files, true);
      } catch {
      }
    }

    const uniquePaths = Array.from(new Set(saved.tabPaths.map(normalizeFilePath)))
      .map((normalizedPath) => saved.tabPaths.find((path) => normalizeFilePath(path) === normalizedPath))
      .filter((path): path is string => Boolean(path));
    for (const filePath of uniquePaths) {
      try {
        const readerFile = await invoke<MarkdownFile>('open_reader_path', { filePath });
        if (saved.directoryPaths.length) openTabNow(readerFile, false);
        else openSingleFile(readerFile, false);
      } catch {
      }
    }

    const activePath = saved.activeFilePath ? normalizeFilePath(saved.activeFilePath) : null;
    const activeTab = activePath ? tabsRef.current.find((tab) => tab.id === activePath) : undefined;
    if (activeTab) {
      activeTabIdRef.current = activeTab.id;
      setActiveTabId(activeTab.id);
      setActiveHeading('');
      restoredDocumentRef.current = null;
    }
    setViewMode(saved.viewMode);
    setSidebarTab(saved.sidebarTab);
  }

  function displayDirectory(directory: MarkdownDirectory, shouldRecord = true) {
    const firstVisibleFile = getDefaultDirectoryFile(directory.files, directory.directoryPath);
    upsertDirectoryProject(directory.directoryPath, directory.files, true);
    setSidebarTab('directory');
    if (directory.skippedFiles > 0) {
      showToast(t.skippedFiles(directory.skippedFiles), 'info');
    }
    if (firstVisibleFile) openTabNow(firstVisibleFile, false);
    if (shouldRecord) {
      const name = directory.directoryPath.split(/[\\/]/).filter(Boolean).pop() ?? directory.directoryPath;
      recordHistory({ path: directory.directoryPath, name, kind: 'directory' });
    }
  }

  async function openMarkdownNow() {
    setIsOpening(true);
    try {
      const selectedFile = await invoke<MarkdownFile | null>('open_reader_file');
      if (selectedFile) openSingleFile(selectedFile);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t.cannotOpenFile, 'error');
    } finally {
      setIsOpening(false);
    }
  }

  function openMarkdown() {
    void openMarkdownNow();
  }

  async function openDirectoryNow() {
    setIsOpening(true);
    try {
      const directory = await invoke<MarkdownDirectory | null>('open_reader_directory');
      if (directory) displayDirectory(directory);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t.cannotOpenFolder, 'error');
    } finally {
      setIsOpening(false);
    }
  }

  function openDirectory() {
    void openDirectoryNow();
  }

  async function openHistoryEntryNow(entry: HistoryEntry) {
    setIsOpening(true);
    try {
      if (entry.kind === 'directory') {
        const directory = await invoke<MarkdownDirectory>('load_reader_directory', { directoryPath: entry.path });
        displayDirectory(directory);
      } else {
        const readerFile = await invoke<MarkdownFile>('open_reader_path', { filePath: entry.path });
        openSingleFile(readerFile);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : t.historyPathUnavailable, 'error');
    } finally {
      setIsOpening(false);
    }
  }

  function openHistoryEntry(entry: HistoryEntry) {
    void openHistoryEntryNow(entry);
  }

  function removeHistory(path: string) {
    setHistory((current) => {
      const next = current.filter((item) => item.path !== path);
      localStorage.setItem('md-reader-history', JSON.stringify(next));
      return next;
    });
  }

  function changeFontSize(change: number) {
    setFontSize((currentSize) => Math.min(maximumFontSize, Math.max(minimumFontSize, currentSize + change)));
  }

  function changeViewMode(nextViewMode: ViewMode) {
    if (nextViewMode === viewMode) return;
    if (scrollSaveTimerRef.current !== null) {
      window.clearTimeout(scrollSaveTimerRef.current);
      scrollSaveTimerRef.current = null;
    }
    saveCurrentScrollPosition();
    restoredDocumentRef.current = null;
    setViewMode(nextViewMode);
    if (nextViewMode === 'reading') setIsFindOpen(false);
  }

  function findNextInSource() {
    const editor = sourceEditorRef.current;
    const query = findQuery.trim();
    if (!editor || !query) return;
    const normalizedContent = editor.value.toLocaleLowerCase();
    const normalizedQuery = query.toLocaleLowerCase();
    const nextIndex = normalizedContent.indexOf(normalizedQuery, editor.selectionEnd);
    const matchIndex = nextIndex >= 0 ? nextIndex : normalizedContent.indexOf(normalizedQuery);
    if (matchIndex < 0) {
      showToast(t.noMatch);
      return;
    }
    editor.focus();
    editor.setSelectionRange(matchIndex, matchIndex + query.length);
  }

  function updateCurrentFile(updatedFile: MarkdownFile, preserveDraft = false) {
    const id = normalizeFilePath(updatedFile.filePath);
    const updated = tabsRef.current.map((tab) => tab.id === id
      ? { ...tab, file: updatedFile, draftContent: preserveDraft ? tab.draftContent : updatedFile.content }
      : tab);
    tabsRef.current = updated;
    setTabs(updated);
    setDirectoryProjects((current) => current.map((project) => ({
      ...project,
      files: project.files.map((item) => item.filePath === updatedFile.filePath ? updatedFile : item)
    })));
  }

  async function refreshTabIfChanged(tabId: string) {
    const target = tabsRef.current.find((tab) => tab.id === tabId);
    if (!target || refreshingTabIdsRef.current.has(tabId)) return;

    refreshingTabIdsRef.current.add(tabId);
    try {
      const modifiedAt = await invoke<number>('get_reader_file_modified_at', { filePath: target.file.filePath });
      const current = tabsRef.current.find((tab) => tab.id === tabId);
      if (!current || modifiedAt <= current.file.modifiedAt + 0.5) return;

      const refreshedFile = await invoke<MarkdownFile>('open_reader_path', { filePath: current.file.filePath });
      const latest = tabsRef.current.find((tab) => tab.id === tabId);
      if (!latest || refreshedFile.modifiedAt <= latest.file.modifiedAt + 0.5) return;

      const hasLocalChanges = latest.draftContent !== latest.file.content;
      updateCurrentFile(refreshedFile, hasLocalChanges);
      if (hasLocalChanges) enqueueConflict(tabId);
    } catch {
      // The existing tab is kept when the file is temporarily unavailable.
    } finally {
      refreshingTabIdsRef.current.delete(tabId);
    }
  }

  async function refreshCurrentView() {
    if (refreshingCurrentViewRef.current) return;
    refreshingCurrentViewRef.current = true;
    saveCurrentScrollPosition();
    const currentTabId = activeTabIdRef.current;

    try {
      if (!runningInTauri) {
        // In a browser preview there is no desktop file system to query. Still
        // force the visible trees to re-render while keeping all open tabs.
        setTabs((current) => current.map((tab) => ({ ...tab })));
        setDirectoryProjects((current) => current.map((project) => ({ ...project, files: [...project.files] })));
        return;
      }

      const directoryPaths = directoryProjectsRef.current.map((project) => project.directoryPath);
      await Promise.all(directoryPaths.map((directoryPath) => refreshDirectoryProject(directoryPath)));

      if (!currentTabId) return;
      const target = tabsRef.current.find((tab) => tab.id === currentTabId);
      if (!target) return;

      const refreshedFile = await invoke<MarkdownFile>('open_reader_path', { filePath: target.file.filePath });
      const latest = tabsRef.current.find((tab) => tab.id === currentTabId);
      if (!latest) return;

      const hasLocalChanges = latest.draftContent !== latest.file.content;
      const diskChanged = refreshedFile.modifiedAt > latest.file.modifiedAt + 0.5
        || refreshedFile.content !== latest.file.content;
      updateCurrentFile(refreshedFile, hasLocalChanges);
      if (hasLocalChanges && diskChanged) enqueueConflict(currentTabId);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t.cannotReload, 'error');
    } finally {
      refreshingCurrentViewRef.current = false;
    }
  }

  async function saveTab(tabId: string | null, force = false) {
    const target = tabsRef.current.find((tab) => tab.id === tabId);
    if (!target || target.draftContent === target.file.content || isSaving) return false;
    if (target.file.isReadOnly) {
      showToast(t.readOnlyFile, 'error');
      return false;
    }
    if (!runningInTauri) {
      showToast(t.browserCannotSave, 'error');
      return false;
    }

    setIsSaving(true);
    try {
      const savedFile = await invoke<MarkdownFile>('save_reader_file', {
        filePath: target.file.filePath,
        content: target.draftContent,
        encoding: target.file.encoding,
        expectedModifiedAt: target.file.modifiedAt,
        force
      });
      const updated = tabsRef.current.map((tab) => tab.id === tabId
        ? { ...tab, file: savedFile, draftContent: savedFile.content }
        : tab);
      tabsRef.current = updated;
      setTabs(updated);
      setDirectoryProjects((current) => current.map((project) => ({
        ...project,
        files: project.files.map((item) => item.filePath === savedFile.filePath ? savedFile : item)
      })));
      showToast(t.saved);
      return true;
    } catch (error) {
      if (String(error).includes('FILE_CHANGED_ON_DISK')) {
        try {
          const refreshedFile = await invoke<MarkdownFile>('open_reader_path', { filePath: target.file.filePath });
          if (tabsRef.current.some((tab) => tab.id === tabId)) updateCurrentFile(refreshedFile, true);
        } catch {
          // The conflict dialog can still offer a forced overwrite or a reload.
        }
        if (tabId) enqueueConflict(tabId);
      } else {
        showToast(error instanceof Error ? error.message : t.cannotSave, 'error');
      }
      return false;
    } finally {
      setIsSaving(false);
    }
  }

  async function saveCurrentFile(force = false) {
    return saveTab(activeTabId, force);
  }

  async function reloadTab(tabId: string | null) {
    const target = tabsRef.current.find((tab) => tab.id === tabId);
    if (!target) return;
    try {
      const reloadedFile = await invoke<MarkdownFile>('open_reader_path', { filePath: target.file.filePath });
      updateCurrentFile(reloadedFile);
      resolveConflict();
      showToast(t.reloaded);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t.cannotReload, 'error');
    }
  }

  async function overwriteConflictTab() {
    const tabId = conflictTabId;
    if (!tabId) return;
    const target = tabsRef.current.find((tab) => tab.id === tabId);
    if (!target || target.draftContent === target.file.content) {
      resolveConflict();
      return;
    }
    const saved = await saveTab(tabId, true);
    if (saved) {
      resolveConflict();
    }
  }

  function runPendingDocumentAction() {
    const action = pendingDocumentActionRef.current;
    pendingDocumentActionRef.current = null;
    if (action) void action();
  }

  function closeTabNow(tabId: string) {
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const isActive = tabId === activeTabIdRef.current;
    if (isActive) saveCurrentScrollPosition();
    const next = current.filter((tab) => tab.id !== tabId);
    tabsRef.current = next;
    setTabs(next);
    if (isActive) {
      const fallback = next[index] ?? next[index - 1] ?? next[0];
      activeTabIdRef.current = fallback?.id ?? null;
      setActiveTabId(fallback?.id ?? null);
      setActiveHeading('');
      restoredDocumentRef.current = null;
    }
  }

  function closeNextTabInQueue() {
    const tabId = closeTabQueueRef.current.shift();
    if (!tabId) return;
    if (!tabsRef.current.some((tab) => tab.id === tabId)) {
      closeNextTabInQueue();
      return;
    }
    requestDocumentChange(() => {
      closeTabNow(tabId);
      window.setTimeout(closeNextTabInQueue, 0);
    }, tabId);
  }

  function closeTabs(tabIds: string[]) {
    const ids = new Set(tabIds);
    closeTabQueueRef.current = tabsRef.current.filter((tab) => ids.has(tab.id)).map((tab) => tab.id);
    closeNextTabInQueue();
  }

  function closeTab(tabId: string) {
    closeTabs([tabId]);
  }

  function openTabContextMenu(event: MouseEvent<HTMLDivElement>, tabId: string | null) {
    event.preventDefault();
    setTabContextMenu({
      tabId,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 164)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - 210))
    });
  }

  function runTabContextMenuAction(action: 'current' | 'left' | 'right' | 'others' | 'all') {
    const target = tabContextMenu;
    setTabContextMenu(null);
    if (!target) return;
    const targetTabId = target.tabId ?? activeTabIdRef.current;
    if (action === 'all') {
      closeTabs(tabsRef.current.map((tab) => tab.id));
      return;
    }
    if (!targetTabId) return;
    const index = tabsRef.current.findIndex((tab) => tab.id === targetTabId);
    if (index < 0) return;
    const targetIds = action === 'current' ? [targetTabId]
      : action === 'left' ? tabsRef.current.slice(0, index).map((tab) => tab.id)
      : action === 'right' ? tabsRef.current.slice(index + 1).map((tab) => tab.id)
      : tabsRef.current.filter((tab) => tab.id !== targetTabId).map((tab) => tab.id);
    closeTabs(targetIds);
  }

  function destroyWindow() {
    void getCurrentWindow().destroy().catch(() => {
      showToast(t.cannotCloseWindow, 'error');
    });
  }

  function closeCurrentWindow() {
    const dirtyTab = tabsRef.current.find((tab) => tab.draftContent !== tab.file.content);
    if (dirtyTab) {
      setPendingUnsavedTabId(dirtyTab.id);
      pendingDocumentActionRef.current = closeCurrentWindow;
      setShowUnsavedDialog(true);
      return;
    }
    destroyWindow();
  }

  async function discardChangesAndContinue() {
    setShowUnsavedDialog(false);
    if (pendingUnsavedTabId) {
      const updated = tabsRef.current.map((tab) => tab.id === pendingUnsavedTabId
        ? { ...tab, draftContent: tab.file.content }
        : tab);
      tabsRef.current = updated;
      setTabs(updated);
    }
    setPendingUnsavedTabId(null);
    window.setTimeout(runPendingDocumentAction, 0);
  }

  async function saveChangesAndContinue() {
    const saved = await saveTab(pendingUnsavedTabId ?? activeTabId);
    if (!saved) return;
    setShowUnsavedDialog(false);
    setPendingUnsavedTabId(null);
    window.setTimeout(runPendingDocumentAction, 0);
  }

  useEffect(() => {
    if (!tabContextMenu) return;
    const dismiss = () => setTabContextMenu(null);
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [tabContextMenu]);

  function scrollToHeading(id: string) {
    const pane = readingPaneRef.current;
    if (!pane) return;
    const heading = viewMode === 'reading' ? findHeading(id) : null;
    const source = viewMode === 'source' ? sourceHeadingsRef.current.find((item) => item.id === id) : null;
    if (!heading && !source) return;

    setActiveHeading(id);
    programmaticHeadingRef.current = id;
    if (programmaticHeadingTimerRef.current !== null) window.clearTimeout(programmaticHeadingTimerRef.current);
    programmaticHeadingTimerRef.current = window.setTimeout(() => {
      programmaticHeadingTimerRef.current = null;
      if (programmaticHeadingRef.current === id) programmaticHeadingRef.current = null;
    }, 1000);

    if (source) {
      const editor = sourceEditorRef.current;
      editor?.focus({ preventScroll: true });
      editor?.setSelectionRange(source.offset, source.offset);
      pane.scrollTo({ top: source.top - 24, behavior: 'instant' });
      return;
    }
    if (!heading) return;
    const targetPosition = pane.scrollTop
      + heading.getBoundingClientRect().top
      - pane.getBoundingClientRect().top;
    pane.scrollTo({ top: targetPosition - 24, behavior: 'instant' });
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      heading.animate([{ backgroundColor: 'var(--accent-soft)' }, { backgroundColor: 'transparent' }], {
        duration: 900
      });
    }
  }

  function updateReadingLocation() {
    const pane = readingPaneRef.current;
    if (!pane || !rendered) return;
    setActiveHeading(viewMode === 'reading'
      ? getActiveReadingHeading(pane)?.id ?? ''
      : getActiveSourceHeading()?.id ?? '');
  }

  function handlePaneScroll() {
    updateReadingLocation();
    scheduleScrollPositionSave();
  }

  useEffect(() => {
    const pane = readingPaneRef.current;
    if (!pane || !rendered) return;
    const observer = new ResizeObserver(updateReadingLocation);
    observer.observe(pane);
    if (articleRef.current) observer.observe(articleRef.current);
    if (sourceEditorRef.current) observer.observe(sourceEditorRef.current);
    return () => observer.disconnect();
  }, [rendered, viewMode]);

  useEffect(() => {
    programmaticHeadingRef.current = null;
    return () => {
      if (programmaticHeadingTimerRef.current !== null) window.clearTimeout(programmaticHeadingTimerRef.current);
    };
  }, [activeTabId, viewMode]);

  function handleArticleClick(event: MouseEvent<HTMLElement>) {
    const link = (event.target as HTMLElement).closest('a');
    const href = link?.getAttribute('href')?.trim();
    if (!href || href.startsWith('#')) return;
    event.preventDefault();
    const normalizedHref = trimLinkPunctuation(href).url;
    const browserUrl = /^www\./i.test(normalizedHref) ? `https://${normalizedHref}` : normalizedHref;
    if (/^(?:https?:\/\/|mailto:|tel:)/i.test(browserUrl)) {
      const openInBrowser = runningInTauri
        ? openUrl(browserUrl)
        : Promise.resolve().then(() => {
          const openedWindow = window.open(browserUrl, '_blank', 'noopener,noreferrer');
          if (!openedWindow) throw new Error('Browser blocked the new window.');
        });
      void openInBrowser.catch(() => showToast(t.cannotOpenLink, 'error'));
    } else {
      showToast(t.supportedLinks);
    }
  }

  useLayoutEffect(() => {
    document.documentElement.dataset.accent = accent;
    localStorage.setItem(accentStorageKey, accent);
  }, [accent]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('md-reader-theme', theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = language;
    localStorage.setItem(languageStorageKey, language);
  }, [language]);

  useEffect(() => { localStorage.setItem('md-reader-font-size', String(fontSize)); }, [fontSize]);

  useEffect(() => {
    const tab = activeTabElementRef.current;
    const tabList = tab?.parentElement;
    if (!tab || !tabList) return;

    const revealActiveTab = () => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    revealActiveTab();
    const observer = new ResizeObserver(revealActiveTab);
    observer.observe(tabList);
    observer.observe(tab);
    return () => observer.disconnect();
  }, [activeTabId, tabs.length]);

  useEffect(() => {
    if (!showSelectionCopyButton || viewMode !== 'reading' || !file || !rendered) {
      setTextSelection(null);
      return;
    }

    const handleSelectionChange = () => updateTextSelection();
    const pane = readingPaneRef.current;
    document.addEventListener('selectionchange', handleSelectionChange);
    document.addEventListener('pointerup', handleSelectionChange);
    document.addEventListener('keyup', handleSelectionChange);
    pane?.addEventListener('scroll', handleSelectionChange, { passive: true });
    window.addEventListener('resize', handleSelectionChange);
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('pointerup', handleSelectionChange);
      document.removeEventListener('keyup', handleSelectionChange);
      pane?.removeEventListener('scroll', handleSelectionChange);
      window.removeEventListener('resize', handleSelectionChange);
    };
  }, [file, rendered, updateTextSelection, viewMode]);

  useEffect(() => {
    if (!file || !rendered) return;
    const restoreKey = `${normalizeFilePath(file.filePath)}:${file.modifiedAt}:${viewMode}`;
    if (restoredDocumentRef.current === restoreKey) return;
    restoredDocumentRef.current = restoreKey;

    const frame = window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const pane = readingPaneRef.current;
        const position = scrollPositionsRef.current[normalizeFilePath(file.filePath)];
        if (!pane || restoredDocumentRef.current !== restoreKey || programmaticHeadingRef.current) return;
        if (!position) {
          // The reading pane is reused when switching tabs. A document with
          // no saved position must start at the beginning instead of inheriting
          // the previous document's scrollTop.
          pane.scrollTo({ top: 0, behavior: 'instant' });
          setActiveHeading('');
          return;
        }
        const scrollableHeight = pane.scrollHeight - pane.clientHeight;
        let targetPosition = position.scrollTop;
        const positionMode = position.mode ?? 'reading';
        const modeChanged = positionMode !== viewMode;

        if (viewMode === 'reading' && (modeChanged || position.modifiedAt !== file.modifiedAt)) {
          const anchor = position.anchorId ? findHeading(position.anchorId) : null;
          targetPosition = anchor && Number.isFinite(position.anchorOffset)
            ? pane.scrollTop + anchor.getBoundingClientRect().top - pane.getBoundingClientRect().top - position.anchorOffset!
            : position.progress * scrollableHeight;
        } else if (viewMode === 'source' && (modeChanged || position.modifiedAt !== file.modifiedAt)) {
          const sourceAnchor = position.anchorId
            ? sourceHeadingsRef.current.find((item) => item.id === position.anchorId)
            : undefined;
          targetPosition = sourceAnchor && Number.isFinite(position.anchorOffset)
            ? sourceAnchor.top - position.anchorOffset!
            : position.progress * scrollableHeight;
        }

        pane.scrollTo({ top: targetPosition, behavior: 'instant' });
        updateReadingLocation();
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [file, rendered, viewMode]);

  useEffect(() => {
    const article = articleRef.current;
    if (!article || viewMode !== 'reading' || !rendered || file?.isPlainText) return;
    return renderVisualPreviews(article, theme, language);
  }, [file?.isPlainText, language, rendered, theme, viewMode]);

  useEffect(() => () => {
    if (scrollSaveTimerRef.current !== null) window.clearTimeout(scrollSaveTimerRef.current);
    saveCurrentScrollPosition();
  }, []);

  useEffect(() => {
    saveSessionState();
  }, [activeTabId, directoryProjects, sidebarTab, tabs, viewMode]);

  useEffect(() => {
    if (startupInitializationRef.current) return;
    startupInitializationRef.current = true;
    void (async () => {
      const startupFile = await invoke<MarkdownFile | null>('take_startup_reader_file');
      if (startupFile) {
        sessionStateReadyRef.current = true;
        openSingleFile(startupFile);
        saveSessionState();
        return;
      }

      await restoreSessionState();
      sessionStateReadyRef.current = true;
      const saved = getSavedSessionState();
      saveSessionState(saved?.viewMode, saved?.sidebarTab);
    })().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!runningInTauri) return;
    let isDisposed = false;
    let removeCloseListener: (() => void) | undefined;

    void getCurrentWindow().onCloseRequested(async (event) => {
      await saveWindowStateRef.current?.();
      if (!tabsRef.current.some((tab) => tab.draftContent !== tab.file.content)) return;
      saveCurrentScrollPosition();
      event.preventDefault();
      pendingDocumentActionRef.current = closeCurrentWindow;
      const dirtyTab = tabsRef.current.find((tab) => tab.draftContent !== tab.file.content);
      setPendingUnsavedTabId(dirtyTab?.id ?? null);
      setShowUnsavedDialog(Boolean(dirtyTab));
    }).then((unlisten) => {
      if (isDisposed) unlisten();
      else removeCloseListener = unlisten;
    }).catch(() => undefined);

    return () => {
      isDisposed = true;
      removeCloseListener?.();
    };
  }, [runningInTauri]);

  useEffect(() => {
    if (!runningInTauri) return;
    const appWindow = getCurrentWindow();
    let isDisposed = false;
    let isRestoring = true;
    let saveTimer: number | null = null;
    let latestPosition: { x: number; y: number } | null = null;
    let latestSize: { width: number; height: number } | null = null;
    let normalPosition: { x: number; y: number } | null = null;
    let normalSize: { width: number; height: number } | null = null;
    const unlisteners: Array<() => void> = [];

    async function readCurrentGeometry() {
      try {
        const [position, size] = await Promise.all([appWindow.outerPosition(), appWindow.innerSize()]);
        latestPosition = { x: position.x, y: position.y };
        latestSize = { width: size.width, height: size.height };
        if (!normalPosition) normalPosition = latestPosition;
        if (!normalSize) normalSize = latestSize;
      } catch {
        // The window can disappear while the application is shutting down.
      }
    }

    async function saveWindowState() {
      if (!latestPosition || !latestSize) await readCurrentGeometry();
      if (!latestPosition || !latestSize) return;
      try {
        const [maximized, fullscreen] = await Promise.all([appWindow.isMaximized(), appWindow.isFullscreen()]);
        if (!maximized && !fullscreen) {
          normalPosition = latestPosition;
          normalSize = latestSize;
        }
        const position = normalPosition ?? latestPosition;
        const size = normalSize ?? latestSize;
        localStorage.setItem(windowStateStorageKey, JSON.stringify({
          x: Math.round(position.x),
          y: Math.round(position.y),
          width: Math.round(size.width),
          height: Math.round(size.height),
          maximized,
          fullscreen
        } satisfies SavedWindowState));
      } catch {
        // Window state persistence is best effort and must not block closing.
      }
    }

    function scheduleWindowStateSave() {
      if (isRestoring) return;
      if (saveTimer !== null) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        saveTimer = null;
        void saveWindowState();
      }, 250);
    }

    async function restoreWindowState() {
      const saved = getSavedWindowState();
      if (!saved) return;

      let canRestoreGeometry = true;
      try {
        const monitors = await availableMonitors();
        canRestoreGeometry = !monitors.length || windowStateIsVisible(saved, monitors);
      } catch {
        // If monitor information is unavailable, retain the user's last geometry.
      }

      normalPosition = { x: saved.x, y: saved.y };
      normalSize = { width: saved.width, height: saved.height };
      if (!saved.fullscreen && canRestoreGeometry) {
        await appWindow.setSize(new PhysicalSize(saved.width, saved.height));
        await appWindow.setPosition(new PhysicalPosition(saved.x, saved.y));
      }
      if (saved.fullscreen) {
        await appWindow.setFullscreen(true);
      } else if (saved.maximized) {
        await appWindow.maximize();
      }
    }

    async function registerWindowListeners() {
      try {
        const unlisten = await appWindow.onResized(({ payload }) => {
          latestSize = { width: payload.width, height: payload.height };
          scheduleWindowStateSave();
        });
        if (isDisposed) unlisten();
        else unlisteners.push(unlisten);
      } catch {
        // Window event APIs are unavailable outside a normal desktop window.
      }
      try {
        const unlisten = await appWindow.onMoved(({ payload }) => {
          latestPosition = { x: payload.x, y: payload.y };
          scheduleWindowStateSave();
        });
        if (isDisposed) unlisten();
        else unlisteners.push(unlisten);
      } catch {
        // Window event APIs are unavailable outside a normal desktop window.
      }
    }

    saveWindowStateRef.current = saveWindowState;
    void registerWindowListeners();
    void (async () => {
      try {
        await restoreWindowState();
      } catch {
        // Ignore stale or unsupported window state and keep the configured defaults.
      }
      await readCurrentGeometry();
      isRestoring = false;
    })();

    return () => {
      isDisposed = true;
      if (saveTimer !== null) window.clearTimeout(saveTimer);
      unlisteners.forEach((unlisten) => unlisten());
      if (saveWindowStateRef.current === saveWindowState) saveWindowStateRef.current = null;
    };
  }, [runningInTauri]);

  useEffect(() => {
    directoryLoader.update(directoryProjects.flatMap((project) => project.pending));
  }, [directoryLoader, directoryProjects]);

  useEffect(() => () => directoryLoader.dispose(), [directoryLoader]);

  useEffect(() => {
    if (!runningInTauri) return;
    let isDisposed = false;
    let removeDirectoryChangeListener: (() => void) | undefined;

    void listen<string>('reader-directory-changed', (event) => {
      if (!isDisposed && typeof event.payload === 'string') scheduleDirectoryRefresh(event.payload);
    }).then((unlisten) => {
      if (isDisposed) unlisten();
      else removeDirectoryChangeListener = unlisten;
    }).catch(() => undefined);

    return () => {
      isDisposed = true;
      removeDirectoryChangeListener?.();
      directoryRefreshTimersRef.current.forEach((timer) => window.clearTimeout(timer));
      directoryRefreshTimersRef.current.clear();
      pendingDirectoryRefreshesRef.current.clear();
    };
  }, [runningInTauri]);

  useEffect(() => {
    if (!runningInTauri || !tabs.length) return;

    const checkOpenFiles = () => {
      tabsRef.current.forEach((tab) => { void refreshTabIfChanged(tab.id); });
    };
    checkOpenFiles();
    externalFileCheckTimerRef.current = window.setInterval(checkOpenFiles, externalFileCheckIntervalMs);

    return () => {
      if (externalFileCheckTimerRef.current !== null) {
        window.clearInterval(externalFileCheckTimerRef.current);
        externalFileCheckTimerRef.current = null;
      }
    };
  }, [runningInTauri, tabs.length]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || showConflictDialog || showUnsavedDialog) return;
      if (event.key === 'Escape') {
        if (settingsOpen) {
          setSettingsOpen(false);
          settingsToggleRef.current?.focus();
        } else if (floatingOutline) closeOutline();
        return;
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && ['1', '2', '3'].includes(event.key)) {
        event.preventDefault();
        if (event.key === '3') {
          if (file && (outlinePinned || outlineMode === 'open')) closeOutline();
          else focusOutlineSearch();
        } else {
          setSidebarHidden(false);
          setSidebarTab(event.key === '1' ? 'directory' : 'recent');
          if (floatingOutline) setOutlineMode('closed');
        }
        return;
      }
      if (event.key === 'F5') {
        event.preventDefault();
        void refreshCurrentView();
        return;
      }
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLowerCase() === 'b') {
        event.preventDefault();
        setSidebarHidden((hidden) => !hidden);
      }
      if (event.key.toLowerCase() === 'o') {
        event.preventDefault();
        if (event.shiftKey) {
          focusOutlineSearch();
        } else void openMarkdown();
      }
      if (event.key.toLowerCase() === 's') { event.preventDefault(); void saveCurrentFile(); }
      if (event.key === '=' || event.key === '+') { event.preventDefault(); changeFontSize(1); }
      if (event.key === '-') { event.preventDefault(); changeFontSize(-1); }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

  const directoryName = file?.directoryPath.split(/[\\/]/).filter(Boolean).pop() ?? t.currentDirectory;
  const modifiedTime = file ? formatTime(file.modifiedAt, language, true) : '';
  const fileDetails = file ? `${file.filePath}\n${t.lastModifiedAt(modifiedTime)}` : '';

  const sidebarToggle = <button className="icon-button" type="button" aria-expanded={!sidebarHidden}
    title={`${t.toggleSidebar} (Ctrl+B)`} aria-label={t.toggleSidebar} aria-keyshortcuts="Control+B"
    onClick={() => setSidebarHidden(!sidebarHidden)}><Icon name="sidebar" /></button>;

  return (
    <div className={isSidebarResizing ? 'app-shell sidebar-resizing' : 'app-shell'}
      style={{ '--sidebar-width': `${leftWidth}px` } as CSSProperties}>
      <header className="titlebar">
        <div className="window-title">
          {sidebarToggle}
          {sidebarHidden ? <button type="button" className="icon-button" title={`${t.openFile} (Ctrl+O)`} aria-label={t.openFile} onClick={openMarkdown} disabled={isOpening}><Icon name="plus" /></button> : null}
          {tabs.length ? <div className="document-tabs" role="tablist" aria-label={t.openDocuments} onContextMenu={(event) => { if (event.target === event.currentTarget) openTabContextMenu(event, null); }}>
            {tabs.map((tab) => {
              const dirty = tab.draftContent !== tab.file.content;
              const duplicateName = tabs.filter((item) => item.file.fileName.toLocaleLowerCase() === tab.file.fileName.toLocaleLowerCase()).length > 1;
              const tabLabel = duplicateName
                ? `${tab.file.directoryPath.split(/[\\/]/).filter(Boolean).pop() ?? ''} / ${tab.file.fileName}`
                : tab.file.fileName;
              return <div ref={tab.id === activeTabId ? activeTabElementRef : null} className={tab.id === activeTabId ? 'document-tab active' : 'document-tab'} key={tab.id} onContextMenu={(event) => openTabContextMenu(event, tab.id)}>
                <button type="button" role="tab" aria-selected={tab.id === activeTabId} onClick={() => selectFile(tab.file)} title={tab.id === activeTabId ? fileDetails : tab.file.filePath}><Icon name="document" size={16} /><span>{tabLabel}</span>{dirty ? <i aria-label={t.unsaved}>•</i> : null}</button>
                <button className="document-tab-close" type="button" aria-label={t.closeFile(tab.file.fileName)} title={t.closeFile(tab.file.fileName)} onClick={() => closeTab(tab.id)}><Icon name="close" size={15} /></button>
              </div>;
            })}
          </div> : <span className="no-document">{t.noDocumentOpen}</span>}
          {file ? <>{file.encoding !== 'UTF-8' ? <span className="encoding-badge" title={t.fileEncoding(encodingLabels[file.encoding] ?? file.encoding, file.hasBom)}>{encodingLabels[file.encoding] ?? file.encoding}</span> : null}{file.isReadOnly ? <span className="readonly-badge" title={t.readOnlyFile}>{t.readOnly}</span> : null}</> : null}
          {file ? <div className="document-info">
            <button type="button" title={`${t.revealFileTitle}\n${fileDetails}`} aria-label={t.revealFile(file.fileName)}
              aria-description={fileDetails} onClick={() => void revealInExplorer(file.filePath)}>
              <Icon name="folder" size={16} /><span>{directoryName}</span>
            </button>
            <span title={t.lastModifiedAt(modifiedTime)}><Icon name="clock" size={14} />{modifiedTime}</span>
          </div> : null}
        </div>
        <div className="titlebar-actions" aria-label={t.documentActions}>
          {file ? <>
            {viewMode === 'source' && isDirty && !file.isReadOnly ? <button className="save-button" type="button" onClick={() => void saveCurrentFile()} disabled={isSaving} title={`${t.save} (Ctrl+S)`}>{t.save}</button> : null}
            <div className="mode-switch">
              <button type="button" onClick={() => changeViewMode('reading')} aria-label={t.readingMode} aria-pressed={viewMode === 'reading'} title={t.readingMode}><Icon name="book" size={17} /><span>{t.read}</span></button>
              <button type="button" onClick={() => changeViewMode('source')} aria-label={t.editingMode} aria-pressed={viewMode === 'source'} title={t.editingMode}><EditIcon /><span>{t.edit}</span></button>
            </div>
          </> : null}
          <div className="settings-popover">
            <button ref={settingsToggleRef} className="icon-button settings-trigger" type="button" aria-label={t.openSettings} title={t.readerSettings}
              aria-expanded={settingsOpen} onClick={() => setSettingsOpen(!settingsOpen)}><SettingsIcon /></button>
            {settingsOpen ? <section className="reader-settings" aria-label={t.readerSettings}>
              <span className="eyebrow">{t.readerSettings}</span>
              <div className="settings-row language-row"><span>{t.language}</span><label className="language-select"><select value={language} onChange={(event) => setLanguage(event.target.value as Language)} aria-label={t.language}><option value="zh-CN">{t.simplifiedChinese}</option><option value="en">{t.english}</option></select></label></div>
              <div className="settings-row"><span>{t.fontSize}</span><div className="font-controls"><button type="button" aria-label={t.decreaseFontSize} onClick={() => changeFontSize(-1)} disabled={fontSize === minimumFontSize}>A-</button><output>{fontSize}</output><button type="button" aria-label={t.increaseFontSize} onClick={() => changeFontSize(1)} disabled={fontSize === maximumFontSize}>A+</button></div></div>
              <div className="theme-options" role="radiogroup" aria-label={t.selectTheme}>
                {themeOrder.map((option) => <button key={option} className="theme-option" type="button"
                  role="radio" aria-checked={theme === option} aria-label={`${themeLabels[option]} ${t.theme}`}
                  onClick={() => setTheme(option)}>
                  <span className="theme-swatch" data-theme={option} aria-hidden="true">Aa</span>
                  {themeLabels[option]}
                </button>)}
              </div>
              <div className="accent-options" role="group" aria-label={t.accent}>
                {accentColors.map((option) => <button key={option} type="button" data-accent={option}
                  aria-pressed={accent === option} onClick={() => setAccent(option)}>
                  <span className="accent-swatch" aria-hidden="true">
                    {accent === option ? <Icon name="check" size={13} /> : null}
                  </span>
                  {t.accentLabels[option]}
                </button>)}
              </div>
            </section> : null}
          </div>
        </div>
      </header>
      <div className="app-layout">
        {!sidebarHidden ? <>
        <aside className="sidebar">
          <nav className="sidebar-navigation" aria-label={t.sidebarViews}>
            <button type="button" aria-pressed={sidebarTab === 'directory'} aria-keyshortcuts="Alt+1" onClick={() => setSidebarTab('directory')}>
              <Icon name="files" />{t.directory}<kbd>Alt 1</kbd>
            </button>
            <button type="button" aria-pressed={sidebarTab === 'recent'} aria-keyshortcuts="Alt+2" onClick={() => setSidebarTab('recent')}>
              <Icon name="recent" />{t.recent}<kbd>Alt 2</kbd>
            </button>
          </nav>
          {sidebarTab === 'directory' ? (
            directoryProjects.length ? <div className="directory-projects">{directoryProjects.map((project) =>
              <FileList key={normalizeFilePath(project.directoryPath)} {...project} activePath={file?.filePath}
                onSelect={selectFile} onReveal={revealInExplorer} onExpand={directoryLoader.prioritize} t={t} />
            )}</div> : <p className="nav-empty">{t.openFolderToViewDocuments}</p>
          ) : (
            history.length ? <RecentHistory history={history} isOpening={isOpening} onOpen={openHistoryEntry} onRemove={removeHistory}
              onClear={() => { localStorage.removeItem('md-reader-history'); setHistory([]); }} language={language} t={t} />
              : <p className="nav-empty">{t.noRecentDocuments}</p>
          )}
          <div className="sidebar-actions">
            <button type="button" onClick={openMarkdown} disabled={isOpening} title={`${t.openFile} (Ctrl+O)`}><Icon name="plus" size={16} />{t.openFile}</button>
            <button type="button" onClick={openDirectory} disabled={isOpening} title={t.openFolder}><Icon name="folder" size={16} />{t.openFolder}</button>
          </div>
        </aside>
        <div
          className={isSidebarResizing ? 'sidebar-resizer active' : 'sidebar-resizer'}
          role="separator"
          aria-orientation="vertical"
          aria-valuemin={minimumSidebarWidth}
          aria-valuemax={sidebarLimit}
          aria-label={t.directory}
          aria-valuenow={leftWidth}
          tabIndex={0}
          onPointerDown={handleSidebarResizePointerDown}
          onPointerMove={handleSidebarResizePointerMove}
          onPointerUp={finishSidebarResize}
          onPointerCancel={finishSidebarResize}
          onLostPointerCapture={finishSidebarResize}
          onKeyDown={handleSidebarResizeKeyDown}
        />
        </> : null}
        <main className="reading-pane" ref={readingPaneRef} onScroll={handlePaneScroll}
          onWheel={() => { programmaticHeadingRef.current = null; }}
          onPointerDown={() => { programmaticHeadingRef.current = null; }}>
          {file ? (
            viewMode === 'source' ? <>
              <SourceEditor content={draftContent} onChange={setDraftContent} editorRef={sourceEditorRef}
                headings={rendered!.headings} positionsRef={sourceHeadingsRef}
                onFind={() => setIsFindOpen(true)} readOnly={file.isReadOnly} t={t} />
              {isFindOpen ? <div className="find-bar"><input value={findQuery} onChange={(event) => setFindQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') findNextInSource(); if (event.key === 'Escape') setIsFindOpen(false); }} placeholder={t.find} aria-label={t.findSource} autoFocus /><button type="button" onClick={findNextInSource}>{t.next}</button><button type="button" onClick={() => setIsFindOpen(false)} aria-label={t.closeFind}>×</button></div> : null}
            </> : rendered ?
              <article ref={articleRef} className="markdown-body" style={{ '--reader-font-size': `${fontSize}px` } as CSSProperties} onClick={handleArticleClick} dangerouslySetInnerHTML={renderedMarkup} />
              : null
          ) : <EmptyState onOpen={openMarkdown} onFolder={openDirectory} isOpening={isOpening} t={t} />}
          {showSelectionCopyButton && textSelection ? <button className="selection-copy-button" type="button" style={{ left: textSelection.left, top: textSelection.top }} onMouseDown={(event) => event.preventDefault()} onClick={() => void copySelectedText()}>{t.copy}</button> : null}
        </main>
        {rendered ? <Outline key={activeTabId} items={rendered.headings} activeId={activeHeading}
          mode={outlineMode} setMode={changeOutlineMode} toggleRef={outlineToggleRef}
          inputRef={searchHeadingRef} t={t} onClose={closeOutline}
          onSelect={(id) => {
            scrollToHeading(id);
            if (!outlinePinned) {
              if (viewMode === 'source') changeOutlineMode('closed');
              else closeOutline();
            }
          }}
          onBackToTop={() => {
            programmaticHeadingRef.current = null;
            readingPaneRef.current?.scrollTo({ top: 0 });
            setActiveHeading(rendered.headings[0]?.id ?? '');
            if (!outlinePinned) closeOutline();
          }} /> : null}
      </div>
      {showUnsavedDialog ? <Dialog title={t.saveChanges}><p>{t.unsavedChanges(tabs.find((tab) => tab.id === pendingUnsavedTabId)?.file.fileName ?? file?.fileName ?? '')}</p><div className="dialog-actions"><button type="button" onClick={() => { pendingDocumentActionRef.current = null; setPendingUnsavedTabId(null); setShowUnsavedDialog(false); }}>{t.cancel}</button><button type="button" onClick={() => void discardChangesAndContinue()}>{t.dontSave}</button><button className="dialog-primary" type="button" onClick={() => void saveChangesAndContinue()} disabled={isSaving}>{isSaving ? t.saving : t.save}</button></div></Dialog> : null}
      {showConflictDialog ? <Dialog title={t.fileChangedExternally}><p>{t.fileChangedExternallyDescription}</p><div className="dialog-actions"><button type="button" onClick={resolveConflict}>{t.continueEditing}</button><button type="button" onClick={() => void reloadTab(conflictTabId)}>{t.discardChanges}</button><button className="dialog-primary" type="button" onClick={() => void overwriteConflictTab()} disabled={isSaving}>{t.overwriteFile}</button></div></Dialog> : null}
      {tabContextMenu ? <div className="tab-context-menu" role="menu" aria-label={t.tabActions} style={{ left: tabContextMenu.x, top: tabContextMenu.y }} onPointerDown={(event) => event.stopPropagation()}>
        <button type="button" role="menuitem" onClick={() => runTabContextMenuAction('current')}>{t.close}</button>
        <button type="button" role="menuitem" onClick={() => runTabContextMenuAction('left')} disabled={tabs.findIndex((tab) => tab.id === (tabContextMenu.tabId ?? activeTabId)) === 0}>{t.closeLeftTabs}</button>
        <button type="button" role="menuitem" onClick={() => runTabContextMenuAction('right')} disabled={tabs.findIndex((tab) => tab.id === (tabContextMenu.tabId ?? activeTabId)) === tabs.length - 1}>{t.closeRightTabs}</button>
        <button type="button" role="menuitem" onClick={() => runTabContextMenuAction('others')} disabled={tabs.length <= 1}>{t.closeOtherTabs}</button>
        <button type="button" role="menuitem" onClick={() => runTabContextMenuAction('all')} disabled={!tabs.length}>{t.closeAllTabs}</button>
      </div> : null}
      {toast ? <div className={`toast toast-${toast.kind}`} role="status">{toast.message}</div> : null}
    </div>
  );
}

interface DirectoryTreeNode {
  name: string;
  path: string;
  absolutePath: string;
  request?: PendingDirectory;
  directories: DirectoryTreeNode[];
  files: MarkdownFile[];
}

function getRelativeFilePath(filePath: string, directoryPath: string) {
  const separator = directoryPath.includes('\\') ? '\\' : '/';
  const prefix = directoryPath.replace(/[\\/]$/, '') + separator;
  return normalizeFilePath(filePath).startsWith(normalizeFilePath(prefix)) ? filePath.slice(prefix.length) : filePath;
}

function isFileInsideDotDirectory(file: MarkdownFile, directoryPath: string) {
  const parts = getRelativeFilePath(file.filePath, directoryPath).split(/[\\/]/).filter(Boolean);
  return parts.slice(0, -1).some((part) => part.startsWith('.'));
}

function isDirectoryWithin(childPath: string, parentPath: string) {
  const child = normalizeFilePath(childPath).replace(/[\\]+$/, '');
  const parent = normalizeFilePath(parentPath).replace(/[\\]+$/, '');
  return child !== parent && child.startsWith(`${parent}\\`);
}

function mergeDirectoryFiles(existingFiles: MarkdownFile[], updatedFiles: MarkdownFile[], updatedDirectoryPath: string) {
  const updatedDirectoryPrefix = `${normalizeFilePath(updatedDirectoryPath).replace(/[\\]+$/, '')}\\`;
  const filesByPath = new Map(existingFiles
    .filter((file) => !normalizeFilePath(file.filePath).startsWith(updatedDirectoryPrefix))
    .map((file) => [normalizeFilePath(file.filePath), file]));
  updatedFiles.forEach((file) => filesByPath.set(normalizeFilePath(file.filePath), file));
  return Array.from(filesByPath.values()).sort((first, second) => normalizeFilePath(first.filePath).localeCompare(normalizeFilePath(second.filePath)));
}

function getDirectoryFileDepth(file: MarkdownFile, directoryPath: string) {
  const parts = getRelativeFilePath(file.filePath, directoryPath).split(/[\\/]/).filter(Boolean);
  return Math.max(0, parts.length - 1);
}

function getDefaultDirectoryFile(files: MarkdownFile[], directoryPath: string) {
  return files
    .filter((file) => !file.fileName.startsWith('.') && !isFileInsideDotDirectory(file, directoryPath))
    .reduce<MarkdownFile | undefined>((current, file) => {
      if (!current || getDirectoryFileDepth(file, directoryPath) < getDirectoryFileDepth(current, directoryPath)) return file;
      return current;
    }, undefined);
}

function buildDirectoryTree(files: MarkdownFile[], pending: PendingDirectory[], directoryPath: string): DirectoryTreeNode {
  const root: DirectoryTreeNode = { name: '', path: '', absolutePath: directoryPath, directories: [], files: [] };
  const separator = directoryPath.includes('\\') ? '\\' : '/';
  const directoriesByPath = new Map<string, DirectoryTreeNode>();
  const byDirectory = new Map([[normalizeFilePath(directoryPath), root]]);
  function findDirectory(absolutePath: string) {
    const id = normalizeFilePath(absolutePath);
    const existing = byDirectory.get(id);
    if (existing) return existing;
    const directoryParts = getRelativeFilePath(absolutePath, directoryPath).split(/[\\/]/).filter(Boolean);
    let current = root;
    let path = '';
    directoryParts.forEach((part) => {
      path = path ? `${path}/${part}` : part;
      const key = normalizeFilePath(path);
      let child = directoriesByPath.get(key);
      if (!child) {
        const absolutePath = current.absolutePath.replace(/[\\/]$/, '') + separator + part;
        child = { name: part, path, absolutePath, directories: [], files: [] };
        current.directories.push(child);
        directoriesByPath.set(key, child);
      }
      current = child;
    });
    byDirectory.set(id, current);
    return current;
  }
  for (const file of files) findDirectory(file.directoryPath).files.push(file);
  for (const request of pending) findDirectory(request.path).request = request;
  // Replies may arrive in any order. Keep folder positions stable as they finish.
  for (const node of [root, ...directoriesByPath.values()]) {
    node.directories.sort((a, b) => a.name.localeCompare(b.name));
    node.files.sort((a, b) => a.fileName.localeCompare(b.fileName));
  }
  return root;
}

function getInitialExpandedDirectories(directoryPath: string, activePath: string | undefined, revealActiveDirectory: boolean) {
  const saved = getSavedDirectoryExpansions()[normalizeFilePath(directoryPath)];
  const expansion = saved ? { ...saved } : {};
  if (!revealActiveDirectory || !activePath) return expansion;
  const parts = getRelativeFilePath(activePath, directoryPath).split(/[\\/]/).filter(Boolean);
  let path = '';
  parts.slice(0, -1).forEach((part) => {
    path = path ? `${path}/${part}` : part;
    expansion[path] = true;
  });
  return expansion;
}

interface FileListProps extends DirectoryProject {
  activePath?: string;
  onSelect: (file: MarkdownFile) => void;
  onReveal: (path: string) => void;
  onExpand: (request: PendingDirectory) => void;
  t: Translation;
}

function FileList({ files, pending, directoryPath, activePath, revealActiveDirectory, onSelect, onReveal, onExpand, t }: FileListProps) {
  const directoryName = directoryPath.split(/[\\/]/).filter(Boolean).pop() ?? directoryPath;
  const [expandedDirectories, setExpandedDirectories] = useState<Record<string, boolean>>(() => getInitialExpandedDirectories(directoryPath, activePath, revealActiveDirectory));
  const activeFileRef = useRef<HTMLDivElement>(null);
  const expansionSignatureRef = useRef('');
  const tree = useMemo(() => buildDirectoryTree(files, pending, directoryPath), [files, pending, directoryPath]);

  useEffect(() => {
    const signature = `${normalizeFilePath(directoryPath)}:${revealActiveDirectory ? 'active' : 'directory'}`;
    if (expansionSignatureRef.current === signature) return;
    expansionSignatureRef.current = signature;
    setExpandedDirectories(getInitialExpandedDirectories(directoryPath, activePath, revealActiveDirectory));
  }, [activePath, directoryPath, revealActiveDirectory]);

  useLayoutEffect(() => {
    if (!activePath || !revealActiveDirectory) return;
    const frame = window.requestAnimationFrame(() => {
      activeFileRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activePath, expandedDirectories, revealActiveDirectory, tree.request]);

  function toggleDirectory({ path, request }: DirectoryTreeNode) {
    if (request && !expandedDirectories[path]) onExpand(request);
    setExpandedDirectories((current) => {
      const next = { ...current, [path]: !(current[path] ?? (path === '')) };
      saveDirectoryExpansions(directoryPath, next);
      return next;
    });
  }

  function renderRevealButton(path: string, name: string) {
    return <button type="button" className="icon-button file-reveal" onClick={() => onReveal(path)}
      aria-label={t.revealFile(name)} title={t.revealFileTitle}>
      <Icon name="reveal" size={14} />
    </button>;
  }

  function renderDirectory(node: DirectoryTreeNode, level: number): ReactNode {
    const isRoot = node === tree;
    const expanded = expandedDirectories[node.path] ?? isRoot;
    const name = isRoot ? directoryName : node.name;
    const paddingLeft = directoryIconOffset + level * directoryIndentSize;
    return <div className="directory-node" key={node.path}>
      <div className="tree-row">
        <button className={isRoot ? 'directory-item directory-root' : 'directory-item'} type="button"
          style={isRoot ? undefined : { paddingLeft: level * directoryIndentSize }}
          onClick={() => toggleDirectory(node)} aria-expanded={expanded} title={node.absolutePath}>
          <span className={expanded ? 'directory-chevron expanded' : 'directory-chevron'} aria-hidden="true" />
          {!isRoot && <Icon name="folder" size={16} />}
          <span>{name}</span>
          {isRoot && <span className="nav-count" title={t.directorySummary(name, files.length)}>{files.length}</span>}
        </button>
        {renderRevealButton(node.absolutePath, name)}
      </div>
      {expanded && <div className="directory-children">
        {node.directories.map((child) => renderDirectory(child, level + 1))}
        {node.files.map((item) => {
          const isActive = item.filePath === activePath;
          return <div key={item.filePath} ref={isActive ? activeFileRef : undefined}
            className={isActive ? 'tree-row file-item active' : 'tree-row file-item'}>
            <button className="file-select" type="button" onClick={() => onSelect(item)}
              style={{ paddingLeft }} title={item.filePath}>
              <Icon name="document" size={16} /><span>{item.fileName}</span>
            </button>
            {renderRevealButton(item.filePath, item.fileName)}
          </div>;
        })}
        {node.request && <div className="directory-loading" role="status" style={{ paddingLeft }}>{t.loadingFiles}</div>}
      </div>}
    </div>;
  }

  return <section className="file-list" aria-label={t.directoryDocuments}>
    {renderDirectory(tree, 0)}
  </section>;
}

function RecentHistory({ history, isOpening, onOpen, onRemove, onClear, language, t }: { history: HistoryEntry[]; isOpening: boolean; onOpen: (entry: HistoryEntry) => void; onRemove: (path: string) => void; onClear: () => void; language: Language; t: Translation; }) {
  return <section className="history" aria-label={t.recentlyOpened}>
    <div className="history-heading"><span>{t.recentlyOpened} · {history.length}</span><button type="button" onClick={onClear}>{t.clear}</button></div>
    <div className="history-items">{history.map((entry) => <div className="history-item" key={`${entry.kind}-${entry.path}`}>
      <button type="button" onClick={() => onOpen(entry)} disabled={isOpening} title={entry.path}>
        <Icon name={entry.kind === 'directory' ? 'folder' : 'document'} size={17} />
        <span>{entry.name}<small>{formatTime(entry.accessedAt, language)}</small></span>
      </button>
      <button className="icon-button history-remove" type="button" onClick={() => onRemove(entry.path)} aria-label={t.removeItem(entry.name)}><Icon name="close" size={14} /></button>
    </div>)}</div>
  </section>;
}

function SettingsIcon() {
  return <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.09a2 2 0 0 1 1 1.74v.5a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.09a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z" /><circle cx="12" cy="12" r="3" /></svg>;
}

function EditIcon() {
  return <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4.5 19.5 4.1-1 9.5-9.5a2.1 2.1 0 0 0-3-3l-9.5 9.5z" /><path d="m13.5 7.5 3 3" /></svg>;
}

interface SourceEditorProps {
  content: string;
  onChange: (content: string) => void;
  editorRef: RefObject<HTMLTextAreaElement | null>;
  headings: TableOfContentsItem[];
  positionsRef: RefObject<SourceHeading[]>;
  onFind: () => void;
  readOnly: boolean;
  t: Translation;
}

function SourceEditor({ content, onChange, editorRef, headings, positionsRef, onFind, readOnly, t }: SourceEditorProps) {
  const mirrorRef = useRef<HTMLDivElement>(null);
  const lineNumbersRef = useRef<HTMLPreElement>(null);
  // Textarea selection offsets use LF even for files saved with CRLF or CR.
  const source = useMemo(() => content.replace(/\r\n?/g, '\n'), [content]);
  const { starts, blocks } = useMemo(() => {
    const starts = [0];
    for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
    // Keep Range measurements local. Measuring each line against one large
    // text node makes Chromium scan the whole document for every line.
    const blockSize = 128;
    const blocks = [];
    for (let line = 0; line < starts.length; line += blockSize) {
      const end = Math.min(line + blockSize, starts.length);
      const text = source.slice(starts[line], starts[end]);
      blocks.push({ line, end, text: end === starts.length ? text + '\n' : text });
    }
    return { starts, blocks };
  }, [source]);

  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    let width = editor.clientWidth;
    function resizeEditor() {
      if (!editor) return;
      editor.style.height = '0px';
      editor.style.height = `${Math.max(editor.scrollHeight, window.innerHeight - 114)}px`;
      width = editor.clientWidth;

      const mirror = mirrorRef.current;
      const gutter = lineNumbersRef.current;
      const numbers = starts.map((_, index) => String(index + 1));
      if (!mirror || !gutter) {
        positionsRef.current = [];
        if (gutter) gutter.textContent = numbers.join('\n');
        return;
      }

      // Align both the gutter and the heading positions with soft-wrapped text.
      const lineHeight = parseFloat(getComputedStyle(editor).lineHeight);
      const range = document.createRange();
      const tops: number[] = [];
      const origin = mirror.offsetTop - mirror.getBoundingClientRect().top;
      for (const [index, block] of blocks.entries()) {
        const element = mirror.children[index];
        const rect = element.getBoundingClientRect();
        const wrapped = Math.round(rect.height / lineHeight) > block.end - block.line;
        for (let line = block.line; line < block.end; line++) {
          let row = line - block.line;
          if (wrapped && row > 0) {
            const offset = starts[line] - starts[block.line];
            range.setStart(element.firstChild!, offset);
            range.setEnd(element.firstChild!, offset + 1);
            row = Math.floor((range.getBoundingClientRect().top - rect.top) / lineHeight);
          }
          const top = origin + rect.top + row * lineHeight;
          const extra = line ? Math.round((top - tops[line - 1]) / lineHeight) - 1 : 0;
          if (extra > 0) numbers[line] = '\n'.repeat(extra) + numbers[line];
          tops.push(top);
        }
      }
      positionsRef.current = headings.map(({ id, sourceLine }) => ({
        id, line: sourceLine, offset: starts[sourceLine], top: tops[sourceLine]
      })).sort((a, b) => a.line - b.line);
      gutter.textContent = numbers.join('\n');
    }

    resizeEditor();
    const observer = new ResizeObserver(() => {
      if (editor.clientWidth !== width) resizeEditor();
    });
    observer.observe(editor);
    window.addEventListener('resize', resizeEditor);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', resizeEditor);
    };
  }, [editorRef, headings, starts, blocks, positionsRef]);

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      onFind();
      return;
    }
    if (readOnly || event.key !== 'Tab') return;
    event.preventDefault();
    const target = event.currentTarget;
    const nextContent = `${target.value.slice(0, target.selectionStart)}  ${target.value.slice(target.selectionEnd)}`;
    const nextSelectionStart = target.selectionStart + 2;
    onChange(nextContent);
    window.requestAnimationFrame(() => target.setSelectionRange(nextSelectionStart, nextSelectionStart));
  }

  return <div className={readOnly ? 'source-editor read-only' : 'source-editor'}>
    <pre className="source-line-numbers" aria-hidden="true" ref={lineNumbersRef} />
    {headings.length > 0 && <div className="source-measure" aria-hidden="true" ref={mirrorRef}>
      {blocks.map(({ line, text }) => <div key={line}>{text}</div>)}
    </div>}
    <textarea ref={editorRef} value={content} readOnly={readOnly} onChange={(event) => onChange(event.target.value)}
      onKeyDown={handleKeyDown} aria-label={t.sourceEditor} spellCheck={false} />
  </div>;
}

function Dialog({ title, children }: { title: string; children: ReactNode }) {
  return <div className="dialog-backdrop" role="presentation"><section className="dialog" role="dialog" aria-modal="true" aria-label={title}><h2>{title}</h2>{children}</section></div>;
}

function EmptyState({ onOpen, onFolder, isOpening, t }: { onOpen: () => void; onFolder: () => void; isOpening: boolean; t: Translation }) {
  return <section className="empty-state">
    <ReaderMark size={60} />
    <h1>{t.emptyTitle}</h1>
    <div>
      <button type="button" onClick={onOpen} disabled={isOpening}><Icon name="document" />{isOpening ? t.opening : t.openFile}<kbd>Ctrl O</kbd></button>
      <button type="button" onClick={onFolder} disabled={isOpening}><Icon name="folder" />{t.openFolder}</button>
    </div>
  </section>;
}
