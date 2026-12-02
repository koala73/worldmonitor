import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderPreferenceSection } from '@/services/preferences-content';
import { loadFrameworkLibrary } from '@/services/analysis-framework-store';

const importedNames = () => loadFrameworkLibrary().filter(f => !f.isBuiltIn).map(f => f.name);

function mountJsonImport() {
  const preferences = renderPreferenceSection('ai', { isDesktopApp: false });
  const container = document.createElement('div');
  container.innerHTML = '<textarea id="fwJsonInput"></textarea><div id="fwJsonError" style="display:none"></div><button id="fwJsonSaveBtn">Save</button>';
  document.body.appendChild(container);
  const detach = preferences.attach(container);
  const save = (value: string) => {
    container.querySelector<HTMLTextAreaElement>('#fwJsonInput')!.value = value;
    container.querySelector<HTMLButtonElement>('#fwJsonSaveBtn')!.click();
    return container.querySelector<HTMLElement>('#fwJsonError')!;
  };
  return { save, cleanup: () => { detach(); container.remove(); } };
}

describe('skill JSON import', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('explains a pasted value that is valid JSON but not a skill object, and saves nothing', () => {
    const { save, cleanup } = mountJsonImport();
    try {
      for (const value of ['null', '42', '"text"', 'true', '[]', '[{"instructions":"x"}]']) {
        const error = save(value);
        expect(error.style.display, value).toBe('block');
        expect(error.textContent, value).not.toBe('');
      }
      expect(importedNames()).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('refuses instructions that are not text', () => {
    const { save, cleanup } = mountJsonImport();
    try {
      for (const value of ['{"instructions":42}', '{"instructions":{"a":1}}', '{"instructions":["a"]}', '{"instructions":"   "}']) {
        const error = save(value);
        expect(error.style.display, value).toBe('block');
      }
      expect(importedNames()).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('saves a skill and uses default text for a name or description that is not text', () => {
    const { save, cleanup } = mountJsonImport();
    try {
      const error = save('{"name":{"en":"x"},"description":7,"instructions":"Focus on supply chains."}');
      expect(error.style.display).toBe('none');
      const saved = loadFrameworkLibrary().filter(f => !f.isBuiltIn);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ name: 'Imported skill', description: '', systemPromptAppend: 'Focus on supply chains.' });
    } finally {
      cleanup();
    }
  });
});
