"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Bookmark, BookOpen, Hash, Languages, Layers, Mic, Settings, Sparkles, X } from "lucide-react";
import Image from "next/image";
import { Swiper, SwiperSlide } from "swiper/react";
import "swiper/css";

import quranData from "@/data/quran-data.json";
import { Button } from "@/app/components/ui/button";
import { t, type Lang, SUPPORTED_LANGS, isRtlLang, needsFontScale } from "./i18n";
import { APP_VERSION, AYAH_FLASH_MS, DESKTOP_NOTICE_FREQUENCY, FIRST_PAGE, LAST_PAGE, WAKE_LOCK_MS } from "./constants";
import { COOKIE, readCookie, writeCookie, rootFontScale, pageToParam } from "./lib/reader-cookies";
import { useWakeLock } from "./lib/use-wake-lock";
import { defaultEditionId, editionsForLang, readEditionMap, saveSelectedEdition } from "./lib/translation-editions";
import { useAuth } from "./lib/use-auth";
import { syncConfigured } from "./lib/supabase/client";
import {
  diffBookmarks,
  diffCells,
  hasMerged,
  mergeLocalIntoRemote,
  pullSnapshot,
  queueOp,
  signOut as syncSignOut,
  startFlushOnReconnect,
  type LocalSnapshot,
} from "./lib/sync";
import {
  type ActiveSheet,
  type AyahFlash,
  type DragHandlers,
  type HighlightColorKey,
  type Juz,
  type LineBand,
  type LineCoord,
  type MushafKey,
  type Surah,
  type Theme,
  type FontSize,
} from "./types";
import { PageCard } from "./components/PageCard";
import { HighlightPicker } from "./components/HighlightPicker";
import { SurahSheet } from "./components/SurahSheet";
import { JuzSheet } from "./components/JuzSheet";
import { PageSheet } from "./components/PageSheet";
import { BookmarksSheet } from "./components/BookmarksSheet";
import { SettingsSheet } from "./components/SettingsSheet";
import { AskSheet, VOICE_LONG_PRESS_ENABLED } from "./components/AskSheet";
import { TranslationSheet } from "./components/TranslationSheet";
import { DesktopNotice } from "./components/DesktopNotice";

// Number of pages pre-rendered on each side of the active page. The Swiper
// holds 2 * SLIDE_RADIUS + 1 slides with the active page centered, so the user
// can swipe this many pages before reaching a slide edge.
// Feature flag: the bottom nav's middle slot shows Recite (opens Ask in voice
// mode, same as long-pressing the header Ask button) instead of Page (go-to-page
// keypad). Set to false to bring the Page button back.
const NAV_RECITE_ENABLED = true;

const SLIDE_RADIUS = 10;
const CENTER_SLIDE = SLIDE_RADIUS;
const SLIDE_OFFSETS = Array.from({ length: 2 * SLIDE_RADIUS + 1 }, (_, i) => i - SLIDE_RADIUS);

// Debug aid: overlays thin vertical grid lines across each page's readable width
// (from lineCoordinates), labeled 0 (right margin) → 100 (left) to read off
// ayah-map xPct values by eye. On when served from localhost, off everywhere
// else, so it can never reach production. Evaluated once per module load;
// undefined `window` on the server makes it false there, and the render site
// pairs it with `mounted` so the server and the first client pass agree.
const IS_LOCALHOST =
  typeof window !== "undefined" &&
  ["localhost", "127.0.0.1", "::1", "[::1]"].includes(window.location.hostname);

function clampPage(value: number) {
  return Math.max(FIRST_PAGE, Math.min(LAST_PAGE, value));
}

function toArabicNumber(value: number) {
  return String(value).replace(/[0-9]/g, (digit) => "٠١٢٣٤٥٦٧٨٩"[Number(digit)]);
}

function computeBands(coords: LineCoord[], lineHeight?: number): LineBand[] {
  return coords.map((coord, i, arr) => {
    let top: number, bottom: number;
    if (lineHeight !== undefined) {
      top = coord.y - lineHeight / 2;
      bottom = coord.y + lineHeight / 2;
    } else {
      const prev = arr[i - 1]?.y;
      const next = arr[i + 1]?.y;
      top = prev === undefined ? Math.max(0, coord.y - (next - coord.y) / 2) : (prev + coord.y) / 2;
      bottom = next === undefined ? Math.min(1, coord.y + (coord.y - prev) / 2) : (coord.y + next) / 2;
    }
    return { top, bottom, left: coord.x - coord.w / 2, right: coord.x + coord.w / 2 };
  });
}

function pageKey(p: number) {
  return String(p).padStart(3, "0");
}

// Map a normalized vertical position to a line index, or -1 if outside text lines.
function lineAtFraction(frac: number, bands: LineBand[]) {
  if (frac < bands[0].top || frac >= bands[bands.length - 1].bottom) return -1;
  for (let i = 0; i < bands.length; i++) {
    if (frac < bands[i].bottom) return i;
  }
  return -1;
}

const LONG_PRESS_MS = 600;
const LONG_PRESS_MOVE_TOLERANCE = 10;

// "You're on a desktop, this is built for phones" notice. Desktop-class means a
// precise pointer that can hover (mouse/trackpad) on a wide viewport — phones
// and tablets report a coarse pointer and never match. DESKTOP_NOTICE_FREQUENCY
// decides whether dismissing it is remembered across loads.
const DESKTOP_NOTICE_KEY = "quran13-desktop-notice";

