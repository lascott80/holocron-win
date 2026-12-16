// Every command the renderer may run in the main process. Arguments come
// from the renderer, so each command checks their types before use.

import os from "node:os";
import { app as electronApp, clipboard, ClipboardItem, dialog, shell } from "electron";
import { quickOpenSearch } from "@core/quickOpen";
import { prefilledProperties } from "@core/base";
import { setProperty as setPropertyText } from "@core/properties";
import { dirname, stem } from "@core/paths";
import type { PaneMode, SplitDirection } from "@core/layout";
import { defaultSettings, type Settings } from "@shared/settings";
import { EDIT_ACTIONS, type EditAction, type WorkspaceUi } from "@shared/ipc";
import { openExternalSafely } from "./editorBridge";
import { exportNote, showExported, type ExportFormat } from "./exporter";
import { fetchPageTitle } from "./pageTitle";
import { listInstalledFonts } from "./fonts";
import { log, logsFolder } from "./log";
import type { HolocronApp } from "./index";
import type { Vault } from "./vault";

/** The only links the About dialog can open. */
export const ABOUT_LINKS = {
  website: "https://www.lascott.net/",
  github: "https://github.com/lascott80/holocron-win",
  releases: "https://github.com/lascott80/holocron-win/releases",
} as const;

type Command = (...args: unknown[]) => unknown;

const str = (value: unknown): string => {
  if (typeof value !== "string") throw new TypeError("Expected a string");
  return value;
};
const optStr = (value: unknown): string | null => (typeof value === "string" ? value : null);
const bool = (value: unknown): boolean => value === true;
const num = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError("Expected a number");
  return value;
};
const strings = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new TypeError("Expected strings");
  return value;
};
const numbers = (value: unknown): number[] => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "number" && Number.isFinite(item))) throw new TypeError("Expected numbers");
  return value;
};
/** A pane split direction (UI-40): "column" stacks, anything else puts side by side. */
const splitDirection = (value: unknown): SplitDirection => (value === "column" ? "column" : "row");
const paneMode = (value: unknown): PaneMode | null => (value === "live" || value === "source" || value === "reading" ? value : null);
/** The side panels' state saved with a workspace (UI-49), or null when the renderer sent nothing usable. */
const workspaceUi = (value: unknown): WorkspaceUi | null => {
  if (!value || typeof value !== "object") return null;
  const ui = value as Record<string, unknown>;
  const width = (raw: unknown, fallback: number) => (typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : fallback);
  return {
    showSidebar: ui.showSidebar !== false,
    showInspector: ui.showInspector !== false,
    sidebarWidth: width(ui.sidebarWidth, 260),
    inspectorWidth: width(ui.inspectorWidth, 250),
    sidebarMode: ui.sidebarMode === "search" || ui.sidebarMode === "tasks" ? ui.sidebarMode : "files",
    inspectorTab: ui.inspectorTab === "links" || ui.inspectorTab === "info" ? ui.inspectorTab : "outline",
  };
};

/** Most a rich copy may put on the clipboard (text + HTML, UTF-16 units). */
export const MAX_CLIPBOARD_LENGTH = 50 * 1024 * 1024;

/** Most a quick capture may hold (UTF-16 units). */
export const MAX_CAPTURE_LENGTH = 1024 * 1024;

/**
 * Whether the clipboard still holds `expected` (the markdown of the copy a
 * late HTML rewrite belongs to), so a newer copy is never clobbered. Line
 * endings may have become CRLF on the way through the Windows clipboard.
 */
export function clipboardStillHolds(current: string, expected: string): boolean {
  const normal = (text: string) => text.replace(/\r\n?/g, "\n");
  return expected !== "" && normal(current) === normal(expected);
}

export function isEditAction(name: unknown): name is EditAction {
  return typeof name === "string" && (EDIT_ACTIONS as readonly string[]).includes(name);
}

/** A word for the spell checker: one line, not absurdly long. */
export function spellingWord(value: unknown): string {
  const word = str(value);
  if (word === "" || word.length > 200 || /[\r\n]/.test(word)) throw new TypeError("Expected a word");
  return word;
}

/** holocron-asset://<kind>/<target>?from=<note> → its parts (REQUIREMENTS ARC-07); null for anything else. */
export function parseAssetUrl(value: string): { kind: string; target: string; from: string } | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "holocron-asset:") return null;
    const kind = url.hostname;
    if (kind !== "embed" && kind !== "relative") return null;
    const target = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    return target ? { kind, target, from: url.searchParams.get("from") ?? "" } : null;
  } catch {
    return null;
  }
}

