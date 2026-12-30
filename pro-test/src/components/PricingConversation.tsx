import { useEffect, useRef, useState } from 'react';
import { ArrowRight, ArrowUp } from 'lucide-react';
import { answerPricingQuestion, type PricingAnswer, type PricingTier } from './pricing-answers';
import publishedTiers from '../generated/tiers.json';

const prompts = ['What does Pro cost?', 'Can I try it free?', 'Which plan fits my work?', 'Does Pro include API keys?'];

// /pro supplies the same live tiers as the cards. The homepage has no catalog
// request, so it uses the published prices only after the visitor opens chat.
export default function PricingConversation({ tiers = publishedTiers, onClose }: { tiers?: PricingTier[]; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const [messages, setMessages] = useState<{ question: string; answer: PricingAnswer }[]>([]);

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages]);

  function ask(value: string) {
    const question = value.trim();
    if (!question) return;
    const answer = answerPricingQuestion(question, tiers, messages.at(-1)?.answer.plan);
    setMessages([...messages.slice(-9), { question, answer }]);
    if (input.current) {
      input.current.value = '';
      input.current.focus();
    }
  }

  return (
    <>
      <div ref={log} role="log" aria-label="Pricing conversation" className="p-4 overflow-y-auto overscroll-contain space-y-4 leading-relaxed [overflow-wrap:anywhere]">
        <p>Ask about plans, billing or integrations. I use the public catalog and can’t access your account or WM Analyst.</p>
        {!messages.length && (
          <div className="flex flex-wrap gap-2">
            {prompts.map(prompt => (
              <button type="button" key={prompt} onClick={() => ask(prompt)} className="rounded-full border border-wm-green/30 text-wm-green hover:bg-wm-green/10 px-3 py-2 text-left cursor-pointer">
                {prompt}
              </button>
            ))}
          </div>
        )}
        {messages.map(({ question, answer }, index) => (
          <div key={index}>
            <p className="ml-auto w-fit max-w-[90%] bg-wm-raised rounded-xl rounded-br-sm px-3 py-2 mb-3" data-sentry-mask>{question}</p>
            <p>{answer.text}</p>
            <a href={answer.href} onClick={onClose} className="inline-flex items-center gap-1 mt-2 font-medium text-wm-green hover:underline">
              {answer.label} <ArrowRight className="size-4" aria-hidden="true" />
            </a>
          </div>
        ))}
      </div>
      <form className="m-3 mt-0 p-1.5 flex items-center rounded-xl bg-wm-bg border border-white/15 focus-within:border-wm-green/60" onSubmit={event => {
        event.preventDefault();
        ask(input.current?.value ?? '');
      }}>
        <input autoFocus ref={input} aria-label="Ask a pricing question" autoComplete="off" maxLength={300} placeholder="Ask a pricing question…" className="min-w-0 flex-1 px-2 bg-transparent text-base placeholder:text-wm-muted focus:outline-none" />
        <button type="submit" aria-label="Send question" className="p-2 rounded-lg bg-wm-green text-wm-bg hover:bg-green-300 cursor-pointer">
          <ArrowUp className="size-5" aria-hidden="true" />
        </button>
      </form>
    </>
  );
}