function isDesktopBrowser() {
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches && window.innerWidth >= 768;
}

// initial* come from cookies read on the server (page.tsx), so the first
// server-rendered frame already has the right theme, language, and page — the
// client seeds its state from them and there's no post-mount correction flash.
type ReaderProps = {
  initialTheme: Theme;
  initialLang: Lang;
  initialPage: number;
  initialMushafKey: MushafKey;
  initialFontSize: FontSize;
};

export function Reader({ initialTheme, initialLang, initialPage, initialMushafKey, initialFontSize }: ReaderProps) {
  const [mounted, setMounted] = useState(false);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [fontSize, setFontSize] = useState<FontSize>(initialFontSize);
  const [page, setPage] = useState(initialPage);
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>(null);
  const [pageInput, setPageInput] = useState("");
  const [activeMushafKey, setActiveMushafKey] = useState<MushafKey>(initialMushafKey);
  const [settingsSubView, setSettingsSubView] = useState<"display" | "fontsize" | "mushaf" | "about" | "language" | "install" | "translation" | "sync" | null>(null);
  const [isStandalone, setIsStandalone] = useState(false);
  const [showTajweedRules, setShowTajweedRules] = useState(false);
  const [lang, setLang] = useState<Lang>(initialLang);
  // Chosen translation edition per language ({ [lang]: editionId }). Loaded from
  // localStorage on mount; the active edition is derived from it below.
  const [translationEditions, setTranslationEditions] = useState<Record<string, string>>({});
  const [bookmarks, setBookmarks] = useState<Record<number, string>>({});
  const [missingImages, setMissingImages] = useState<Record<number, true>>({});
  const [navVisible, setNavVisible] = useState(true);
  const [showSections, setShowSections] = useState(false);
  const [highlights, setHighlights] = useState<Record<number, Record<number, HighlightColorKey>>>({});
  const [highlightPicker, setHighlightPicker] = useState<{ page: number; line: number } | null>(null);
  const [rakatMarkers, setRakatMarkers] = useState<Record<number, Record<number, number>>>({});
  const [navFlash, setNavFlash] = useState<{ page: number; line: number; stamp: number; ayah?: AyahFlash } | null>(null);
  const [askVoice, setAskVoice] = useState(false);
  const [showDesktopNotice, setShowDesktopNotice] = useState(false);

  const activeMushaf = quranData.mushafs[activeMushafKey];

  // Keep the screen lit for 2 minutes after the last touch instead of iOS's ~30s.
  useWakeLock(WAKE_LOCK_MS);

  // Optional cross-device sync. Signed out (the default), everything below is
  // inert and the reader behaves exactly as it does without Supabase.
  const { user } = useAuth();
  // Key sync effects on the id, not the User object: the auth client can hand
  // back a fresh object for the same person, which would re-run them for nothing.
  const userId = user?.id ?? null;

  // Last state known to match the server. While null, the write effects persist
  // to localStorage without emitting sync ops — which is what keeps the initial
  // localStorage load from being mistaken for a burst of user edits.
  const syncBaseline = useRef<Omit<LocalSnapshot, "prefs"> | null>(null);

  // Mirrors current reader state so the sign-in effect can read it without
  // listing it as a dependency (which would re-run the merge on every edit).
  // Updated in an effect, never during render — the compiler forbids the latter.
  const liveState = useRef<Omit<LocalSnapshot, "prefs">>({ bookmarks: {}, highlights: {}, rakat: {} });

  const lineBandsMap = useMemo<Record<string, LineBand[]>>(() => {
    const coordsMap = activeMushaf.lineCoordinates as Record<string, LineCoord[]>;
    return Object.fromEntries(
      Object.entries(coordsMap).map(([key, coords]) => [key, computeBands(coords, activeMushaf.lineHeight)])
    );
  }, [activeMushafKey]); // eslint-disable-line react-hooks/exhaustive-deps

  function bandsForPage(p: number): LineBand[] {
    return lineBandsMap[pageKey(p)] ?? lineBandsMap.default;
  }

  const pressTimer = useRef<number | null>(null);
  const pressInfo = useRef<{ page: number; line: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const sheetDragY = useRef<number | null>(null);
  const navFlashTimer = useRef<number | null>(null);
  const askPressTimer = useRef<number | null>(null);
  const askSuppressClick = useRef(false);
  const askVoiceOpenStamp = useRef(0);
  // Per-page scroll memory for swipe navigation (this session only). `slide` is
  // the slide's own scroll (portrait), `win` the window's (landscape).
  const scrollPositions = useRef(new Map<number, { slide: number; win: number }>());
  // Where each neighbour (-1 / +1) was previewed during the current swipe.
  const swipeTargets = useRef(new Map<number, { slide: number; win: number }>());
  const pageRef = useRef(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);

  const surahs = useMemo<Surah[]>(() => {
    return (quranData.surahs as Surah[]).map((surah) => ({
      ...surah,
      page: clampPage(surah.page),
    }));
  }, []);

  const juz = useMemo<Juz[]>(() => {
    return (quranData.juz as Juz[]).map((entry) => ({
      ...entry,
      page: clampPage(entry.page),
    }));
  }, []);

  const surahsOnPage = useMemo(() => {
    return surahs.filter((surah, i) => {
      if (surah.page > page) return false;
      const next = surahs[i + 1];
      return surah.page === page || !next || next.page > page;
    });
  }, [page, surahs]);

  const currentJuz = useMemo(() => {
    let value = juz[0];
    for (const item of juz) {
      if (item.page <= page) value = item;
      else break;
    }
    return value;
  }, [juz, page]);

  const currentJuzSection = useMemo(() => {
    const sections = currentJuz.sections;
    if (!sections) return null;
    let found: Juz | null = null;
    for (const s of sections) {
      if (s.page <= page) found = s;
      else break;
    }
    return found;
  }, [currentJuz, page]);

  useEffect(() => {
    setMounted(true);

    // theme/lang/page now live in cookies (read on the server). For visitors from
    // before the cookie switch the cookie is absent, so migrate their legacy
    // localStorage value (or system preference for theme) into a cookie once; the
    // server had no cookie to read, so props hold the defaults until we correct.
    if (readCookie(COOKIE.theme) === undefined) {
      const legacy = localStorage.getItem("quran13-theme");
      const migrated: Theme =
        legacy === "light" || legacy === "dark" || legacy === "dark-invert"
          ? legacy
          : window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light";
      writeCookie(COOKIE.theme, migrated);
      if (migrated !== initialTheme) setTheme(migrated);
    }

    if (readCookie(COOKIE.page) === undefined) {
      const legacy = localStorage.getItem("quran13-page");
      if (legacy !== null) {
        const migrated = clampPage(Number(legacy));
        writeCookie(COOKIE.page, String(migrated));
        if (migrated !== initialPage) setPage(migrated);
      }
    }

    if (readCookie(COOKIE.lang) === undefined) {
      const legacy = localStorage.getItem("quran13-lang");
      if (legacy && SUPPORTED_LANGS.some((l) => l.code === legacy)) {
        writeCookie(COOKIE.lang, legacy);
        if (legacy !== initialLang) setLang(legacy as Lang);
      }
    }

    const rawBookmarks = localStorage.getItem("quran13-bookmarks");
    if (rawBookmarks) {
      try {
        const parsed = JSON.parse(rawBookmarks);
        if (Array.isArray(parsed)) {
          const migrated: Record<number, string> = {};
          for (const p of parsed as number[]) migrated[p] = new Date().toISOString();
          setBookmarks(migrated);
        } else {
          setBookmarks(parsed as Record<number, string>);
        }
      } catch {
        setBookmarks({});
      }
    }

    const rawHighlights = localStorage.getItem("quran13-highlights");
    if (rawHighlights) {
      try {
        const parsed = JSON.parse(rawHighlights);
        const migrated: Record<number, Record<number, HighlightColorKey>> = {};
        for (const [p, val] of Object.entries(parsed)) {
          if (Array.isArray(val)) {
            migrated[Number(p)] = Object.fromEntries((val as number[]).map((l) => [l, "yellow"]));
          } else {
            migrated[Number(p)] = val as Record<number, HighlightColorKey>;
          }
        }
        setHighlights(migrated);
      } catch {
        setHighlights({});
      }
    }

    const rawRakat = localStorage.getItem("quran13-rakat");
    if (rawRakat) {
      try { setRakatMarkers(JSON.parse(rawRakat)); } catch { setRakatMarkers({}); }
    }

    const savedEditions = readEditionMap();
    if (Object.keys(savedEditions).length) setTranslationEditions(savedEditions);

    // Mushaf and font size are cookie-backed too (they change the first frame:
    // the image set and the root font scale). Migrate legacy localStorage once.
    if (readCookie(COOKIE.mushaf) === undefined) {
      const legacy = localStorage.getItem("quran13-mushaf");
      if (legacy && legacy in quranData.mushafs) {
        writeCookie(COOKIE.mushaf, legacy);
        if (legacy !== initialMushafKey) setActiveMushafKey(legacy as MushafKey);
      }
    }

    if (readCookie(COOKIE.fontSize) === undefined) {
      const legacy = localStorage.getItem("quran13-fontsize");
      const migrated: FontSize | null =
        legacy === "small" || legacy === "medium" || legacy === "large"
          ? legacy
          : legacy === "normal" // legacy value from the previous 2-option setting
            ? "small"
            : null;
      if (migrated) {
        writeCookie(COOKIE.fontSize, migrated);
        if (migrated !== initialFontSize) setFontSize(migrated);
      }
    }

    setIsStandalone(
      window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true
    );

    const alreadyDismissed =
      DESKTOP_NOTICE_FREQUENCY === "once" && localStorage.getItem(DESKTOP_NOTICE_KEY) !== null;
    if (!alreadyDismissed && isDesktopBrowser()) setShowDesktopNotice(true);
  }, []);

  const dismissDesktopNotice = useCallback(() => {
    if (DESKTOP_NOTICE_FREQUENCY === "once") localStorage.setItem(DESKTOP_NOTICE_KEY, "dismissed");
    setShowDesktopNotice(false);
  }, []);

  useEffect(() => {
    if (!mounted) return;
    document.documentElement.classList.toggle("dark", theme === "dark" || theme === "dark-invert");
    writeCookie(COOKIE.theme, theme);
  }, [mounted, theme]);

  // Keep <html lang/dir> in sync after a language change so it matches what the
  // server stamps on first paint (the visible layout is driven by <main>'s dir).
  useEffect(() => {
    if (!mounted) return;
    document.documentElement.lang = lang;
    document.documentElement.dir = isRtlLang(lang) ? "rtl" : "ltr";
    writeCookie(COOKIE.lang, lang);
  }, [mounted, lang]);

  // Active translation edition for the current language: the saved choice if it's
  // still a valid edition for this language (English is the only one with more
  // than one today), else the language default. Persistence is localStorage-only
  // — the edition never affects first paint (the translation sheet opens on
  // demand). See lib/translation-editions.ts.
  const translationEdition = useMemo(() => {
    const saved = translationEditions[lang];
    return editionsForLang(lang).some((e) => e.id === saved) ? saved : defaultEditionId(lang);
  }, [translationEditions, lang]);

  useEffect(() => {
    if (!mounted) return;
    // Scaling the root font-size grows every rem-based UI label, icon, and
    // spacing. The Quran page images are sized in %/vw, so they are unaffected.
    // "small" (100%) resets to "" to restore the browser default (16px).
    document.documentElement.style.fontSize = rootFontScale(fontSize);
    writeCookie(COOKIE.fontSize, fontSize);
  }, [mounted, fontSize]);

  useEffect(() => {
    if (!mounted) return;
    writeCookie(COOKIE.page, String(page));
  }, [mounted, page]);

  // Keep the address bar on /page/[n] (n = header page number) so the current
  // page is always a shareable link. replaceState, not push, so swiping doesn't
  // flood browser history.
  useEffect(() => {
    if (!mounted) return;
    const path = `/page/${pageToParam(page)}`;
    if (window.location.pathname !== path) window.history.replaceState(null, "", path);
  }, [mounted, page]);

  // localStorage stays the source of truth for rendering. When a sync baseline
  // exists (signed in and merged), each write also emits the delta against that
  // baseline — so sync piggybacks on the existing persistence effects instead of
  // instrumenting every mutation site.
  useEffect(() => {
    if (!mounted) return;
    localStorage.setItem("quran13-bookmarks", JSON.stringify(bookmarks));
    const base = syncBaseline.current;
    if (base) {
      for (const op of diffBookmarks(base.bookmarks, bookmarks)) queueOp(op);
      base.bookmarks = bookmarks;
    }
  }, [bookmarks, mounted]);

  useEffect(() => {
    if (!mounted) return;
    localStorage.setItem("quran13-highlights", JSON.stringify(highlights));
    const base = syncBaseline.current;
    if (base) {
      for (const op of diffCells(base.highlights, highlights, "hl")) queueOp(op);
      base.highlights = highlights;
    }
  }, [highlights, mounted]);

  useEffect(() => {
    if (!mounted) return;
    localStorage.setItem("quran13-rakat", JSON.stringify(rakatMarkers));
    const base = syncBaseline.current;
    if (base) {
      for (const op of diffCells(base.rakat, rakatMarkers, "rk")) queueOp(op);
      base.rakat = rakatMarkers;
    }
  }, [rakatMarkers, mounted]);

  // Keep the mirror current for the sign-in effect below.
  useEffect(() => {
    liveState.current = { bookmarks, highlights, rakat: rakatMarkers };
  }, [bookmarks, highlights, rakatMarkers]);

  // Retry queued writes whenever connectivity returns.
  useEffect(() => {
    if (!mounted) return;
    return startFlushOnReconnect();
  }, [mounted]);

  // Sign-in / sign-out. On first sign-in for an account, local state is merged
  // up (a union — nothing is discarded); afterwards the server copy is pulled
  // down. Either way the result becomes the new baseline.
  useEffect(() => {
    if (!mounted) return;

    if (!userId) {
      syncBaseline.current = null; // stop emitting ops while signed out
      return;
    }

    let cancelled = false;
    void (async () => {
      const local = liveState.current;
      const snapshot = hasMerged(userId)
        ? await pullSnapshot()
        : await mergeLocalIntoRemote({
            ...local,
            prefs: {
              theme, lang, mushaf: activeMushafKey, fontSize,
              lastPage: page, translationEditions,
            },
          });

      if (cancelled) return;

      // No snapshot means the baseline is never set, so every later write
      // silently skips sync. Say so — a quiet no-op here is indistinguishable
      // from "sync is working and there is nothing to send".
      if (!snapshot) {
        console.warn(
          "[sync] signed in but could not reach the server; edits stay local. " +
            "Check that the Supabase session exists and RLS allows this user.",
        );
        return;
      }

      setBookmarks(snapshot.bookmarks);
      setHighlights(snapshot.highlights);
      setRakatMarkers(snapshot.rakat);

      // Set last so the state updates above are folded into the baseline rather
      // than being re-emitted as fresh ops by the write effects.
      syncBaseline.current = {
        bookmarks: snapshot.bookmarks,
        highlights: snapshot.highlights,
        rakat: snapshot.rakat,
      };
    })();

    return () => { cancelled = true; };
  }, [mounted, userId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSignOut = useCallback(async () => {
    await syncSignOut();
    syncBaseline.current = null;
  }, []);

  useEffect(() => {
    if (!mounted) return;
    writeCookie(COOKIE.mushaf, activeMushafKey);
  }, [activeMushafKey, mounted]);

  const goToPage = useCallback((targetPage: number) => {
    setPage(clampPage(targetPage));
    setActiveSheet(null);
    setPageInput("");
  }, []);

  const changeTranslationEdition = useCallback((id: string) => {
    setTranslationEditions((prev) => ({ ...prev, [lang]: id }));
    saveSelectedEdition(lang, id);
  }, [lang]);

  // `ayah` (from AI search on scan-verified ranges) flashes the whole verse —
  // partial start line, any full middle lines, partial end line — instead of the
  // single-line flash used by juz/bookmark jumps.
  const goToSection = useCallback((targetPage: number, line: number, ayah?: AyahFlash) => {
    setPage(clampPage(targetPage));
    setActiveSheet(null);
    setPageInput("");
    if (navFlashTimer.current !== null) window.clearTimeout(navFlashTimer.current);
    setNavFlash({ page: clampPage(targetPage), line, stamp: Date.now(), ayah });
    navFlashTimer.current = window.setTimeout(() => {
      setNavFlash(null);
      navFlashTimer.current = null;
    }, ayah ? AYAH_FLASH_MS : 2000);
  }, []);

  const setRakatMarker = useCallback((targetPage: number, line: number, rakat: number | null) => {
    setRakatMarkers((prev) => {
      const pageMap = { ...(prev[targetPage] ?? {}) };
      if (rakat === null) delete pageMap[line];
      else pageMap[line] = rakat;
      const next = { ...prev };
      if (Object.keys(pageMap).length) next[targetPage] = pageMap;
      else delete next[targetPage];
      return next;
    });
  }, []);

  const setHighlightColor = useCallback((targetPage: number, line: number, color: HighlightColorKey | null) => {
    setHighlights((prev) => {
      const pageMap = { ...(prev[targetPage] ?? {}) };
      if (color === null) delete pageMap[line];
      else pageMap[line] = color;
      const next = { ...prev };
      if (Object.keys(pageMap).length) next[targetPage] = pageMap;
      else delete next[targetPage];
      return next;
    });
  }, []);

  const cancelPress = useCallback(() => {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    pressInfo.current = null;
  }, []);

  const handleSheetDragDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    sheetDragY.current = e.clientY;
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);

  const handleSheetDragMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (sheetDragY.current === null) return;
    if (e.clientY - sheetDragY.current > 72) {
      sheetDragY.current = null;
      setActiveSheet(null);
    }
  }, []);

  const handleSheetDragEnd = useCallback(() => { sheetDragY.current = null; }, []);

  const handlePressStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, candidate: number) => {
      if (activeSheet) return;
      suppressClick.current = false;
      const rect = event.currentTarget.getBoundingClientRect();
      const frac = (event.clientY - rect.top) / rect.height;
      const line = lineAtFraction(frac, bandsForPage(candidate));
      if (line < 0) return;
      pressInfo.current = { page: candidate, line, x: event.clientX, y: event.clientY };
      if (pressTimer.current !== null) window.clearTimeout(pressTimer.current);
      pressTimer.current = window.setTimeout(() => {
        pressTimer.current = null;
        const info = pressInfo.current;
        if (!info) return;
        suppressClick.current = true;
        navigator.vibrate?.(15);
        setHighlightPicker({ page: info.page, line: info.line });
      }, LONG_PRESS_MS);
    },
    [activeSheet, lineBandsMap] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const handlePressMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const info = pressInfo.current;
      if (!info || pressTimer.current === null) return;
      if (
        Math.abs(event.clientX - info.x) > LONG_PRESS_MOVE_TOLERANCE ||
        Math.abs(event.clientY - info.y) > LONG_PRESS_MOVE_TOLERANCE
      ) {
        cancelPress();
      }
    },
    [cancelPress]
  );

  // Long-press on the Ask button opens the sheet in voice mode. The synthesized
  // click after the press lands on the sheet overlay (it covers the button by
  // then), so closeOverlay ignores clicks right after a long-press open.
  const handleAskPressStart = useCallback(() => {
    if (!VOICE_LONG_PRESS_ENABLED) return;
    askSuppressClick.current = false;
    if (askPressTimer.current !== null) window.clearTimeout(askPressTimer.current);
    askPressTimer.current = window.setTimeout(() => {
      askPressTimer.current = null;
      askSuppressClick.current = true;
      askVoiceOpenStamp.current = Date.now();
      navigator.vibrate?.(15);
      setAskVoice(true);
      setActiveSheet("ask");
    }, LONG_PRESS_MS);
  }, []);

  const handleAskPressEnd = useCallback(() => {
    if (askPressTimer.current !== null) {
      window.clearTimeout(askPressTimer.current);
      askPressTimer.current = null;
    }
  }, []);

  const handleAskClick = useCallback(() => {
    if (askSuppressClick.current) {
      askSuppressClick.current = false;
      return;
    }
    setAskVoice(false);
    setActiveSheet("ask");
  }, []);

  const closeOverlay = useCallback(() => {
    if (Date.now() - askVoiceOpenStamp.current < 600) return;
    setActiveSheet(null);
  }, []);

  const toggleBookmark = () => {
    setBookmarks((prev) => {
      const next = { ...prev };
      if (page in next) delete next[page];
      else next[page] = new Date().toISOString();
      return next;
    });
  };

  const pressDigit = (digit: string) => {
    setPageInput((prev) => {
      if (prev.length >= 3) return prev;
      if (prev === "" && digit === "0") return prev;
      return `${prev}${digit}`;
    });
  };

  const pageDisplay = pageInput === "" ? "—" : pageInput;
  const isBookmarked = page in bookmarks;

  const sortedBookmarks = Object.entries(bookmarks)
    .map(([p, date]) => ({ page: Number(p), date }))
    .sort((a, b) => b.date.localeCompare(a.date));

  const canRenderPage = (candidate: number) => candidate >= FIRST_PAGE && candidate <= LAST_PAGE;

  const dragHandlers: DragHandlers = {
    onPointerDown: handleSheetDragDown,
    onPointerMove: handleSheetDragMove,
    onPointerUp: handleSheetDragEnd,
    onPointerCancel: handleSheetDragEnd,
  };

  const pageCardProps = {
    activeMushaf,
    theme,
    highlights,
    rakatMarkers,
    missingImages,
    lang,
    showGrid: mounted && IS_LOCALHOST,
    onPressStart: handlePressStart,
    onPressMove: handlePressMove,
    onPressEnd: cancelPress,
    onMissingImage: (p: number) => setMissingImages((prev) => ({ ...prev, [p]: true })),
  };

  return (
    <main data-theme={theme} dir={isRtlLang(lang) ? "rtl" : undefined} className="flex min-h-screen flex-col bg-(--bg) text-(--fg) portrait:pt-[20px]">
      {/* The portrait top padding keeps the header clear of the Liquid Glass blur
          iOS draws at the top of the screen. In px so it ignores the font size. */}
      <header className="relative flex items-center justify-between gap-3 px-4 pb-3 pt-1">
        <div className="min-w-0">
          <div className="truncate text-[0.9375rem] font-semibold">{t(lang, "header.surahPrefix")} {surahsOnPage.map((s) => s.name).join(", ")}</div>
          <div className="mt-px text-xs text-(--fg2)">
            {t(lang, "header.juzPage", { juz: Math.floor(currentJuz.num), page: page + 1, section: currentJuzSection ? ` ${currentJuzSection.id === "quarter" ? "¼" : currentJuzSection.id === "half" ? "½" : "¾"}` : "" })}
            <span className="ml-1.5 opacity-70">· {((page - FIRST_PAGE) / (LAST_PAGE - FIRST_PAGE) * 100).toFixed(1)}%</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-9 select-none rounded-full bg-(--bg2) text-(--fg2) [-webkit-touch-callout:none]"
            onClick={handleAskClick}
            onPointerDown={handleAskPressStart}
            onPointerUp={handleAskPressEnd}
            onPointerLeave={handleAskPressEnd}
            onPointerCancel={handleAskPressEnd}
            onContextMenu={(e) => e.preventDefault()}
            aria-label="Ask"
          >
            <Sparkles className="size-4.5" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-9 rounded-full bg-(--bg2) text-(--fg2)"
            onClick={() => setActiveSheet("translate")}
            aria-label="Translation"
          >
            <Languages className="size-4.5" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-9 rounded-full bg-(--bg2) text-(--fg2)"
            onClick={toggleBookmark}
            aria-label="Toggle bookmark"
          >
            <Bookmark className="size-4.5" fill={isBookmarked ? "currentColor" : "none"} />
          </Button>
        </div>
        <div className="absolute inset-x-0 bottom-0 h-0.5 bg-black/[0.07] dark:bg-white/[0.07]">
          <div
            className="h-full bg-orange-500 dark:bg-orange-400/55"
            style={{ width: `${((page - FIRST_PAGE) / (LAST_PAGE - FIRST_PAGE)) * 100}%` }}
          />
        </div>
      </header>

      <section
        className="relative min-h-0 flex-1 overflow-hidden bg-(--bg) landscape:flex-none landscape:h-[132vw]"
        onClick={() => {
          if (suppressClick.current) { suppressClick.current = false; return; }
          if (!activeSheet) setNavVisible((v) => !v);
        }}
      >
        <div className="absolute inset-0">
          <Swiper
            dir="rtl"
            initialSlide={CENTER_SLIDE}
            slidesPerView={1}
            speed={320}
            threshold={8}
            resistance
            resistanceRatio={0.65}
            allowTouchMove={!activeSheet}
            allowSlideNext={page < LAST_PAGE}
            allowSlidePrev={page > FIRST_PAGE}
            onSliderFirstMove={(swiper) => {
              // As a swipe begins, show each neighbouring page already at the
              // position it will land on, so nothing jumps when the swipe ends.
              // A page visited before returns to where it was left; a new page
              // starts at the top going forward, and going back keeps the scroll.
              // Portrait scrolls each slide, so set its scrollTop. Landscape
              // scrolls the window, which all slides share, so shift the slide's
              // content by the difference instead; the transition-end handler
              // swaps that shift for the real window scroll in the same frame.
              const center = swiper.slides[CENTER_SLIDE];
              const winNow = window.scrollY;
              for (const delta of [-1, 1]) {
                const slide = swiper.slides[CENTER_SLIDE + delta];
                const content = slide?.firstElementChild as HTMLElement | null;
                if (!content) continue;
                const saved = scrollPositions.current.get(pageRef.current + delta);
                const target = saved ?? (delta > 0 ? { slide: 0, win: 0 } : { slide: center.scrollTop, win: winNow });
                swipeTargets.current.set(delta, target);
                slide.scrollTop = target.slide;
                content.style.transform = target.win === winNow ? "" : `translateY(${winNow - target.win}px)`;
              }
            }}
            onSlideChangeTransitionEnd={(swiper) => {
              const idx = swiper.activeIndex;
              if (idx === CENTER_SLIDE) return;
              const delta = idx - CENTER_SLIDE;
              const center = swiper.slides[CENTER_SLIDE];
              const arriving = swiper.slides[idx];
              const from = pageRef.current;
              const to = clampPage(from + delta);
              // Land exactly where the arriving page was previewed, and remember
              // the page we're leaving.
              const landing = swipeTargets.current.get(delta) ?? { slide: arriving.scrollTop, win: window.scrollY };
              swipeTargets.current.clear();
              scrollPositions.current.set(from, { slide: center.scrollTop, win: window.scrollY });
              flushSync(() => setPage(to));
              pageRef.current = to;
              swiper.slideTo(CENTER_SLIDE, 0, false);
              for (const slide of swiper.slides) {
                (slide.firstElementChild as HTMLElement | null)?.style.removeProperty("transform");
              }
              center.scrollTop = landing.slide;
              window.scrollTo(0, landing.win);
            }}
            className="h-full"
            style={{ touchAction: "pan-y" } as React.CSSProperties}
          >
            {/* RTL: slides run oldest → newest; offset 0 is the active page, centered */}
            {SLIDE_OFFSETS.map((offset) => {
              const candidate = page + offset;
              // Whole-ayah flash spans startPage..endPage; the single-line flash
              // (juz/bookmark jumps) lands on one page. Ayah flash supersedes.
              const flashAyah =
                navFlash?.ayah && candidate >= navFlash.ayah.startPage && candidate <= navFlash.ayah.endPage
                  ? navFlash.ayah
                  : undefined;
              const flashLine = navFlash && !navFlash.ayah && navFlash.page === candidate ? navFlash.line : undefined;
              return (
                <SwiperSlide key={offset} style={{ overflowY: "auto" }}>
                  <div className="flex min-h-full flex-col items-center justify-start pb-12 landscape:pb-0">
                    {canRenderPage(candidate) && (
                      <PageCard
                        {...pageCardProps}
                        candidate={candidate}
                        bands={bandsForPage(candidate)}
                        flashLine={flashLine}
                        flashAyah={flashAyah}
                        flashKey={flashAyah || flashLine !== undefined ? navFlash!.stamp : undefined}
                      />
                    )}
                  </div>
                </SwiperSlide>
              );
            })}
          </Swiper>
        </div>

        {false && <div className="pointer-events-none absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-(--bg2) px-3.5 py-1.5 text-[0.8125rem] text-(--fg2)">
          <span className="font-amiri text-[1.0625rem] text-(--fg)">{toArabicNumber(page + 1)}</span>
          <span className="opacity-50">·</span>
          <span className="tabular-nums">{page + 1}</span>
        </div>}
      </section>

      <div className={`fixed inset-x-0 bottom-0 z-30 transition-opacity duration-300 ${navVisible ? "opacity-99" : "opacity-0 pointer-events-none"}`}>
        <nav className="grid grid-cols-5 border-t border-border bg-(--nav) px-2 pb-6 pt-2 backdrop-blur-[14px]">
          <button type="button" onClick={() => setActiveSheet("surah")} className="flex flex-col items-center justify-center gap-1 py-1 text-(--fg2)">
            <BookOpen className="size-5.5" />
            <span className={`${needsFontScale(lang) ? 'text-[1.0625rem]' : 'text-[0.6875rem]'} font-medium`}>{t(lang, "nav.surah")}</span>
          </button>
          <button type="button" onClick={() => setActiveSheet("juz")} className="flex flex-col items-center justify-center gap-1 py-1 text-(--fg2)">
            <Layers className="size-5.5" />
            <span className={`${needsFontScale(lang) ? 'text-[1.0625rem]' : 'text-[0.6875rem]'} font-medium`}>{t(lang, "nav.juz")}</span>
          </button>
          {NAV_RECITE_ENABLED ? (
            // Same as long-pressing the header Ask button: open Ask in voice mode.
            <button
              type="button"
              onClick={() => { setAskVoice(true); setActiveSheet("ask"); }}
              className="flex flex-col items-center justify-center gap-1 py-1 text-(--fg2)"
            >
              <Mic className="size-5.5" />
              <span className={`${needsFontScale(lang) ? 'text-[1.0625rem]' : 'text-[0.6875rem]'} font-medium`}>{t(lang, "ask.recite")}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => { setPageInput(""); setActiveSheet("page"); }}
              className="flex flex-col items-center justify-center gap-1 py-1 text-(--fg2)"
            >
              <Hash className="size-5.5" />
              <span className={`${needsFontScale(lang) ? 'text-[1.0625rem]' : 'text-[0.6875rem]'} font-medium`}>{t(lang, "nav.page")}</span>
            </button>
          )}
          <button type="button" onClick={() => setActiveSheet("bookmarks")} className="flex flex-col items-center justify-center gap-1 py-1 text-(--fg2)">
            <Bookmark className="size-5.5" fill={activeSheet === "bookmarks" ? "currentColor" : "none"} />
            <span className={`${needsFontScale(lang) ? 'text-[1.0625rem]' : 'text-[0.6875rem]'} font-medium`}>{t(lang, "nav.saved")}</span>
          </button>
          <button
            type="button"
            onClick={() => { setSettingsSubView(null); setActiveSheet("settings"); }}
            className="flex flex-col items-center justify-center gap-1 py-1 text-(--fg2)"
          >
            <Settings className="size-5.5" />
            <span className={`${needsFontScale(lang) ? 'text-[1.0625rem]' : 'text-[0.6875rem]'} font-medium`}>{t(lang, "nav.settings")}</span>
          </button>
        </nav>
      </div>

      {highlightPicker && (
        <HighlightPicker
          page={highlightPicker.page}
          line={highlightPicker.line}
          lang={lang}
          highlights={highlights}
          rakatMarkers={rakatMarkers}
          onClose={() => setHighlightPicker(null)}
          onSetHighlight={setHighlightColor}
          onSetRakat={setRakatMarker}
        />
      )}

      {activeSheet && (
        <div className="fixed inset-0 z-40">
          <button
            type="button"
            className="absolute inset-0 bg-(--sheetbd)"
            aria-label="Close overlay"
            onClick={closeOverlay}
          />
          {activeSheet === "surah" && (
            <SurahSheet lang={lang} surahs={surahs} juz={juz} currentPage={page} onClose={() => setActiveSheet(null)} onNavigate={goToPage} dragHandlers={dragHandlers} />
          )}
          {activeSheet === "juz" && (
            <JuzSheet
              lang={lang}
              juz={juz}
              surahs={surahs}
              currentPage={page}
              showSections={showSections}
              onToggleSections={() => setShowSections((v) => !v)}
              onClose={() => setActiveSheet(null)}
              onNavigate={goToPage}
              onNavigateSection={goToSection}
              dragHandlers={dragHandlers}
            />
          )}
          {activeSheet === "translate" && (
            <TranslationSheet lang={lang} page={page} surahs={surahs} edition={translationEdition} onClose={() => setActiveSheet(null)} dragHandlers={dragHandlers} />
          )}
          {activeSheet === "ask" && (
            <AskSheet lang={lang} voice={askVoice} onClose={() => setActiveSheet(null)} onNavigate={goToSection} />
          )}
          {activeSheet === "page" && (
            <PageSheet
              lang={lang}
              fontSize={fontSize}
              pageInput={pageInput}
              pageDisplay={pageDisplay}
              firstPage={FIRST_PAGE}
              lastPage={LAST_PAGE}
              onClose={() => setActiveSheet(null)}
              onNavigate={goToPage}
              onPressDigit={pressDigit}
              onDeleteDigit={() => setPageInput((prev) => prev.slice(0, -1))}
            />
          )}
          {activeSheet === "bookmarks" && (
            <BookmarksSheet
              lang={lang}
              sortedBookmarks={sortedBookmarks}
              surahs={surahs}
              highlights={highlights}
              rakatMarkers={rakatMarkers}
              onClose={() => setActiveSheet(null)}
              onNavigate={goToPage}
              onNavigateLine={goToSection}
              onDeleteHighlight={(p, line) => setHighlightColor(p, line, null)}
              onDeleteAnnotation={(p, line) => setRakatMarker(p, line, null)}
              dragHandlers={dragHandlers}
            />
          )}
          {activeSheet === "settings" && (
            <SettingsSheet
              lang={lang}
              settingsSubView={settingsSubView}
              setSettingsSubView={setSettingsSubView}
              activeMushafKey={activeMushafKey}
              theme={theme}
              fontSize={fontSize}
              translationEdition={translationEdition}
              isStandalone={isStandalone}
              appVersion={APP_VERSION}
              syncAvailable={syncConfigured}
              syncSignedIn={Boolean(userId)}
              syncEmail={user?.email ?? null}
              onSignOut={handleSignOut}
              onClose={() => setActiveSheet(null)}
              onMushafChange={(key) => { setActiveMushafKey(key); setMissingImages({}); }}
              onThemeChange={setTheme}
              onFontSizeChange={setFontSize}
              onTranslationEditionChange={changeTranslationEdition}
              onShowTajweedRules={() => setShowTajweedRules(true)}
              onLangChange={setLang}
              dragHandlers={dragHandlers}
            />
          )}
        </div>
      )}

      {showDesktopNotice && <DesktopNotice lang={lang} onDismiss={dismissDesktopNotice} />}

      {showTajweedRules && (
        <div
          className="fixed inset-0 z-200 flex items-center justify-center bg-black/80"
          onClick={() => setShowTajweedRules(false)}
        >
          <button
            type="button"
            className="absolute right-4 top-4 flex size-9 items-center justify-center rounded-full bg-black/60 text-white"
            onClick={() => setShowTajweedRules(false)}
          >
            <X className="size-5" />
          </button>
          <Image
            src="/quran-pages/original_tajweed/page-002.jpg"
            alt={t(lang, "misc.tajweedRulesAlt")}
            width={800}
            height={1100}
            className="max-h-[90dvh] max-w-[90dvw] rounded-lg object-contain"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </main>
  );
}