export function createCommands(app: HolocronApp): Record<string, Command> {
  /** Runs `body` with the open vault; does nothing without one. */
  const withVault =
    <A extends unknown[]>(body: (vault: Vault, ...args: A) => unknown): Command =>
    (...args) => (app.vault ? body(app.vault, ...(args as A)) : undefined);

  return {
    // App
    getState: () => app.state(),
    getTree: () => app.vault?.tree ?? [],
    dismissError: () => app.dismissError(),
    setSetting: (key, value) => {
      if (typeof key !== "string" || !(key in defaultSettings)) throw new TypeError("Unknown setting");
      app.setSetting(key as keyof Settings, value as never);
    },
    openVaultDialog: () => app.presentOpenDialog(),
    createVaultDialog: () => app.presentCreateDialog(),
    openVault: (root) => app.openVault(str(root)),
    closeVault: () => app.closeVault(),
    forgetVault: (root) => app.forgetVault(str(root)),
    showInFolder: (target) => {
      const vault = app.vault;
      const value = str(target);
      // Vault paths are relative; recent vaults are absolute.
      if (vault && !/^[a-zA-Z]:[\\/]|^\\\\/.test(value)) shell.showItemInFolder(vault.abs(value));
      else if (app.recentVaults.includes(value)) void shell.openPath(value);
    },
    showVaultInFolder: () => app.vault && void shell.openPath(app.vault.root),

    // Appearance: CSS snippets (src/main/snippets.ts) and installed fonts (src/main/fonts.ts), §16.11
    reloadSnippets: () => app.snippets?.reload(),
    setSnippetEnabled: (name, enabled) => app.snippets?.setEnabled(str(name), bool(enabled)),
    /** Creates `.holocron/snippets` if needed and opens it in File Explorer. */
    openSnippetsFolder: () => {
      const folder = app.snippets?.ensureFolder();
      if (folder) void shell.openPath(folder);
    },
    /** Installed font families from the registry, cached per session; empty where it can't be read. */
    listFonts: () => listInstalledFonts(),
    /** File › Export as PDF / HTML and Print: `html` is the page the editor built (src/editor/exporter.js). */
    exportNote: withVault(async (vault, format, html) => {
      const kind = str(format);
      if (kind !== "pdf" && kind !== "html" && kind !== "print") throw new TypeError("Expected pdf, html or print");
      const title = vault.activeTab?.path ? stem(vault.activeTab.path) : "Note";
      try {
        const result = await exportNote(app.window, kind as ExportFormat, str(html), title);
        if (result.file) {
          const file = result.file;
          vault.showToast(`Exported “${title}” as ${kind.toUpperCase()}`, () => showExported(file), "Show in Folder");
        }
      } catch (error) {
        vault.showError(`Couldn’t ${kind === "print" ? "print" : "export"} “${title}”: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
    addStarterGuide: () => app.addStarterGuide(),
    /** File › Exit Holocron: quits even when running in the background. */
    quitApp: () => app.quit(),
    showMainWindow: () => app.showMainWindow(),

    // Quick capture (src/main/capture.ts). The capture page may only run these four.
    quickCapture: () => app.showCapture(),
    captureInfo: () => app.captureInfo(),
    captureSave: (text, target) => {
      const value = str(text);
      if (value.length > MAX_CAPTURE_LENGTH) return { ok: false, error: "That’s too long for a quick capture." };
      return app.saveCapture(value, target === "inbox" ? "inbox" : "daily");
    },
    /** Hides the capture window; `discard` clears its draft (Esc). */
    captureHide: (discard) => app.capture.hide(bool(discard)),
    suspendCaptureShortcut: (suspended) => app.suspendCaptureShortcut(bool(suspended)),

    // Updates (src/main/updater.ts)
    checkForUpdates: () => app.updater.check(true),
    downloadUpdate: () => app.updater.download(),
    installUpdate: () => app.updater.install(),
    skipUpdate: (version) => app.updater.skip(str(version)),
    dismissUpdate: () => app.updater.dismiss(),
    /** The release page for a version; the URL is built from the fixed repo. */
    openReleasePage: (version) => app.updater.openReleasePage(optStr(version)),

    // About dialog
    aboutInfo: () => ({
      version: electronApp.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      os: `${os.version()} (${os.release()}, ${process.arch})`,
    }),
    /** Opens one of a fixed set of links; never an arbitrary URL from the renderer. */
    openAboutLink: (which) => {
      const url = ABOUT_LINKS[str(which) as keyof typeof ABOUT_LINKS];
      if (url) void shell.openExternal(url);
    },
    saveAll: () => app.saveAll(),
    /** The renderer's uncaught errors, so they end up in the same log as main's. */
    reportError: (message) => log.error(`Renderer: ${str(message).slice(0, 4000)}`),
    showLogsFolder: () => void shell.openPath(logsFolder()),
    cursor: () => app.editor.cursor,
    /** Rich copy: markdown + HTML, only if the clipboard still holds that markdown. */
    writeClipboard: async (text, html) => {
      const plain = str(text);
      const rich = str(html);
      if (plain.length + rich.length > MAX_CLIPBOARD_LENGTH) throw new RangeError("Clipboard content too large");
      if (!clipboardStillHolds(await clipboard.readText(), plain)) return false;
      await clipboard.write([new ClipboardItem({ "text/plain": plain, "text/html": rich })]);
      return true;
    },

    // Right-click menu (spelling and editing in the window's own page)
    replaceMisspelling: (word) => app.window?.webContents.replaceMisspelling(spellingWord(word)),
    addToDictionary: (word) => app.window?.webContents.session.addWordToSpellCheckerDictionary(spellingWord(word)) ?? false,
    removeFromDictionary: (word) => app.window?.webContents.session.removeWordFromSpellCheckerDictionary(spellingWord(word)) ?? false,
    editAction: (name) => {
      if (!isEditAction(name)) throw new TypeError("Unknown edit action");
      app.window?.webContents[name]();
    },
    copyImageAt: (x, y) => app.window?.webContents.copyImageAt(Math.round(num(x)), Math.round(num(y))),
    /** Opens an image shown in the editor: a vault file in its default app, a web image in the browser. */
    openImage: (src) => {
      const url = str(src);
      if (/^https?:/i.test(url)) return openExternalSafely(url);
      const asset = parseAssetUrl(url);
      const file = asset && app.vault?.resolveAsset(asset.kind, asset.target, asset.from);
      if (file) void shell.openPath(file);
    },
    /** Reveals a local editor image (holocron-asset://) in File Explorer. */
    showAssetInFolder: (src) => {
      const asset = parseAssetUrl(str(src));
      const file = asset && app.vault?.resolveAsset(asset.kind, asset.target, asset.from);
      if (file) shell.showItemInFolder(file);
    },
    /** Resolves a local editor image (holocron-asset://) to its vault-relative path, or null. */
    resolveAssetPath: (src) => {
      const asset = parseAssetUrl(str(src));
      return (asset && app.vault?.resolveAssetVaultPath(asset.kind, asset.target, asset.from)) ?? null;
    },
    /** Opens a vault attachment in its default OS app. */
    openAttachment: withVault((vault, vaultPath) => {
      const target = str(vaultPath);
      const file = vault.abs(target);
      if (vault.contains(file)) void shell.openPath(file);
    }),

    // Tabs and navigation
    open: withVault((vault, path, newTab) => vault.open(str(path), bool(newTab))),
    openLink: withVault((vault, target, newTab) => vault.openLink(str(target), bool(newTab))),
    select: withVault((vault, path) => vault.select(optStr(path))),
    newTab: withVault((vault) => vault.newTab()),
    activateTab: withVault((vault, id) => vault.activateTab(str(id))),
    closeTab: withVault((vault, id) => vault.closeTab(str(id))),
    closeActiveTab: withVault((vault) => vault.closeActiveTab()),
    closeOtherTabs: withVault((vault, id) => vault.closeOtherTabs(str(id))),
    closeTabsToTheRight: withVault((vault, id) => vault.closeTabsToTheRight(str(id))),
    moveTab: withVault((vault, id, target) => vault.moveTab(str(id), str(target))),
    togglePinTab: withVault((vault, id) => vault.togglePinTab(str(id))),
    toggleBookmark: withVault((vault, path) => vault.toggleBookmark(str(path))),
    // Panes (UI-40, UI-47): `direction` is "row" (beside) or "column" (below)
    openInSplit: withVault((vault, path, direction) => vault.openInSplit(str(path), splitDirection(direction))),
    openLinkInSplit: withVault((vault, target, direction) => vault.openLinkInSplit(str(target), splitDirection(direction))),
    splitActiveNote: withVault((vault, direction) => vault.splitActiveNote(splitDirection(direction))),
    splitPane: withVault((vault, target, direction, path, before) => vault.splitPane(splitDirection(direction), { target: str(target), path: optStr(path), before: bool(before) })),
    showInPane: withVault((vault, id, path) => vault.showInPane(str(id), str(path))),
    closePane: withVault((vault, id) => vault.closePane(optStr(id) ?? undefined)),
    closeSplit: withVault((vault) => vault.closeSplit()),
    splitToTab: withVault((vault, id) => vault.splitToTab(optStr(id) ?? undefined)),
    focusPane: withVault((vault, id) => vault.focusPane(str(id))),
    focusNextPane: withVault((vault, delta) => vault.focusNextPane(num(delta) < 0 ? -1 : 1)),
    setPaneRatios: withVault((vault, id, ratios) => vault.setPaneRatios(str(id), numbers(ratios))),
    setPaneLinked: withVault((vault, id, linked) => vault.setPaneLinked(str(id), bool(linked))),
    setPaneMode: withVault((vault, id, mode) => vault.setPaneMode(str(id), paneMode(mode))),
    openReadingViewBeside: withVault((vault) => vault.openReadingViewBeside()),
    // Stacked tabs (UI-48) and workspaces (UI-49)
    setStackTabs: withVault((vault, on) => vault.setStackTabs(bool(on))),
    saveWorkspace: withVault((vault, name, ui) => vault.saveWorkspace(str(name), workspaceUi(ui))),
    loadWorkspace: withVault((vault, name) => vault.loadWorkspace(str(name))),
    loadLastWorkspace: withVault((vault) => vault.loadLastWorkspace()),
    deleteWorkspace: withVault((vault, name) => vault.deleteWorkspace(str(name))),
    graphData: withVault((vault) => vault.index.graph()),
    // Pasted links get their page's title (ED-76); off in Settings returns null.
    fetchPageTitle: (url) => (app.settings.fetchLinkTitles ? fetchPageTitle(str(url)) : Promise.resolve(null)),
    // Sync conflict copies (UI-41)
    syncConflictTexts: withVault((vault, copy) => vault.syncConflictTexts(str(copy))),
    resolveSyncConflict: withVault((vault, copy, choice) => vault.resolveSyncConflict(str(copy), str(choice) as "original" | "copy" | "combine" | "keepBoth")),
    moveBookmark: withVault((vault, path, target) => vault.moveBookmark(str(path), str(target))),
    selectTabNumber: withVault((vault, number) => vault.selectTabNumber(num(number))),
    nextTab: withVault((vault) => vault.selectNextTab()),
    previousTab: withVault((vault) => vault.selectPreviousTab()),
    goBack: withVault((vault) => vault.goBack()),
    goForward: withVault((vault) => vault.goForward()),
    reveal: withVault((vault, path, line, from, to) => {
      vault.open(str(path));
      app.editor.reveal(str(path), num(line), num(from), num(to));
    }),
    scrollToLine: withVault((vault, line) => {
      const path = vault.activeTab?.path;
      if (path) app.editor.reveal(path, num(line), 0, 0);
    }),

    // Files
    createNote: withVault((vault, folder) => vault.createNote(optStr(folder))),
    createNoteNamed: withVault((vault, name, newTab) => vault.createNoteNamed(str(name), bool(newTab))),
    createFolder: withVault((vault, parent) => vault.createFolder(optStr(parent))),
    startRenaming: withVault((vault, path) => vault.startRenaming(optStr(path))),
    commitRename: withVault((vault, path, name) => vault.commitRename(str(path), str(name))),
    move: withVault((vault, items, folder) => vault.move(strings(items), str(folder))),
    duplicate: withVault((vault, path) => vault.duplicate(str(path))),
    // Note composer (FOP-14…FOP-16): `from`/`to` are the editor's selection offsets, `selected` its text.
    extractSelection: withVault((vault, path, from, to, selected, name, embed) =>
      vault.extractSelection(str(path), num(from), num(to), str(selected), str(name), bool(embed)),
    ),
    mergeNote: withVault((vault, source, target, withHeading) => vault.mergeNote(str(source), str(target), bool(withHeading))),
    splitAtHeading: withVault((vault, path, line) => vault.splitAtHeading(str(path), num(line))),
    requestDeletion: withVault((vault, paths) => vault.requestDeletion(strings(paths))),
    confirmDeletion: withVault((vault, withAttachments) => vault.confirmDeletion(withAttachments === undefined ? false : bool(withAttachments))),
    cancelDeletion: withVault((vault) => vault.cancelDeletion()),
    requestAttachmentCleanup: withVault((vault) => vault.requestAttachmentCleanup()),
    confirmAttachmentCleanup: withVault((vault, paths) => vault.confirmAttachmentCleanup(strings(paths))),
    cancelAttachmentCleanup: withVault((vault) => vault.cancelAttachmentCleanup()),
    requestAttachmentOrganise: withVault((vault, note) => vault.requestAttachmentOrganise(optStr(note) ?? null)),
    confirmAttachmentOrganise: withVault((vault, sources) => vault.confirmAttachmentOrganise(sources === undefined ? undefined : strings(sources))),
    cancelAttachmentOrganise: withVault((vault) => vault.cancelAttachmentOrganise()),
    requestEmptyUnused: withVault((vault) => vault.requestEmptyUnused()),
    requestAttachmentUndo: withVault((vault) => vault.requestAttachmentUndo()),
    confirmAttachmentAction: withVault((vault) => vault.confirmAttachmentAction()),
    cancelAttachmentAction: withVault((vault) => vault.cancelAttachmentAction()),
    importFiles: withVault((vault, files, notePath) => vault.importFiles(strings(files), optStr(notePath) ?? undefined)),
    /** Opens the OS file picker, copies chosen external files into the note's attachment folder, and returns embed/link texts. */
    pickAttachments: withVault(async (vault, notePath) => {
      const options: Electron.OpenDialogOptions = {
        title: "Attach Files",
        properties: ["openFile", "multiSelections"],
      };
      const result = app.window ? await dialog.showOpenDialog(app.window, options) : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths.length) return [];
      return vault.importFiles(result.filePaths, optStr(notePath) ?? undefined);
    }),
    renameAttachment: withVault((vault, fromPath, newName) => vault.renameAttachment(str(fromPath), str(newName))),
    /** Saves a picture from pasted HTML or clipboard (base64) as an attachment; returns its embed text, or null. */
    saveAttachmentData: withVault((vault, name, mime, data, notePath) => {
      const type = str(mime).toLowerCase();
      if (!/^image\/[\w.+-]+$/.test(type)) throw new TypeError("Expected an image type");
      // Only a bare file name (no folders); empty or generic → "Pasted image <timestamp>.<ext>".
      const fileName = (optStr(name) ?? "").split(/[\\/]/).pop() ?? "";
      return vault.pasteImage(fileName, type, Buffer.from(str(data), "base64"), optStr(notePath) ?? undefined);
    }),
    runToastAction: withVault((vault) => vault.runToastAction()),
    dismissToast: withVault((vault) => vault.dismissToast()),
    pauseToast: withVault((vault) => vault.pauseToast()),
    resumeToast: withVault((vault) => vault.resumeToast()),
    resolveConflict: withVault((vault, choice) => {
      if (choice === "mine" || choice === "disk" || choice === "merge" || choice === "both") vault.resolveConflict(choice);
    }),
    discardMissing: withVault((vault, path) => vault.discardMissing(str(path))),
    restoreMissing: withVault((vault, path) => vault.restoreMissing(str(path))),

    // Daily notes and templates
    openDailyNote: withVault((vault) => vault.openDailyNote()),
    /** Opens (creating if needed) the daily note for a calendar day; `month` is 0-based. */
    openDailyNoteFor: withVault((vault, year, month, day, newTab) => {
      const date = new Date(2000, 0, 1);
      date.setFullYear(Math.trunc(num(year)), Math.trunc(num(month)), Math.trunc(num(day)));
      if (Number.isNaN(date.getTime())) throw new RangeError("Not a date");
      return vault.openDailyNote(date, bool(newTab));
    }),
    dailyNotesInMonth: withVault((vault, year, month) => vault.dailyNotesInMonth(Math.trunc(num(year)), Math.trunc(num(month)))),
    openAdjacentDailyNote: withVault((vault, direction) => vault.openAdjacentDailyNote(num(direction) < 0 ? -1 : 1)),
    insertTemplate: withVault((vault, path) => vault.insertTemplate(str(path))),
    createNoteFromTemplate: withVault((vault, template, name) => vault.createNoteFromTemplate(str(template), str(name))),

    // Canvas viewer (UI-45)
    readCanvas: withVault((vault, path) => vault.canvasText(str(path))),
    notePreview: withVault((vault, file, lines) => vault.notePreview(str(file), Math.max(1, Math.min(200, Math.trunc(num(lines)))))),

    // Bases and query blocks (UI-46, §9.5)
    readBase: withVault((vault, path) => vault.baseText(str(path))),
    writeBase: withVault((vault, path, text) => vault.writeBase(str(path), str(text))),
    createBase: withVault((vault, folder) => vault.createBase(optStr(folder))),
    /** The rows a base's filter matches; `needs` names the costly fields to gather ("times", "backlinks", "preview"). */
    baseRows: withVault((vault, filters, needs) => vault.baseRows(str(filters), needs === undefined ? [] : strings(needs))),
    /** A base's New note: an "Untitled" note beside the base whose frontmatter satisfies the filter's simple parts. */
    createNoteForBase: withVault((vault, base, filters) => {
      let text = "";
      for (const { key, value } of prefilledProperties(str(filters))) text = setPropertyText(text, key, value);
      return vault.createNote(dirname(str(base)), text);
    }),
    /** One cell of a base: sets a note's property through its document or an atomic rewrite (ED-75 rules). */
    setProperty: withVault((vault, path, key, value) => {
      if (!(typeof value === "string" || typeof value === "boolean" || value === null || (Array.isArray(value) && value.every((item) => typeof item === "string")))) {
        throw new TypeError("Expected a string, a list of strings, a boolean or null");
      }
      return vault.setProperty(str(path), str(key), value as string | string[] | boolean | null);
    }),
    /** A ```query block's results: the search service's hits trimmed to what the block shows (at most 200 notes, 3 lines each). */
    runQuery: async (query) => {
      const outcome = await app.search.search(str(query).slice(0, 2000), false, false, { maxLines: 3 });
      return {
        hits: outcome.hits.slice(0, 200).map((hit) => ({ path: hit.path, title: hit.title, folder: dirname(hit.path), lines: hit.lines.slice(0, 3) })),
        total: outcome.hits.length,
        truncated: outcome.truncated,
        error: outcome.error ?? null,
      };
    },

    // Index queries
    details: withVault((vault, path) => vault.details(str(path))),
    allTags: withVault((vault) => vault.index.allTags()),
    // The sidebar's tag tree (UI-14) and tag renaming (FOP-13)
    tagTree: withVault((vault, sort) => vault.tagTree(sort === "name" ? "name" : "count")),
    expandedTags: withVault((vault) => vault.expandedTags),
    setExpandedTags: withVault((vault, tags) => vault.setExpandedTags(strings(tags))),
    renameTag: withVault((vault, from, to) => vault.renameTag(str(from), str(to))),
    // Version history (HIS-02…HIS-04)
    noteHistory: withVault((vault, path) => vault.noteHistory(str(path))),
    historyText: withVault((vault, path, id) => vault.historyText(str(path), str(id))),
    restoreVersion: withVault((vault, path, id) => vault.restoreVersion(str(path), str(id))),
    historySize: withVault((vault) => vault.historySize()),
    clearHistory: withVault((vault) => vault.clearHistory()),
    allTasks: withVault((vault, includeDone, tag) => vault.index.allTasks({ includeDone: bool(includeDone), tag: optStr(tag) })),
    toggleTask: withVault((vault, path, line) => vault.toggleTask(str(path), num(line))),
    /** Links a note's unlinked mentions in the given source notes (all of them when null), LNK-15. */
    linkMentions: withVault((vault, path, sources) => vault.linkMentions(str(path), sources == null ? null : strings(sources))),
    notesTagged: withVault((vault, tag) => vault.index.notesTaggedWith(str(tag))),
    search: (query, matchCase, useRegex) => app.search.search(str(query), bool(matchCase), bool(useRegex), { supersede: true }),
    noteTimes: withVault((vault, paths) => vault.noteTimes(strings(paths).slice(0, 1000))),
    /** Plain-text copy with a toast, e.g. "Copy results" in the search panel (SRCH-13). */
    copyToClipboard: withVault((vault, text, message) => {
      const plain = str(text);
      if (plain.length > MAX_CLIPBOARD_LENGTH) throw new RangeError("Clipboard content too large");
      clipboard.writeText(plain);
      vault.showToast(str(message));
    }),
    replaceInVault: withVault((vault, query, replacement, matchCase, useRegex, onlyPath) =>
      vault.replaceInNotes(str(query), str(replacement), bool(matchCase), bool(useRegex), optStr(onlyPath)),
    ),
    quickOpen: withVault((vault, query, limit) => {
      return quickOpenSearch(vault.quickOpenNotes(), vault.recentNotes, str(query), typeof limit === "number" ? limit : 30);
    }),
  };
}
