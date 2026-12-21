import { useLayoutEffect, useRef } from 'react';
import { ArrowRight, Bell, FileText, MessagesSquare, X } from 'lucide-react';
import copyStats from '../generated/copy-stats.json';

const samples = [
  {
    Icon: MessagesSquare,
    label: 'AI Analyst',
    title: 'Is our Red Sea exposure getting worse this week?',
    detail: 'Fewer ships crossed Bab el-Mandeb than last week. Vessel tracking shows two unusual clusters in 48 hours. War risk remains elevated.',
  },
  {
    Icon: Bell,
    label: 'Personalized alert',
    title: 'Two carriers divert ships around Africa',
    detail: 'Your “Red Sea shipping” rule matched a new report. Both carriers will bypass Suez on their Asia–Europe routes.',
  },
  {
    Icon: FileText,
    label: 'Daily intelligence brief',
    title: 'Longer routes put Rotterdam deliveries at risk',
    detail: 'The detour could delay next week’s arrivals. Watch for revised port schedules and higher spot rates from Shanghai to Rotterdam.',
  },
];

export function ValuePreview({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const modal = dialog.current!;
    const root = document.documentElement;
    const overflow = root.style.overflow;
    modal.showModal();
    root.style.overflow = 'hidden';
    return () => {
      root.style.overflow = overflow;
      // Close before React removes the dialog so the browser restores focus.
      modal.close();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="value-preview-title"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      className="m-auto w-[calc(100%-1.5rem)] max-w-xl max-h-none rounded-2xl border border-white/15 bg-wm-card p-0 text-left text-wm-text shadow-2xl backdrop:bg-black/75 backdrop:backdrop-blur-sm"
    >
      <div className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-y-auto overscroll-contain">
        <header className="flex items-start justify-between gap-2 border-b border-wm-border px-5 py-4 sm:px-7 sm:py-5">
          <div>
            <p className="font-mono text-xs uppercase tracking-widest text-wm-green">Pro preview · Sample data</p>
            <h2 id="value-preview-title" className="mt-1 font-display text-xl font-medium sm:text-2xl">Red Sea shipping risk</h2>
          </div>
          <button
            type="button"
            aria-label="Close preview"
            onClick={onClose}
            className="-mr-2 grid size-11 shrink-0 place-items-center rounded-lg text-wm-muted hover:bg-wm-raised hover:text-wm-text focus-visible:outline-wm-green"
          >
            <X size={20} aria-hidden="true" />
          </button>
        </header>
        <ol className="min-h-32 overflow-y-auto overscroll-contain px-5 py-5 sm:px-7 sm:py-6" tabIndex={0} aria-label="Sample Pro workflow">
          {samples.map(({ Icon, label, title, detail }) => (
            <li key={label} className="flex gap-3 sm:gap-4 group">
              <div className="flex flex-col items-center" aria-hidden="true">
                <span className="grid size-8 place-items-center rounded-full bg-wm-green/10 text-wm-green">
                  <Icon size={16} />
                </span>
                <span className="w-px grow bg-wm-green/25 group-last:hidden" />
              </div>
              <div className="pb-5 group-last:pb-0">
                <h3 className="font-mono text-xs leading-8 text-wm-green">{label}</h3>
                <p className="font-medium leading-snug">{title}</p>
                <p className="mt-1 text-sm leading-relaxed text-gray-300">{detail}</p>
              </div>
            </li>
          ))}
        </ol>
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-wm-border bg-wm-bg/50 px-5 py-4 sm:px-7">
          <span className="text-sm text-wm-muted"><strong className="font-medium text-wm-text">${copyStats.proMonthlyPrice}</strong> / month</span>
          <a
            href="/pro#pricing"
            data-wm-pro="preview"
            className="inline-flex min-h-11 grow items-center justify-center gap-2 rounded-md bg-wm-green px-4 text-sm font-medium text-wm-bg hover:bg-green-300 sm:grow-0"
          >
            Explore Pro plans <ArrowRight size={16} aria-hidden="true" />
          </a>
        </footer>
      </div>
    </dialog>
  );
}
