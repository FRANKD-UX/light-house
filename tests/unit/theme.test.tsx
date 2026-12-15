// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
vi.mock('@forge/bridge', () => ({ invoke: vi.fn() }));
import { SeverityBadge } from '../../static/app/src/Severity';
import {
  descendingSeverities,
  severities,
} from '../../src/domain/incidents/classification';
import { App } from '../../static/app/src/App';
const css = readFileSync('static/app/src/styles.css', 'utf8');
afterEach(() => {
  cleanup();
  document.head.innerHTML = '';
  delete document.documentElement.dataset.colorMode;
});
describe('simulated host token compatibility (jsdom; not installed Jira visual acceptance)', () => {
  it.each([
    ['light', '#172b4d', '#ffffff', '#f7f8f9', '#dcdfe4', '#44546f'],
    ['dark', '#b6c2cf', '#1d2125', '#22272b', '#38414a', '#9fadbc'],
  ])(
    'uses injected %s tokens across shell and action',
    (mode, text, surface, raised, neutral, subtle) => {
      document.documentElement.dataset.colorMode = mode;
      const style = document.createElement('style');
      style.textContent = `:root { --ds-text: ${text}; --ds-surface: ${surface}; --ds-surface-raised: ${raised}; --ds-background-neutral: ${neutral}; --ds-text-subtle: ${subtle}; --ds-text-disabled: ${subtle}; --ds-background-disabled: ${surface}; --ds-border: ${subtle}; --ds-border-focused: ${text}; }\n${css}`;
      document.head.append(style);
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Administration' }));
      const diagnostics = screen.getByText('Diagnostics and runtime health');
      fireEvent.click(diagnostics);
      const action = screen.getByRole<HTMLButtonElement>('button', {
        name: 'Run health check',
      });
      const expected = (color: string) => {
        const element = document.createElement('span');
        element.style.color = color;
        document.body.append(element);
        const rgb = getComputedStyle(element).color;
        element.remove();
        return rgb;
      };
      expect(getComputedStyle(document.body).color).toBe(expected(text));
      expect(getComputedStyle(document.body).backgroundColor).toBe(
        expected(surface),
      );
      expect(
        getComputedStyle(diagnostics.closest('aside')!).backgroundColor,
      ).toBe(expected(raised));
      expect(
        getComputedStyle(
          screen.getByRole('button', { name: 'Run health check' }),
        ).color,
      ).toBe(expected(text));
      expect(
        getComputedStyle(
          screen.getByRole('button', { name: 'Run health check' }),
        ).backgroundColor,
      ).toBe(expected(neutral));
      expect(
        getComputedStyle(document.querySelector('.page-heading .muted')!).color,
      ).toBe(expected(subtle));
      expect(
        getComputedStyle(diagnostics.closest('aside')!).borderTopColor,
      ).toBe(expected(subtle));
      action.disabled = true;
      expect(
        getComputedStyle(
          screen.getByRole('button', { name: 'Run health check' }),
        ).color,
      ).toBe(expected(subtle));
      expect(
        getComputedStyle(
          screen.getByRole('button', { name: 'Run health check' }),
        ).backgroundColor,
      ).toBe(expected(surface));
    },
  );
  it.each(['light', 'dark'])(
    'keeps all severity labels and black foreground on their actual fills in %s mode',
    (mode) => {
      document.documentElement.dataset.colorMode = mode;
      const style = document.createElement('style');
      style.textContent = css;
      document.head.append(style);
      render(
        <>
          {descendingSeverities.map((code) => (
            <SeverityBadge key={code} code={code} legend />
          ))}
        </>,
      );
      for (const code of descendingSeverities) {
        const element = screen.getByText(severities[code].label);
        expect(getComputedStyle(element).color).toBe('rgb(0, 0, 0)');
        const rgb = severities[code].colour
          .slice(1)
          .match(/../g)!
          .map((value) => parseInt(value, 16));
        expect(getComputedStyle(element).backgroundColor).toBe(
          `rgb(${rgb.join(', ')})`,
        );
      }
    },
  );
  it('keeps host surfaces and semantic lozenges token-based, shows keyboard focus and enables both resources', () => {
    for (const token of [
      '--ds-elevation-surface-current',
      '--ds-surface-raised',
      '--ds-text-subtle',
      '--ds-background-danger',
      '--ds-text-warning',
      '--ds-background-success',
      '--ds-border-focused',
    ])
      expect(css).toContain(`var(${token},`);
    expect(css).toMatch(
      /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\)/,
    );
    for (const entry of [
      'static/app/src/main.tsx',
      'static/issue-context/src/main.tsx',
    ])
      expect(readFileSync(entry, 'utf8')).toContain('view.theme.enable()');
  });
});
