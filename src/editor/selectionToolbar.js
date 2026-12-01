// Floating selection toolbar (bubble menu) for Live Preview: appears above a
// non-empty inline text selection with quick formatting actions (Bold, Italic,
// Strikethrough, Code, Highlight, Link, Wikilink). Suppressed while dragging
// with the mouse, inside code/frontmatter/tables, or in Reading/Source modes.
import { StateEffect, StateField } from "@codemirror/state";
import { EditorView, showTooltip } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { insertLink, toggleBold, toggleCode, toggleHighlight, toggleItalic, toggleStrikethrough } from "./commands.js";

const setDragging = StateEffect.define();

const SVG = 'width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

function toggleWikilink(view) {
  const { state } = view;
  const { from, to } = state.selection.main;
  if (from === to) return false;
  const selected = state.doc.sliceString(from, to);
  const before = state.doc.sliceString(Math.max(0, from - 2), from);
  const after = state.doc.sliceString(to, Math.min(state.doc.length, to + 2));
  if (before === "[[" && after === "]]") {
    view.dispatch({
      changes: [
        { from: from - 2, to: from, insert: "" },
        { from: to, to: to + 2, insert: "" },
      ],
      selection: { anchor: from - 2, head: to - 2 },
      userEvent: "input.format",
    });
    return true;
  }
  if (selected.startsWith("[[") && selected.endsWith("]]") && selected.length > 4) {
    view.dispatch({
      changes: { from, to, insert: selected.slice(2, -2) },
      selection: { anchor: from, head: to - 4 },
      userEvent: "input.format",
    });
    return true;
  }
  view.dispatch({
    changes: { from, to, insert: `[[${selected}]]` },
    selection: { anchor: from + 2, head: to + 2 },
    userEvent: "input.format",
  });
  return true;
}

function isWrapped(state, from, to, marker) {
  const len = marker.length;
  const text = state.doc.sliceString(from, to);
  if (text.startsWith(marker) && text.endsWith(marker) && text.length >= len * 2) return true;
  return state.doc.sliceString(Math.max(0, from - len), from) === marker && state.doc.sliceString(to, Math.min(state.doc.length, to + len)) === marker;
}

const ITEMS = [
  {
    id: "bold",
    label: "Bold",
    marker: "**",
    run: toggleBold,
    icon: `<svg ${SVG}><path d="M6 4h8a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"/><path d="M6 12h9a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"/></svg>`,
  },
  {
    id: "italic",
    label: "Italic",
    marker: "*",
    run: toggleItalic,
    icon: `<svg ${SVG}><line x1="19" x2="10" y1="4" y2="4"/><line x1="14" x2="5" y1="20" y2="20"/><line x1="15" x2="9" y1="4" y2="20"/></svg>`,
  },
  {
    id: "strikethrough",
    label: "Strikethrough",
    marker: "~~",
    run: toggleStrikethrough,
    icon: `<svg ${SVG}><path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" x2="20" y1="12" y2="12"/></svg>`,
  },
  {
    id: "code",
    label: "Inline code",
    marker: "`",
    run: toggleCode,
    icon: `<svg ${SVG}><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
  },
  {
    id: "highlight",
    label: "Highlight",
    marker: "==",
    run: toggleHighlight,
    icon: `<svg ${SVG}><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>`,
  },
  null,
  {
    id: "link",
    label: "Link",
    run: insertLink,
    icon: `<svg ${SVG}><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  },
  {
    id: "wikilink",
    label: "Note link ([[…]])",
    marker: "[[",
    run: toggleWikilink,
    icon: `<svg ${SVG}><path d="M8 4H5v16h3"/><path d="M16 4h3v16h-3"/></svg>`,
  },
];

function inExcludedBlock(state, pos) {
  for (let node = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
    if (/^(FencedCode|CodeBlock|Frontmatter|Table|HTMLBlock|CommentBlock)$/.test(node.name)) return true;
  }
  return false;
}

function buildTooltip(state, dragging) {
  if (dragging || !state.facet(EditorView.editable) || state.selection.ranges.length !== 1) return null;
  const { from, to } = state.selection.main;
  if (from === to || to - from > 400) return null;
  const text = state.doc.sliceString(from, to);
  if (!text.trim()) return null;
  const firstLine = state.doc.lineAt(from).number;
  const lastLine = state.doc.lineAt(to).number;
  if (lastLine - firstLine > 2) return null;
  if (inExcludedBlock(state, from) || inExcludedBlock(state, to)) return null;

  return {
    pos: from,
    end: to,
    above: true,
    strictSide: false,
    arrow: false,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "cm-selection-toolbar";
      dom.setAttribute("role", "toolbar");
      dom.setAttribute("aria-label", "Text formatting");
      const buttons = new Map();
      for (const item of ITEMS) {
        if (!item) {
          const sep = document.createElement("span");
          sep.className = "cm-selection-toolbar-sep";
          dom.appendChild(sep);
          continue;
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cm-selection-toolbar-btn";
        btn.title = item.label;
        btn.setAttribute("aria-label", item.label);
        btn.innerHTML = item.icon;
        btn.addEventListener("mousedown", (event) => {
          event.preventDefault();
          event.stopPropagation();
          item.run(view);
          view.focus();
        });
        buttons.set(item.id, { btn, item });
        dom.appendChild(btn);
      }
      const syncActive = (st) => {
        const range = st.selection.main;
        for (const { btn, item } of buttons.values()) {
          if (!item.marker) continue;
          const active = item.marker === "[["
            ? isWrapped(st, range.from, range.to, "[[") || (st.doc.sliceString(Math.max(0, range.from - 2), range.from) === "[[" && st.doc.sliceString(range.to, Math.min(st.doc.length, range.to + 2)) === "]]")
            : item.marker === "*"
              ? isWrapped(st, range.from, range.to, "*") && !isWrapped(st, range.from, range.to, "**")
              : isWrapped(st, range.from, range.to, item.marker);
          btn.classList.toggle("is-active", active);
        }
      };
      syncActive(view.state);
      return {
        dom,
        offset: { x: 0, y: 8 },
        update(update) {
          if (update.selectionSet || update.docChanged) syncActive(update.state);
        },
      };
    },
  };
}

const toolbarField = StateField.define({
  create() {
    return { dragging: false, tooltip: null };
  },
  update(value, tr) {
    let dragging = value.dragging;
    let dragChanged = false;
    for (const effect of tr.effects) {
      if (effect.is(setDragging)) {
        if (dragging !== effect.value) {
          dragging = effect.value;
          dragChanged = true;
        }
      }
    }
    if (!tr.selection && !tr.docChanged && !dragChanged) return value;
    return { dragging, tooltip: buildTooltip(tr.state, dragging) };
  },
  provide: (field) => showTooltip.from(field, (value) => value.tooltip),
});

const pointerTracking = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest(".cm-selection-toolbar")) return;
    view.dispatch({ effects: setDragging.of(true) });
    const up = () => {
      window.removeEventListener("mouseup", up, true);
      if (view.dom.isConnected) view.dispatch({ effects: setDragging.of(false) });
    };
    window.addEventListener("mouseup", up, true);
  },
});

export const selectionToolbar = [toolbarField, pointerTracking];
