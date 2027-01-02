export interface DetachedNodeHost {
  removeChild: (this: unknown, child: Node) => Node;
  insertBefore: (this: unknown, node: Node, child: Node | null) => Node;
}

export type DetachedNodeOperation = 'removeChild' | 'insertBefore';

const CLERK_UI_SELECTOR = '[data-localization-key], #clerk-components, .cl-modalBackdrop, .cl-modal, [data-clerk-component], .cl-rootBox';
const CLERK_ROOT_SELECTOR = '.cl-modalBackdrop, [role="dialog"], [data-clerk-component], #clerk-components';
const DETACHED_NODE_GUARD = Symbol.for('wm.detached-node-guards');
const PROTECTED_ROOTS_BY_DOC_KEY = Symbol.for('wm.clerk-translator-protected-roots-by-doc');
const PROTECTION_MAP_KEY = Symbol.for('wm.clerk-translator-protection-map');

type GuardedHost = DetachedNodeHost & { [DETACHED_NODE_GUARD]?: () => void };

type SharedGlobal = typeof globalThis & {
  [PROTECTED_ROOTS_BY_DOC_KEY]?: WeakMap<Document, WeakSet<Node>>;
  [PROTECTION_MAP_KEY]?: WeakMap<Document, () => void>;
};

const sharedGlobal = globalThis as SharedGlobal;
const CLERK_PROTECTED_ROOTS_BY_DOC = (
  sharedGlobal[PROTECTED_ROOTS_BY_DOC_KEY] ??= new WeakMap<Document, WeakSet<Node>>()
);
const CLERK_PROTECTION_BY_DOCUMENT = (
  sharedGlobal[PROTECTION_MAP_KEY] ??= new WeakMap<Document, () => void>()
);

function clerkProtectionRoot(element: Element): Element {
  return element.closest(CLERK_ROOT_SELECTOR) ?? element;
}

function protectClerkRoot(root: Element, protectedRoots: WeakSet<Node>): void {
  if (protectedRoots.has(root)) {
    if (root.getAttribute('translate') !== 'no') root.setAttribute('translate', 'no');
    return;
  }
  root.setAttribute('translate', 'no');
  protectedRoots.add(root);
}

function protectAddedElement(element: Element, protectedRoots: WeakSet<Node>): void {
  if (element.matches(CLERK_UI_SELECTOR)) {
    protectClerkRoot(clerkProtectionRoot(element), protectedRoots);
    return;
  }
  const matches = element.querySelectorAll(CLERK_UI_SELECTOR);
  if (matches.length === 0) return;
  for (const match of matches) {
    const root = match.closest(CLERK_ROOT_SELECTOR);
    if (root) {
      protectClerkRoot(root, protectedRoots);
    } else {
      protectClerkRoot(element.children.length === 1 ? element : match, protectedRoots);
    }
  }
}

/**
 * Browser translators replace React-owned text nodes with `<font>` nodes.
 * Clerk owns its own React root and portals; marking only Clerk-generated
 * roots as untranslatable prevents translator mutations from crashing Clerk's
 * reconciler while leaving the surrounding page alone.
 */
export function protectClerkDomFromTranslators(doc: Document = document): () => void {
  const installed = CLERK_PROTECTION_BY_DOCUMENT.get(doc);
  if (installed) return installed;

  const protectedRoots = new WeakSet<Node>();
  CLERK_PROTECTED_ROOTS_BY_DOC.set(doc, protectedRoots);
  for (const element of doc.querySelectorAll(CLERK_UI_SELECTOR)) {
    protectClerkRoot(clerkProtectionRoot(element), protectedRoots);
  }

  const MutationObserverConstructor = doc.defaultView?.MutationObserver;
  let observer: MutationObserver | undefined;

  if (MutationObserverConstructor) {
    observer = new MutationObserverConstructor((records) => {
      for (const record of records) {
        if (record.addedNodes.length === 0 || isInsideClerkTranslatorProtectedRoot(record.target)) continue;
        for (const node of record.addedNodes) {
          // Avoid a cross-realm `instanceof` check: tests supply Happy DOM's
          // Element implementation, while production supplies the browser's.
          if (node.nodeType === 1) {
            protectAddedElement(node as Element, protectedRoots);
          }
        }
      }
    });
    observer.observe(doc.documentElement, { childList: true, subtree: true });
  }

  const stop = (): void => {
    observer?.disconnect();
    if (CLERK_PROTECTED_ROOTS_BY_DOC.get(doc) === protectedRoots) {
      CLERK_PROTECTED_ROOTS_BY_DOC.delete(doc);
    }
    if (CLERK_PROTECTION_BY_DOCUMENT.get(doc) === stop) {
      CLERK_PROTECTION_BY_DOCUMENT.delete(doc);
    }
  };
  CLERK_PROTECTION_BY_DOCUMENT.set(doc, stop);
  return stop;
}

function isInsideClerkTranslatorProtectedRoot(node: unknown): boolean {
  let current = node as Node | null;
  const doc = current?.ownerDocument;
  const protectedRoots = doc ? CLERK_PROTECTED_ROOTS_BY_DOC.get(doc) : undefined;
  if (!protectedRoots) return false;
  while (current) {
    if (protectedRoots.has(current)) {
      return true;
    }
    current = current.parentNode;
  }
  return false;
}

/**
 * Recover only when a node was already detached from a Clerk-owned protected
 * subtree. First-party DOM outside Clerk keeps native behavior so real
 * lifecycle bugs are never hidden. `insertBefore` always keeps native behavior
 * because appending after a stale reference silently corrupts DOM order.
 */
export function installDetachedNodeGuards(
  proto: DetachedNodeHost = Node.prototype as unknown as DetachedNodeHost,
  onRecovered?: (operation: DetachedNodeOperation) => void,
): () => void {
  const guarded = proto as GuardedHost;
  const installed = guarded[DETACHED_NODE_GUARD];
  if (installed) return installed;

  const originalRemoveChild = proto.removeChild;

  proto.removeChild = function (this: unknown, child: Node): Node {
    if (child != null && child.parentNode !== this && isInsideClerkTranslatorProtectedRoot(this)) {
      onRecovered?.('removeChild');
      return child;
    }
    return originalRemoveChild.call(this, child);
  };

  const uninstall = (): void => {
    proto.removeChild = originalRemoveChild;
    delete guarded[DETACHED_NODE_GUARD];
  };
  guarded[DETACHED_NODE_GUARD] = uninstall;
  return uninstall;
}
