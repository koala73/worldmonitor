(() => {
  const guides = [...document.querySelectorAll('[data-guide]')];
  const nav = document.querySelector('nav');
  const select = document.querySelector('select');
  const manual = document.createElement('textarea');
  manual.readOnly = true;
  manual.rows = 4;
  manual.setAttribute('aria-label', 'Copy the selected text manually');

  // Ignore a late clipboard result if the user switched apps or copied something else.
  let request = 0;
  let copiedButton;
  let timer;
  function clearFeedback() {
    request++;
    manual.remove();
    clearTimeout(timer);
    if (copiedButton) copiedButton.textContent = copiedButton.dataset.label;
    copiedButton = null;
  }

  function choose(id) {
    clearFeedback();
    select.value = id;
    for (const guide of guides) guide.hidden = guide.id !== id;
    for (const button of nav.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.app === id));
    }
  }

  for (const guide of guides) {
    const button = document.createElement('button');
    button.textContent = guide.dataset.guide;
    button.dataset.app = guide.id;
    button.addEventListener('click', () => choose(guide.id));
    nav.append(button);
    select.add(new Option(guide.dataset.guide, guide.id));
  }
  select.addEventListener('change', () => choose(select.value));

  function setupNote() {
    const guide = document.getElementById(select.value);
    return [
      guide.querySelector('h2').textContent,
      guide.querySelector('a')?.href || guide.querySelector('code').textContent,
      guide.querySelector('li:last-child p').textContent,
      document.getElementById('question').textContent,
      document.getElementById('guide').href,
    ].join('\n\n');
  }

  for (const button of document.querySelectorAll('[data-copy]')) {
    button.dataset.label = button.textContent;
    button.setAttribute('aria-live', 'polite');
    button.addEventListener('click', async () => {
      clearFeedback();
      const current = request;
      const target = button.dataset.copy;
      const text = target === 'note' ? setupNote() : document.getElementById(target).textContent;
      try {
        await navigator.clipboard.writeText(text);
        if (current !== request) return;
        copiedButton = button;
        button.textContent = '✓ Copied';
        timer = setTimeout(clearFeedback, 2000);
      } catch {
        if (current !== request) return;
        manual.value = text;
        button.after(manual);
        manual.focus();
        manual.select();
      }
    });
  }
  choose(guides[0].id);
  document.body.classList.add('ready');
})();
