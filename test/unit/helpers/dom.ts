import { Document, Element, Window } from 'happy-dom';

// A browser-like DOM for unit tests that exercise renderer code (CodeMirror,
// HUD elements, keyboard shortcuts). Only the tests use it; the shipped
// extension parses XML with xmldom and the webview has a real browser.
// Typed as the standard lib.dom window so tests read like browser code;
// happy-dom's own typings differ in detail from lib.dom's.
export type TestWindow = globalThis.Window & typeof globalThis;

export function createDom(html = '<!doctype html><html><body></body></html>'): { window: TestWindow } {
  const window = new Window({ url: 'http://localhost/' });
  window.document.write(html);
  return { window: window as unknown as TestWindow };
}

// happy-dom's window.Document is a per-window subclass; documents returned by
// DOMParser are not instances of it. urdf-loader branches on
// `instanceof Document`, so tests that install DOM globals use these.
export const domClasses = { Document, Element };
