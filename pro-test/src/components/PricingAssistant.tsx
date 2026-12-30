import { lazy, Suspense, useRef, useState } from 'react';
import { MessageCircle, X } from 'lucide-react';
import type { PricingTier } from './pricing-answers';

// A stale chunk after a deployment must leave the plan cards usable.
const PricingConversation = lazy(() => import('./PricingConversation').catch(() => ({
  default: ({ onClose }: { onClose: () => void }) => (
    <p className="p-4">The assistant couldn’t load. <a className="text-wm-green underline" href="/pro#pricing" onClick={onClose}>Compare plans</a></p>
  ),
})));

export function PricingAssistant({ tiers }: { tiers?: PricingTier[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [requested, setRequested] = useState(false);
  const close = () => dialog.current?.close();

  return (
    <div lang="en" dir="ltr">
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => {
          setRequested(true);
          dialog.current?.showModal();
          dialog.current?.querySelector('input')?.focus();
        }}
        title="Ask about pricing"
        className="fixed z-40 bottom-[calc(1rem+env(safe-area-inset-bottom))] right-[calc(1rem+env(safe-area-inset-right))] flex items-center gap-2 p-3 border border-wm-green/50 rounded-full bg-wm-card text-wm-text text-sm font-medium shadow-lg hover:border-wm-green cursor-pointer"
      >
        <MessageCircle aria-hidden="true" className="size-5 text-wm-green" />
        {/* Keep the floating label out of the five-column checkout grid. */}
        <span className="sr-only sm:in-[.welcome-page]:not-sr-only 2xl:not-sr-only">Ask about pricing</span>
      </button>
      <dialog
        ref={dialog}
        aria-label="Pricing assistant"
        className="m-0 fixed inset-auto bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-[max(0.75rem,env(safe-area-inset-right))] w-[min(24rem,calc(100vw-1.5rem))] max-h-[calc(100dvh-2rem)] rounded-2xl border border-white/15 bg-wm-card text-wm-text text-sm shadow-2xl backdrop:bg-black/40 open:flex open:flex-col"
      >
        <header className="flex items-center gap-3 border-b border-wm-border pl-5 pr-2 py-2">
          <MessageCircle className="size-5 text-wm-green" aria-hidden="true" />
          <div className="flex-1">
            <p className="font-display font-medium text-base">Pricing assistant</p>
            <p className="text-xs text-wm-muted">Automated answers in English</p>
          </div>
          <button type="button" onClick={close} aria-label="Close pricing assistant" className="p-3 rounded-lg text-wm-muted hover:text-wm-text cursor-pointer">
            <X className="size-5" aria-hidden="true" />
          </button>
        </header>
        {requested && (
          <Suspense fallback={<p className="p-4" role="status">Loading pricing assistant…</p>}>
            <PricingConversation tiers={tiers} onClose={close} />
          </Suspense>
        )}
      </dialog>
    </div>
  );
}
